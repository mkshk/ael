"""The HTTP API of `ael serve` (Starlette). See docs/SERVE.md for every endpoint, and docs/EVENTS.md
for the events a run streams."""
from __future__ import annotations

import asyncio
import contextlib
import copy
import json
import os
import tomllib
from typing import Any, Callable

from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route

from .. import __version__, browser, browsing, computer, desktop, followup, person, readiness
from ..capabilities.contract import CATEGORIES, TOOL_PREFIX
from ..checker import Checker
from ..documents import grants as doc_grants
from ..code import lsp
from ..code.processes import PROCESSES
from ..ir import IR_VERSION, entry_workflows, lower, validate
from .. import modules as modules_mod
from ..modules import servers as module_servers
from ..parser import parse
from ..personal import tokens as tokens_mod
from ..personal.accounts import PERSONAL_SCOPES
from ..plan import plan_sites, plan_steps, render_plan
from ..permissions import PermissionSet
from ..policy import Policy, PolicyError
from ..tools import TOOL_NAME, Tool, ToolError
from .accounts_api import accounts_routes
from .browser_api import browser_routes
from .browsing_api import browsing_routes
from .documents_api import documents_routes
from .computer_api import computer_routes
from .mcp_api import mcp_routes
from .modules_api import modules_routes
from .packs_api import packs_routes
from .automations import Automations
from .triggers_api import triggers_routes
from .memory_api import memory_routes
from .tools_api import tools_search_routes
from .connectors_api import connectors_routes
from .keys_api import keys_routes
from .processes_api import processes_routes, stop_run_processes
from .profile import RUN_ID, Profile, write_private
from .runs import MODES, RunManager, ServeError
from .security import Guard, Tokens, error_body

MAX_LIST = 500
MAX_MESSAGE = 4000  # characters of a message to a running task
SOURCE_NAME = "<serve>"


# ---------------------------------------------------------------- helpers

def role(request: Request) -> str:
    return request.scope["ael.role"]


def require(request: Request, *, app_only: bool = False, presence: bool = False) -> str:
    who = role(request)
    if (app_only or presence) and who != "app":
        raise ServeError(403, "forbidden", "this endpoint needs the app token")
    if presence and not request.scope.get("ael.presence"):
        raise ServeError(403, "presence_required", "this action needs the user-presence token (X-AEL-Presence)")
    return who


async def body(request: Request, allowed: set[str], required: set[str] = frozenset()) -> dict:
    raw = await request.body()
    try:
        data = json.loads(raw) if raw else {}
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise ServeError(400, "bad_json", "the body is not valid JSON") from None
    if not isinstance(data, dict):
        raise ServeError(400, "bad_json", "the body must be a JSON object")
    unknown = sorted(set(data) - allowed)
    if unknown:
        raise ServeError(400, "unknown_fields", f"unknown fields: {', '.join(unknown)}")
    missing = sorted(required - set(data))
    if missing:
        raise ServeError(400, "missing_fields", f"missing fields: {', '.join(missing)}")
    return data


def field(data: dict, name: str, kind: type | tuple, default: Any = None) -> Any:
    """A body field of the given JSON type; `default` when absent. An explicit null is refused."""
    value = data.get(name, default)
    if (name in data and value is None) or (
            value is not None and (not isinstance(value, kind) or (kind is int and isinstance(value, bool)))):
        names = kind.__name__ if isinstance(kind, type) else " or ".join(k.__name__ for k in kind)
        raise ServeError(400, "bad_field", f"{name} must be {names}")
    return value


def compile_source(source: str, registry) -> tuple[dict | None, list[dict]]:
    """Like `ael compile`: the IR document, or None, and the diagnostics (errors, or the warnings)."""
    module, diags = parse(source)
    result = None
    if diags.ok:
        result = Checker(module, registry, diags).check()
    items = [d.to_dict() for d in diags.sorted()]
    if not diags.ok:
        return None, items
    return lower(result, source, SOURCE_NAME), items


def pick_workflow(doc: dict, wanted: str | None) -> str:
    names = entry_workflows(doc)
    if wanted:
        if wanted not in names:
            raise ServeError(422, "no_workflow", f"no workflow named {wanted!r}; available: {', '.join(names)}")
        return wanted
    if len(names) != 1:
        raise ServeError(422, "which_workflow", f"several workflows ({', '.join(names)}): name one in `workflow`")
    return names[0]


def tool_name_of(request: Request) -> str:
    name = request.path_params["name"]
    if not TOOL_NAME.fullmatch(name):
        raise ServeError(404, "no_tool", f"no saved tool {name!r}")
    return name


def tool_entry(tool: Tool, registry) -> dict:
    spec = registry.resolve(tool.capability) if tool.ok else None
    return {"name": tool.name, "ref": tool.ref, "version": tool.version, "ui": tool.ui, "updated": tool.updated,
            "ok": spec is not None, "contract": spec.roster_dict() if spec is not None else None,
            "problems": tool.problems}


def run_id_of(request: Request) -> str:
    run_id = request.path_params["run_id"]
    if not RUN_ID.fullmatch(run_id):
        raise ServeError(404, "no_run", f"no run {run_id!r}")
    return run_id


