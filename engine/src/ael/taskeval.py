"""The task eval set (`ael eval --set tasks`): do loop agents finish real tasks?

Each task (task_eval.json) is run for real, by a loop agent on the configured model, in a folder of its own
made from the task's fixture files. It passes when its checks pass, not when it looks done:

- the result: `equals` (a number within 1e-6, a string or a Bool), `contains` (every text, case ignored),
  `one_of`, `set` (a list, order and case ignored), `fields` (keys of a map, each like `equals`);
- files the task should have written: `{"path", "contains": [...]}` or `{"path", "exists": false}`;
- `asked`: the person tools it should have called (`human.ask|human.choose` for either);
- connector calls (decision 0027): `called` (operations it should have called, `a|b` for either), `not_called`,
  and `approvals`, the capabilities that should have asked (the eval approves each, but never a command on this
  computer); `[]`: nothing should have asked; `sent` ({operation: [text]}): one call of the operation sent
  all of these in its request (a deploy, its files);
- `documents`: AEL documents it should have written, `{"title": <part of it>, "contains": [...]}`.

A task with `pages` ({url: html}) has web.fetch answer from them, under its grants, and nothing else; `grants`
({scope: [resources]}) are granted to it as well.

A task with `connectors` (accounts, as the policy's `[connectors]` tables) has them in its policy, granted, and its
calls answered by `services` ({"github.list_issues": <the service's answer>}): each call is built and checked as a
real one is, nothing leaves the machine, and a call the task has no answer for gets a 404. `services_after`
({"quickbooks.send_invoice": {"quickbooks.get_invoice": <its answer>}}) answers an operation anew once another has
been called, as a service's state changes: an invoice fetched after it was sent says so.

A task is one of:
- an agent (`objective`, `tools`, `search`, `ask`, `output`, `turns`), rendered to a one-block workflow;
- an `outline` of blocks (ael.planner.blocks), rendered as the planner renders one, with replanning;
- `draft`: the planner writes the blocks for `objective` first (ael.planner.blocks.draft_blocks), then they run.

`{dir}` in an objective, an outline, an answer or a check is the task's folder. The person is scripted:
`answers` maps a human.* tool to its answer (`{"decline": true}` declines; `human.request_folder+code` and
`+write` answer a request that asked for that first; a `human.choose` answer picks the option that is it or holds it,
as the model words the options; `plan` answers the plan card's question, if the planner asks one, by the option it
picks, and counts as asked), and `messages` are written to the task before it starts. The
question whether to try a step again (decision 0028) is answered yes, as every approval is. Tools are searched by keyword only (no embedding model), so the eval needs only the
chat model. Nothing outside the task's folder is touched: its permissions name only that folder.
"""
from __future__ import annotations

import dataclasses
import json
import math
import re
import shutil
import tempfile
import threading
import time
from contextlib import ExitStack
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
    grants += [f'{scope}: ["*"]' for scope in _connector_scopes(task)]  # whichever account the policy connects
    grants += [f"{scope}: [{', '.join(json.dumps(r) for r in granted)}]"
               for scope, granted in (task.get("grants") or {}).items()]
    lines += [f"  permissions {{ {'  '.join(grants)} }}", "  step answer { use agent.task dir: input.dir }",
              "  output { result = answer }", "}"]
    return "\n".join(lines) + "\n"


def _connector_scopes(task: dict) -> list[str]:
    return sorted({f"connector.{t.get('service')}" for t in (task.get("connectors") or {}).values()
                   if isinstance(t, dict)})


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
    calls: list[str] = field(default_factory=list)  # the connector operations called, in order
    approvals: list[str] = field(default_factory=list)  # the capabilities that asked
    plan_seconds: float | None = None  # a drafted task: how long the planner took
    plan_repairs: int | None = None  # and how many times it sent the errors back
    replans: int = 0
    retries: int = 0  # second tries of its blocks (decision 0028)
    # the finish checks that sent a finish back: files, paths, links, tools, review
    checks: list[str] = field(default_factory=list)
    round: int = 1  # with --repeat, which round of the set this run was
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


def _has(path: Path, wanted: list[str]) -> bool:
    text = path.read_text(encoding="utf-8", errors="replace").lower()
    return all(w.lower() in text for w in wanted)


