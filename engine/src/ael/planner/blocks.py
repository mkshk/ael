"""A task as blocks: the planner's outline for work that needs more than fixed steps.

`ael draft --blocks` asks the model for a JSON outline under a JSON Schema the server enforces: the task's inputs and
permissions, then its blocks. A block is one loop agent with an objective, the tools it starts with (names or
patterns such as `filesystem.*`), whether it may search for more and ask the person, and the blocks whose results
it needs. The renderer turns the outline into AEL source:

    agent find_files { model: agent  objective: "..."  plan: true  tools: [filesystem.*, search]  ... }
    workflow task {
      replan: orchestrator          (two blocks or more: the plan may be revised between them)
      step find_files { use agent.find_files  dir: input.dir }
      step summarize { use agent.summarize  dir: input.dir  find_files: find_files }
      output { result = summarize }
    }

Blocks with no data dependency between them run in parallel, as any AEL steps do. Each block's agent declares
the scopes its own tools need, as `scope: ["*"]`: within them it has what the task grants, and no other scope,
unless it may search for tools, when it has all the task's. The rendered source goes through the same checker as anything else and
gains no trust from having been rendered; model output is untrusted input throughout.
"""
from __future__ import annotations

import json
import os
import re
import time
from typing import Any, Callable

from ..capabilities import Registry
from ..documents.grants import SCOPES as DOCUMENT_SCOPES
from ..models import ModelConfig, client
from .fallback import NAME, _expr, _q, _type
from .planner import Attempt, DraftResult, check
from .prompt import BROWSER_CORE, CODING_AGENT, SEND_WORDS, ranked_operations, repair_prompt, task_prompt, wanted

MAX_BLOCKS = 8
MAX_TURNS = 100
# a loop agent's last turn only finishes: fewer than this leaves a block no turn to call a tool and look at
# what it gave (in the first eval run the planner gave a block 1 turn, and it could only guess)
MIN_TURNS = 3
# a block's tools of one connector service at the start (for_connectors); the agent searches for the others
CONNECTOR_START = 6
PATTERN = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*\.\*$")
CAPABILITY = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")
EXPR = {"type": "string", "description": "an AEL expression"}

SCHEMA = {
    "type": "object",
    "properties": {
        "name": NAME,
        "description": {"type": "string", "maxLength": 300},
        "schemas": {"type": "array", "items": {
            "type": "object",
            "properties": {"name": NAME, "fields": {"type": "array", "items": {
                "type": "object",
                "properties": {"name": NAME, "type": {"type": "string"}, "description": {"type": "string"}},
                "required": ["name", "type"], "additionalProperties": False}}},
            "required": ["name", "fields"], "additionalProperties": False}},
        "inputs": {"type": "array", "items": {
            "type": "object",
            "properties": {"name": NAME, "type": {"type": "string", "description": "e.g. Path, Int, String?"},
                           "default": EXPR},
            "required": ["name", "type"], "additionalProperties": False}},
        "permissions": {"type": "array", "items": {
            "type": "object",
            "properties": {"scope": {"type": "string", "description": "e.g. filesystem.read"},
                           "resources": {"type": "array", "items": EXPR}},
            "required": ["scope", "resources"], "additionalProperties": False}},
        "blocks": {"type": "array", "minItems": 1, "maxItems": MAX_BLOCKS, "items": {
            "type": "object",
            "properties": {
                "name": NAME,
                "objective": {"type": "string", "maxLength": 1500},
                "tools": {"type": "array", "maxItems": 12, "items": {
                    "type": "string", "description": "a tool name, or a pattern such as filesystem.*"}},
                "search": {"type": "boolean", "description": "may search for more tools while it works"},
                "ask": {"type": "boolean", "description": "may ask the person questions, for files or for keys"},
                "after": {"type": "array", "items": NAME,
                          "description": "earlier blocks whose results this block needs"},
                "output": {"type": "string", "description": "the result's type, e.g. String, List<String>"},
                "turns": {"type": "integer", "minimum": MIN_TURNS, "maximum": MAX_TURNS,
                          "description": "the most turns the block may take; a turn is one round of tool calls, "
                                         "and the last turn only finishes"},
            },
            "required": ["name", "objective", "tools", "after", "output"], "additionalProperties": False}},
        "outputs": {"type": "array", "items": {
            "type": "object", "properties": {"name": NAME, "value": EXPR},
            "required": ["name", "value"], "additionalProperties": False}},
    },
    "required": ["name", "inputs", "permissions", "blocks"],
    "additionalProperties": False,
}

SYSTEM = '''You plan tasks for AEL, a local agent runtime. Split the task into blocks: a block is one agent that \
works towards its objective in turns, calling tools, until it has the result. Reply with a JSON outline following \
the JSON Schema you are given.

- Use few blocks: one for a simple task, more only where the work divides into parts with their own results. \
At most 8.
- An objective says completely what the block must do and what its result is. A block sees the task's inputs and \
the results of the blocks in its `after`; do not repeat them in the objective.
- Blocks with nothing in `after` between them run at the same time.
- `tools`: the tools the block starts with, by name, or a pattern such as `filesystem.*` for every tool under that \
name its permissions cover. Set `search` when the block may need tools you cannot name now. Set `ask` when it may \
need to ask the person: a question, a choice, files, a folder, a permission or a key.
- `permissions`: what the whole task may touch, as `scope` and `resources` (paths, URL patterns, names). Grant \
only what it needs. Input names may be used as resources, e.g. "input.dir". A folder covers everything in \
it: write "input.dir", not "input.dir/**".
- `output` is a type: String, Int, Bool, List<String>, Map<String, Any>, or a schema you declare.
- `turns` (optional): the most turns a block may take. A turn is one round of tool calls and the last turn only finishes, so give at least 3; leave it out for the default.
- `outputs` (optional): the task's results, as expressions over block names; by default the last block's result.
'''


# The coding tools a block about code starts from (decision 0023, item 8). The planner is shown them only for a
# task about code, or with a folder given for code; a block names the families (`code.*`, `process.*`, `git.*`)
# and its agent finds the rest of them by search.
CODING_SHOWN = ("code.templates", "code.new_project", "code.tree", "code.search", "code.read", "code.edit",
                "code.create", "code.test", "code.install", "process.start", "git.status", "git.commit")
CODING_SCOPES = ("workspace.read", "workspace.write", "terminal.run", "git.commit")
# Words that mean code wherever they appear, and making or changing a site or an app ("summarize this website"
# is not about code; "build me a website" is).
CODE_WORDS = ("codebase", "repo", "repository", "source code", "my code", "the code", "css", "javascript",
              "typescript", "react", "vite", "node.js", "npm", "pytest", "unit test", "unit tests", "failing test",
              "failing tests", "the bug", "a bug", "refactor", "dev server", "scaffold", "git", "commit", "pull request",
              "programming", "python package")
BUILD = re.compile(r"(?<![a-z])(make|build|create|write|code|develop|scaffold|set up|start|fix|change|edit|update|"
                   r"design|add)(?![a-z])[^.\n]{0,40}?(?<![a-z])(website|web site|site|webpage|web page|"
                   r"landing page|web app|app|homepage)(?![a-z])")
CODING_FOLDERS = (
    "\nThe person gave these folders for code: {folders}. Do the work on code there in ONE block that does all of "
    "it: makes or changes the project, tests it and starts it. Its objective says everything the person asked "
    "for: what the project must hold, in their words, and whether to test it and start it. Give that block "
    "`tools` [\"code.*\", \"process.*\"] "
    "(and \"git.*\" to use git) and the task's `permissions` workspace.read, workspace.write and terminal.run "
    "(git.commit to commit) on that folder. It changes files with code.edit and code.create, never filesystem.* or "
    "code.python. code.new_project makes a new project in that folder (templates: static-site, node-library, "
    "vite-react, python-package); code.test runs its tests; process.start starts its dev server. The person "
    "approves each change and each command.\n")
CODING_ASK = (
    "\nFor work on code, the person gives the task a folder. None is given yet, so do the work on code in ONE block "
    "that sets `ask` and first asks the person for a folder for code (human.request_folder with code true), then "
    "does all of it: makes or changes the project, tests it and starts it. Its objective says everything the "
    "person asked for, in their words. Give it `tools` [\"code.*\", "
    "\"process.*\"] (and \"git.*\" to use git) and the task's `permissions` workspace.read, workspace.write and "
    "terminal.run with resources [\"*\"]: only the folder the person picks is granted. It changes files with "
    "code.edit and code.create, never filesystem.* or code.python. code.new_project makes a new project "
    "(templates: static-site, node-library, vite-react, python-package); code.test runs its tests; process.start "
    "starts its dev server. The person approves each change and each command.\n")


# The browser tools a block about a site starts from (decision 0024): the planner is shown these, and a block that
# names `browser.*` gets them, finding the others by search. All 25 described are about 8,000 characters.
BROWSER_SHOWN = ("browser.fetch", *BROWSER_CORE)
MIN_BROWSER_TURNS = 12
BROWSING = (
    "\nFor work on a site in a browser (signing in, filling in forms, clicking through pages), use ONE block with "
    "`tools` [\"browser.*\"] and `ask` set, and list the sites it acts on in the task's `permissions` as web.act, by "
    "host (shop.example.com; *.example.com for all its subdomains). The person sees them on the plan. They sign in "
    "themselves: the block hands them the window with human.handoff. Within its sites the block reads and fills "
    "in forms freely; submitting, sending, buying, paying, deleting and posting ask the person each time.\n")
# AEL's documents (decision 0025): the person watches a document being written, and the task asks before it
# changes a document it did not make and the person did not attach.
DOCUMENTS = (
    "\nFor a document the person reads in AEL (a report, notes, a draft), the block makes it with document.create "
    "and writes it a section at a time with document.insert, so the person watches it appear; it reads a document "
    "with document.read and changes blocks by their ids. Give it `tools` [\"document.*\"] and the other tools it "
    "needs. Keep a document in ONE block: the block that makes it writes every section and puts in its charts with "
    "document.insert_chart. document.export saves a document as a Word, PDF or HTML file when the person asks for "
    "a file. When the person will send the document to someone (an auditor, a client), the block that writes it "
    "also saves it as a PDF: it sets `ask`, asks where with human.request_folder (write true) and exports it "
    "there. A task "
    "works freely in the documents it makes and the ones attached to the request; it asks before it changes any "
    "other.\n")
