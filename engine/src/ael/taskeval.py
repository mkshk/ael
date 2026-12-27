"""The task eval set (`ael eval --set tasks`): do loop agents finish real tasks?

Each task (task_eval.json) is run for real, by a loop agent on the configured model, in a folder of its own
made from the task's fixture files. It passes when its checks pass, not when it looks done:

- the result: `equals` (a number within 1e-6, a string or a Bool), `contains` (every text, case ignored),
  `one_of`, `set` (a list, order and case ignored), `fields` (keys of a map, each like `equals`);
- files the task should have written: `{"path", "contains": [...]}` or `{"path", "exists": false}`;
- `asked`: the person tools it should have called (`human.ask|human.choose` for either).

A task is one of:
- an agent (`objective`, `tools`, `search`, `ask`, `output`, `turns`), rendered to a one-block workflow;
- an `outline` of blocks (ael.planner.blocks), rendered as the planner renders one, with replanning;
- `draft`: the planner writes the blocks for `objective` first (ael.planner.blocks.draft_blocks), then they run.

`{dir}` in an objective, an outline, an answer or a check is the task's folder. The person is scripted:
`answers` maps a human.* tool to its answer (`{"decline": true}` declines), and `messages` are written to the
task before it starts. Tools are searched by keyword only (no embedding model), so the eval needs only the
chat model. Nothing outside the task's folder is touched: its permissions name only that folder.
"""
from __future__ import annotations

import dataclasses
import json
import math
import re
import shutil
import tempfile
import time
from dataclasses import dataclass, field
from importlib import resources
from pathlib import Path
from typing import Any, Callable

from .capabilities import Registry
from .checker import check_source
from .ir import lower
from .permissions import PermissionSet
from .policy import Policy
from .runtime import Bindings, RunOptions, Runtime
from .runtime.loop import ToolFinder
from .store import SQLiteStore

DEFAULT_TURNS = 12


def load_tasks(path: str | None = None) -> list[dict]:
    text = Path(path).read_text(encoding="utf-8") if path else \
        resources.files("ael").joinpath("task_eval.json").read_text(encoding="utf-8")
    tasks = json.loads(text)["tasks"]
    ids = set()
    for t in tasks:
        if not t.get("id") or t["id"] in ids or not (t.get("objective") or t.get("outline")):
            raise ValueError(f"a task needs a unique id and an objective or an outline: {t.get('id')!r}")
        ids.add(t["id"])
    return tasks


def _fill(value: Any, folder: str) -> Any:
    if isinstance(value, str):
        return value.replace("{dir}", folder)
    if isinstance(value, list):
        return [_fill(v, folder) for v in value]
    if isinstance(value, dict):
        return {k: _fill(v, folder) for k, v in value.items()}
    return value


def _q(text: str) -> str:
    return json.dumps(text, ensure_ascii=False).replace("$", "\\$")


def agent_source(task: dict) -> str:
    """A one-block workflow for an agent task: the folder is its input and all its permissions."""
    tools = list(task.get("tools") or []) + (["search"] if task.get("search") else [])
    lines = ["agent task {", "  model: agent", f"  objective: {_q(task['objective'])}", "  plan: true"]
    if tools:
        lines.append(f"  tools: [{', '.join(tools)}]")
    if task.get("ask"):
        lines.append("  ask: true")
    if any(t.endswith(".*") for t in tools):
        scopes = task.get("scopes") or ["filesystem.read"]
        lines.append("  permissions { " + "  ".join(f'{s}: ["*"]' for s in scopes) + " }")
    lines += ["  input { dir: Path }", f"  output: {task.get('output') or 'String'}",
              f"  budget {{ turns: {int(task.get('turns') or DEFAULT_TURNS)} }}", "}", "",
              "workflow task {", "  input { dir: Path }"]
    grants = [f"filesystem.read: [{_grant(task, 'read')}]"]
    if task.get("write"):
        grants.append("filesystem.write: [input.dir]")
    lines += [f"  permissions {{ {'  '.join(grants)} }}", "  step answer { use agent.task dir: input.dir }",
              "  output { result = answer }", "}"]
    return "\n".join(lines) + "\n"


def _grant(task: dict, kind: str) -> str:
    """The folder, or the part of it the task may read without asking (`readable`: a sub-folder)."""
    sub = task.get("readable")
    return f'join_path(input.dir, "{sub}")' if sub else "input.dir"


