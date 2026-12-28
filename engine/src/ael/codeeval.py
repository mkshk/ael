"""The coding eval (`ael eval --set coding`): can a loop agent fix and finish small projects with the code tools?

Each task (coding_eval.json) is a small Python project whose tests fail: a bug to find, or a function to add or
rename. A loop agent on the configured model works on a copy of it with the code tools (the index, reading,
`code.edit` and the rest, `code.test`). The task passes when the project's tests, put back exactly as they were
(so changing them does not help), pass.

**No generated code runs on this computer.** Every command, the agent's and the check's, runs in a fresh
container of `image` (default python:3.12-slim, which must be present: AEL never pulls images) with no network
and only the task's folder mounted, through the policy's `[[terminal.containers]]`. Without the container
runtime or the image the eval stops before running anything. The person is the eval: it approves each diff and
command, as the coding agent's D9 approvals ask.
"""
from __future__ import annotations

import dataclasses
import json
import shutil
import subprocess
import tempfile
import time
from importlib import resources
from pathlib import Path
from typing import Any, Callable

from .capabilities import Registry
from .checker import check_source
from .ir import lower
from .permissions import PermissionSet
from .policy import WORKSPACE_SCOPES, Policy
from .runtime import Bindings, RunOptions, Runtime
from .runtime.loop import ToolFinder
from .store import SQLiteStore
from .taskeval import TaskResult, _q
from .terminal import Container, TerminalConfig

DEFAULT_IMAGE = "python:3.12-slim"
TEST_COMMAND = "python -m unittest"
TOOLS = ["code.tree", "code.repo_map", "code.read", "code.search", "code.symbols", "code.outline",
         "code.references", "code.edit", "code.create", "code.rename_symbol", "code.diagnostics", "code.test"]
DEFAULT_TURNS = 16


class EvalUnavailable(Exception):
    pass


def load_tasks(path: str | None = None) -> list[dict]:
    text = Path(path).read_text(encoding="utf-8") if path else \
        resources.files("ael").joinpath("coding_eval.json").read_text(encoding="utf-8")
    tasks = json.loads(text)["tasks"]
    ids = set()
    for t in tasks:
        if not t.get("id") or t["id"] in ids or not t.get("objective") or not t.get("tests"):
            raise ValueError(f"a coding task needs a unique id, an objective and its tests: {t.get('id')!r}")
        ids.add(t["id"])
    return tasks


def check_runtime(runtime: str, image: str) -> None:
    """The container runtime and the image are here; nothing is pulled."""
    if shutil.which(runtime) is None:
        raise EvalUnavailable(f"the coding eval runs every command in a container, and {runtime} is not installed")
    proc = subprocess.run([runtime, "image", "inspect", image], capture_output=True, timeout=60)
    if proc.returncode != 0:
        raise EvalUnavailable(f"the image {image} is not present ({runtime} image inspect); the eval never pulls "
                              f"images: `{runtime} pull {image}` first, or pass --image")


def agent_source(task: dict) -> str:
    """A one-block workflow: the agent may use the code tools on the task's folder, and only there."""
    tools = list(task.get("tools") or TOOLS)
    scopes = "  ".join(f"{s}: [input.dir]" for s in WORKSPACE_SCOPES)
    lines = ["agent task {", "  model: agent", f"  objective: {_q(task['objective'])}", "  plan: true",
             f"  tools: [{', '.join(tools)}]", "  input { dir: Path }", "  output: String",
             f"  budget {{ turns: {int(task.get('turns') or DEFAULT_TURNS)} }}", "}", "",
             "workflow task {", "  input { dir: Path }", f"  permissions {{ {scopes} }}",
             "  step answer { use agent.task dir: input.dir }", "  output { result = answer }", "}"]
    return "\n".join(lines) + "\n"


