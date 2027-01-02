"""What the planner model is shown: a compact language reference and the capability catalog.

The catalog is generated from the registry, so the model only ever sees the
capabilities that exist, with their exact argument names and types. The
reference is kept short because small local models have small contexts.
"""
from __future__ import annotations

import json
import re

from .. import types as ty
from ..builtins import BUILTINS
from ..capabilities import Registry

REFERENCE = '''\
AEL is a small language for workflows. A file holds `schema` and `workflow` declarations.

workflow NAME {
  description: "what it does"
  input { directory: Path  limit: Int = 10  note: String? }     // name: Type [= default]; T? is optional
  permissions { filesystem.read: [input.directory]  filesystem.write: ["out"] }
  ...statements...
  output { report = saved.path  count = len(files) }
}

Statements:
- step NAME { use CAPABILITY  arg: expr  arg2: expr }   calls one capability; NAME is bound to its result.
  Optional in a step: `retry: 3`, `timeout: 30s`, `on_failure: continue`, `after: [other_step]`,
  `verify { expect BOOL_EXPR, "message" }`.
- let NAME = expr                      a pure value.
- if COND { ... } else { ... }         a step inside a branch is `T?` (optional) after the branch.
- for each X in LIST limit N { ... }   a step inside the loop is `List<T>` after the loop; always give a limit.
  Add `parallel 4` after the limit to run iterations concurrently.
- parallel { step a {..} step b {..} } independent steps; they cannot refer to each other.
- verify NAME { expect BOOL_EXPR, "message" }

Expressions: literals ("text", 42, 2.5, true, null, 30s), names, `a.b`, `a[0]`, `f(x)`, `[a, b]`, `{ k: v }`,
operators `+ - * / % == != < > <= >= and or not in`, and string interpolation "file ${f.name}".
Field access on a list projects: if `docs` is List<Document>, `docs.content` is List<String>.
Use `default(x, fallback)` to turn `T?` into `T`.

Rules:
- Names are bound top to bottom and must be unique. `input`, `config`, `result` are reserved names.
- Inputs are read as `input.NAME`, never as a bare NAME. Outputs cannot be read.
- `permissions` grants scopes, not capabilities. A capability marked `needs SCOPE` below must be granted that
  scope on the resources it uses (input values or string literals; a directory grant covers everything below
  it). Capabilities without `needs` require no permission and must not be listed.
- A path is not a file's content: read it first (document.extract_text or filesystem.read), then use `.content`.
- A step's result is used directly: `exists_step` is a Bool, `files` is a List<File>. There are no
  comprehensions; `files.path` is already the list of paths.
- A capability whose output is the schema (data.extract) takes `schema: SchemaName`; declare the schema:
  schema Invoice { vendor: String "who issued it"  total: Float  currency: String = "USD" }
- Only the capabilities and builtins listed below exist. Use their exact argument names.

Example:
workflow summarize_folder {
  input { directory: Path  report: Path = "out/summary.md" }
  permissions { filesystem.read: [input.directory]  filesystem.write: [input.report] }
  step files { use filesystem.scan  path: input.directory  verify { expect len(files) > 0, "no files" } }
  for each file in files limit 50 {
    step text { use document.extract_text  path: file.path }
    step summary { use llm.generate  prompt: "Summarize in two sentences:\\n${text.content}"  max_tokens: 200 }
  }
  step saved { use filesystem.write  path: input.report  content: join(summary.text, "\\n\\n") }
  output { report = saved.path  count = len(files) }
}
'''

SYSTEM = '''\
You write AEL workflows. Reply with exactly one complete AEL file in a ```ael code block and nothing else.
Keep it minimal: only the inputs, permissions and steps the task needs. Prefer inputs over hard-coded paths.

''' + REFERENCE


def _param(p) -> str:
    text = f"{p.name}: {p.type_text}"
    if not p.required and p.default is not None:
        text += f" = {json.dumps(p.default)}"
    return text