@dataclass
class TaskResult:
    id: str
    category: str
    passed: bool = False
    status: str = ""
    result: Any = None
    failed_checks: list[str] = field(default_factory=list)
    error: str = ""
    turns: int = 0
    tool_calls: int = 0
    searches: int = 0
    asked: list[str] = field(default_factory=list)
    replans: int = 0
    seconds: float = 0.0
    source: str = ""

    def to_dict(self) -> dict:
        return dict(self.__dict__)


def _number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        match = re.search(r"-?\d+(?:\.\d+)?", value.replace(",", ""))
        return float(match.group()) if match else None
    return None


def _same(got: Any, want: Any) -> bool:
    if isinstance(want, bool):
        return got is want or (isinstance(got, str) and got.strip().lower() == str(want).lower())
    if isinstance(want, (int, float)):
        n = _number(got)
        return n is not None and math.isclose(n, float(want), rel_tol=1e-6, abs_tol=1e-6)
    if isinstance(want, str):
        return isinstance(got, str) and got.strip().strip(".").strip().lower() == want.lower()
    return got == want


def check(task: dict, result: Any, folder: Path, asked: list[str]) -> list[str]:
    """The checks that failed, as short sentences."""
    failed = []
    spec = task.get("check") or {}
    if "equals" in spec and not _same(result, spec["equals"]):
        failed.append(f"result is {json.dumps(result)[:200]}, not {json.dumps(spec['equals'])}")
    if "contains" in spec:
        text = (result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)).lower()
        missing = [c for c in spec["contains"] if c.lower() not in text]
        if missing:
            failed.append(f"result {json.dumps(result)[:200]} lacks {', '.join(missing)}")
    if "one_of" in spec and not any(_same(result, w) for w in spec["one_of"]):
        failed.append(f"result is {json.dumps(result)[:200]}, not one of {spec['one_of']}")
    if "set" in spec:
        got = sorted(str(v).strip().lower() for v in result) if isinstance(result, list) else None
        if got != sorted(str(v).lower() for v in spec["set"]):
            failed.append(f"result is {json.dumps(result)[:200]}, not the set {spec['set']}")
    for key, want in (spec.get("fields") or {}).items():
        got = result.get(key) if isinstance(result, dict) else None
        if not _same(got, want):
            failed.append(f"result.{key} is {json.dumps(got)[:100]}, not {json.dumps(want)}")
    for f in task.get("files") or []:
        path = folder / f["path"]
        if f.get("exists") is False:
            if path.exists():
                failed.append(f"{f['path']} should not exist")
            continue
        if not path.is_file():
            failed.append(f"{f['path']} was not written")
            continue
        text = path.read_text(encoding="utf-8", errors="replace").lower()
        missing = [c for c in f.get("contains") or [] if c.lower() not in text]
        if missing:
            failed.append(f"{f['path']} lacks {', '.join(missing)}")
    for want in task.get("asked") or []:
        if not any(a in want.split("|") for a in asked):
            failed.append(f"the person was not asked with {want}")
    return failed


def _asker(task: dict, folder: str) -> Callable[[dict], dict]:
    answers = _fill(task.get("answers") or {}, folder)

    def ask(request: dict) -> dict:
        reply = answers.get(request["capability"])
        if reply is None:
            return {"decline": True, "note": "the eval has no answer for this question"}
        return reply if isinstance(reply, dict) and ("decline" in reply or "answer" in reply) else {"answer": reply}

    return ask