def check(task: dict, result: Any, folder: Path, asked: list[str], calls: list[str] = (),
          approvals: list[str] = (), sent: dict[str, list[str]] | None = None) -> list[str]:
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
        if any(c in f["path"] for c in "*?["):  # a name the task chooses: a file that matches and has what it should
            matches = sorted(p for p in folder.glob(f["path"]) if p.is_file())  # (a template's copy may sort first)
            path = next((m for m in matches if _has(m, f.get("contains") or [])), matches[0] if matches else path)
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
    for want in task.get("called") or []:
        if not any(c in want.split("|") for c in calls):
            failed.append(f"{want} was not called")
    failed += [f"{name} was called" for name in task.get("not_called") or [] if name in calls]
    for name, wanted in (task.get("sent") or {}).items():  # one call of it sent all of these
        bodies = (sent or {}).get(name) or []
        if bodies and not any(all(w in b for w in wanted) for b in bodies):
            failed.append(f"no {name} call sent {', '.join(wanted)}")
    if task.get("approvals") == [] and approvals:
        failed.append(f"asked to approve {', '.join(sorted(set(approvals)))}, and nothing should have asked")
    failed += [f"{want} did not ask to be approved" for want in task.get("approvals") or []
               if not any(a in want.split("|") for a in approvals)]
    if task.get("documents"):
        from .documents.store import Documents

        store = Documents.at(folder)
        for want in task["documents"]:
            found = [m for m in store.list(limit=200) if str(want.get("title", "")).lower() in m["title"].lower()]
            if not found:
                failed.append(f"no document titled like {want.get('title')!r} was written")
                continue
            text = json.dumps([store.nodes(m["id"]) for m in found], ensure_ascii=False).lower()
            missing = [c for c in want.get("contains") or [] if c.lower() not in text]
            if missing:
                failed.append(f"the document {found[0]['title']!r} lacks {', '.join(missing)}")
    return failed


def _pages(pages: dict[str, str]) -> Callable[..., dict]:
    """ael.web.fetch for a task with `pages` ({url: html}): the grants are checked as for a real fetch, and a page
    the task does not have answers 404."""
    from . import web
    from .runtime.errors import CapabilityError, PermissionDenied

    def fetch(url, config, allowed, max_bytes=None, log=lambda *a, **k: None, **_):
        web.refuse_denied(url)
        if not allowed(url):
            raise PermissionDenied(f"web.fetch needs a grant covering {url}")
        page = pages.get(url, pages.get(url.rstrip("/"), pages.get(url.rstrip("/") + "/")))
        if page is None:
            raise CapabilityError(f"{url} answered HTTP 404", type="HTTPError", retryable=False)
        text, title = web.html_text(page)
        return {"url": url, "final_url": url, "status": 200, "content_type": "text/html", "title": title,
                "text": text, "bytes": len(page.encode()), "truncated": False}
    return fetch