def catalog(registry: Registry, include: list[str] | None = None) -> str:
    """One line per capability, then the record types they use."""
    lines, records = [], set()
    for name in registry.names():
        if include is not None and name not in include:
            continue
        spec = registry.resolve(name)
        params = ", ".join(_param(p) for p in spec.inputs.values())
        out = f"<the schema passed as {spec.output_from_arg}>" if spec.output_from_arg else spec.output_text
        notes = [spec.effect]
        for perm in spec.permissions:
            notes.append(f"needs {perm.scope}" + (f" on {perm.target}" if perm.target else ""))
        lines.append(f"- {name}({params}) -> {out}  [{'; '.join(notes)}] {spec.description}")
        if not spec.output_from_arg:
            records.update(_records(spec.output))
        for p in spec.inputs.values():
            records.update(_records(p.type))
    for rec in sorted(records):
        fields = ", ".join(f"{k}: {t}" for k, t in registry.records[rec].fields)
        lines.append(f"  record {rec} {{ {fields} }}")
    return "\n".join(lines)


def _records(t: ty.Type) -> set[str]:
    if isinstance(t, ty.Record):
        found = {t.name} if t.name else set()
        for _, ft in t.fields:
            found |= _records(ft)
        return found
    if isinstance(t, ty.ListT):
        return _records(t.elem)
    if isinstance(t, ty.MapT):
        return _records(t.value)
    if isinstance(t, ty.Opt):
        return _records(t.inner)
    return set()


def builtins_line() -> str:
    return "Builtins: " + "; ".join(b.signature for b in BUILTINS.values())


# The coding agent's tools (with their own approvals, decision D9) are not offered to the planner: a drafted
# workflow has no folder to code in, a task's loop agents find them by search (ael.runtime.loop), and the prompt
# stays small enough for an 8k context. code.python, the sandbox, is the planner's.
CODING_AGENT = ("workspace.", "terminal.", "git.", "preview.", "process.")


def coding_tool(name: str) -> bool:
    return name.startswith(CODING_AGENT) or (name.startswith("code.") and name != "code.python")


def planner_names(registry: Registry) -> list[str]:
    return [n for n in registry.names() if not coding_tool(n)]


# The planner shows the model the capabilities a task may need, so the prompt fits an 8k context however many
# capabilities there are: the core groups always, another group when the task says one of its words (a word
# that starts with one of these stems), or names one of its capabilities.
CORE_CATEGORIES = ("files", "documents", "data", "models")
CATEGORY_WORDS = {
    "memory": ("memor", "rememb", "recall", "index", "embed", "vector", "semantic", "similar", "knowledge",
               "notes", "search", "find", "look up", "rag", "collection"),
    # not "search": searching notes is memory; "search the web", "online" and "internet" still say web
    "web": ("web", "url", "http", "site", "page", "link", "online", "internet", "fetch", "download", "google"),
    "browser": ("browser", "javascript", "render", "screenshot", "page", "site", "website", "sign in", "log in",
                "login", "fill in", "fill out", "checkout", "portal", "my account"),
    "code": ("python", "code", "script", "comput", "calculat", "program"),
    "computer": ("computer", "desktop", "screen", "click", "app", "window"),
    "personal": (),  # by service: SERVICE_WORDS
    "http": ("http", "api", "webhook", "request", "endpoint", "rest"),
    "media": ("image", "photo", "picture", "audio", "video", "ocr", "scan"),
    "tables": ("table", "crm", "lead", "prospect", "row", "record", "database", "pipeline", "queue", "track",
               "calendar of", "content calendar", "contact list"),
    "social": ("linkedin", "social", "post to my", "publish a post"),
    # the human.* tools: when the task says it needs the person while it runs
    "person": ("ask me", "ask the", "ask for", "question", "confirm", "choos", "pick", "upload", "my file",
               "credential", "api key", "permission", "form", "check with"),
}