def run_task(task: dict, registry: Registry, policy: Policy, root: Path, *, finder: ToolFinder,
             on_event: Callable[[dict], None] | None = None) -> TaskResult:
    from .planner.blocks import draft_blocks, render

    started = time.monotonic()
    r = TaskResult(task["id"], task.get("category", ""))
    folder = root / task["id"]
    folder.mkdir(parents=True)
    for rel, content in (task.get("fixture") or {}).items():
        path = folder / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if rel.endswith("/"):
            path.mkdir(exist_ok=True)
        else:
            path.write_text(content, encoding="utf-8")
    d = str(folder)
    try:
        if task.get("draft"):
            drafted = draft_blocks(_fill(task["objective"], d), registry, policy.models,
                                   role="orchestrator" if "orchestrator" in policy.models.roles else "default")
            if not drafted.ok:
                r.error, r.source = "the planner's blocks did not compile", drafted.source or ""
                return r
            source = drafted.source
        elif task.get("outline"):
            source = render(_fill(json.loads(json.dumps(task["outline"])), d), registry)
        else:
            source = agent_source({**task, "objective": task["objective"]})
        r.source = source
        checked = check_source(source, registry)
        if not checked.ok:
            r.error = "; ".join(f"{e.code} {e.message}" for e in checked.diagnostics.errors)[:500]
            return r
        doc = lower(checked, source)
        name = next(iter(doc["workflows"]))
        wf = doc["workflows"][name]
        inputs = {k: d for k, spec in (wf.get("inputs") or {}).items()
                  if spec.get("type") == "Path" or k in ("dir", "folder", "directory")}
        grants = {"filesystem.read": [d]}
        if task.get("write") or task.get("outline") or task.get("draft"):
            grants["filesystem.write"] = [d]
        run_policy = dataclasses.replace(policy, permissions=PermissionSet.from_values(grants, d))
        bindings = Bindings()
        bindings.bind_contracts(doc["capabilities"])
        store = SQLiteStore(str(root / f"{task['id']}.sqlite3"))
        try:
            ids: dict[str, str] = {}

            def events(ev: dict) -> None:
                if ev["event"] == "run_started":
                    ids["run"] = ev["run_id"]
                    for text in task.get("messages") or []:
                        store.add_message(ev["run_id"], _fill(text, d), "eval")
                if on_event is not None:
                    on_event(ev)

            opts = RunOptions(policy=run_policy, workdir=d, store=store, asker=_asker(task, d), tools=finder,
                              approver=lambda request: True, on_event=events)
            run = Runtime(doc, bindings, opts).run_sync(name, inputs)
        finally:
            store.close()
        r.status = run.status
        outputs = run.outputs or {}
        r.result = outputs.get("result", outputs.get(next(iter(outputs), ""), None)) if outputs else None
        if not run.ok:
            err = run.error or {}
            r.error = f"{err.get('type')}: {str(err.get('message'))[:400]}"
        r.turns = sum(1 for e in run.events if e["event"] == "agent_turn")
        r.tool_calls = sum(len(e.get("calls") or []) for e in run.events if e["event"] == "agent_turn")
        r.searches = sum(1 for p in run.nodes if "/search" in p)
        r.asked = [e["capability"] for e in run.events if e["event"] == "question_asked"]
        r.replans = sum(1 for p in run.nodes if "replan#" in p)
        r.failed_checks = check(_fill(task, d), r.result, folder, r.asked) if run.ok else ["the run did not succeed"]
        r.passed = run.ok and not r.failed_checks
        return r
    except Exception as exc:  # noqa: BLE001 - one task's crash is its failure, not the eval's
        r.error = f"{type(exc).__name__}: {str(exc)[:400]}"
        return r
    finally:
        r.seconds = round(time.monotonic() - started, 1)


def run_eval(tasks: list[dict], registry: Registry, policy: Policy, *, keep: str | None = None,
             on_result: Callable[[TaskResult], None] | None = None) -> dict:
    """Run every task; `keep` keeps the task folders and run stores there (otherwise a temporary folder)."""
    root = Path(keep) if keep else Path(tempfile.mkdtemp(prefix="ael-task-eval-"))
    root.mkdir(parents=True, exist_ok=True)
    finder = ToolFinder.local(registry, None)  # keyword search: no embedding model beside the chat model
    started = time.monotonic()
    results = []
    try:
        for task in tasks:
            r = run_task(task, registry, policy, root, finder=finder)
            results.append(r)
            if on_result is not None:
                on_result(r)
    finally:
        if not keep:
            shutil.rmtree(root, ignore_errors=True)
    categories: dict[str, list[int]] = {}
    for r in results:
        c = categories.setdefault(r.category, [0, 0])
        c[0] += r.passed
        c[1] += 1
    n = len(results) or 1
    role = policy.models.role("agent")
    return {
        "model": role.model,
        "num_ctx": (role.options or {}).get("num_ctx"),
        "tasks": len(results),
        "passed": sum(r.passed for r in results),
        "by_category": {k: f"{v[0]}/{v[1]}" for k, v in sorted(categories.items())},
        "mean_turns": round(sum(r.turns for r in results) / n, 1),
        "mean_seconds": round(sum(r.seconds for r in results) / n, 1),
        "seconds": round(time.monotonic() - started, 1),
        "results": [r.to_dict() for r in results],
    }


__all__ = ["TaskResult", "agent_source", "check", "load_tasks", "run_eval", "run_task"]