# Connectors (decision 0026): a 9B model named the tools by their scope (`connector.github.*`) and granted the scope on
# what the tools act on (`connector.github: ["octo/site"]`), which grants no account; for_connectors() corrects both.
CONNECTORS = (
    "\nA service's tools are named after the service ({examples}): give a block those names, or a pattern such as "
    "{pattern}. The task's `permissions` grant each service as connector.SERVICE (connector.{service}), and its "
    "resources are the person's accounts there: {accounts}. What the tools act on (a repository, a store, an "
    "invoice) goes in the block's objective and the tools' inputs, never in `permissions`. Reads and ordinary "
    "changes run freely; deletes, sends, payments and deploys ask the person each time.\n")
# A site the task makes, put online (decision 0027): the coding block makes it, a later block deploys its folder.
HOSTING = (
    "\nTo put a site online, the block that makes the site returns its folder's path, and a block after it deploys "
    "that folder with {deploy} (folder: that path; target: \"production\") and checks the address it returns with "
    "web.fetch. Make such a site with the static-site template: its public folder holds the site, and that is "
    "the folder to deploy. The person approves the deploy.\n")
# Told to the planner (CODING_ASK), a coding block's objective still left the folder out: its model made the
# project in "." and asked for a permission instead of a folder, turn after turn (decision 0027).
ASK_CODE_FOLDER = (" Before making the project, ask the person for a folder for the code (human.request_folder with "
                   "code true and write true), and make it in that folder.")
# A deploy block's model gave the site's index.html as the folder, then deployed one empty file without a target.
DEPLOY_CALL = (" Call {deploy} with folder: {source} (the folder itself, not a file in it) and target: "
               "\"production\".")
# A site's block told to give its folder as its result described the site instead, and the deploy block guessed
# "/public" (decision 0027). Its result is a record now, which the loop checks before the block may finish.
SITE = "SiteFolder"
SITE_FIELDS = [{"name": "folder", "type": "Path",
                "description": "the folder that holds the site's index.html (a static-site project's public folder)"},
               {"name": "summary", "type": "String", "description": "what the block made"}]
RETURN_FOLDER = (" Its result's folder is the path of the folder that holds the site's index.html (a static-site "
                 "project's public folder), which the next block deploys.")
# The deploy tools, with the hosts of the addresses they give a site (a block checks the site with web.fetch).
DEPLOY_HOSTS = {"vercel.create_deployment": "*.vercel.app"}
DEPLOY_TOOLS = tuple(DEPLOY_HOSTS)
# A site for the person's store (decision 0027): its products come from the store, and Buy is a cart link, so the
# site needs no storefront key.
STOREFRONT = (
    "\nA site for the person's store shows the store's products: a block before the site's lists them with "
    "{products} (each with its title, price, image and cartUrl) and {shop} (its name and myshopifyDomain), and "
    "the site's block uses that block's result. A product's Buy link is its cartUrl.\n")
STORE_TOOLS = ("shopify.list_products", "shopify.get_shop")
# A site's script that built the links from the products got them wrong (the store's name for its address, a slash
# in the variant's number), and so did blocks that wrote them out, given a template (decision 0027). The connector
# gives each product's cartUrl, and the block that reads them keeps it, in a record the loop checks.
BUY_LINKS = (" Each product on the site has a Buy button linking to its cart link from the block before. Write each "
             "product, its price, its image and its link into index.html itself, not with a script.")
STORE = "StoreProducts"
STORE_SCHEMAS = [
    {"name": "StoreProduct", "fields": [
        {"name": "title", "type": "String"},
        {"name": "price", "type": "String", "description": "its price, with the currency"},
        {"name": "image", "type": "String?", "description": "its image's address"},
        {"name": "cart", "type": "String", "description": "its cartUrl, as shopify.list_products gives it"}]},
    {"name": STORE, "fields": [
        {"name": "store", "type": "String", "description": "the store's name"},
        {"name": "domain", "type": "String", "description": "the store's myshopifyDomain (shopify.get_shop gives it)"},
        {"name": "products", "type": "List<StoreProduct>"}]}]
STORE_RESULT = " Its result is the store and its products, each with its cartUrl, for the site."
# A block that a document is written from: a small model returned the totals of a profit and loss, and the spend
# report then had no categories (decision 0027).
KEEP_FIGURES = " Its result keeps every figure it read, line by line, for the next block to write up."
# M20: blocks put what they found in their scratchpad and passed on "I have extracted names and roles"
PASS_ON = (" Its result is all that {users} {get} from it: give in it the data {they} as you read it (the names, "
           "figures, dates and times themselves), not an account of what it did, nor a yes or no in its place.")
# M21: "the data itself (every name, figure and line ...), not a summary" had the review send back a right list of
# the overdue invoices, as a summary, for all the raw data, which the model then could not write in 2048 tokens.
# M22: the library's block passed on `library_open: true` for its hours (decision 0031)
# A report the person will send: the block set `ask`, but a small model's objective did not say to ask where, and
# it exported to no folder with no document id (decision 0027).
SAVE_FILE = (" The person will send it to someone, so then ask where to save it (human.request_folder with write "
             "true) and save it there with document.export (document: the \"document\" document.create returned; "
             "path: a .pdf file in that folder).")
HOST = re.compile(r"(?<![\w@.-])(?:https?://)?((?:localhost|\d{1,3}(?:\.\d{1,3}){3}|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+"
                  r"[a-z]{2,24})(?::\d{2,5})?)(?=[/\s,;:)!?\"']|\.(?:\s|$)|$)", re.IGNORECASE)


def about_code(task: str | None) -> bool:
    text = (task or "").lower()
    return bool(BUILD.search(text)) or any(re.search(rf"(?<![a-z]){re.escape(w)}(?![a-z])", text) for w in CODE_WORDS)


def system_prompt(registry: Registry, task: str | None = None, code_folders: list[str] | None = None,
                  accounts: dict[str, list[str]] | None = None) -> str:
    """`accounts`: the policy's connector account names by service (ael.connectors.accounts.by_service)."""
    names = [n for n in wanted(registry, task, frozenset(accounts or {})) if not n.startswith("human.")
             and (not n.startswith("browser.") or n in BROWSER_SHOWN)]
    coding = bool(code_folders) or about_code(task)
    if coding:
        names += [n for n in CODING_SHOWN if registry.resolve(n) is not None and n not in names]
    lines = []
    for name in names:
        spec = registry.resolve(name)
        lines.append(f"- {name} [{spec.effect}] {spec.description.split('. ')[0][:140]}")
    shown = {p.scope for n in names for p in registry.resolve(n).permissions}
    scopes = ", ".join(sorted(s for s in shown if not s.startswith(CODING_AGENT) or (coding and s in CODING_SCOPES)))
    note = ""
    if code_folders:
        note = CODING_FOLDERS.format(folders=", ".join(code_folders))
    elif coding:
        note = CODING_ASK
    if any(n in BROWSER_CORE for n in names):
        note += BROWSING
    deploy = next((n for n in DEPLOY_TOOLS if n in names), None)
    if deploy and coding:
        note += HOSTING.format(deploy=deploy)
    if coding and all(n in names for n in STORE_TOOLS):
        note += STOREFRONT.format(products=STORE_TOOLS[0], shop=STORE_TOOLS[1])
    if "document.create" in names or "document.insert" in names:
        note += DOCUMENTS
    shown_services = list(dict.fromkeys(n.split(".")[0] for n in names
                                        if (registry.resolve(n).ui or {}).get("category") == "connectors"))
    if shown_services:
        first = shown_services[0]
        examples = ", ".join(next(n for n in names if n.startswith(f"{svc}.")) for svc in shown_services[:2])
        known = [f"{svc}: {', '.join(f'{chr(34)}{a}{chr(34)}' for a in (accounts or {}).get(svc, []))}"
                 for svc in shown_services if (accounts or {}).get(svc)]
        said = ("; ".join(known) + ", or [\"*\"] for whichever the person connected") if known else \
            "[\"*\"], for whichever the person connected"
        note += CONNECTORS.format(examples=examples, pattern=f"{first}.*", service=first, accounts=said)
    return (f"{SYSTEM}{note}\nPermission scopes: {scopes}\n\nTools:\n" + "\n".join(lines) + "\n")


def _tools(block: dict) -> tuple[list[str], list[str]]:
    """The block's tool names and patterns, each well formed; the rest is left out (the human.* tools come with
    `ask`, `search` with `search`)."""
    names, patterns = [], []
    for t in block.get("tools") or []:
        t = str(t).strip()
        if PATTERN.match(t):
            patterns.append(t) if t not in patterns else None
        elif CAPABILITY.match(t) and not t.startswith("human.") and t not in names:
            names.append(t)
    return names, patterns


def _scopes(registry: Registry | None, names: list[str], patterns: list[str]) -> set[str] | None:
    """The scopes the block's tools need, or None when that cannot be known (no registry)."""
    if registry is None:
        return None
    from ..connectors.spec import FOLDER_SCOPES, reads_folder

    out: set[str] = set()
    for name in names:
        spec = registry.resolve(name)
        if spec is not None:
            out |= {p.scope for p in spec.permissions}
            if reads_folder(name):  # checked at the call, on the folder it is given
                out |= set(FOLDER_SCOPES)
    for pat in patterns:
        prefix = pat[:-1]
        for name in registry.names():
            if name.startswith(prefix):
                out |= {p.scope for p in registry.resolve(name).permissions}
    return out


SCOPE_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+")