# Capabilities that are shown only when the task says one of these words (or names them), whatever their group:
# rarely needed ones of the core groups, and the parts of a service most tasks do not need.
# A document the person will send someone goes as a file too (decision 0027).
SEND_WORDS = ("auditor", "accountant", "send it to", "send to my", "i will send", "i'll send", "to send to")
CAPABILITY_WORDS = {
    "document.export": ("export", "docx", "word document", "pdf", "html", "ebook", "e-book", "checklist", "guide",
                        "lead magnet", "whitepaper", "brochure", *SEND_WORDS),
    "data.parse_csv": ("csv", "spreadsheet", "comma", "tsv"),
    "time.now": ("today", "yesterday", "tomorrow", "date", "time", "daily", "morning", "evening", "week", "briefing",
                 "digest", "deadline", "remind", "overdue", "days"),
    "mail.label": ("label", "tag", "triage", "sort", "organi", "categor", "flag"),
    "mail.move": ("move", "archive", "folder", "file ", "triage", "organi", "spam", "trash"),
    "notify.send": ("notif", "alert", "remind", "tell me", "ping", "let me know"),
    "feed.read": ("rss", "feed", "atom", "news", "blog", "podcast", "headline"),
    # the file tools beyond scan, read, write, copy and delete (M11)
    "filesystem.list": ("list the folder", "list folder", "contents of", "what is in", "what's in", "ls "),
    "filesystem.tree": ("tree", "structure", "layout", "outline of"),
    "filesystem.find": ("larger than", "bigger than", "smaller than", "modified", "changed since", "older than",
                        "newer than", "recent", "large files", "biggest", "largest"),
    "filesystem.search_text": ("grep", "contain", "mention", "occurrence", "regex", "regular expression", "todo"),
    "filesystem.read_lines": ("lines", "line number", "log file", "logs", "head of", "tail of"),
    "filesystem.append": ("append", "add to the end", "add a line", "journal", "log entry"),
    "filesystem.move": ("move", "rename", "organi", "relocat", "sort into"),
    "filesystem.mkdir": ("create a folder", "new folder", "make a folder", "mkdir", "subfolder"),
    "filesystem.delete_dir": ("delete the folder", "delete a folder", "remove the folder", "remove a folder",
                              "delete folder", "rmdir", "clean up"),
    "filesystem.zip": ("zip", "compress", "archive", "bundle"),
    "filesystem.unzip": ("unzip", "unpack", "decompress", "zip file", ".zip", "archive"),
    "filesystem.hash": ("hash", "checksum", "sha256", "sha-256", "sha1", "md5", "integrity"),
    "filesystem.diff": ("diff", "compare", "difference", "what changed", "changes between"),
    "filesystem.replace_text": ("replace", "substitut", "find and replace", "typo"),
    "filesystem.disk_usage": ("disk", "space", "how big", "storage", "how much room"),
    "filesystem.duplicates": ("duplicate", "dedup", "same content", "copies of"),
    # the clipboard (decision 0024): every read and write asks, so only when the task names it
    "computer.clipboard_read": ("clipboard", "paste", "i copied", "what i copy", "copied text"),
    "computer.clipboard_write": ("clipboard", "paste", "copy it to", "copy the text", "copy the result"),
}

# AEL's browser (decision 0024): its core tools when the task works on a site (signs in, fills in, clicks); the rest
# only when the task names them, as an agent finds them with search. A task that reads a page sees browser.fetch.
BROWSER_CORE = ("browser.open", "browser.snapshot", "browser.find", "browser.click", "browser.type", "browser.fill",
                "browser.select", "browser.press", "browser.wait", "browser.read")
BROWSER_WORDS = ("sign in", "signed in", "log in", "logged in", "login", "fill in", "fill out", "checkout", "my account",
                 "portal", "click", "form", "submit", "book a", "order", "browser window")
BROWSER_NAMED = ("browser.navigate", "browser.back", "browser.forward", "browser.reload", "browser.check",
                 "browser.hover", "browser.scroll", "browser.look", "browser.tabs", "browser.switch_tab",
                 "browser.close_tab", "browser.download", "browser.upload", "browser.close")
CAPABILITY_WORDS.update({name: BROWSER_WORDS for name in BROWSER_CORE})
CAPABILITY_WORDS.update({name: () for name in BROWSER_NAMED})
CAPABILITY_WORDS["browser.screenshot"] = ("screenshot",)

# AEL's documents (decision 0025): the tools to write one while the person watches when the task speaks of a
# document; the others only when it names what they do (an agent finds them with search).
DOCUMENT_CORE = ("document.create", "document.list", "document.read", "document.outline", "document.insert",
                 "document.update_block", "document.replace_section")
DOCUMENT_WORDS = ("document", "my doc", "the doc", "a doc", "docs", "write a report", "write up a", "draft a",
                  "memo", "proposal", "meeting notes", "spend report", "expense report", "sales report",
                  "financial report", "status report", "report for", "report that", "report to send")