def grade(task: dict, folder: Path, runtime: str, image: str, timeout: int = 300) -> tuple[bool, str]:
    """Puts the task's tests back as they were and runs them in the container: (passed, the end of the output)."""
    for rel in task["tests"]:
        path = folder / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(task["fixture"][rel], encoding="utf-8")
    argv = [runtime, "run", "--rm", "--pull", "never", "--network", "none", "--security-opt", "no-new-privileges",
            "--volume", f"{folder}:/workspace", "--workdir", "/workspace", "--env", "HOME=/tmp",
            "--env", "PYTHONDONTWRITEBYTECODE=1"]
    if hasattr(__import__("os"), "getuid"):
        import os

        argv += ["--user", f"{os.getuid()}:{os.getgid()}"]
    argv += [image, "sh", "-c", task.get("test_command") or TEST_COMMAND]
    try:
        proc = subprocess.run(argv, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return False, f"the tests took longer than {timeout} s"
    out = (proc.stdout + proc.stderr).decode("utf-8", "replace")
    return proc.returncode == 0, out[-600:]


def run_task(task: dict, registry: Registry, policy: Policy, root: Path, *, finder: ToolFinder, runtime: str,
             image: str) -> TaskResult:
    started = time.monotonic()
    r = TaskResult(task["id"], task.get("category", ""))
    folder = root / task["id"]
    folder.mkdir(parents=True)
    for rel, content in task["fixture"].items():
        path = folder / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    d = str(folder.resolve())
    try:
        source = agent_source({**task, "objective": task["objective"].replace("{dir}", d)})
        r.source = source
        checked = check_source(source, registry)
        if not checked.ok:
            r.error = "; ".join(f"{e.code} {e.message}" for e in checked.diagnostics.errors)[:500]
            return r
        doc = lower(checked, source)
        grants = {scope: [d] for scope in WORKSPACE_SCOPES}
        terminal = TerminalConfig(policy.terminal.allow if policy.terminal else (),
                                  (Container(d, image, runtime, "none"),))
        run_policy = dataclasses.replace(policy, permissions=PermissionSet.from_values(grants, d), terminal=terminal,
                                         base=str(root))
        bindings = Bindings()
        bindings.bind_contracts(doc["capabilities"])
        store = SQLiteStore(str(root / f"{task['id']}.sqlite3"))
        commands: list[str] = []

        def approve(request: dict) -> bool:
            preview = request.get("preview") or {}
            if preview.get("kind") == "command":
                if not str(preview.get("where", "")).startswith("container"):
                    return False  # never on this computer
                commands.append(preview.get("command", ""))
            return True

        try:
            opts = RunOptions(policy=run_policy, workdir=d, store=store, tools=finder, approver=approve)
            run = Runtime(doc, bindings, opts).run_sync("task", {"dir": d})
        finally:
            store.close()
        r.status = run.status
        outputs = run.outputs or {}
        r.result = outputs.get("result")
        r.turns = sum(1 for e in run.events if e["event"] == "agent_turn")
        r.tool_calls = sum(len(e.get("calls") or []) for e in run.events if e["event"] == "agent_turn")
        if not run.ok:
            err = run.error or {}
            r.error = f"{err.get('type')}: {str(err.get('message'))[:300]}"
        passed, out = grade(task, folder, runtime, image)
        r.passed = passed
        if not passed:
            r.failed_checks = [f"the tests fail: {out.strip()[-300:]}"]
        r.asked = commands
        return r
    except Exception as exc:  # noqa: BLE001 - one task's crash is its failure, not the eval's
        r.error = f"{type(exc).__name__}: {str(exc)[:400]}"
        return r
    finally:
        r.seconds = round(time.monotonic() - started, 1)


def run_eval(tasks: list[dict], registry: Registry, policy: Policy, *, keep: str | None = None,
             runtime: str = "docker", image: str = DEFAULT_IMAGE,
             on_result: Callable[[TaskResult], None] | None = None) -> dict:
    check_runtime(runtime, image)
    root = Path(keep) if keep else Path(tempfile.mkdtemp(prefix="ael-coding-eval-"))
    root.mkdir(parents=True, exist_ok=True)
    finder = ToolFinder.local(registry, None)
    started = time.monotonic()
    results = []
    try:
        for task in tasks:
            r = run_task(task, registry, policy, root, finder=finder, runtime=runtime, image=image)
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
    return {"model": role.model, "num_ctx": (role.options or {}).get("num_ctx"), "image": image,
            "tasks": len(results), "passed": sum(r.passed for r in results),
            "by_category": {k: f"{v[0]}/{v[1]}" for k, v in sorted(categories.items())},
            "mean_turns": round(sum(r.turns for r in results) / n, 1),
            "mean_seconds": round(sum(r.seconds for r in results) / n, 1),
            "seconds": round(time.monotonic() - started, 1),
            "results": [r.to_dict() for r in results]}


__all__ = ["EvalUnavailable", "agent_source", "check_runtime", "grade", "load_tasks", "run_eval", "run_task"]