def render(outline: dict, registry: Registry | None = None) -> str:
    """AEL source for a block outline. Never fails: what the model got wrong is left for the checker to report."""
    blocks = [b for b in outline.get("blocks") or [] if isinstance(b, dict) and b.get("name")][:MAX_BLOCKS]
    inputs = outline.get("inputs") or []
    # a scope is a name (filesystem.write); a model that wrote a folder there granted nothing: it is left out
    perms = [p for p in outline.get("permissions") or [] if isinstance(p, dict)
             and isinstance(p.get("scope"), str) and SCOPE_NAME.fullmatch(p["scope"])]
    known = frozenset({"input", "config"} | {b["name"] for b in blocks}
                      | {sc.get("name", "") for sc in outline.get("schemas") or []})
    out: list[str] = []
    for schema in outline.get("schemas") or []:
        fields = []
        for f in schema.get("fields") or []:
            desc = f" {_q(f['description'])}" if f.get("description") else ""
            fields.append(f"  {f['name']}: {_type(f.get('type', 'Any'))}{desc}")
        out += [f"schema {schema['name']} {{", *fields, "}", ""]

    types = {b["name"]: _type(b.get("output") or "String") for b in blocks}
    earlier: set[str] = set()
    for b in blocks:
        names, patterns = _tools(b)
        after = [a for a in dict.fromkeys(b.get("after") or []) if a in earlier]
        earlier.add(b["name"])
        tools = names + patterns + (["search"] if b.get("search") else [])
        lines = [f"agent {b['name']} {{", "  model: agent", f"  objective: {_q(str(b.get('objective') or ''))}",
                 "  plan: true"]
        if tools:
            lines.append(f"  tools: [{', '.join(tools)}]")
        if b.get("ask"):
            lines.append("  ask: true")
        if b.get("_context"):  # set by for_code only, never read from the model's outline
            lines.append(f"  context: {_q(str(b['_context']))}")
        fields = [f"{i['name']}: {_type(i.get('type', 'Any'))}" for i in inputs] + \
            [f"{a}: {types[a]}" for a in after]
        if fields:
            lines.append(f"  input {{ {', '.join(fields)} }}")
        lines.append(f"  output: {types[b['name']]}")
        # A block's own permissions name scopes only: `"*"` is whatever the task grants in that scope (an agent's
        # permissions always narrow its caller's), and they are checked before the task's inputs are known.
        needed = None if b.get("search") else _scopes(registry, names, patterns)
        if patterns or needed:
            own = list(dict.fromkeys(p.get("scope") for p in perms if needed is None or p.get("scope") in needed))
            if patterns and needed:  # what document scopes give is decided at each call: the run's own and attached
                own += [s for s in DOCUMENT_SCOPES if s in needed and s not in own]  # documents; others ask
            if own:
                lines.append(f"  permissions {{ {'  '.join(f'{scope}: [{chr(34)}*{chr(34)}]' for scope in own)} }}")
        if b.get("turns"):
            lines.append(f"  budget {{ turns: {max(MIN_TURNS, min(MAX_TURNS, int(b['turns'])))} }}")
        lines.append("}")
        out += lines + [""]
        b["_after"] = after

    out.append(f"workflow {outline.get('name') or 'task'} {{")
    if outline.get("description"):
        out.append(f"  description: {_q(outline['description'])}")
    if len(blocks) > 1:
        out.append("  replan: orchestrator")
    if inputs:
        out.append("  input {")
        for i in inputs:
            default = f" = {_default(i['default'], i.get('type', 'Any'), known)}" \
                if i.get("default") not in (None, "") else ""
            out.append(f"    {i['name']}: {_type(i.get('type', 'Any'))}{default}")
        out.append("  }")
    if perms:
        names = {i["name"] for i in inputs}
        grants = "  ".join(f"{p['scope']}: [{', '.join(_resource(p['scope'], r, names, known) for r in p.get('resources') or [])}]"
                           for p in perms)
        out.append(f"  permissions {{ {grants} }}")
    for b in blocks:
        args = [f"{i['name']}: input.{i['name']}" for i in inputs] + [f"{a}: {a}" for a in b.pop("_after")]
        out.append(f"  step {b['name']} {{ use agent.{b['name']}{'  ' if args else ''}{'  '.join(args)} }}")
    outputs = outline.get("outputs") or ([{"name": "result", "value": blocks[-1]["name"]}] if blocks else [])
    if outputs:
        out.append("  output {")
        out.extend(f"    {o['name']} = {_expr(o['value'], known)}" for o in outputs)
        out.append("  }")
    out.append("}")
    return "\n".join(out) + "\n"


def draft_blocks(task: str, registry: Registry, models: ModelConfig, *, role: str = "default", max_repairs: int = 2,
                 policy_hint: str | None = None, max_tokens: int = 2048, think: bool | None = None,
                 on_attempt: Callable[[Attempt], None] | None = None,
                 code_folders: list[str] | None = None, accounts: dict[str, list[str]] | None = None) -> DraftResult:
    """A block outline for `task`, rendered and checked, with up to `max_repairs` repairs. `code_folders`: the
    folders the person gave the task for code (decision 0023, item 2), which the planner is told about.
    `accounts`: the policy's connector account names by service, which the planner may name in its grants.
    A file the request names after "in" that is not there yet is a file to write, and the planner is told so; one
    that is there could be read or written, and the result's `question` asks which, for the plan card, whose answer
    comes back in the task's context (readings, decision 0031)."""
    if not task.strip():
        raise ValueError("the task is empty")
    spec = models.role(role)
    system = system_prompt(registry, task, code_folders, accounts)
    request = task.split("\n\nContext:\n", 1)[0]
    writes, either = readings(request)
    writes += [p for p in either if WRITE_IT.format(path=p) in task]  # the person's answer on the plan card
    either = [p for p in either if p not in writes and READ_IT.format(path=p) not in task]
    user = task_prompt(task, policy_hint)
    if writes:
        user += "\n\n" + " ".join(WRITE_NOTE.format(path=p) for p in writes if WRITE_IT.format(path=p) not in task)
    result = DraftResult(task, False, None, model=spec.model)
    if either:  # the plan card asks which was meant (decision 0031); the plan is drafted as the model reads it
        path = either[0]
        result.question = {"text": ASK_WHICH.format(name=os.path.basename(path)), "path": path, "options": [
            {"label": f"Read {os.path.basename(path)}", "clarify": READ_IT.format(path=path)},
            {"label": f"Write to {os.path.basename(path)}", "clarify": WRITE_IT.format(path=path)}]}
    messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    for round_no in range(max_repairs + 1):
        started = time.monotonic()
        reply = client.chat(spec, messages, allow_remote=models.allow_remote, schema=SCHEMA, max_tokens=max_tokens,
                            seed=models.seed + 200 + round_no,
                            think=False if think is None and spec.think is None
                            else (think if think is not None else spec.think))
        try:
            outline = json.loads(reply.text)
            if not isinstance(outline, dict):
                raise ValueError("the outline is not a JSON object")
            for block in outline.get("blocks") or []:  # keys starting with "_" are this module's own
                if isinstance(block, dict):
                    for key in [k for k in block if str(k).startswith("_")]:
                        del block[key]
            outline = for_connectors(plain_references(outline), accounts, task.split("\n\nContext:\n", 1)[0])
            if code_folders or about_code(task):  # the person's words: serve's task is the objective, then context
                outline = for_code(outline, registry, code_folders or [], task.split("\n\nContext:\n", 1)[0])
            outline = for_hosting(outline)
            if any(_browsing(b) for b in outline.get("blocks") or [] if isinstance(b, dict)):
                outline = for_browser(outline, task.split("\n\nContext:\n", 1)[0])
            if any(_documents(b) for b in outline.get("blocks") or [] if isinstance(b, dict)):
                outline = for_documents(outline, task.split("\n\nContext:\n", 1)[0])
            outline = for_request(outline, registry, request, writes)
            source = render(outline, registry)
            errors, warnings, workflows = check(source, registry)
            errors = outline_problems(outline) + errors
            note = "" if reply.finished else "the reply was cut off by the token limit"
        except (ValueError, TypeError, KeyError, AttributeError) as exc:
            source, warnings, workflows = reply.text, [], []
            errors = [{"code": "P0002", "severity": "error", "message": f"the outline is not usable: {exc}",
                       "line": 1, "col": 1, "hint": None}]
            note = "outline did not parse"
        attempt = Attempt("blocks", round_no, source, errors, warnings, round(time.monotonic() - started, 2),
                          reply.output_tokens, note)
        result.attempts.append(attempt)
        result.source = source
        if on_attempt is not None:
            on_attempt(attempt)
        if not errors:
            result.ok, result.workflows = True, workflows
            return result
        messages = [{"role": "system", "content": system}, {"role": "user", "content": user},
                    {"role": "assistant", "content": reply.text},
                    {"role": "user", "content": "The outline rendered to this AEL file:\n```ael\n" + source + "```\n"
                     + repair_prompt(errors, source).replace(
                         "Reply with the whole corrected file in a ```ael code block.",
                         "Reply with the corrected JSON outline.")}]
    return result


CODING_PREFIXES = ("code.", "process.", "git.")
# a coding block makes, reads, changes, tests and starts a project: a turn or two each, and fixes after a test
MIN_CODING_TURNS = 15
# what a coding block is given for a family it names: every code.*, git.* and process.* tool described is about
# 12,800 characters, more than half of what a local model takes in (models.max_input_chars, 24,000 by default);
# these are about 5,400, and tools.search finds the rest
CODING_CORE = {
    "code": ("code.new_project", "code.tree", "code.repo_map", "code.read", "code.search", "code.edit",
             "code.create", "code.test", "code.install"),
    "process": ("process.start", "process.logs", "process.stop"),
    "git": ("git.status", "git.diff", "git.log"),
}
MAX_CODING_TOOLS = 16
REQUEST_CHARS = 2000  # of the person's request, given to a coding block as its context


def _coding(block: dict) -> bool:
    return any(str(t).startswith(CODING_PREFIXES) and str(t) != "code.python" for t in block.get("tools") or [])