CAPABILITY_WORDS.update({name: DOCUMENT_WORDS for name in DOCUMENT_CORE})
CAPABILITY_WORDS.update({
    "document.find": ("find in the doc", "search the doc", "where the doc", "in the document where"),
    "document.delete_blocks": ("remove the paragraph", "delete the paragraph", "cut the", "remove the section",
                               "delete the section"),
    "document.move_blocks": ("reorder", "rearrange", "move the section", "move the paragraph", "to the top of the"),
    "document.comment": ("comment", "review the doc", "review my doc", "feedback on"),
    "document.comments": ("comment", "feedback"),
    "document.rename": ("rename the doc", "retitle", "new title"),
    "document.delete": ("delete the doc", "remove the doc", "delete my doc"),
    "document.import": ("import", "into a document", "into a doc", "as a document"),
    "document.insert_chart": ("chart", "graph", "plot", "visuali"),
})

# Spreadsheets, table operations and the LLM tools of M16 (decision 0025): each only when the task speaks of what it
# does, so a plain task's prompt stays as small as before; an agent finds them with search.
SHEET_WORDS = ("spreadsheet", "excel", "xlsx", "workbook", "worksheet", "sheet", "csv", "tsv")
CAPABILITY_WORDS.update({
    "sheet.read": SHEET_WORDS,
    "sheet.write": SHEET_WORDS,
    "sheet.sheets": ("workbook", "worksheets", "sheets in", "tabs in", "which sheets", "what sheets"),
    "data.filter": ("filter", "rows where", "only the rows", "keep only", "greater than", "less than", "more than",
                    "at least", "above", "below"),
    "data.sort": ("sort", "order by", "ordered by", "rank", "highest", "lowest", "top ", "biggest", "largest"),
    "data.select": ("column",),
    "data.join": ("join", "merge", "match each", "look up", "lookup", "vlookup", "combine the"),
    "data.group": ("group", "per ", "total", "sum of", "average", "count of", "how many", "subtotal", "aggregat",
                   "breakdown"),
    "data.pivot": ("pivot", "crosstab", "cross-tab", "across the top"),
    "data.unpivot": ("unpivot", "melt", "columns into rows", "wide to long"),
    "data.describe": ("describe the data", "profile", "statistic", "data quality", "empty values", "missing values"),
    "data.dedupe": ("dedup", "duplicate", "repeated", "unique"),
    "data.compute": ("compute", "calculat", "formula", "new column", "add a column", "profit", "margin", "ratio",
                     "percent"),
    "data.calculate": ("total", "sums", "sum of", "the sum", "add up", "adds up", "added up", "calculat", "work out",
                       "how much", "percent", "difference", "multipl", "average"),
    "data.slice": ("first few", "the first", "the last", "top ", "sample", "a few rows"),
    "data.union": ("union", "stack", "append the", "combine the lists", "concatenat"),
    "data.flatten": ("flatten", "nested", "api response"),
    "data.get": ("nested", "field out", "value out of", "json path"),
    "data.convert": ("convert", "as numbers", "as dates", "date format", "to numbers", "day first"),
    "data.to_csv": ("csv", "comma separated", "comma-separated"),
    "data.chart": ("chart", "graph", "plot", "visuali"),
    "llm.summarize": ("summar", "condense", "gist", "tl;dr", "tldr", "key points", "recap", "digest"),
    "llm.rewrite": ("rewrite", "reword", "rephrase", "proofread", "polish", "simplif", "shorten", "tone", "formal",
                    "friendl", "plain english", "plain language", "spelling", "grammar"),
    "llm.translate": ("translat", "language", "spanish", "french", "german", "italian", "portuguese", "dutch",
                      "chinese", "japanese", "korean", "arabic", "polish"),
    "llm.compare": ("compare", "comparison", "differ", "versus", " vs ", "which is better", "side by side"),
    "llm.critique": ("critique", "review my", "review the draft", "review this", "feedback", "weak", "improve",
                     "grade", "assess", "evaluat"),
    "llm.answer": ("answer", "question", "cite", "citation", "according to", "from these", "based on"),
    "llm.outline": ("outline", "structure", "plan the", "sections", "table of contents", "skeleton"),
    "llm.tag": ("tag", "keyword", "topic", "label", "categor"),
})

# The personal capabilities, one service at a time: a task about mail sees mail.*, not the calendar's.
SERVICE_WORDS = {
    "mail.": ("mail", "email", "inbox", "imap", "draft", "reply", "unsubscrib", "newsletter"),
    "calendar.": ("calendar", "event", "meeting", "agenda", "appointment", "schedul"),
    "contacts.": ("contact", "address book", "phone number"),
    "notes.": ("obsidian", "vault", "note "),
}


