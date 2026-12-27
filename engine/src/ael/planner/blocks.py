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
import re
import time
from typing import Any, Callable

from ..capabilities import Registry
from ..models import ModelConfig, client
from .fallback import NAME, _expr, _q, _type
from .planner import Attempt, DraftResult, check
from .prompt import CODING_AGENT, repair_prompt, task_prompt, wanted

MAX_BLOCKS = 8
MAX_TURNS = 100
# a loop agent's last turn only finishes: fewer than this leaves a block no turn to call a tool and look at
# what it gave (in the first eval run the planner gave a block 1 turn, and it could only guess)
MIN_TURNS = 3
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


def system_prompt(registry: Registry, task: str | None = None) -> str:
    names = [n for n in wanted(registry, task) if not n.startswith("human.")]
    lines = []
    for name in names:
        spec = registry.resolve(name)
        lines.append(f"- {name} [{spec.effect}] {spec.description.split('. ')[0][:140]}")
    shown = {p.scope for n in names for p in registry.resolve(n).permissions}
    scopes = ", ".join(sorted(s for s in shown if not s.startswith(CODING_AGENT)))
    return (f"{SYSTEM}\nPermission scopes: {scopes}\n\nTools:\n" + "\n".join(lines) + "\n")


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
    out: set[str] = set()
    for name in names:
        spec = registry.resolve(name)
        if spec is not None:
            out |= {p.scope for p in spec.permissions}
    for pat in patterns:
        prefix = pat[:-1]
        for name in registry.names():
            if name.startswith(prefix):
                out |= {p.scope for p in registry.resolve(name).permissions}
    return out


def render(outline: dict, registry: Registry | None = None) -> str:
    """AEL source for a block outline. Never fails: what the model got wrong is left for the checker to report."""
    blocks = [b for b in outline.get("blocks") or [] if isinstance(b, dict) and b.get("name")][:MAX_BLOCKS]
    inputs = outline.get("inputs") or []
    perms = outline.get("permissions") or []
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
            default = f" = {_expr(i['default'], known)}" if i.get("default") not in (None, "") else ""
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
                 on_attempt: Callable[[Attempt], None] | None = None) -> DraftResult:
    """A block outline for `task`, rendered and checked, with up to `max_repairs` repairs."""
    if not task.strip():
        raise ValueError("the task is empty")
    spec = models.role(role)
    system = system_prompt(registry, task)
    user = task_prompt(task, policy_hint)
    result = DraftResult(task, False, None, model=spec.model)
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


def _resource(scope: str, value: Any, inputs: set[str], known: frozenset) -> str:
    """A permission's resource as an expression. For files, a resource that starts with an input's name is that
    input (`dir`, `input.dir`, `dir/**` -> `input.dir`; `dir/list.txt` -> `join_path(input.dir, "list.txt")`):
    models write the input's name as a path, and as a literal it would grant a folder that does not exist. A
    folder covers everything in it, so a trailing `/**` or `/*` is dropped."""
    if not scope.startswith("filesystem.") or not isinstance(value, str) or "${" in value:
        return _expr(value, known)
    text = value.strip()
    while text.endswith(("/**", "/*")) and text not in ("/**", "/*"):
        text = text.rsplit("/", 1)[0]
    head, _, rest = text.partition("/")
    name = head[len("input."):] if head.startswith("input.") else head
    if name in inputs:
        return f"join_path(input.{name}, {_q(rest)})" if rest else f"input.{name}"
    return _expr(text, known)


__all__ = ["SCHEMA", "draft_blocks", "outline_problems", "render", "system_prompt"]