def for_code(outline: dict, registry: Registry | None, code_folders: list[str], request: str = "") -> dict:
    """An outline for a task given folders for code, put the way the coding tools work (decision 0023, item 8).
    Small models split one job on a project into blocks and reach for the file tools; this only narrows or joins
    what the model wrote, and adds the coding scopes on the folders the person gave for code:

    - a block with coding tools changes files through them: its filesystem tools that write, `filesystem.*` and
      `code.python` go; for the code, process and git families it gets their core tools (CODING_CORE) rather
      than every one of them, and tools.search for the rest;
    - a coding block that only the next coding block uses is joined to it (create, then test, then serve);
    - a coding block has at least MIN_CODING_TURNS turns, and the person's request as its context: a small
      model's objective leaves out parts of it ("check it works, then start it");
    - the task's filesystem write permissions go when no block has a tool that needs them, and it gets
      workspace.read, workspace.write and terminal.run on each folder for code. With none given, the coding block
      asks the person for its folder (CODING_ASK, and its objective says so: ASK_CODE_FOLDER), so it sets `ask`,
      and the task has the coding scopes its tools
      need on `"*"`: only the folder the person picks is granted. A 9B model planning a site among other work
      (decision 0027) left them out in three repairs of three."""
    out = json.loads(json.dumps(outline))
    blocks = [b for b in out.get("blocks") or [] if isinstance(b, dict) and b.get("name")]
    writes = set()
    if registry is not None:
        writes = {n for n in registry.names() if n.startswith("filesystem.") and registry.resolve(n).effect != "read"}
    for b in blocks:
        if _coding(b):
            b["tools"] = _coding_tools(b.get("tools") or [], writes)
    _join(blocks, _outputs(out), _coding, lambda tools: _coding_tools(tools, writes))
    asked = " ".join(str(request or "").split())[:REQUEST_CHARS]
    for b in blocks:
        if _coding(b):
            if b.get("turns") is not None:
                b["turns"] = max(MIN_CODING_TURNS, min(MAX_TURNS, int(b["turns"])))
            b["search"] = True
            if asked:  # a site's block, given "host it on Vercel" too, set up the deploy as well (decision 0027)
                b["_context"] = f"The person asked for this task, in their words: {asked}" + _theirs(b, blocks, 160)
    out["blocks"] = blocks
    needed = set()
    if registry is not None:
        names, patterns = set(), []
        for b in blocks:
            n, p = _tools(b)
            names |= set(n)
            patterns += p
        needed = _scopes(registry, sorted(names), patterns) or set()
    perms = [p for p in out.get("permissions") or [] if isinstance(p, dict)
             and not (str(p.get("scope", "")).startswith("filesystem.") and p.get("scope") != "filesystem.read"
                      and p.get("scope") not in needed)]
    for scope in ("workspace.read", "workspace.write", "terminal.run") if code_folders else ():
        have = next((p for p in perms if p.get("scope") == scope), None)
        if have is None:
            perms.append({"scope": scope, "resources": list(code_folders)})
        else:
            have["resources"] = list(dict.fromkeys(list(have.get("resources") or []) + list(code_folders)))
    if not code_folders and any(_coding(b) for b in blocks):
        for b in blocks:
            if _coding(b):
                b["ask"] = True
                _tell(b, ASK_CODE_FOLDER)
        for scope in (s for s in CODING_SCOPES if s in needed):
            if not any(p.get("scope") == scope for p in perms):
                perms.append({"scope": scope, "resources": ["*"]})
    out["permissions"] = perms
    return out


def _coding_tools(tools: list, writes: set[str]) -> list[str]:
    """A coding block's tools: those it named, but no file writes, `filesystem.*` or `code.python`, and for each
    of the code, process and git families its core tools in place of the pattern (code and process always)."""
    named, families = [], {"code", "process"}
    for t in map(str, tools):
        family = t.split(".", 1)[0]
        if t in writes or t in ("filesystem.*", "code.python"):
            continue
        if t.endswith(".*") and family in CODING_CORE:
            families.add(family)
        elif t.endswith(".*") or t not in ("search",):
            named.append(t)
        if family == "git":
            families.add("git")
    core = [t for family in CODING_CORE if family in families for t in CODING_CORE[family]]
    return list(dict.fromkeys(named + core))[:MAX_CODING_TOOLS]


def _browsing(block: dict) -> bool:
    return any(str(t).startswith("browser.") and str(t) != "browser.fetch" for t in block.get("tools") or [])


def sites_in(text: str) -> list[str]:
    """The hosts a request names (shop.example.com, localhost:8000), for a browser task that lists none."""
    out = []
    for m in HOST.finditer(text or ""):
        host = m.group(1).lower().rstrip(".")
        if host.split(":")[0].rsplit(".", 1)[-1] in ("txt", "pdf", "csv", "png", "jpg", "json", "md", "html", "py",
                                                     "js", "ts", "doc", "docx", "xlsx", "zip"):
            continue  # a file name, not a site
        out.append(host)
    return list(dict.fromkeys(out))


def _site(resource: Any) -> str | None:
    """A web.act resource as a site: a host with its port, or a URL pattern with a path; None when it is no site."""
    text = str(resource or "").strip()
    if not text or text == "*" or text.startswith("input."):
        return None
    if "://" in text:
        scheme, _, rest = text.partition("://")
        host, _, path = rest.partition("/")
        path = path.rstrip("*").rstrip("/")
        return f"{scheme.lower()}://{host.lower()}/{path}" if path else host.lower()
    host, _, path = text.partition("/")
    path = path.rstrip("*").rstrip("/")
    return f"{host.lower()}/{path}" if path else host.lower()


def for_browser(outline: dict, request: str = "") -> dict:
    """An outline with a block that uses a site in the browser, put the way the browser tools work (decision 0024):

    - such a block gets the browser's core tools (BROWSER_CORE) in place of `browser.*`, and search for the rest;
      it sets `ask` (the person signs in through human.handoff), has at least MIN_BROWSER_TURNS turns, and the
      person's request as its context;
    - the task's web.act sites are hosts or URL patterns; with none written, the hosts the request names. A bare
      domain (example.com) gets its www. host too, where most sites send their visitors. The plan card shows what
      this grants; with no site at all, the block can only ask the person for one (human.request_permission)."""
    out = json.loads(json.dumps(outline))
    asked = " ".join(str(request or "").split())[:REQUEST_CHARS]
    for b in out.get("blocks") or []:
        if not isinstance(b, dict) or not _browsing(b):
            continue
        tools = [str(t) for t in b.get("tools") or []]
        named = [t for t in tools if t != "browser.*" and not (t.startswith("browser.") and t in BROWSER_CORE)]
        b["tools"] = list(dict.fromkeys(named + list(BROWSER_CORE)))
        b["ask"] = True
        b["search"] = True
        if b.get("turns") is not None:
            b["turns"] = max(MIN_BROWSER_TURNS, min(MAX_TURNS, int(b["turns"])))
        if asked and not b.get("_context"):
            b["_context"] = f"The person asked for this task, in their words: {asked}"
    perms = [p for p in out.get("permissions") or [] if isinstance(p, dict)]
    have = next((p for p in perms if p.get("scope") == "web.act"), None)
    sites = [s for s in (_site(r) for r in (have or {}).get("resources") or []) if s]
    if not sites:
        sites = sites_in(request)
    full = []
    for site in sites:
        full.append(site)
        host = site.split("/", 1)[0]
        if "://" not in site and host.count(".") == 1 and not host.split(":")[0].replace(".", "").isdigit():
            full.append(f"www.{site}")
    full = list(dict.fromkeys(full))[:20]
    if have is not None:
        have["resources"] = full
    elif full:
        perms.append({"scope": "web.act", "resources": full})
    out["permissions"] = [p for p in perms if p.get("scope") != "web.act" or p.get("resources")]
    return out


def for_documents(outline: dict, request: str = "") -> dict:
    """An outline with a block that writes in AEL's documents. A small model's objective leaves out parts of the
    request (the chart), so such a block gets the request as its context, as coding and browser blocks do; and a
    small model splits one document over blocks (write the report, then add its chart), so a document block that
    only the next document block uses is joined to it, even when an output names it (that output then names the
    joined block). A document block that is not joined is told what the task's other document blocks do: given
    the whole request, each would otherwise write all of it. When the person will send the document to someone
    (SEND_WORDS), a block that can export it sets `ask`, to ask where to save the file, and the task has
    filesystem.write on "*": only the folder the person picks is granted (decision 0027). A block that a document
    block comes after, and that is neither, is told to keep every figure it read in its result."""
    out = json.loads(json.dumps(outline))
    blocks = [b for b in out.get("blocks") or [] if isinstance(b, dict) and b.get("name")]
    outputs = [o for o in out.get("outputs") or [] if isinstance(o, dict)]

    def renamed(a: dict, b: dict) -> None:  # an output that named the first block is the joined block's result
        for o in outputs:
            if re.search(rf"\b{re.escape(a['name'])}\b", str(o.get("value", ""))):
                o["value"] = b["name"]

    _join(blocks, "", _documents, lambda tools: list(dict.fromkeys(str(t) for t in tools)), renamed)
    out["blocks"] = blocks
    if any(w in " ".join(str(request or "").lower().split()) for w in SEND_WORDS):  # it goes to someone as a file
        exporting = [b for b in blocks if _documents(b) and
                     any(str(t) in ("document.export", "document.*") for t in b.get("tools") or [])]
        for b in exporting:
            b["ask"] = True  # asks where to save it: only the folder the person picks is granted
            _tell(b, SAVE_FILE)
        perms = [p for p in out.get("permissions") or [] if isinstance(p, dict)]
        if exporting and not any(p.get("scope") == "filesystem.write" for p in perms):
            out["permissions"] = perms + [{"scope": "filesystem.write", "resources": ["*"]}]
    asked = " ".join(str(request or "").split())[:REQUEST_CHARS]
    writers = [b for b in blocks if _documents(b)]
    named = {b["name"]: b for b in blocks}
    for b in writers:  # what it is written from keeps its figures
        for source in (named.get(a) for a in b.get("after") or []):
            if source and not _documents(source) and not _coding(source):
                _tell(source, KEEP_FIGURES)
    for b in writers:
        if not asked or b.get("_context"):
            continue
        b["_context"] = f"The person asked for this task, in their words: {asked}" + _theirs(b, writers)
    return out


def _theirs(block: dict, others: list[dict], chars: int = 300) -> str:
    """For a block given the whole request as its context: what the task's other blocks do, so that it does only
    its own part (given the whole request, a block did the others' too)."""
    parts = [f"{o['name']}: {' '.join(str(o.get('objective') or '').split())[:chars]}" for o in others if o is not block]
    if not parts:
        return ""
    return (" Other blocks of this task do their own part of it; do only yours, as your objective says, and leave "
            "theirs to them. " + " ".join(parts))


def _outputs(outline: dict) -> str:
    return " ".join(str(o.get("value", "")) for o in outline.get("outputs") or [] if isinstance(o, dict))