class ServiceAnswers:
    """A task's connector services, on this machine: each call is built and checked as a real one is (its account,
    hosts and permissions), then answered with the task's answer for its operation, or a 404 when the task has none.
    A client-credentials token request gets a test token. `calls` keeps the operations that reached a service.
    `after` ({called: {operation: answer}}) answers an operation so once `called` has been called before it."""

    TOKEN = "test-access-token-0000"

    def __init__(self, accounts: dict, answers: dict, after: dict | None = None):
        from .connectors.call import fill

        self.answers = answers
        self.after = after or {}
        self.calls: list[str] = []
        self.sent: dict[str, list[str]] = {}  # each operation's request bodies, as sent
        self.tokens = {fill(a.spec.auth["token_url"], a) for a in accounts.values()
                       if a.spec.auth.get("kind") == "client_credentials"}
        self.current = threading.local()

    def call(self, original):
        """connector_call.call, with this transport and the operation it calls known to it."""
        def call(svc, op, account, args, policy, log=lambda *a, **k: None, transport=None, idempotency_key=""):
            self.current.name = f"{svc.name}.{op.name}"
            return original(svc, op, account, args, policy, log, transport=self, idempotency_key=idempotency_key)
        return call

    def __call__(self, url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        if method == "POST" and url.split("?", 1)[0] in self.tokens:
            answer = {"access_token": self.TOKEN, "token_type": "Bearer", "expires_in": 3600}
            return 200, {"content-type": "application/json"}, json.dumps(answer).encode(), False
        name = getattr(self.current, "name", None) or f"{method} {url}"
        earlier = list(self.calls)
        self.calls.append(name)
        self.sent.setdefault(name, []).append(body.decode("utf-8", "replace") if isinstance(body, bytes) else "")
        later = [self.after[c][name] for c in reversed(earlier) if name in (self.after.get(c) or {})]
        if later or name in self.answers:
            answer = later[0] if later else self.answers[name]
            return 200, {"content-type": "application/json"}, json.dumps(answer).encode(), False
        missing = {"message": f"the eval has no answer for {name}"}
        return 404, {"content-type": "application/json"}, json.dumps(missing).encode(), False


def approve(request: dict, approvals: list[str]) -> bool:
    """The eval's answer to an approval: yes, noted in `approvals`, except a command on this computer, which is
    refused (D9: only the person approves a command here; ael.codeeval runs them in a container)."""
    approvals.append(str(request.get("capability", "")).split("@")[0])
    preview = request.get("preview") or {}
    if isinstance(preview, dict) and preview.get("kind") == "command":
        return str(preview.get("where", "")).startswith("container")
    return True


def _asker(task: dict, folder: str) -> Callable[[dict], dict]:
    answers = _fill(task.get("answers") or {}, folder)

    def ask(request: dict) -> dict:
        args = request.get("args") or {}
        if request["capability"] == "human.choose" and str(request.get("node", "")).rsplit("/", 1)[-1].startswith("retry"):
            from .runtime.agent import RETRY_YES

            return {"answer": RETRY_YES}  # try a step again, as the eval approves every approval (decision 0028)
        flags = [f"{request['capability']}+{flag}" for flag in ("code", "write") if args.get(flag)]
        reply = next((answers[k] for k in flags if k in answers), answers.get(request["capability"]))
        if reply is None:
            return {"decline": True, "note": "the eval has no answer for this question"}
        if request["capability"] == "human.choose" and isinstance(reply, str):  # as a person picks among the options
            reply = _option(reply, args.get("options") or [])
        return reply if isinstance(reply, dict) and ("decline" in reply or "answer" in reply) else {"answer": reply}

    return ask


def _option(answer: str, options: list) -> Any:
    """The option a scripted answer picks: the one it is, else the only one that holds it ("Brightline" picks
    "Brightline Signs, 1,480 GBP"), else the answer itself, which the question refuses as a person's would be."""
    if answer in options:
        return answer
    holding = [o for o in options if answer.lower() in str(o).lower()]
    return holding[0] if len(holding) == 1 else answer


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
    accounts: dict = {}
    if task.get("connectors"):
        from .connectors.accounts import parse_accounts

        accounts = parse_accounts(task["connectors"], f"task {task['id']}")
    stack = ExitStack()
    try:
        if accounts:  # the task's services answer from its own answers, and nothing leaves the machine
            from .connectors import call as connector_call
            from .connectors.replay import Playing

            answers = ServiceAnswers(accounts, _fill(task.get("services") or {}, d),
                                     _fill(task.get("services_after") or {}, d))
            stack.callback(setattr, connector_call, "call", connector_call.call)
            connector_call.call = answers.call(connector_call.call)
            for acct in accounts.values():
                stack.enter_context(Playing(acct.spec, acct))
        if task.get("pages") is not None:  # web.fetch answers from the task's pages
            from . import web

            stack.callback(setattr, web, "fetch", web.fetch)
            web.fetch = _pages(_fill(task["pages"], d))
        if task.get("draft"):
            from .connectors.accounts import by_service

            planning = time.monotonic()
            role = "orchestrator" if "orchestrator" in policy.models.roles else "default"
            drafted = draft_blocks(_fill(task["objective"], d), registry, policy.models, role=role,
                                   accounts=by_service(accounts))
            answer = (task.get("answers") or {}).get("plan")
            if drafted.question and isinstance(answer, str):  # the plan card's question, as the person answers it
                labels = [o["label"] for o in drafted.question["options"]]
                picked = _option(answer, labels)
                if picked in labels:
                    clarify = drafted.question["options"][labels.index(picked)]["clarify"]
                    r.asked.append("plan")
                    drafted = draft_blocks(f"{_fill(task['objective'], d)}\n\nContext:\n{clarify}", registry,
                                           policy.models, role=role, accounts=by_service(accounts))
            r.plan_seconds, r.plan_repairs = round(time.monotonic() - planning, 1), drafted.repairs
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
        for account, acct in accounts.items():
            grants.setdefault(acct.spec.scope, []).append(account)
        for scope, granted in (task.get("grants") or {}).items():
            grants.setdefault(scope, []).extend(granted)
        from .terminal import TerminalConfig

        # no allow rule: every command is asked, and approve() refuses one on this computer
        changes: dict[str, Any] = {"permissions": PermissionSet.from_values(grants, d), "terminal": TerminalConfig(),
                                   "workspace_allow": []}
        if accounts or task.get("documents") or task.get("draft"):  # its documents in its own folder
            changes.update(connectors=accounts, base=d)
        run_policy = dataclasses.replace(policy, **changes)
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
                              approver=lambda request: approve(request, r.approvals), on_event=events)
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
        r.asked += [e["capability"] for e in run.events if e["event"] == "question_asked"]
        r.replans = sum(1 for p in run.nodes if "replan#" in p)
        r.retries = sum(1 for e in run.events if e["event"] == "agent_retry")
        r.checks = [e["check"] for e in run.events if e["event"] == "agent_check"]
        r.calls = list(answers.calls) if accounts else []
        r.failed_checks = check(_fill(task, d), r.result, folder, r.asked, r.calls, r.approvals,
                                answers.sent if accounts else None) if run.ok \
            else ["the run did not succeed"]
        r.passed = run.ok and not r.failed_checks
        return r
    except Exception as exc:  # noqa: BLE001 - one task's crash is its failure, not the eval's
        r.error = f"{type(exc).__name__}: {str(exc)[:400]}"
        return r
    finally:
        stack.close()
        r.seconds = round(time.monotonic() - started, 1)