# A connector's tools (decision 0026) only when the task names its service, and then the ones it speaks of first, at
# most this many: a service has 20 to 40 operations, and an agent finds the others with search.
CONNECTOR_TOOLS = 10


# The words that ask for a change of each kind: without one, a service's reads come before its changes, so a task
# that lists issues does not start with create_issue (an ordinary change runs without asking, decision 0026).
CHANGE_WORDS = {
    "create": ("create", "add", "new", "make", "open a ", "open an ", "file a ", "file an ", "post", "write", "draft",
               "upload", "invite"),
    "update": ("update", "change", "edit", "rename", "set", "close", "label", "assign", "move", "mark", "fix"),
    "delete": ("delete", "remove", "archive", "void", "cancel", "clean"),
    "send": ("send", "mail", "email", "message", "notify", "invite", "reply"),
    "run": ("run", "deploy", "trigger", "merge", "publish", "release", "launch", "host", "go live", "refund",
            "charge"),  # not "build": "build me a site" makes one
}


def ranked_operations(service: str, text: str) -> list[str]:
    """A service's operations as tool names, those `text` speaks of first (by their objects and title words); a
    change only as high as a read when `text` asks for that kind of change; deletes after; then manifest order."""
    from ..connectors.spec import services

    svc = services()[service]
    words = re.findall(r"[a-z]+", text.lower())
    stems = {w[:5] for w in words if len(w) > 3}
    spaced = f" {' '.join(words)} "  # a phrase ("open an ") is matched in the words; a word starts one of them
    asked = {verb for verb, said in CHANGE_WORDS.items()
             if any((" " in s and f" {s}" in spaced) or (" " not in s and any(w.startswith(s) for w in words))
                    for s in said)}

    def score(op) -> tuple:
        said = sum(1 for o in op.objects if o.split()[0][:5] in stems) * 3 + \
            sum(1 for w in re.findall(r"[a-z]+", op.title.lower()) if len(w) > 3 and w[:5] in stems)
        unasked = op.effect != "read" and op.verb in CHANGE_WORDS and op.verb not in asked
        return (-said + 4 * unasked + 2 * (op.effect == "irreversible"), op.effect != "read",
                svc.operations.index(op))

    return [f"{service}.{op.name}" for op in sorted(svc.operations, key=score)]


# A service the person connected is also shown when the task speaks of its domain rather than its name ("look at my
# financials" with QuickBooks connected): the stems of each domain's words (decision 0027).
DOMAIN_WORDS = {
    "accounting": ("financ", "books", "bookkeep", "accounting", "accountant", "expens", "spend", "spent", "invoice",
                   "bill", "profit", "p&l", "balance sheet", "ledger", "vendor", "supplier", "receipt", "tax", "vat",
                   "audit", "cash flow"),
    "commerce": ("store", "shop", "product", "order", "inventory", "storefront", "catalog", "sku"),
    "payments": ("payment", "charge", "refund", "payout", "subscription", "revenue", "sales"),
    "hosting": ("host", "deploy", "domain", "dns", "go live", "live site", "publish the site", "put it online"),
    "code": (" repo", "repos", "pull request", "commit", "branch"),  # " repo": the word, not the start of "report"
    "projects": ("ticket", "issue", "sprint", "backlog", "task board"),
    "knowledge": ("wiki", "knowledge base"),
    "chat": ("channel", "chat", "team message"),
    "crm": ("crm", "deal", "lead", "pipeline"),
    "marketing": ("newsletter", "campaign", "audience", "subscriber", "mailing list"),
    "storage": ("cloud drive", "shared folder", "cloud storage"),
    "analytics": ("traffic", "visitor", "pageview", "analytics"),
    "databases": ("database", "sql", "postgres"),
    "design": ("design file", "mockup"),
}


def spoken_domains(text: str) -> set[str]:
    words = re.findall(r"[a-z&]+", text.lower())
    spaced = f" {' '.join(words)} "
    return {domain for domain, said in DOMAIN_WORDS.items()
            if any((" " in s and f" {s.strip()} " in spaced) or (" " not in s and any(w.startswith(s) for w in words))
                   for s in said)}