def _join(blocks: list[dict], outputs: str, kind, tools, joined_into=None) -> None:
    """Join, in place, a block of a kind (`kind(block)`) that only the next block of that kind uses into that
    block, its objective first; `tools` makes the joined block's tools from both lists, and `joined_into(a, b)`,
    if given, is told of each join. A block named in `outputs` stays, and so does one that two blocks use."""
    used = lambda name: [b for b in blocks if name in (b.get("after") or [])]  # noqa: E731
    joined = True
    while joined:
        joined = False
        for a in blocks:
            users = used(a["name"])
            if not kind(a) or len(users) != 1 or not kind(users[0]) or re.search(rf"\b{re.escape(a['name'])}\b", outputs):
                continue
            b = users[0]
            b["objective"] = f"{str(a.get('objective') or '').rstrip()} Then: {str(b.get('objective') or '')}"
            b["tools"] = tools((a.get("tools") or []) + (b.get("tools") or []))
            b["after"] = list(dict.fromkeys([x for x in a.get("after") or []] + [x for x in b.get("after") or [] if x != a["name"]]))
            for key in ("ask", "search"):
                if a.get(key):
                    b[key] = True
            if a.get("turns") or b.get("turns"):
                b["turns"] = min(MAX_TURNS, int(a.get("turns") or 10) + int(b.get("turns") or 10))
            if joined_into is not None:
                joined_into(a, b)
            blocks.remove(a)
            joined = True
            break


def for_hosting(outline: dict) -> dict:
    """An outline whose block deploys a folder (DEPLOY_HOSTS), with what that block needs and a small model leaves
    out: reading the folder (workspace.read, on "*" when the task has none: the folder given for code, or the one
    the person picks), for its web.fetch check of the site web.fetch on the host's addresses, how to call the
    deploy (the folder itself, for production), and the coding block it comes after giving the site's folder in
    its result, a SiteFolder record. A coding block that comes after the store's
    products (shopify.list_products) is told that each product has a Buy link to the store's cart, which the block
    that read them works out into a StoreProducts record: the site then needs no storefront key (decision 0027)."""
    from ..connectors.spec import FOLDER_SCOPES

    out = json.loads(json.dumps(outline))
    perms = [p for p in out.get("permissions") or [] if isinstance(p, dict)]

    def grant(scope: str, resource: str) -> None:
        have = next((p for p in perms if p.get("scope") == scope), None)
        if have is None:
            perms.append({"scope": scope, "resources": [resource]})
        elif resource != "*" and "*" not in (have.get("resources") or []):
            have["resources"] = list(dict.fromkeys(list(have.get("resources") or []) + [resource]))

    blocks = {b["name"]: b for b in out.get("blocks") or [] if isinstance(b, dict) and b.get("name")}
    for b in blocks.values():
        tools = [str(t) for t in b.get("tools") or []]
        for tool in (t for t in tools if t in DEPLOY_HOSTS):
            makers = [m for m in (blocks.get(a) for a in b.get("after") or []) if m and _coding(m)]
            for maker in makers:  # it gives where the site is
                _tell(maker, RETURN_FOLDER)
                maker["output"] = SITE
                if not any(isinstance(sc, dict) and sc.get("name") == SITE for sc in out.get("schemas") or []):
                    out["schemas"] = [*(out.get("schemas") or []), {"name": SITE, "fields": SITE_FIELDS}]
            source = f"{makers[0]['name']}.folder" if makers else "the folder the block before gives"
            _tell(b, DEPLOY_CALL.format(deploy=tool, source=source))
            if not any(p.get("scope") in FOLDER_SCOPES for p in perms):
                grant("workspace.read", "*")
            if "web.fetch" in tools or "web.*" in tools:
                grant("web.fetch", DEPLOY_HOSTS[tool])
    for b in blocks.values():  # a site for the store sells its products
        sources = [s for s in (blocks.get(a) for a in b.get("after") or [])
                   if s and STORE_TOOLS[0] in (s.get("tools") or []) and not _coding(s)]
        if _coding(b) and sources:
            _tell(b, BUY_LINKS)
            for source in sources:  # it works out each product's cart link
                _tell(source, STORE_RESULT)
                source["output"] = STORE
                have = {sc.get("name") for sc in out.get("schemas") or [] if isinstance(sc, dict)}
                out["schemas"] = [*(out.get("schemas") or []),
                                  *(json.loads(json.dumps(sc)) for sc in STORE_SCHEMAS if sc["name"] not in have)]
    out["permissions"] = perms
    return out


def _tell(block: dict, sentence: str) -> None:
    """Add a sentence to a block's objective, once (after a full stop, when the model wrote none)."""
    objective = str(block.get("objective", "")).rstrip()
    if sentence not in objective:
        block["objective"] = objective + ("." if objective and objective[-1] not in ".!?:;" else "") + sentence


def for_connectors(outline: dict, accounts: dict[str, list[str]] | None = None, request: str = "") -> dict:
    """An outline that uses connector tools (decision 0026), as a 9B model writes it, made what it meant:

    - a tool named by its scope (`connector.github.list_issues`, `connector.github.*`, `connector.github`) is the
      tool (`github.list_issues`) or the service's pattern (`github.*`);
    - a block starts with at most CONNECTOR_START of a service's tools, as a browser block starts with the browser's
      core: the ones the model named, then for `github.*` those its objective and the request speak of first
      (GitHub's 45 described take 48,000 characters, twice what a local model's role takes), and it searches for
      the others;
    - a `connector.SERVICE` grant names accounts. A resource that is one of the policy's accounts for the service
      (`accounts`, by service) stays; anything else (`octo/site`, what the tools act on) grants no account, so a
      grant left with none is `*`: whichever accounts the policy grants. Without `accounts`, a resource that is
      an account name in form stays;
    - a block that uses a service's tools, in a task that grants that service nothing, makes the task grant it `*`;
    - a block with no tools at all, whose name or objective names a connected service (`accounts`), gets that
      service's tools: a 9B model planned "Query QuickBooks for financial data" with none, and its agent gave up
      (decision 0027).

    None of this grants anything: the task's permissions are what it asks for, the person sees each service on
    the plan card as "Use your GitHub account" before it starts, and the policy decides which accounts it gets."""
    from ..connectors.accounts import ACCOUNT
    from ..connectors.spec import SCOPE_PREFIX, as_tool, services

    out = json.loads(json.dumps(outline))
    shipped = services()
    used: list[str] = []
    for b in out.get("blocks") or []:
        if isinstance(b, dict) and not b.get("tools") and accounts:  # a block with nothing to work with
            said = f" {b.get('name') or ''} {b.get('objective') or ''} ".lower().replace("_", " ")
            b["tools"] = [f"{svc}.*" for svc in accounts if svc in shipped and re.search(
                rf"\b({re.escape(svc)}|{re.escape(shipped[svc].title.lower())})\b", said)]
        if not isinstance(b, dict) or not isinstance(b.get("tools"), list):
            continue
        tools = list(dict.fromkeys(as_tool(t.strip()) or t.strip() if isinstance(t, str) else t for t in b["tools"]))
        for svc in dict.fromkeys(str(t).split(".")[0] for t in tools if "." in str(t)):
            if svc not in shipped:
                continue
            used.append(svc) if svc not in used else None
            mine = [t for t in tools if str(t).startswith(f"{svc}.")]
            named = [t for t in mine if t != f"{svc}.*"]
            start = named[:CONNECTOR_START]
            if f"{svc}.*" in mine:
                said = f"{b.get('objective') or ''} {request}"
                start += [n for n in ranked_operations(svc, said) if n not in start][:CONNECTOR_START - len(start)]
            if start != mine:  # the rest of the service's tools, by search
                b["search"] = True
            at = tools.index(mine[0])
            tools = [t for t in tools[:at] if t not in mine] + start + [t for t in tools[at:] if t not in mine]
        b["tools"] = tools
    perms = [p for p in out.get("permissions") or [] if isinstance(p, dict)]
    granted = set()
    for p in perms:
        scope = p.get("scope")
        if not (isinstance(scope, str) and scope.startswith(SCOPE_PREFIX) and scope[len(SCOPE_PREFIX):] in shipped):
            continue
        svc = scope[len(SCOPE_PREFIX):]
        granted.add(svc)
        names = [str(r).strip().strip('"\'') for r in p.get("resources") or [] if isinstance(r, str)]
        keep = [n for n in names if (n in accounts.get(svc, []) if accounts is not None else bool(ACCOUNT.fullmatch(n)))]
        p["resources"] = list(dict.fromkeys(keep)) if keep and "*" not in names else ["*"]
    for svc in used:
        if svc not in granted:
            perms.append({"scope": f"{SCOPE_PREFIX}{svc}", "resources": ["*"]})
    if perms or "permissions" in out:
        out["permissions"] = perms + [p for p in out.get("permissions") or [] if not isinstance(p, dict)]
    return out


def _documents(block: dict) -> bool:
    return any(str(t).startswith("document.") for t in block.get("tools") or [])


LONE_REFERENCE = re.compile(r"\$?\{?\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\}?")
REFERENCE_PREFIXES = ("blocks.", "steps.", "block.", "step.")


def plain_references(outline: dict) -> dict:
    """An output written as `$block.field`, `${block.field}` or `blocks.block.field` is `block.field`: a 9B model
    wrote each of these again in every repair, and the plan failed (P0004). Only a value that is one reference
    changes, and only to a reference that starts with one of the outline's blocks or `input`."""
    out = json.loads(json.dumps(outline))
    blocks = {str(b.get("name")) for b in out.get("blocks") or [] if isinstance(b, dict) and b.get("name")}
    known = blocks | {"input", "config"}
    for o in out.get("outputs") or []:
        if not (isinstance(o, dict) and isinstance(o.get("value"), str)):
            continue
        whole = LONE_REFERENCE.fullmatch(o["value"].strip())
        if not whole:
            continue
        ref = whole.group(1)
        if ref.split(".")[0] in known:
            o["value"] = ref
            continue
        for prefix in REFERENCE_PREFIXES:
            if ref.startswith(prefix) and ref[len(prefix):].split(".")[0] in blocks:
                o["value"] = ref[len(prefix):]
                break
    return out


def outline_problems(outline: dict) -> list[dict]:
    """What render() would hide: it quotes what is not an expression over the outline's names (never pasting the
    model's text into the source), so an output such as `$scan.result.count` would check as a string. Reported
    as errors, for the repair."""
    from .fallback import _roots_known
    from ..parser import parses_as_expression

    blocks = [b["name"] for b in outline.get("blocks") or [] if isinstance(b, dict) and b.get("name")]
    known = frozenset({"input", "config"} | set(blocks) | {sc.get("name", "") for sc in outline.get("schemas") or []})
    problems = []
    for o in outline.get("outputs") or []:
        value = o.get("value") if isinstance(o, dict) else None
        text = value.strip() if isinstance(value, str) else ""
        if isinstance(value, str) and not (text and parses_as_expression(text) and _roots_known(text, known)):
            example = blocks[-1] if blocks else "a block's name"
            problems.append({"code": "P0004", "severity": "error", "line": 1, "col": 1, "hint": None,
                             "message": f"output {o.get('name')!r}: {text[:200]!r} is not an expression over the "
                                        f"task's inputs and blocks ({', '.join(blocks)}): write a block's name, "
                                        f"such as {example}, or a field of its result, such as {example}.count"})
    return problems