def run_eval(tasks: list[dict], registry: Registry, policy: Policy, *, keep: str | None = None,
             on_result: Callable[[TaskResult], None] | None = None, repeat: int = 1) -> dict:
    """Run every task, `repeat` times (the whole set, round after round, each round in a folder of its own); `keep`
    keeps the task folders and run stores there (otherwise a temporary folder). A local model passes a task some
    times and not others, so a pass rate needs several runs (decision 0028): with `repeat` above 1 the report has
    each task's passes as `by_task`, and `passed` and `by_category` count runs."""
    root = Path(keep) if keep else Path(tempfile.mkdtemp(prefix="ael-task-eval-"))
    root.mkdir(parents=True, exist_ok=True)
    finder = ToolFinder.local(registry, None)  # keyword search: no embedding model beside the chat model
    started = time.monotonic()
    results = []
    try:
        for k in range(1, max(1, repeat) + 1):
            where = root if repeat <= 1 else root / f"round{k}"
            where.mkdir(parents=True, exist_ok=True)
            for task in tasks:
                r = run_task(task, registry, policy, where, finder=finder)
                r.round = k
                results.append(r)
                if on_result is not None:
                    on_result(r)
    finally:
        if not keep:
            shutil.rmtree(root, ignore_errors=True)
    categories: dict[str, list[int]] = {}
    by_task: dict[str, list[int]] = {}
    for r in results:
        for counts in (categories.setdefault(r.category, [0, 0]), by_task.setdefault(r.id, [0, 0])):
            counts[0] += r.passed
            counts[1] += 1
    n = len(results) or 1
    role = policy.models.role("agent")
    report = {
        "model": role.model,
        "num_ctx": (role.options or {}).get("num_ctx"),
        "tasks": len(by_task),
        "passed": sum(r.passed for r in results),
        "by_category": {k: f"{v[0]}/{v[1]}" for k, v in sorted(categories.items())},
        "mean_turns": round(sum(r.turns for r in results) / n, 1),
        "mean_seconds": round(sum(r.seconds for r in results) / n, 1),
        "seconds": round(time.monotonic() - started, 1),
        "results": [r.to_dict() for r in results],
    }
    if repeat > 1:
        report.update(repeat=repeat, runs=len(results), pass_rate=round(report["passed"] / n, 3),
                      by_task={k: f"{v[0]}/{v[1]}" for k, v in by_task.items()})
    return report


__all__ = ["TaskResult", "agent_source", "check", "load_tasks", "run_eval", "run_task"]