def sse(data: dict, *, event: str | None = None, ident: str | None = None) -> str:
    lines = []
    if ident is not None:
        lines.append(f"id: {ident}")
    if event is not None:
        lines.append(f"event: {event}")
    lines.append("data: " + json.dumps(data, ensure_ascii=False, default=str))
    return "\n".join(lines) + "\n\n"


def stream(gen) -> StreamingResponse:
    return StreamingResponse(gen, media_type="text/event-stream", headers={"x-accel-buffering": "no"})


# ---------------------------------------------------------------- the app

def build_app(profile: Profile, store, tokens: Tokens, *, manifests: list[str] | None = None,
              allow_origins: tuple[str, ...] = (), on_ready: Callable[[], None] | None = None,
              memory=None, memory_error: str | None = None, watch_interval_s: float | None = None) -> Guard:
    manager = RunManager(profile, store, manifests, memory)
    manager.memory_error = memory_error
    modules_mod.configure(data_dir=str(profile.root.parent.parent))  # <data>/profiles/<name> -> <data>
    renderer = browser.AppRenderer(expected=os.environ.get(browser.APP_ENV) == "1")
    hands = computer.AppComputer(expected=os.environ.get(computer.APP_ENV) == "1")
    manager.computer = hands
    windows = browsing.AppBrowsing(expected=os.environ.get(browsing.APP_ENV) == "1")
    manager.browsing = windows
    signins = tokens_mod.AppAccounts(expected=os.environ.get(tokens_mod.APP_ENV) == "1")
    desk = desktop.AppDesktop(expected=os.environ.get(desktop.APP_ENV) == "1")
    automations = Automations(manager, profile)
    search_routes, tool_search = tools_search_routes(manager, profile)
    manager.tool_search = tool_search  # loop agents search the same index (ael.runtime.loop)
    ingest = None
    if memory is not None:
        from ..ingest import INTERVAL_S, Ingest

        ingest = Ingest(memory, profile.policy, profile.root / "memory" / "watch",
                        interval_s=watch_interval_s or INTERVAL_S)

    async def health(request: Request):
        return JSONResponse({"ok": True, "version": __version__, "ir_version": IR_VERSION, "pid": os.getpid(),
                             "profile": profile.name, "role": role(request)})

    def roster_entry(spec, policy) -> dict:
        return {**spec.roster_dict(), "status": readiness.status(spec.requirements, policy)}

    def roster_policy():
        try:
            return profile.policy()
        except PolicyError:
            return None  # a broken policy: what needs it shows as needing setup

    async def capabilities(request: Request):
        category = request.query_params.get("category")
        if category is not None and category not in CATEGORIES:
            raise ServeError(400, "bad_query", f"category must be one of {', '.join(CATEGORIES)}")
        specs = [s for s in manager.registry().all()
                 if category is None or (s.ui or {}).get("category") == category]
        policy = roster_policy()
        return JSONResponse({"capabilities": [roster_entry(s, policy) for s in specs]})

    async def capability(request: Request):
        name, _, pin = request.path_params["name"].partition("@")
        spec = manager.registry().resolve(name, pin or None)
        if spec is None:
            raise ServeError(404, "no_capability", f"unknown capability {request.path_params['name']}")
        return JSONResponse(roster_entry(spec, roster_policy()))

    async def list_tools(request: Request):
        registry, tools = manager.registry(), manager.tools()
        return JSONResponse({"tools": [tool_entry(t, registry) for t in tools.values()]})

    async def get_tool(request: Request):
        name = tool_name_of(request)
        tool = manager.tools().get(name)
        if tool is None:
            raise ServeError(404, "no_tool", f"no saved tool {name!r}")
        return JSONResponse({**tool_entry(tool, manager.registry()), "source": tool.source})

    async def save_tool(request: Request):
        require(request, app_only=True)
        data = await body(request, {"name", "source", "version", "ui"}, {"name", "source"})
        name = field(data, "name", str)
        if not TOOL_NAME.fullmatch(name):
            raise ServeError(400, "bad_field", "name must be 1-64 lower-case letters, digits or '_', "
                             "starting with a letter")
        try:
            tool, created = manager.library.save(name, field(data, "source", str), manager.base_registry,
                                                 field(data, "version", str), field(data, "ui", dict))
        except ToolError as exc:
            raise ServeError(422, "invalid_tool", exc.message, ok=False, diagnostics=exc.diagnostics) from None
        manager.forget_registry()
        entry = tool_entry(manager.tools().get(name, tool), manager.registry())
        return JSONResponse({**entry, "warnings": tool.warnings}, status_code=201 if created else 200)

    async def plan_tool(request: Request):
        """What saving would do: the version the tool gets, from what changed (decision 0015, item 12)."""
        data = await body(request, {"name", "source", "ui"}, {"name", "source"})
        name = field(data, "name", str)
        if not TOOL_NAME.fullmatch(name):
            raise ServeError(400, "bad_field", "name must be 1-64 lower-case letters, digits or '_', "
                             "starting with a letter")
        try:
            plan = manager.library.next_version(name, field(data, "source", str), manager.base_registry,
                                                field(data, "ui", dict))
        except ToolError as exc:
            raise ServeError(422, "invalid_tool", exc.message, ok=False, diagnostics=exc.diagnostics) from None
        return JSONResponse({"name": name, **plan})

    async def tool_versions(request: Request):
        name = tool_name_of(request)
        versions = manager.library.versions(name)
        if not versions:
            raise ServeError(404, "no_tool", f"no saved tool {name!r}")
        return JSONResponse({"name": name, "versions": versions})

    async def tool_version(request: Request):
        name = tool_name_of(request)
        found = manager.library.old_version(name, request.path_params["version"])
        if found is None:
            raise ServeError(404, "no_version", f"no kept version {request.path_params['version']!r} of {name}")
        return JSONResponse({"name": name, "version": request.path_params["version"], "source": found[0],
                             "ui": found[1].get("ui") or {}, "updated": found[1].get("updated")})

    async def restore_tool(request: Request):
        """Saves a kept version's source as the tool's newest version (versions only go up)."""
        require(request, app_only=True)
        name = tool_name_of(request)
        data = await body(request, {"version"}, {"version"})
        found = manager.library.old_version(name, field(data, "version", str))
        if found is None:
            raise ServeError(404, "no_version", f"no kept version {data['version']!r} of {name}")
        current = manager.library.read(name)
        ui = (current[1].get("ui") if current else None) or found[1].get("ui") or None
        try:
            tool, _ = manager.library.save(name, found[0], manager.base_registry, None, ui)
        except ToolError as exc:
            raise ServeError(422, "invalid_tool", exc.message, ok=False, diagnostics=exc.diagnostics) from None
        manager.forget_registry()
        return JSONResponse({**tool_entry(manager.tools().get(name, tool), manager.registry()),
                             "restored": data["version"]})

    async def delete_tool(request: Request):
        require(request, app_only=True)
        name = tool_name_of(request)
        if not manager.library.delete(name):
            raise ServeError(404, "no_tool", f"no saved tool {name!r}")
        manager.forget_registry()
        return JSONResponse({"name": name, "deleted": True})

    async def check(request: Request):
        data = await body(request, {"source", "syntax_only"}, {"source"})
        source = field(data, "source", str)
        module, diags = parse(source)
        if diags.ok and not field(data, "syntax_only", bool, False):
            Checker(module, manager.registry(), diags).check()
        return JSONResponse({"ok": diags.ok, "diagnostics": [d.to_dict() for d in diags.sorted()]})

    async def compile_(request: Request):
        data = await body(request, {"source"}, {"source"})
        doc, diagnostics = compile_source(field(data, "source", str), manager.registry())
        if doc is None:
            raise ServeError(422, "invalid_source", "the source has errors", ok=False, diagnostics=diagnostics)
        plans = {name: render_plan(doc, name) for name in entry_workflows(doc)}
        sites = {name: plan_sites(doc, name) for name in entry_workflows(doc)}
        steps = {name: coverage(plan_steps(doc, name), roster_policy(), sites[name]) for name in entry_workflows(doc)}
        return JSONResponse({"ok": True, "ir": doc, "plan": plans, "steps": steps, "sites": sites,
                             "diagnostics": diagnostics})

    def coverage(steps: list[dict], policy, sites: list[str] = ()) -> list[dict]:
        """Marks each permission a step needs against the profile's policy: `granted`, `missing`, or `depends` (the
        target is computed while the run runs, and the policy grants the scope for some targets), and whether the
        step will wait for an approval. With a broken policy every mark is null. A site of the plan (web.act) counts
        as granted: Start on the plan card grants the sites it lists (decision 0024). So do the document scopes: a
        task works freely in the documents it creates and the ones attached, and asks for any other (decision
        0025)."""
        base = str(profile.workdir)
        for step in steps:
            for need in step["needs"]:
                if policy is None:
                    need["granted"] = None
                elif need["scope"] in doc_grants.SCOPES:
                    need["granted"] = "granted"
                elif need["scope"] == browsing.SCOPE and sites and (
                        need["target"] is None or (need["literal"] is not None and PermissionSet(
                            {browsing.SCOPE: list(sites)}).allows(browsing.SCOPE, need["literal"], base))):
                    need["granted"] = "granted"  # the step acts only within the sites Start grants
                elif need["scope"] == browsing.SCOPE and sites and need["literal"] is None:
                    need["granted"] = "depends"  # an address the run computes: it must be on one of the sites
                elif not policy.permissions.has(need["scope"]):
                    need["granted"] = "missing"
                elif need["target"] is None or need["literal"] is not None:
                    allowed = policy.permissions.allows(need["scope"], need["literal"], base)
                    need["granted"] = "granted" if allowed else "missing"
                else:
                    need["granted"] = "depends"
            step["approval"] = None if policy is None else policy.needs_approval(step["call"], step["effect"])
        return steps

    async def draft(request: Request):
        data = await body(request, {"objective", "context", "role", "repairs", "think", "policy_hint", "blocks",
                                    "cloud", "code_folders"}, {"objective"})
        objective = field(data, "objective", str).strip()
        context = (field(data, "context", str) or "").strip()
        repairs = field(data, "repairs", int, 2)
        if not objective:
            raise ServeError(400, "bad_field", "the objective is empty")
        if not 0 <= repairs <= 5:
            raise ServeError(400, "bad_field", "repairs must be between 0 and 5")
        policy = manager.policy()
        if policy.models is None:
            raise ServeError(409, "no_models", "the profile's policy has no [models] section")
        role_name = field(data, "role", str) or ("planner" if "planner" in policy.models.roles else "default")
        cloud = manager.cloud_choice(request, data.get("cloud"), roles=(role_name,))
        if cloud is not None:  # the person chose their cloud model for this task (decision 0022, item 3)
            policy = manager.cloud_policy(policy, cloud)
        if role_name not in policy.models.roles:
            raise ServeError(409, "no_role", f"no model role {role_name!r}; configured: "
                             f"{', '.join(policy.models.roles)}")
        hint = None
        if field(data, "policy_hint", bool, False) and policy.permissions.to_dict():
            hint = "; ".join(f"{k}: {', '.join(v)}" for k, v in policy.permissions.to_dict().items())
        task = objective + (f"\n\nContext:\n{context}" if context else "")
        registry = manager.registry()
        think = True if field(data, "think", bool, False) else None
        blocks = field(data, "blocks", bool, False)
        code_folders = data.get("code_folders") or []
        if not isinstance(code_folders, list) or len(code_folders) > 10 \
                or not all(isinstance(f, str) and 0 < len(f) <= 4096 for f in code_folders):
            raise ServeError(400, "bad_field", "code_folders is a list of at most 10 folders")
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()

        def work() -> None:
            from ..connectors.accounts import by_service
            from ..planner import draft as run_draft, draft_blocks
            from ..runtime.errors import CapabilityError

            def on_attempt(a) -> None:
                loop.call_soon_threadsafe(queue.put_nowait, ("attempt", a.to_dict()))

            try:
                if blocks:
                    result = draft_blocks(task, registry, policy.models, role=role_name, max_repairs=repairs,
                                          policy_hint=hint, think=think, on_attempt=on_attempt,
                                          code_folders=code_folders or None, accounts=by_service(policy.connectors))
                else:
                    result = run_draft(task, registry, policy.models, role=role_name, max_repairs=repairs,
                                       policy_hint=hint, think=think, on_attempt=on_attempt,
                                       accounts=by_service(policy.connectors))
                item = ("result", result.to_dict())
            except CapabilityError as exc:
                item = ("error", {"type": exc.type, "message": exc.message})
            except Exception as exc:  # report, do not crash the stream
                item = ("error", {"type": type(exc).__name__, "message": str(exc)})
            loop.call_soon_threadsafe(queue.put_nowait, item)

        async def events():
            future = loop.run_in_executor(None, work)
            yield sse({"model": policy.models.roles[role_name].model, "role": role_name}, event="started")
            while True:
                kind, payload = await queue.get()
                yield sse(payload, event=kind)
                if kind != "attempt":
                    break
            await future

        return stream(events())

    async def create_run(request: Request):
        who = role(request)
        data = await body(request, {"source", "ir", "tool_ref", "pack", "workflow", "inputs", "mode", "mocks",
                                    "workdir", "grants", "cloud"})
        mode = field(data, "mode", str, "run")
        if mode not in MODES:
            raise ServeError(400, "bad_field", f"mode must be one of {', '.join(MODES)}")
        if who != "app" and mode == "run":
            raise ServeError(403, "forbidden", "the editor token may start mock and dry runs only")
        if sum(k in data for k in ("source", "ir", "tool_ref", "pack")) != 1:
            raise ServeError(400, "bad_request", "give exactly one of source, ir, tool_ref and pack")
        if "pack" in data:  # an installed pack's workflow, under the pack's own grants (decision 0015, item 6)
            if "workdir" in data:
                raise ServeError(400, "bad_request", "a pack's workflow runs in the profile's work folder")
            mocks = field(data, "mocks", dict)
            if mode == "mock" and not mocks:
                raise ServeError(400, "missing_fields", "a mock run needs mocks")
            if mode == "dry_run" and mocks:
                raise ServeError(400, "bad_request", "a dry run synthesizes every result; it takes no mocks")
            run_id, workflow = await manager.start_pack(field(data, "pack", str), field(data, "workflow", str),
                                                        field(data, "inputs", dict, {}), mode, who, mocks)
            return JSONResponse({"run_id": run_id, "mode": mode, "workflow": workflow}, status_code=202)
        if "ir" in data and mode == "run":
            raise ServeError(422, "source_required", "a real run takes source, which the server compiles against "
                             "its own capability contracts; IR is accepted for mock and dry runs")
        if "source" in data:
            doc, diagnostics = compile_source(field(data, "source", str), manager.registry())
            if doc is None:
                raise ServeError(422, "invalid_source", "the source has errors", ok=False, diagnostics=diagnostics)
        elif "tool_ref" in data:  # a saved tool on its own: its IR, compiled by this server when it was loaded
            ref = field(data, "tool_ref", str)
            name, _, pin = ref.partition("@")
            registry = manager.registry()
            spec = registry.resolve(name, pin or None) if name.startswith(TOOL_PREFIX) else None
            if spec is None or spec.name not in registry.tool_ir:
                raise ServeError(404, "no_tool", f"no saved tool {ref!r} that compiles; see GET /v1/tools")
            doc = copy.deepcopy(registry.tool_ir[spec.name])  # never let a run touch the cached copy
        else:
            doc = field(data, "ir", dict)
            problems = validate(doc)
            if problems:
                raise ServeError(422, "bad_ir", "not a valid IR document", problems=problems[:20])
        workflow = pick_workflow(doc, field(data, "workflow", str))
        inputs = field(data, "inputs", dict, {})
        mocks = field(data, "mocks", dict)
        if mode == "mock" and not mocks:
            raise ServeError(400, "missing_fields", "a mock run needs mocks")
        if mode == "dry_run" and mocks:
            raise ServeError(400, "bad_request", "a dry run synthesizes every result; it takes no mocks")
        workdir = field(data, "workdir", str)
        if workdir is not None:
            if who != "app" or mode != "run":
                raise ServeError(400, "bad_request", "workdir is for real runs started by the app")
            if not os.path.isabs(workdir) or not os.path.isdir(workdir):
                raise ServeError(422, "bad_workdir", "workdir must be an existing directory, as an absolute path")
        grants = None
        if "grants" in data:  # files and folders the person attached to the request in the app (decision 0022)
            require(request, presence=True)
            if mode != "run":
                raise ServeError(400, "bad_request", "grants are for real runs: a dry run touches nothing")
            try:
                grants, _ = person.start_grants(field(data, "grants", dict),
                                                base=workdir or str(profile.workdir))
            except person.AnswerError as exc:
                raise ServeError(422, "bad_grants", str(exc)) from None
            missing = [d for d in grants.get("documents") or [] if not doc_grants.exists(profile.root, d)]
            if missing:
                raise ServeError(422, "bad_grants", f"no document {missing[0]}")
            listed = set(plan_sites(doc, workflow))
            unlisted = [s for s in grants.get("sites") or [] if s not in listed]
            if unlisted:  # Start grants what the plan card showed: the workflow's own web.act list
                raise ServeError(422, "bad_grants", f"{', '.join(unlisted[:3])}: not among the sites the workflow "
                                 "lists in its permissions (web.act)")
        cloud = manager.cloud_choice(request, data.get("cloud"))
        run_id = await manager.start(doc, workflow, inputs, mode, who, mocks, workdir, grants=grants, cloud=cloud)
        return JSONResponse({"run_id": run_id, "mode": mode, "workflow": workflow}, status_code=202)

    async def list_runs(request: Request):
        who = role(request)
        try:
            limit = int(request.query_params.get("limit", "50"))
        except ValueError:
            raise ServeError(400, "bad_query", "limit must be a whole number") from None
        if not 1 <= limit <= MAX_LIST:
            raise ServeError(400, "bad_query", f"limit must be between 1 and {MAX_LIST}")
        pending: dict[str, int] = {}
        for a in store.approvals():
            pending[a["run_id"]] = pending.get(a["run_id"], 0) + 1
        asked: dict[str, int] = {}
        for q in store.questions():
            asked[q["run_id"]] = asked.get(q["run_id"], 0) + 1
        out = []
        for r in store.list_runs(limit):
            spec = manager.launch_spec(r["run_id"])
            if who != "app" and spec.get("creator") != who:
                continue
            out.append({**r, "launch_mode": spec.get("mode"), "creator": spec.get("creator"),
                        "pack": (spec.get("pack") or {}).get("id"),
                        "active": r["run_id"] in manager.tasks, "pending_approvals": pending.get(r["run_id"], 0),
                        "pending_questions": asked.get(r["run_id"], 0)})
        return JSONResponse({"runs": out})

    def readable(request: Request) -> tuple[str, dict]:
        run_id = run_id_of(request)
        run = manager.get_run(run_id)
        if not manager.visible_to(role(request), run_id):
            raise ServeError(404, "no_run", f"no run {run_id!r}")
        return run_id, run

    async def get_run(request: Request):
        run_id, run = readable(request)
        if request.query_params.get("ir") not in ("1", "true"):
            run = {k: v for k, v in run.items() if k != "ir"}
        spec = manager.launch_spec(run_id)
        return JSONResponse({"run": run, "launch": {k: v for k, v in spec.items() if k != "mocks"},
                             "active": run_id in manager.tasks, "nodes": store.nodes(run_id),
                             "approvals": store.approvals(run_id, status=None),
                             "questions": store.questions(run_id, status=None),
                             "messages": store.messages(run_id)})

    async def run_events(request: Request):
        run_id, _ = readable(request)
        cursor = request.headers.get("last-event-id") or request.query_params.get("after") or ""
        after = (0, -1)
        if cursor:
            execution, dot, seq = cursor.partition(".")
            if not (dot and execution.isdigit() and seq.isdigit()):
                raise ServeError(400, "bad_cursor", "Last-Event-ID (or after) must look like 2.17")
            after = (int(execution), int(seq))

        async def events():
            async for kind, payload in manager.events(run_id, after):
                if kind == "event":
                    yield sse(payload, ident=f"{payload['execution']}.{payload['seq']}")
                elif kind == "heartbeat":
                    yield ": keep-alive\n\n"
                else:
                    yield sse(payload, event="end")

        return stream(events())

    async def decide(request: Request):
        require(request, presence=True)
        run_id = run_id_of(request)
        data = await body(request, {"decision", "args_hash", "resume"}, {"decision", "args_hash"})
        decision = field(data, "decision", str)
        if decision not in ("approve", "deny"):
            raise ServeError(400, "bad_field", "decision must be approve or deny")
        result = await manager.decide(run_id, request.path_params["node"], decision == "approve",
                                      field(data, "args_hash", str), "app-user",
                                      resume_after=field(data, "resume", bool, True))
        return JSONResponse(result)

    async def answer(request: Request):
        require(request, presence=True)
        run_id = run_id_of(request)
        data = await body(request, {"answer", "args_hash", "decline", "note", "resume"}, {"args_hash"})
        decline = field(data, "decline", bool, False)
        if not decline and "answer" not in data:
            raise ServeError(400, "bad_field", "give an answer, or decline: true")
        note = data.get("note")
        if note is not None and not isinstance(note, str):
            raise ServeError(400, "bad_field", "note must be a string")
        result = await manager.answer(run_id, request.path_params["node"], field(data, "args_hash", str), "app-user",
                                      data.get("answer"), decline, note, field(data, "resume", bool, True))
        return JSONResponse(result)

    async def questions(request: Request):
        require(request, app_only=True)
        pending = store.questions()
        cancelled = {r for r in {q["run_id"] for q in pending} if (store.get_run(r) or {}).get("status") == "cancelled"}
        return JSONResponse({"questions": [q for q in pending if q["run_id"] not in cancelled]})

    async def send_message(request: Request):
        require(request, presence=True)  # it instructs the agent: only the person writes it
        run_id = run_id_of(request)
        data = await body(request, {"text", "to"}, {"text"})
        text = field(data, "text", str)
        if not text.strip() or len(text) > MAX_MESSAGE:
            raise ServeError(400, "bad_field", f"text must be 1 to {MAX_MESSAGE} characters")
        to = data.get("to")
        if to is not None and (not isinstance(to, str) or len(to) > 500):
            raise ServeError(400, "bad_field", "to must name an agent step, such as books")
        return JSONResponse(manager.message(run_id, text, "app-user", to), status_code=202)

    async def ask_run(request: Request):
        """A follow-up about a task that has ended, answered from its run record (ael.followup, decision 0022)."""
        require(request, presence=True)  # it costs a model call, perhaps on the cloud model: only the person asks
        run_id, run = readable(request)
        data = await body(request, {"question"}, {"question"})
        question = field(data, "question", str).strip()
        if not question or len(question) > followup.MAX_QUESTION:
            raise ServeError(400, "bad_field", f"question must be 1 to {followup.MAX_QUESTION} characters")
        if run_id in manager.tasks or run["status"] in ("running", "waiting", "paused"):
            raise ServeError(409, "run_active", "the task has not ended: send it a message instead")
        policy = manager.policy()
        if policy.models is None:
            raise ServeError(409, "no_models", "the profile's policy has no [models] section")
        spec = manager.launch_spec(run_id)
        if spec.get("cloud"):  # the task ran on the person's cloud model: its follow-ups do too
            cloud = manager.cloud_choice(request, {"model": spec["cloud"]["model"]}, roles=(followup.ROLE,))
            policy = manager.cloud_policy(policy, cloud)
        from ..runtime.errors import CapabilityError

        try:
            reply = await asyncio.to_thread(followup.ask, question, run, store.nodes(run_id),
                                            store.questions(run_id, status=None), store.messages(run_id),
                                            policy.models)
        except CapabilityError as exc:
            raise ServeError(502, "model_error", str(exc)) from None
        except ValueError as exc:
            raise ServeError(502, "bad_reply", str(exc)) from None
        return JSONResponse({"run_id": run_id, **reply})

    async def pause_run(request: Request):
        require(request, app_only=True)
        return JSONResponse(manager.pause(run_id_of(request)), status_code=202)

    async def resume_run(request: Request):
        require(request, app_only=True)
        run_id = run_id_of(request)
        data = await body(request, {"force"})
        await manager.resume(run_id, force=field(data, "force", bool, False))
        return JSONResponse({"run_id": run_id}, status_code=202)

    async def cancel_run(request: Request):
        run_id, _ = readable(request)
        status = await manager.cancel(run_id)
        await asyncio.to_thread(stop_run_processes, run_id)  # its dev servers stop with it
        return JSONResponse({"run_id": run_id, "status": status})

    async def replay_run(request: Request):
        require(request, app_only=True)
        return JSONResponse(await manager.replay(run_id_of(request)))

    async def approvals(request: Request):
        require(request, app_only=True)
        pending = store.approvals()
        # a cancelled run's requests wait for a resume, not for a decision
        cancelled = {r for r in {a["run_id"] for a in pending} if (store.get_run(r) or {}).get("status") == "cancelled"}
        return JSONResponse({"approvals": [a for a in pending if a["run_id"] not in cancelled]})

    async def get_policy(request: Request):
        require(request, app_only=True)
        text = profile.policy_path.read_text(encoding="utf-8")
        workspace = memory_section = web_section = accounts_section = integrations = None
        try:
            policy = profile.policy()
            described = policy.describe()
            problem = None
            # the app's own sections, as written, so the app can rewrite them (docs/SECURITY.md, D9)
            workspace = {"folders": policy.workspace_folders, "allow": policy.workspace_allow}
            memory_section = {"watch": [w.to_dict() for w in policy.memory.watches]}
            search = policy.web.search
            # whether workflows can search: the grants cover the provider's endpoint
            granted = search is not None and policy.permissions.allows("web.search", search.endpoint(),
                                                                        str(profile.root))
            web_section = {"search": search.to_dict() if search is not None else None,
                           "search_grants": policy.permissions.grants.get("web.search", []),
                           "search_granted": granted}
            # the accounts as parsed (no secrets are in the policy) and their grants, for Settings → Accounts
            accounts_section = {
                "accounts": {n: {"kind": a.kind, "services": list(a.services), **a.settings}
                             for n, a in sorted(policy.accounts.items())},
                "grants": {s: policy.permissions.grants.get(s, []) for s in PERSONAL_SCOPES},
                "mail": {"daily_limit": policy.mail.daily_limit, "postal_address": policy.mail.postal_address,
                         "unsubscribe": policy.mail.unsubscribe}}
            # API keys (no secrets: whether each is set), MCP servers and their grants, and automations, as
            # parsed, for Settings → API keys and MCP servers and the Automations screen (decision 0014)
            integrations = {
                "keys": {n: k.to_dict() for n, k in sorted(policy.keys.items())},
                "mcp": {n: {**s.to_dict(), "grants": policy.permissions.grants.get(f"mcp.{n}", [])}
                        for n, s in sorted(policy.mcp.servers.items())},
                "triggers": [t.to_dict() for t in policy.triggers.triggers.values()],
                "webhook_port": policy.triggers.webhook_port}
        except PolicyError as exc:
            described, problem = None, str(exc)
        return JSONResponse({"path": str(profile.policy_path), "text": text, "describe": described,
                             "problem": problem, "workspace": workspace, "memory": memory_section,
                             "web": web_section, "accounts": accounts_section, "integrations": integrations})

    async def put_policy(request: Request):
        require(request, presence=True)
        data = await body(request, {"text"}, {"text"})
        text = field(data, "text", str)
        try:
            parsed = tomllib.loads(text)
        except tomllib.TOMLDecodeError as exc:
            raise ServeError(422, "bad_policy", f"invalid TOML: {exc}") from None
        try:
            policy = Policy.from_dict(parsed, base=str(profile.root), source=str(profile.policy_path))
        except (PolicyError, ValueError) as exc:
            raise ServeError(422, "bad_policy", str(exc)) from None
        write_private(profile.policy_path, text)
        return JSONResponse({"path": str(profile.policy_path), "describe": policy.describe()})

    async def models(request: Request):
        require(request, app_only=True)
        policy = manager.policy()
        if policy.models is None:
            return JSONResponse({"roles": [], "allow_remote": False, "remote": []})
        remote = {r.name for r in await asyncio.to_thread(policy.models.remote_roles)}
        roles = [{"name": r.name, "model": r.model, "provider": r.provider, "url": r.url, "describe": r.describe(),
                  "remote": r.name in remote} for r in policy.models.roles.values()]
        if request.query_params.get("check") in ("1", "true"):
            from ..models.client import list_models
            from ..runtime.errors import CapabilityError

            servers: dict[tuple, Any] = {}
            for entry, r in zip(roles, policy.models.roles.values()):
                key = (r.provider, r.url)
                if key not in servers:
                    try:
                        servers[key] = await asyncio.to_thread(list_models, r, policy.models.allow_remote)
                    except CapabilityError as exc:
                        servers[key] = {"type": exc.type, "message": exc.message}
                found = servers[key]
                if isinstance(found, dict):
                    entry["available"], entry["problem"] = False, found
                else:
                    entry["available"] = r.model in found or (":" not in r.model and f"{r.model}:latest" in found)
        return JSONResponse({"roles": roles, "allow_remote": policy.models.allow_remote, "remote": sorted(remote)})

    async def doctor(request: Request):
        require(request, app_only=True)
        from ..doctor import probe

        urls = tuple(request.query_params.getlist("ollama"))
        if len(urls) > 4 or any(len(u) > 200 for u in urls):
            raise ServeError(400, "bad_request", "at most 4 ollama URLs of up to 200 characters")
        data_dir = str(profile.root.parent.parent)
        return JSONResponse(await asyncio.to_thread(probe, data_dir, urls))

    async def on_serve_error(request: Request, exc: ServeError):
        payload = {"error": {"status": exc.status, "code": exc.code, "message": exc.message}, **exc.extra}
        return JSONResponse(payload, status_code=exc.status)

    async def on_http_error(request: Request, exc: HTTPException):
        code = {404: "not_found", 405: "method_not_allowed"}.get(exc.status_code, "http_error")
        return JSONResponse(json.loads(error_body(exc.status_code, code, str(exc.detail))),
                            status_code=exc.status_code, headers=getattr(exc, "headers", None))

    @contextlib.asynccontextmanager
    async def lifespan(app):
        manager.loop = asyncio.get_running_loop()
        browser.install(renderer)
        computer.install(hands)
        browsing.install(windows)
        tokens_mod.install(signins)
        desktop.install(desk)
        if ingest is not None:
            ingest.start()
        await asyncio.to_thread(automations.start)
        if on_ready is not None:
            on_ready()
        try:
            yield
        finally:
            browser.install(None, renderer)
            computer.install(None, hands)
            browsing.install(None, windows)
            tokens_mod.install(None, signins)
            desktop.install(None, desk)
            await asyncio.to_thread(automations.stop)
            if ingest is not None:
                await asyncio.to_thread(ingest.stop)
            await manager.shutdown()
            await asyncio.to_thread(tool_search.stop)
            await asyncio.to_thread(module_servers.POOL.stop_all)
            await asyncio.to_thread(PROCESSES.stop_all)  # the tasks' dev servers
            await asyncio.to_thread(lsp.stop_all)

    routes = [
        Route("/v1/health", health),
        Route("/v1/capabilities", capabilities),
        *search_routes,  # before /v1/capabilities/{name}: a capability's name always has a dot, these none
        Route("/v1/capabilities/{name}", capability),
        Route("/v1/tools", list_tools, methods=["GET"]),
        Route("/v1/tools", save_tool, methods=["POST"]),
        Route("/v1/tools/plan", plan_tool, methods=["POST"]),
        Route("/v1/tools/{name}", get_tool, methods=["GET"]),
        Route("/v1/tools/{name}/versions", tool_versions, methods=["GET"]),
        Route("/v1/tools/{name}/versions/{version}", tool_version, methods=["GET"]),
        Route("/v1/tools/{name}/restore", restore_tool, methods=["POST"]),
        Route("/v1/tools/{name}", delete_tool, methods=["DELETE"]),
        Route("/v1/check", check, methods=["POST"]),
        Route("/v1/compile", compile_, methods=["POST"]),
        Route("/v1/draft", draft, methods=["POST"]),
        Route("/v1/runs", create_run, methods=["POST"]),
        Route("/v1/runs", list_runs, methods=["GET"]),
        Route("/v1/runs/{run_id}", get_run),
        Route("/v1/runs/{run_id}/events", run_events),
        Route("/v1/runs/{run_id}/approvals/{node:path}", decide, methods=["POST"]),
        Route("/v1/runs/{run_id}/questions/{node:path}", answer, methods=["POST"]),
        Route("/v1/runs/{run_id}/messages", send_message, methods=["POST"]),
        Route("/v1/runs/{run_id}/ask", ask_run, methods=["POST"]),
        Route("/v1/runs/{run_id}/pause", pause_run, methods=["POST"]),
        Route("/v1/runs/{run_id}/resume", resume_run, methods=["POST"]),
        Route("/v1/runs/{run_id}/cancel", cancel_run, methods=["POST"]),
        Route("/v1/runs/{run_id}/replay", replay_run, methods=["POST"]),
        Route("/v1/approvals", approvals),
        Route("/v1/questions", questions),
        Route("/v1/policy", get_policy, methods=["GET"]),
        Route("/v1/policy", put_policy, methods=["PUT"]),
        Route("/v1/models", models),
        Route("/v1/doctor", doctor),
        *memory_routes(manager, ingest),
        *browser_routes(renderer),
        *computer_routes(hands),
        *browsing_routes(windows),
        *accounts_routes(signins, profile),
        *mcp_routes(manager),
        *triggers_routes(automations),
        *packs_routes(manager, profile, desk),
        *modules_routes(),
        *keys_routes(manager),
        *connectors_routes(manager),
        *processes_routes(),
        *documents_routes(profile, manager.policy),
    ]
    app = Starlette(routes=routes, lifespan=lifespan,
                    exception_handlers={ServeError: on_serve_error, HTTPException: on_http_error})
    guarded = Guard(app, tokens, allow_origins)
    guarded.manager = manager  # for tests and the CLI
    guarded.renderer = renderer  # for tests
    guarded.computer = hands  # for tests
    guarded.browsing = windows  # for tests
    guarded.accounts = signins  # for tests
    guarded.automations = automations  # for tests
    guarded.desktop = desk  # for tests
    guarded.tool_search = tool_search  # for tests
    guarded.on_stop = (renderer.close, hands.close, windows.close, signins.close, desk.close)  # serve.server.Server calls these first when it stops
    return guarded