def _default(value: Any, kind: Any, known: frozenset) -> str:
    """An input's default as an expression. A text or path made only of numbers and operators is text: written
    as it is, `start_date: String = 2026-12-01` is the number 2013, and does not check (E0214)."""
    from ..diagnostics import CompileError
    from ..lexer import T, tokenize

    text = value.strip() if isinstance(value, str) else ""
    if text and _type(str(kind)).rstrip("?") in ("String", "Path"):
        try:
            toks = [t for t in tokenize(text) if t.kind is not T.EOF]
        except CompileError:  # what does not tokenize is quoted by _expr anyway
            toks = []
        if toks and all(t.kind in (T.NUMBER, T.DURATION, T.OP, T.DOT) for t in toks):
            return json.dumps(text, ensure_ascii=False)
    return _expr(value, known)


def _resource(scope: str, value: Any, inputs: set[str], known: frozenset) -> str:
    """A permission's resource as an expression. For files, a resource that starts with an input's name is that
    input (`dir`, `input.dir`, `dir/**` -> `input.dir`; `dir/list.txt` -> `join_path(input.dir, "list.txt")`):
    models write the input's name as a path, and as a literal it would grant a folder that does not exist. A
    folder covers everything in it, so a trailing `/**` or `/*` is dropped. An input named in `${...}` without
    `input.` is read through it (`${notes}` -> `${input.notes}`): left as it was, the name is unknown (E0205), and
    in M21's held-out runs three repairs did not mend it."""
    if isinstance(value, str) and "${" in value:
        value = re.sub(r"\$\{(\s*)([A-Za-z_]\w*)(?!\w|\s*\()",
                       lambda m: "${" + m[1] + (f"input.{m[2]}" if m[2] in inputs and m[2] not in known else m[2]),
                       value)
    if not scope.startswith(("filesystem.", "workspace.", "terminal.", "git.")) or not isinstance(value, str) \
            or "${" in value:
        return _expr(value, known)
    text = value.strip()
    while text.endswith(("/**", "/*")) and text not in ("/**", "/*"):
        text = text.rsplit("/", 1)[0]
    head, _, rest = text.partition("/")
    name = head[len("input."):] if head.startswith("input.") else head
    if name in inputs:
        return f"join_path(input.{name}, {_q(rest)})" if rest else f"input.{name}"
    return _expr(text, known)


# M20 (decision 0029): the plan, made to fit the person's request (for_request)
# the request asks to be asked
ASKS_ME = re.compile(r"(?<![a-z])(ask (me|us)|check with me|confirm with me|let me (choose|pick|decide|say))(?![a-z])")
# a block's objective asks the person
ASKS_PERSON = re.compile(r"(?<![a-z])(ask (the |a )?(user|person|people|me|them|customer|owner)|ask (which|whether)|"
                         r"(user|person) (to )?"
                         r"(choose|select|pick|decide)|wait(s|ing)? for (the |their )?((user|person)'?s? )?"
                         r"(answer|reply|response|choice|selection))(?![a-z])")
# a block's objective writes a file: "write the totals to the specified CSV file", "save it as a file"
WRITES_FILE = re.compile(r"(?<![a-z])(write|save|store|export|put|output)(?![a-z])[^.;]{0,80}?(?<![a-z])(to|into|as|in) "
                         r"((the|a|an|its|their|this|that|specified|given|output|new|same) ){0,3}([a-z]+ )?"
                         r"(file|path|csv|folder|disk|location)(?![a-z])")
# a block's objective reads a file: "read the team CSV file", "go through the invoice files in the folder"
READS_FILE = re.compile(r"(?<![a-z])(read|reads|parse|parses|load|loads|open|opens|go through|goes through|look at|"
                        r"looks at|scan|scans|list|lists)(?![a-z])[^.;]{0,60}?(?<![a-z])(file|files|csv|json|txt|"
                        r"folder|directory|notes|spreadsheet)(?![a-z])")
# the request names a path as somewhere to write to: "... to /d/owed.csv", "save it as ...", "a page at ..."
TARGET = re.compile(r"(?:^|\s)(?:to|into|as|at)\s+(?:(?:the|a|an|my|new)\s+)?(?:(?:file|folder|page|csv)\s+)?$")
# the request asks for a number as the answer
NUMBER_ASKED = re.compile(r"(?<![a-z])((answer|reply|respond) with (just |only )?(the |a )?(number|count)|(answer|reply|respond) "
                          r"with how many|(tell me|say) how many)"
                          r"(?![a-z])|(?<![a-z])how many (?:[^.?!]|\.(?=\S))*\?\s*$")  # a dot in a file name
# of those, a count: a whole number; any other number asked for (a net income, a total) may have a fraction
COUNT_ASKED = re.compile(r"(?<![a-z])(how many|count|number of)(?![a-z])")
# a sum, not a count: an Int for it drops the pence (M21: 199.8 of expenses came out as 199)
SUMMED = re.compile(r"(?<![a-z])(sums?|summ(ed|ing)|add(s|ed|ing)? up|totals?|totall?(ed|ing)|subtotals?|averages?)"
                    r"(?![a-z])")
COUNTED = re.compile(r"(?<![a-z])(total )?(number|count) of(?![a-z])")
SUM_FIELD = re.compile(r"(?<![a-z])(sum|total|subtotal|average|mean|amount|price|cost|balance|revenue|spend|spent)"
                       r"(?![a-z])")
# words for taking files away: only then does a plan that deletes get the request's paths to delete in
DELETES = re.compile(r"(?<![a-z])(delete|remove|move|rename|clean up|tidy)(?![a-z])")
# input types a person can give on the plan card; an input of another type with no default is data a tool fetches
GIVEN_TYPES = ("String", "Int", "Float", "Bool", "Path", "Number", "Date", "DateTime")
# M21 (decision 0030)
# the request asks for one of AEL's documents: "make an AEL document titled ...", "a document in AEL"
DOCUMENT_ASKED = re.compile(r"(?<![a-z])(ael('s)? documents?|documents? in ael)(?![a-z])")
# the title the request gives it: "titled 'Standup summary'", "called "Planning meeting""
TITLED = re.compile(r"(?<![A-Za-z])(?:titled|called|named)\s+['\"\u2018\u201c]([^'\"\u2019\u201d\n]{1,80})['\"\u2019\u201d]")
DOCUMENT_BLOCK = (" The person asked for one of AEL's documents{title}: this block makes it with document.create and "
                  "writes in it, with document.insert, what the request asks the document to hold.")
# a block that only fetches from a service: the whole request led it to start on the blocks after it
FETCH_ONLY = (" Your part is only what your objective says: fetch it and give it in your result. The blocks after "
              "you do the rest of the request with it, so do not start on their part; finish once you have the data.")
# a result of these types has no fields: `b.output` of one does not check (E0207)
SCALARS = ("String", "Int", "Float", "Bool", "Path", "Duration")
# M22 (decision 0031)
# "list each problem that was reported in /d/support.md": a file after "in", in a sentence that lists or writes
IN_PATH = re.compile(r"(?:^|\s)in\s+(?:(?:the|a|an|my|new)\s+)?(?:(?:file|document|note|notes)\s+)?$")
LISTS = re.compile(r"(?<![a-z])(list|note|jot|record|collect|gather|write|put|set out)(?![a-z])")
WRITE_NOTE = "{path} does not exist yet: it is the file to write the result to, not a file to read."
# the plan card's question when the file is there, and what each answer tells the planner
READ_IT = "{path} is a file to read, not the file to write the result to."
WRITE_IT = "{path} is the file to write the result to, replacing what it holds, not a file to read."
ASK_WHICH = ("{name} is there already. Should the task read it, or write its result to it, replacing what it "
             "holds?")
# a block that works a figure out from others: a sum, a total, a share, a difference, a rate
# (not in a name: "all that sum_sales gets from it")
ARITHMETIC = re.compile(r"(?<![a-z_])(sums?|summ(ed|ing)|add(s|ed|ing)?( (them|these|it|all))? up|totals?|"
                        r"totall?(ed|ing)|subtotals?|averages?|work(s|ed|ing)? out|calculat[a-z]*|how much|"
                        r"percentages?|per ?cent|differences?|multipl[a-z]*)(?![a-z_])")
CALCULATE = "data.calculate"
# its figures are worked out by a tool: a 9B model added up wrong (M21: the sales task's total, three runs of six)
ADD_UP = (f" Work out each sum, total or other figure with {CALCULATE} (an expression of the figures as you read "
          "them), not in your head, and give the number it returns.")


# a page the request names, which a block that fetches needs a grant on
PAGE = re.compile(r"https?://[^\s\"'<>()\[\]]+")


def _page_in(resource: str, url: str) -> bool:
    """Whether a web grant's resource (a host, or a URL pattern) covers the page `url`."""
    from ..permissions import URLPattern

    try:
        return URLPattern.parse(resource).matches(url)
    except ValueError:
        return False


def _norm(path: str) -> str:
    return str(path).replace("\\", "/").rstrip("/")


def _covers(grant: str, path: str) -> bool:
    """A file grant that covers a path: the path itself, or a folder it is in."""
    g, p = _norm(grant), _norm(path)
    return bool(g) and (p == g or p.startswith(g + "/"))