def named_connector_tools(registry: Registry, text: str, connected: set[str] | frozenset = frozenset()) -> set[str]:
    """The connector tools to show for `text`: those of each service it names, and of each service in `connected`
    (the person's accounts) whose domain it speaks of; the ones it speaks of first, CONNECTOR_TOOLS of each."""
    from ..connectors.spec import named, services

    shipped = services()
    domains = spoken_domains(text) if connected else set()
    chosen = list(dict.fromkeys(named(text) + sorted(s for s in connected if s in shipped
                                                     and shipped[s].domain in domains)))
    out: set[str] = set()
    for name in chosen:
        out |= {n for n in ranked_operations(name, text)[:CONNECTOR_TOOLS] if registry.resolve(n)}
    return out


def wanted(registry: Registry, task: str | None, connected: set[str] | frozenset = frozenset()) -> list[str]:
    """The capabilities to show for `task`; all of them without a task. `connected`: the services the person has
    an account with (named_connector_tools)."""
    names = planner_names(registry)
    if task is None:
        return names
    text = task.lower()
    found = set(re.findall(r"[a-z][a-z0-9_.]*", text))
    starts = [w for w in re.findall(r"[a-z]+", text)]

    def says(stem: str) -> bool:
        return (" " in stem and stem in text) or any(w.startswith(stem) for w in starts)

    def says_service(name: str) -> bool:
        prefix = next((p for p in SERVICE_WORDS if name.startswith(p)), None)
        return prefix is not None and any((" " in w and w in text + " ") or says(w) for w in SERVICE_WORDS[prefix])

    out = []
    connectors = named_connector_tools(registry, text, connected)
    for name in names:
        if (registry.resolve(name).ui or {}).get("category") == "connectors":
            if name in connectors or name in found:
                out.append(name)
            continue
        if name in CAPABILITY_WORDS:
            if name in found or any(says(stem) or (" " in stem and stem in text) for stem in CAPABILITY_WORDS[name]):
                out.append(name)
            continue
        category = (registry.resolve(name).ui or {}).get("category")
        if category in CORE_CATEGORIES or name in found or category not in CATEGORY_WORDS \
                or any(says(stem) for stem in CATEGORY_WORDS[category]) or says_service(name):
            out.append(name)
    return out


def system_prompt(registry: Registry, task: str | None = None, connected: set[str] | frozenset = frozenset()) -> str:
    names = wanted(registry, task, connected)
    # the scopes of the capabilities shown: the prompt stays small however many capabilities there are
    shown = {p.scope for n in names for p in registry.resolve(n).permissions}
    scopes = ", ".join(sorted(s for s in shown if not s.startswith(CODING_AGENT)))
    connector = sorted(s for s in shown if s.startswith("connector."))
    note = (f"\nA connector scope ({connector[0]}) is granted on the person's account names, or [\"*\"] for whichever "
            "account they connected; what its capabilities act on (a repository, a store) goes in their arguments, "
            "never in `permissions`.\n") if connector else ""
    return (f"{SYSTEM}\nPermission scopes (the only valid keys in `permissions`): {scopes}\n{note}\n"
            f"Capabilities:\n{catalog(registry, names)}\n\n{builtins_line()}\n")


def task_prompt(task: str, policy_hint: str | None = None) -> str:
    text = f"Task: {task.strip()}"
    if policy_hint:
        text += f"\n\nThe operator's policy grants: {policy_hint}. Stay within it."
    return text


def repair_prompt(errors: list[dict], source: str = "") -> str:
    """The errors, each with the line it is on (models are bad at counting lines)."""
    src_lines = source.splitlines()
    lines = ["That file does not compile. Errors:"]
    for e in errors[:12]:
        hint = f"\n  hint: {e['hint']}" if e.get("hint") else ""
        at = ""
        if 1 <= (e.get("line") or 0) <= len(src_lines):
            at = f"\n  at: {src_lines[e['line'] - 1].strip()}"
        lines.append(f"- line {e['line']}: {e['code']} {e['message']}{at}{hint}")
    if len(errors) > 12:
        lines.append(f"- ... and {len(errors) - 12} more")
    lines.append("Reply with the whole corrected file in a ```ael code block.")
    return "\n".join(lines)


FENCE = re.compile(r"```[ \t]*(?:ael)?[ \t]*\n(.*?)```", re.S)


def extract_source(reply: str) -> str:
    """The AEL file in a reply: the first fenced block, else the reply itself, minus a trailing fence."""
    match = FENCE.search(reply)
    if match:
        return match.group(1).strip() + "\n"
    text = reply.strip()
    if text.startswith("```"):
        text = text.split("\n", 1)[1] if "\n" in text else ""
        text = text.rsplit("```", 1)[0]
    return text.strip() + "\n"