def _fit_paths(resources: list, named: list[str], wanted: list[str], defaults: dict[str, str],
               inputs: set[str]) -> list:
    """A file grant the model wrote, made to fit the paths the request names. What it grants on one of them (the
    path, a folder of it, a file in a folder it names, or an input set to one) stays, and so does "*" and what
    cannot be read before the run (an input the person gives, an expression). A path of its own that is not
    absolute is the named path with its name ("index.html" for a request's /d/cafe/index.html), or goes: a run's
    working folder is not the request's. An absolute one that is none of the named goes. Each of `wanted` that is
    still not covered is then added: an empty list gets them all."""
    if any(isinstance(r, str) and r.strip() in ("*", "**") for r in resources):
        return list(resources)
    keep: list = []
    covering: list[str] = []
    for r in resources:
        if not isinstance(r, str):
            keep.append(r)
            continue
        text = r.strip()
        while text.endswith(("/**", "/*")) and text not in ("/**", "/*"):
            text = text.rsplit("/", 1)[0]
        head, _, rest = text.partition("/")
        name = head[len("input."):] if head.startswith("input.") else head
        if name in defaults:
            keep.append(r)
            covering.append(f"{defaults[name].rstrip('/')}/{rest}" if rest else defaults[name])
        elif name in inputs or "(" in text or "${" in text or not text:
            keep.append(r)
        elif re.match(r"^(/|~|[A-Za-z]:[\\/]|\\\\)", text):
            if any(_covers(text, n) or _covers(n, text) for n in named):
                keep.append(r)
                covering.append(text)
        else:
            same = [n for n in named if _norm(n).rsplit("/", 1)[-1] == _norm(text).rsplit("/", 1)[-1]]
            if len(same) == 1:
                keep.append(same[0])
                covering.append(same[0])
    for w in wanted:
        if not any(_covers(c, w) for c in covering) and w not in keep:
            keep.append(w)
    return keep


def _fetches(block: dict, registry: Registry | None) -> bool:
    """A block whose tools only read from connector services: it has no paths to write to, nor anything to ask."""
    names, patterns = _tools(block)
    if registry is None or patterns or not names or block.get("ask") or not set(n.split(".", 1)[0] for n in names) \
            <= _services([block]):
        return False
    specs = [registry.resolve(n) for n in names]
    return all(spec is not None and spec.effect == "read" for spec in specs)


def _services(blocks: list[dict]) -> set[str]:
    """The connector services whose tools the blocks name."""
    from ..connectors.spec import services

    used = {str(t).split(".", 1)[0] for b in blocks for t in b.get("tools") or [] if "." in str(t)}
    return used & set(services())


def _file_name(path: str) -> str:
    """A path's last part when it is a file's name (it has an extension: projects.json), else ''."""
    name = re.split(r"[\\/]", path.rstrip("/\\"))[-1]
    return name if re.fullmatch(r"[^.\s]+(\.[^.\s]+)+", name) and not name.startswith(".") else ""


def paths_in(text: str) -> tuple[list[str], list[str]]:
    """The absolute paths a request names, files and folders, in order, and those of them it names as somewhere to
    write to ("write the totals to /d/owed.csv", "save the clean list as ...", "a web page at ...")."""
    from ..runtime.checks import ANY_PATH

    named: list[str] = []
    targets: list[str] = []
    for m in ANY_PATH.finditer(text or ""):
        path = m.group(1).rstrip(".:!?'\"")
        stripped = path.rstrip("/\\")
        path = stripped if stripped and not re.fullmatch(r"[A-Za-z]:", stripped) else path
        if len(path) < 2 or path in named:
            continue
        named.append(path)
        if TARGET.search(text[max(0, m.start() - 40):m.start()].lower()):
            targets.append(path)
    return named, targets


def readings(text: str, exists: Callable[[str], bool] = os.path.exists) -> tuple[list[str], list[str]]:
    """The files a request names after "in" in a sentence that lists or writes something ("list each problem that
    was reported in /d/support.md"), where the path ends a sentence or a clause: those not there yet, which only a
    write can mean, and those that are, which it could mean either way (decision 0031). M21's plans read the file
    that was not there in three runs of six, and wrote nothing."""
    from ..runtime.checks import PATH

    writes: list[str] = []
    either: list[str] = []
    for m in PATH.finditer(text or ""):
        path = m.group(1)
        if path in writes or path in either or not IN_PATH.search(text[max(0, m.start() - 40):m.start()].lower()):
            continue
        if not re.match(r"(?:[.!?,;]+(?:\s|$)|\s*$|\s*\n)", text[m.end():]):
            continue
        start = max(text.rfind(". ", 0, m.start()), text.rfind("? ", 0, m.start()), text.rfind("\n", 0, m.start()))
        if not LISTS.search(text[start + 1:m.start()].lower()):
            continue
        (either if exists(path) else writes).append(path)
    return writes, either


def _result_block(outline: dict, blocks: list[dict]) -> dict | None:
    """The block whose result is the task's: the one its only output names, else the last."""
    outputs = [o for o in outline.get("outputs") or [] if isinstance(o, dict)]
    if not outputs:
        return blocks[-1] if blocks else None
    if len(outputs) == 1:
        return next((b for b in blocks if b["name"] == str(outputs[0].get("value", "")).strip()), None)
    return None


def _number_output(outline: dict, blocks: list[dict], words: re.Pattern) -> dict | None:
    """Of several outputs, the one block's whose name or objective speaks of the number asked for (count_issues
    beside write_todo_file), put first, as the task's result; None when not exactly one does."""
    outputs = [o for o in outline.get("outputs") or [] if isinstance(o, dict)]
    by_name = {b["name"]: b for b in blocks}
    hits = [(o, by_name[v]) for o in outputs if (v := str(o.get("value", "")).strip()) in by_name
            and words.search(f"{v.replace('_', ' ')} {by_name[v].get('objective') or ''}".lower())]
    if len(hits) != 1:
        return None
    first, block = hits[0]
    outline["outputs"] = [first] + [o for o in outline.get("outputs") or [] if o is not first]
    return block


def _floats(kind: str) -> str:
    """A type with each Int made a Float (a Float holds every Int as well)."""
    return re.sub(r"(?<![\w])Int(?![\w])", "Float", kind)


def for_request(outline: dict, registry: Registry | None, request: str = "", writes: list[str] | None = None) -> dict:
    """An outline made to fit the person's request (decisions 0029, 0030). A 9B model's plans failed before a block
    ran, or left a block without what its part needs (M19's held-out set: 7 of its 10 tasks failed so). This adds to
    what the model wrote, from the request and the tools it chose; it takes away only inputs no one could give and
    file grants on paths the request does not name, and changes only the type of a result the request asks to be a
    number and an output that reads a field the result does not have:

    - permissions: a scope that a block's named tools need and the task does not ask for, the task asks for on what
      the request names: filesystem.read on its paths, filesystem.write on those it says to write to (else on its
      paths), filesystem.delete on its paths only when it says to take files away, web.fetch on its sites. A scope
      with nothing named stays missing, for the repair. None of this grants anything: the person sees each on the
      plan card before the task starts, and the policy decides what it gets (as for_connectors);
    - an input with no default that a person could not give on the plan card (a Map, a List, a record, or one
      named after a tool, such as quickbooks_report_profit_and_loss) goes: it is data a block's tools fetch, and
      the run would stop for want of it;
    - a block whose objective says to read a file or a folder, with no tool that reads files, gets filesystem.read;
      a block with filesystem.read gets filesystem.list (a folder's files are found by listing it); a block whose
      objective says to write a file, or names a path the request writes to, and has no tool that writes files,
      gets filesystem.write (not one that writes AEL's documents, codes or browses); and when the request names a
      file to write and no block can write files, the last such block gets filesystem.write;
    - a block whose objective names a file the request names, by its name ("the list in projects.json"), counts as
      reading it, or writing it when the request writes to it;
    - a block whose objective asks the person sets `ask`; when the request says to ask and no block may, the first
      block may;
    - a block that other blocks come after is told that its result is all they get from it, so it gives the data
      itself (PASS_ON), not what it did (not a coding or browser block: what they give back is set by their own
      passes);
    - every block has the request as its context, and what the other blocks do (as coding, browser and document
      blocks have had): a small model's objective leaves out parts of the request, such as the path to write to;
    - when the request asks for a number as the answer ("answer with the number", "how many ...?"), the task's
      result is a number: an Int for a count, else a Float.

    M21 (decision 0030), from M20's held-out runs:

    - a file grant the model wrote is made to fit the request's paths (_fit_paths): `filesystem.write: []` failed
      every run of a task before a block ran, and `"index.html"` for the request's /d/cafe/index.html had the block
      write where the grant let it. An empty file grant no tool needs goes;
    - an input with no default named after a service whose tools a block has (linear_id) goes too;
    - when the request asks for one of AEL's documents and no block writes one, the block whose result is the
      task's (else the last) gets the document tools and is told to make it, with the title the request gives;
    - a block that only reads from connector services, and that other blocks come after, gets the request without
      the other blocks' parts, and is told to fetch and finish (FETCH_ONLY): given them, the example task's shop
      block tried to make the site, for 10 turns where it took 2;
    - an output that reads `result` from a block whose result has no such field names the block's result, and so
      does one that reads any field from a block whose result has none (`sort_and_format.output` of a String) or
      whose record lacks it;
    - of several outputs, the one whose block speaks of the number asked for comes first, as the task's result,
      and "answer with how many" and "say how many" ask for a number too: a count came second to a file's block;
    - an Int in a block that adds up, or in a record's field for an amount, is a Float: 199.8 came out as 199;
    - a block with a service's tools gets the service's list tool for what the request names ("my WooCommerce
      orders": woocommerce.list_orders), when none of its tools for the service is named for it: the plan had
      only get_sales_totals, which has no orders in it;
    - an objective that says to "ask which" or "ask whether" asks the person ("present the quotes to the user and
      ask which one they prefer").

    M22 (decision 0031), from M21's held-out runs:

    - a block that works a figure out (a sum, a total, a share: ARITHMETIC in its name or objective, else the block
      whose result is the task's when the request asks for one) gets data.calculate and is told to work each
      figure out with it (ADD_UP): three of the sales task's six runs added up wrong;
    - `writes`: files the request names after "in" that are to be written (readings), which are then written to as
      the ones after "to" are;
    - a web.fetch grant the model wrote gets each page the request names that it does not cover: a library's plan
      granted its hours page alone, and the block for its events page could not fetch it."""
    out = json.loads(json.dumps(outline))
    blocks = [b for b in out.get("blocks") or [] if isinstance(b, dict) and b.get("name")]
    lowered = " ".join(str(request or "").lower().split())
    named, targets = paths_in(request)
    targets += [p for p in writes or [] if p in named and p not in targets]  # "in" a file to write (M22)

    # inputs no one can give
    tool_names = {n.replace(".", "_") for n in registry.names()} if registry is not None else set()
    fetched = _services(blocks)  # linear_id, linear_title: what a Linear tool fetches, not what a person types
    inputs, dropped = [], set()
    for i in out.get("inputs") or []:
        if not isinstance(i, dict) or not i.get("name"):
            inputs.append(i)
            continue
        kind = str(i.get("type") or "Any").strip()
        given = kind.endswith("?") or i.get("default") not in (None, "")
        if not given and (kind.split("<")[0].strip() not in GIVEN_TYPES or str(i["name"]) in tool_names
                          or any(str(i["name"]).startswith(f"{svc}_") for svc in fetched)):
            dropped.add(str(i["name"]))
            continue
        inputs.append(i)
    if dropped:
        out["inputs"] = inputs

    # tools that fit each block's objective
    writers, readers = set(), set()
    if registry is not None:
        files = [n for n in registry.names() if n.startswith("filesystem.")]
        writers = {n for n in files if registry.resolve(n).effect != "read"}
        readers = {n for n in files if registry.resolve(n).effect == "read"}
    file_names = {_file_name(p): p in targets for p in named if _file_name(p)}  # projects.json: is it written to
    known = set(registry.names()) if registry is not None else set()
    words = list(dict.fromkeys(re.findall(r"[a-z]+", lowered)))
    for b in blocks:
        if _coding(b) or _browsing(b):
            continue
        tools = [str(t) for t in b.get("tools") or []]
        names, patterns = _tools(b)
        whole = "filesystem.*" in patterns
        objective = " ".join(str(b.get("objective") or "").split())
        mentioned = [written for name, written in file_names.items()
                     if re.search(rf"(?<![\w./\\-]){re.escape(name)}(?!\.?[\w/\\-])", objective)]
        reads = READS_FILE.search(objective.lower()) or (False in mentioned)
        if reads and not whole and not set(names) & readers and not _documents(b):
            tools.append("filesystem.read")
        if "filesystem.read" in tools and "filesystem.list" not in names and not whole:
            tools.append("filesystem.list")
        writes = WRITES_FILE.search(objective.lower()) or any(t in objective for t in targets) or (True in mentioned)
        if writes and not whole and not (set(names) & writers) and not _documents(b):
            tools.append("filesystem.write")
        for svc in sorted(_services([b])):  # "my WooCommerce orders": the service's list tool for them (M21)
            own = [n.split(".", 1)[1] for n in names if n.startswith(f"{svc}.")]
            tools += [f"{svc}.list_{w}" for w in words if f"{svc}.list_{w}" in known and f"{svc}.*" not in patterns
                      and not any(w in n for n in own)]
        b["tools"] = list(dict.fromkeys(tools))
        if ASKS_PERSON.search(objective.lower()):
            b["ask"] = True
    if blocks and ASKS_ME.search(lowered) and not any(b.get("ask") for b in blocks):
        blocks[0]["ask"] = True
    plain = [b for b in blocks if not (_coding(b) or _browsing(b) or _documents(b))]
    if targets and plain and not any("filesystem.*" in _tools(b)[1] or set(_tools(b)[0]) & writers for b in blocks):
        last = plain[-1]  # a file to write, and no block that can: the last block that is not of another kind
        last["tools"] = list(dict.fromkeys([str(t) for t in last.get("tools") or []] + ["filesystem.write"]))

    # one of AEL's documents asked for, and no block that writes one
    if DOCUMENT_ASKED.search(lowered) and plain and not any(_documents(b) for b in blocks):
        result = _result_block(out, blocks)
        writer = result if result in plain else plain[-1]
        writer["tools"] = list(dict.fromkeys([str(t) for t in writer.get("tools") or []] + ["document.*"]))
        title = TITLED.search(str(request or ""))
        _tell(writer, DOCUMENT_BLOCK.format(title=f', titled "{title.group(1).strip()}"' if title else ""))

    # permissions the blocks' named tools need, on what the request names
    perms = [p for p in out.get("permissions") or [] if isinstance(p, dict)]
    if dropped:  # a grant on an input that went grants nothing
        for p in perms:
            p["resources"] = [r for r in p.get("resources") or []
                              if not (isinstance(r, str) and r.strip().split("/")[0].removeprefix("input.") in dropped)]
    needed: set[str] = set()
    if registry is not None:
        for b in blocks:
            for name in _tools(b)[0]:
                spec = registry.resolve(name)
                needed |= {q.scope for q in spec.permissions if q.scope} if spec is not None else set()
    if named:  # a file grant the model wrote on none of the request's paths, or on nothing (M21)
        defaults = {str(i["name"]): str(i["default"]) for i in out.get("inputs") or []
                    if isinstance(i, dict) and i.get("name") and isinstance(i.get("default"), str)}
        given = {str(i["name"]) for i in out.get("inputs") or [] if isinstance(i, dict) and i.get("name")}
        reading = [p for p in named if p not in targets] or named
        fitted = []
        for p in perms:
            scope = p.get("scope")
            if scope in ("filesystem.read", "filesystem.write") and scope not in needed and not p.get("resources"):
                continue  # an empty grant that no tool needs
            if scope in ("filesystem.read", "filesystem.write") and scope in needed:
                wanted = reading if scope == "filesystem.read" else (targets or named)
                p["resources"] = _fit_paths(list(p.get("resources") or []), named, wanted, defaults, given)
            fitted.append(p)
        perms = fitted
    if "web.fetch" in needed:  # a site grant the model wrote that leaves out a page the request names (M22)
        pages = list(dict.fromkeys(u.rstrip(".,;:!?") for u in PAGE.findall(str(request or ""))))
        for p in perms:
            have = [r for r in p.get("resources") or [] if isinstance(r, str)]
            if p.get("scope") == "web.fetch" and "*" not in have:
                p["resources"] = list(p.get("resources") or []) + [u for u in pages if not any(
                    _page_in(r, u) for r in have)]
    declared = {p.get("scope") for p in perms}
    sites = sites_in(request)
    for scope in sorted(needed - declared):
        if scope == "filesystem.read" and named:
            resources = named
        elif scope == "filesystem.write" and named:
            resources = targets or named
        elif scope == "filesystem.delete" and named and DELETES.search(lowered):
            resources = named
        elif scope == "web.fetch" and sites:
            resources = sites
        else:
            continue
        perms.append({"scope": scope, "resources": list(resources)})
    if perms or "permissions" in out:
        out["permissions"] = perms + [p for p in out.get("permissions") or [] if not isinstance(p, dict)]

    # the request as each block's context; a block that only fetches from a service gets only its part (M21)
    asked = " ".join(str(request or "").split())[:REQUEST_CHARS]
    if asked:
        for b in blocks:
            if b.get("_context"):
                continue
            users = [u for u in blocks if b["name"] in (u.get("after") or [])]
            if users and _fetches(b, registry):
                b["_context"] = f"The person asked for this task, in their words: {asked}{FETCH_ONLY}"
            else:
                b["_context"] = f"The person asked for this task, in their words: {asked}" + _theirs(b, blocks, 160)

    # a block's result is what the blocks after it get
    for b in blocks:
        users = [u["name"] for u in blocks if b["name"] in (u.get("after") or [])]
        if users and not (_coding(b) or _browsing(b)) and KEEP_FIGURES not in str(b.get("objective") or ""):
            one = len(users) == 1
            _tell(b, PASS_ON.format(users=" and ".join(users), get="gets" if one else "get",
                                    they="it needs" if one else "they need"))

    # an output that reads `result` from a block whose result has no such field, or any field from a block whose
    # result has none (a String's `.output`) or whose record lacks it (M21)
    fields = {str(sc.get("name")): {str(f.get("name")) for f in sc.get("fields") or [] if isinstance(f, dict)}
              for sc in out.get("schemas") or [] if isinstance(sc, dict)}
    kinds = {b["name"]: _type(str(b.get("output") or "Any")).rstrip("?") for b in blocks}
    for o in out.get("outputs") or []:
        m = re.fullmatch(r"\s*([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*", str(o.get("value", ""))) \
            if isinstance(o, dict) else None
        if not m or m.group(1) not in kinds:
            continue
        kind, field = kinds[m.group(1)], m.group(2)
        if field not in fields.get(kind, set()) and (field == "result" or kind in SCALARS or kind in fields):
            o["value"] = m.group(1)

    # a sum typed as an Int: in a block that adds up, and a record's field for an amount (M21)
    for b in blocks:
        objective = COUNTED.sub(" ", str(b.get("objective") or "").lower())
        if SUMMED.search(f"{b['name'].replace('_', ' ')} {objective}") and "Int" in str(b.get("output") or ""):
            b["output"] = _floats(str(b["output"]))
    for sc in out.get("schemas") or []:
        for f in (sc.get("fields") or []) if isinstance(sc, dict) else []:
            if isinstance(f, dict) and SUM_FIELD.search(str(f.get("name") or "").lower().replace("_", " ")) \
                    and "Int" in str(f.get("type") or ""):
                f["type"] = _floats(str(f["type"]))

    # a figure worked out by a tool (M22): the blocks that speak of one, else the one whose result is the task's
    if registry is None or registry.resolve(CALCULATE) is not None:
        figuring = [b for b in blocks if not (_coding(b) or _browsing(b))]
        adding = [b for b in figuring if ARITHMETIC.search(
            COUNTED.sub(" ", f"{b['name'].replace('_', ' ')} {b.get('objective') or ''}".lower()))]
        if not adding and figuring and ARITHMETIC.search(COUNTED.sub(" ", lowered)):
            result = _result_block(out, blocks)
            adding = [result if result in figuring else figuring[-1]]
        for b in adding:
            if not any(str(t) in (CALCULATE, "data.*") for t in b.get("tools") or []):
                b["tools"] = list(dict.fromkeys([str(t) for t in b.get("tools") or []] + [CALCULATE]))
            _tell(b, ADD_UP)

    # a number asked for
    if NUMBER_ASKED.search(lowered):
        counted = bool(COUNT_ASKED.search(lowered))
        result = _result_block(out, blocks) or _number_output(out, blocks, COUNT_ASKED if counted else SUMMED)
        if result is not None and _type(str(result.get("output") or "String")) not in ("Int", "Float"):
            result["output"] = "Int" if counted else "Float"
    out["blocks"] = blocks + [b for b in out.get("blocks") or [] if not (isinstance(b, dict) and b.get("name"))]
    return out


__all__ = ["SCHEMA", "draft_blocks", "for_code", "for_connectors", "for_documents", "for_hosting", "for_request",
           "outline_problems", "paths_in", "plain_references", "readings", "render", "system_prompt"]
