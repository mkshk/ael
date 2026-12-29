"""Runs started through `ael serve`.

The server owns one run store per profile and executes runs as asyncio tasks in its own event loop.
Every runtime event is already written to the store as it happens (`ael.runtime`); this module only
wakes the SSE streams that wait on a run, so the store stays the single source of events and a
client that reconnects with `Last-Event-ID` misses nothing.

Launch modes:
    run       the real implementations (plus optional mock overrides), under the profile's policy;
              effects the policy guards pause the run until an approval arrives through the API
    mock      only the given mocks; every scope granted, no approvals, no model roles: nothing real
              is called
    dry_run   synthesized results for every capability (as `ael run --dry-run`); nothing is touched

A pack's workflow (`start_pack`) runs under the pack's own grants only (`Policy.for_pack`, decision 0015,
item 6): its launch spec names the pack and the manifest hash it was granted with, and both are checked again
whenever the run is prepared, so a resumed run never gets more than the grant it started under.
"""
from __future__ import annotations

import asyncio
import dataclasses
import logging
import os
import uuid
from datetime import datetime, timezone
from typing import Any, AsyncIterator

from ..capabilities import ManifestError, Registry
from ..mcp import manifest_dir
from ..packs import ID as PACK_ID, PackError, PackStore, entry, prompt_inputs
from ..planner.synth import sample_inputs, synth_bindings
from ..policy import Policy, PolicyError
from .. import person
from ..runtime import BindingError, Bindings, MockProvider, RunOptions, Runtime, replay, resume
from ..runtime.control import Control
from ..runtime.persist import REPLAYABLE
from ..store import StoreError
from ..tools import Tool, ToolLibrary
from .profile import RUN_ID, Profile

log = logging.getLogger("ael.serve")

MODES = ("run", "mock", "dry_run")
FINISHED = ("succeeded", "failed", "cancelled")
HEARTBEAT_S = 15.0
NOWHERE = "/nonexistent"  # the working directory of mock and dry runs: nothing real is read or written
# A task run on the person's cloud model (docs/decisions/0022, item 3): the models the app offers, the roles that
# switch for that one run, and the variable that holds the person's Anthropic key (set by the app, as for Settings).
CLOUD_MODELS = ("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2")
CLOUD_ROLES = ("orchestrator", "agent")
CLOUD_KEY_ENV = "AEL_KEY_ANTHROPIC"


class ServeError(Exception):
    """An API error: HTTP status, a stable code for clients, a message for people."""

    def __init__(self, status: int, code: str, message: str, **extra: Any):
        super().__init__(message)
        self.status, self.code, self.message, self.extra = status, code, message, extra


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _mtime(path: str) -> tuple[int, int] | None:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return st.st_mtime_ns, st.st_size


def scopes_of(doc: dict) -> set[str]:
    return {p["scope"] for c in doc["capabilities"].values() for p in c.get("permissions", [])}


class RunManager:
    def __init__(self, profile: Profile, store, manifests: list[str] | None = None, memory=None):
        self.profile = profile
        self.store = store
        self.memory = memory  # ael.memory.MemoryIndex, or None when it could not be opened
        self.memory_error: str | None = None  # why it could not be opened
        self.manifests = list(manifests or [])
        self.tasks: dict[str, asyncio.Task] = {}
        self.watchers: dict[str, set[asyncio.Event]] = {}
        self.auto_resume: set[str] = set()  # decided while the run was still pausing: resume once it stops
        self.control = Control()  # pauses the person asked for
        self.background: set[asyncio.Task] = set()
        self._registry: tuple[tuple, Registry, dict[str, Tool]] | None = None
        self.computer = None  # ael.computer.AppComputer: a run that ends ends its computer-use session
        self.browsing = None  # ael.browsing.AppBrowsing: a run that ends closes its browser window
        self.library = ToolLibrary(profile.tools_dir)
        self.packs = PackStore(profile.packs_dir)
        self.loop: asyncio.AbstractEventLoop | None = None

    # ---------------------------------------------------------------- policy and registry
    def policy(self) -> Policy:
        try:
            return self.profile.policy()
        except PolicyError as exc:
            raise ServeError(409, "bad_policy", str(exc)) from None

    def manifest_files(self) -> list[str]:
        """--manifest files, and the synced manifests of the policy's MCP servers."""
        try:
            policy = self.profile.policy()
        except PolicyError:
            policy = None  # checking still works; runs report the broken policy
        mcp: list[str] = []
        if policy is not None:
            folder = manifest_dir(policy.base or str(self.profile.root))
            mcp = [str(folder / f"{n}.json") for n in policy.mcp.servers if (folder / f"{n}.json").is_file()]
        return self.manifests + mcp

    def base_registry(self) -> Registry:
        """The contracts without the saved tools: built-in, --manifest and MCP manifests."""
        try:
            return Registry.default(self.manifest_files())
        except ManifestError as exc:
            raise ServeError(500, "bad_manifest", f"bad capability manifest: {exc}") from None

    def registry(self) -> Registry:
        """The base contracts plus the saved tools of the profile that compile. Cached until one of those
        files (or the policy) changes."""
        return self._load()[0]

    def tools(self) -> dict[str, Tool]:
        """Every saved tool, by name, with its problems when it does not compile."""
        return self._load()[1]

    def registry_key(self) -> tuple:
        """What the cached registry was built from (file names and times): it changes when the registry does."""
        self._load()
        return self._registry[0] if self._registry is not None else ()

    def forget_registry(self) -> None:
        self._registry = None

    def _load(self) -> tuple[Registry, dict[str, Tool]]:
        files = self.manifest_files()
        key = tuple((f, _mtime(f)) for f in [str(self.profile.policy_path), *files,
                                              *map(str, self.library.files())])
        if self._registry is not None and self._registry[0] == key:
            return self._registry[1], self._registry[2]
        registry = self.base_registry()
        tools = self.library.load_into(registry)
        self._registry = (key, registry, tools)
        return registry, tools

    # ---------------------------------------------------------------- store access
    def get_run(self, run_id: str) -> dict:
        if not RUN_ID.fullmatch(run_id):
            raise ServeError(404, "no_run", f"no run {run_id!r}")
        try:
            run = self.store.get_run(run_id)
        except StoreError:
            run = None
        if run is None or run["run_id"] != run_id:  # the store also matches prefixes; the API does not
            raise ServeError(404, "no_run", f"no run {run_id!r}")
        return run

    def launch_spec(self, run_id: str) -> dict:
        return self.profile.load_spec(run_id) or {"mode": "run", "creator": "app", "mocks": None}

    def visible_to(self, role: str, run_id: str) -> bool:
        return role == "app" or self.launch_spec(run_id).get("creator") == role

    # ---------------------------------------------------------------- events
    def wake(self, run_id: str) -> None:
        for flag in self.watchers.get(run_id, ()):
            flag.set()

    def _on_event(self, run_id: str, started: asyncio.Event | None):
        loop = self.loop

        def on_event(ev: dict) -> None:  # may be called from worker threads (capability logs)
            def deliver() -> None:
                if started is not None and ev["event"] == "run_started":
                    started.set()
                self.wake(run_id)

            try:
                loop.call_soon_threadsafe(deliver)
            except RuntimeError:  # the server has shut down; the event is in the store already
                pass

        return on_event

    async def events(self, run_id: str, after: tuple[int, int] = (0, -1)) -> AsyncIterator[tuple[str, dict]]:
        """Stored events after position `after` (execution, seq), then new ones as they happen.

        Ends with ("end", {...}) once the run has finished and nothing executes it; a waiting run keeps the
        stream open. Yields ("heartbeat", {}) every HEARTBEAT_S seconds of silence."""
        flag = asyncio.Event()
        self.watchers.setdefault(run_id, set()).add(flag)
        execution, seq = after
        try:
            while True:
                flag.clear()
                rows = self.store.events_after(run_id, execution, seq)
                for row in rows:
                    execution, seq = row["execution"], row["seq"]
                    yield "event", row
                if rows:
                    continue
                run = self.store.get_run(run_id)
                if run is None or (run["status"] in FINISHED and run_id not in self.tasks):
                    yield "end", {"run_id": run_id, "status": run["status"] if run else None}
                    return
                try:
                    await asyncio.wait_for(flag.wait(), HEARTBEAT_S)
                except asyncio.TimeoutError:
                    yield "heartbeat", {}
        finally:
            flags = self.watchers.get(run_id)
            if flags is not None:
                flags.discard(flag)
                if not flags:
                    del self.watchers[run_id]

    # ---------------------------------------------------------------- launching
    def _prepare(self, run_id: str, doc: dict, spec: dict, on_event) -> tuple[Bindings, RunOptions]:
        mode = spec["mode"]
        try:
            if mode == "dry_run":
                policy = Policy.permissive(scopes_of(doc))
                return synth_bindings(doc), RunOptions(policy=policy, dry_run=True, workdir=NOWHERE,
                                                       on_event=on_event, store=self.store, run_id=run_id)
            bindings = Bindings()
            if mode == "run":
                bindings.bind_contracts(doc["capabilities"])
            if spec.get("mocks"):
                MockProvider(spec["mocks"]).bind_into(bindings)
        except BindingError as exc:
            raise ServeError(422, "bad_binding", str(exc)) from None
        if mode == "mock":
            return bindings, RunOptions(policy=Policy.permissive(scopes_of(doc)), workdir=NOWHERE,
                                        on_event=on_event, store=self.store, run_id=run_id)
        policy = self.policy()
        if spec.get("pack"):
            policy = self.pack_policy(policy, spec["pack"])
        if spec.get("cloud"):
            policy = self.cloud_policy(policy, spec["cloud"])
        grants = person.start_grant_set(spec["grants"]) if spec.get("grants") else None
        return bindings, RunOptions(max_workers=policy.max_workers, timeout_ms=policy.timeout_ms,
                                    max_iterations=policy.max_iterations, resources=policy.resources,
                                    policy=policy, approver=None, on_event=on_event, store=self.store,
                                    run_id=run_id, workdir=spec.get("workdir") or str(self.profile.workdir),
                                    memory=self.memory, control=self.control, tools=self.tool_finder(policy),
                                    grants=grants)

    async def _launch(self, run_id: str, coro_factory, bindings_and_options) -> None:
        started = asyncio.Event()
        bindings, options = bindings_and_options(self._on_event(run_id, started))
        try:
            coro = coro_factory(bindings, options)
        except ValueError as exc:  # an invalid IR document
            raise ServeError(422, "bad_ir", str(exc)) from None
        task = self.loop.create_task(coro, name=f"ael-run-{run_id}")
        self.tasks[run_id] = task
        task.add_done_callback(lambda t: self._finished(run_id, t))
        waiter = self.loop.create_task(started.wait())
        await asyncio.wait({task, waiter}, return_when=asyncio.FIRST_COMPLETED)
        waiter.cancel()
        if not started.is_set():
            exc = task.exception() if task.done() and not task.cancelled() else None
            raise ServeError(409, "not_started", f"the run did not start: {exc}" if exc else "the run did not start")

    def tool_finder(self, policy: Policy):
        """What loop agents search for tools with (ael.runtime.loop): this server's tool index. None when there
        is no index (a Python without FTS5): `search` then finds nothing, and says so."""
        search = getattr(self, "tool_search", None)  # serve.tools_api.ToolSearch, set by the app
        if search is None:
            return None
        from ..runtime.loop import ToolFinder, connected_services

        def find(query: str, limit: int) -> list[str]:
            searcher, _ = search.searcher()
            hits, _mode = searcher.search(query, limit=limit, connected=connected_services(policy))
            return [h.record["name"] for h in hits]

        return ToolFinder(find, self.registry)

    def waiting_on_person(self, run_id: str) -> bool:
        return bool(self.store.approvals(run_id) or self.store.questions(run_id))

    def _finished(self, run_id: str, task: asyncio.Task) -> None:
        if self.tasks.get(run_id) is task:
            del self.tasks[run_id]
        self.control.clear(run_id)
        self._stopped_writing(run_id)
        if not task.cancelled() and task.exception() is not None:
            exc = task.exception()
            log.error("run %s stopped with %s: %s", run_id, type(exc).__name__, exc)
        self.wake(run_id)
        run = self.store.get_run(run_id) if self.computer is not None or self.browsing is not None else None
        if run is None or run["status"] != "waiting":  # a pause keeps the session and the window; an end ends them
            for hub in (self.computer, self.browsing):
                if hub is not None:
                    hub.end(run_id)
        if run_id in self.auto_resume:
            self.auto_resume.discard(run_id)
            run = self.store.get_run(run_id)
            if run is not None and run["status"] == "waiting" and not self.waiting_on_person(run_id):
                follow_up = self.loop.create_task(self._resume_quietly(run_id))
                self.background.add(follow_up)
                follow_up.add_done_callback(self.background.discard)

    @staticmethod
    def _stopped_writing(run_id: str) -> None:
        """Its task is over: the documents it was writing no longer show it writing (ael.documents)."""
        try:
            from ..documents.store import Documents
        except ImportError:  # no pycrdt: no documents
            return
        try:
            Documents.stopped_writing(run_id)
        except Exception:  # noqa: BLE001 (presence is a courtesy)
            log.exception("could not clear run %s from the documents it wrote", run_id)

    async def _resume_quietly(self, run_id: str) -> None:
        try:
            await self.resume(run_id)
        except ServeError as exc:
            log.warning("run %s was not resumed: %s", run_id, exc.message)

    def pack_policy(self, policy: Policy, pack: dict) -> Policy:
        """The policy a pack run gets: only the pack's grants, and only while the installed pack is the one the
        grant was given for and the one the run started with."""
        grant = policy.packs.get(pack.get("id"))
        if grant is None:
            raise ServeError(409, "pack_not_granted", f"pack {pack.get('id')} is not granted: grant what it asks "
                             "for on the Packs screen; until then its workflows run as mock and dry runs only")
        if grant.sha256 != pack.get("sha256"):
            raise ServeError(409, "pack_changed", f"pack {pack['id']} was granted again since this run started: "
                             "start a new run")
        try:
            self.packs.verified(pack["id"], grant.sha256)
        except PackError as exc:
            raise ServeError(409, "pack_changed", str(exc), problems=exc.problems[:20]) from None
        return policy.for_pack(pack["id"])

    def pack_workflow(self, pack_id: str, workflow: str | None, mode: str) -> tuple[dict, str, dict, dict]:
        """An installed pack's workflow, compiled by this server: (IR, workflow name, its prompt inputs, the
        spec's pack entry). A real run needs the pack's grant, for the pack as it is installed now."""
        from .app import compile_source, pick_workflow

        grant = None
        if mode == "run":
            grant = self.policy().packs.get(pack_id)
            if grant is None:
                raise ServeError(409, "pack_not_granted", f"pack {pack_id} is not granted: grant what it asks for "
                                 "on the Packs screen; until then its workflows run as mock and dry runs only")
        if not PACK_ID.fullmatch(pack_id or "") or not self.packs.folder(pack_id).is_dir():
            raise ServeError(404, "no_pack", f"no installed pack {pack_id!r}; see GET /v1/packs")
        try:
            pack = self.packs.verified(pack_id, grant.sha256 if grant else None)
        except PackError as exc:
            raise ServeError(409, "pack_changed", str(exc), problems=exc.problems[:20]) from None
        names = [w.get("workflow") for w in pack.manifest.get("workflows", []) if isinstance(w, dict)]
        if workflow is None:
            if len(names) != 1:
                raise ServeError(422, "which_workflow", f"pack {pack_id} has several workflows "
                                 f"({', '.join(map(str, names))}): name one in `workflow`")
            workflow = names[0]
        found = entry(pack, workflow)
        if found is None:
            raise ServeError(404, "no_workflow", f"pack {pack_id} has no workflow {workflow!r}; it has "
                             f"{', '.join(map(str, names))}")
        doc, diagnostics = compile_source(pack.text(found["file"]), self.registry())
        if doc is None:
            raise ServeError(422, "invalid_source", f"{found['file']} of pack {pack_id} does not compile with this "
                             "engine", ok=False, diagnostics=diagnostics)
        pick_workflow(doc, workflow)
        return doc, workflow, prompt_inputs(pack, workflow), {"id": pack_id, "sha256": pack.sha256,
                                                              "version": pack.version, "file": found["file"]}

    async def start_pack(self, pack_id: str, workflow: str | None, inputs: dict, mode: str, creator: str,
                         mocks: dict | None = None) -> tuple[str, str]:
        """Starts a pack's workflow; its prompt files fill the inputs the caller leaves out. Returns (run id,
        workflow)."""
        doc, workflow, prompts, pack = self.pack_workflow(pack_id, workflow, mode)
        run_id = await self.start(doc, workflow, {**prompts, **inputs}, mode, creator, mocks, pack=pack)
        return run_id, workflow

    # ---------------------------------------------------------------- one task on the cloud model
    def cloud_choice(self, request, raw: Any, roles: tuple[str, ...] = CLOUD_ROLES) -> dict | None:
        """The person's choice to run one task on their cloud model ({"model": ...}), checked: it needs the
        presence token (only the person makes it, on the task's plan card) and a saved key. None: no choice."""
        if raw is None:
            return None
        from .app import require

        require(request, presence=True)
        if not isinstance(raw, dict) or set(raw) != {"model"} or raw["model"] not in CLOUD_MODELS:
            raise ServeError(400, "bad_field", f"cloud must be {{\"model\": one of {', '.join(CLOUD_MODELS)}}}")
        if not os.environ.get(CLOUD_KEY_ENV):
            raise ServeError(409, "no_cloud_key", "save your Anthropic API key in Settings → Models first")
        return {"model": raw["model"], "roles": list(roles)}

    def cloud_policy(self, policy: Policy, cloud: dict) -> Policy:
        """`policy` with the chosen roles on the person's cloud model, for one run or one draft. The policy file is
        not changed: every other run keeps its own roles, and the local-only check stays for every other role."""
        from ..models.config import DEFAULT_URLS, Role

        if policy.models is None:
            raise ServeError(409, "no_models", "the profile's policy has no [models] section")
        base = policy.models.role("default") if "default" in policy.models.roles else None
        roles = dict(policy.models.roles)
        for name in cloud["roles"]:
            roles[name] = Role(name=name, model=cloud["model"], provider="anthropic", url=DEFAULT_URLS["anthropic"],
                               options={}, api_key_env=CLOUD_KEY_ENV, allow_remote=True,
                               max_input_chars=base.max_input_chars if base else 24000,
                               timeout_s=base.timeout_s if base else 300.0)
        return dataclasses.replace(policy, models=dataclasses.replace(policy.models, roles=roles))

    async def start(self, doc: dict, workflow: str, inputs: dict, mode: str, creator: str,
                    mocks: dict | None = None, workdir: str | None = None, pack: dict | None = None,
                    grants: dict | None = None, cloud: dict | None = None) -> str:
        if mode not in MODES:
            raise ServeError(400, "bad_request", f"mode must be one of {', '.join(MODES)}")
        if mode == "dry_run":
            wf = doc["workflows"][workflow]
            inputs = {**sample_inputs(wf, doc.get("types", {})), **inputs}
        run_id = uuid.uuid4().hex[:12]
        if cloud is not None and mode != "run":
            raise ServeError(400, "bad_request", "cloud is for real runs: a dry run calls no model")
        spec = {"mode": mode, "creator": creator, "created": now(), "mocks": mocks or None,
                **({"workdir": workdir} if workdir else {}), **({"pack": pack} if pack else {}),
                **({"grants": grants} if grants else {}), **({"cloud": cloud} if cloud else {})}
        bindings_and_options = lambda on_event: self._prepare(run_id, doc, spec, on_event)  # noqa: E731
        # check the bindings before anything is stored
        bindings_and_options(None)
        self.profile.save_spec(run_id, spec)
        await self._launch(run_id, lambda b, o: Runtime(doc, b, o).run(workflow, inputs), bindings_and_options)
        return run_id

    async def resume(self, run_id: str, force: bool = False) -> None:
        if run_id in self.tasks:
            if self.control.paused(run_id):  # asked to pause, not yet paused: it just goes on
                self.control.clear(run_id)
                return
            raise ServeError(409, "active", f"run {run_id} is executing")
        run = self.get_run(run_id)
        if run["mode"] == "replay":
            raise ServeError(409, "not_resumable", f"run {run_id} is a replay; replays are not resumed")
        if run["status"] == "succeeded":
            raise ServeError(409, "not_resumable", f"run {run_id} already succeeded")
        if run["status"] == "running" and not force:
            raise ServeError(409, "marked_running", f"run {run_id} is marked running, but this server is not "
                             "executing it. If the process that ran it is gone, resume with force")
        spec = self.launch_spec(run_id)
        if spec.get("mode") not in MODES:
            raise ServeError(409, "not_resumable", f"run {run_id} cannot be resumed")

        def factory(b: Bindings, o: RunOptions):
            return resume(self.store, run_id, b, o, force=force)

        await self._launch(run_id, factory, lambda on_event: self._prepare(run_id, run["ir"], spec, on_event))

    async def cancel(self, run_id: str) -> str:
        run = self.get_run(run_id)
        task = self.tasks.get(run_id)
        if task is None and run["status"] == "waiting":
            # A run that waits (for an approval, an answer, or after a pause): nothing executes it, so it just
            # ends (computer use's Stop cancels the runs it stopped). Its pending approvals and questions stay in
            # the store but are no longer listed; a resume reaches them and asks again.
            self.store.finish_run(run_id, "cancelled", run.get("outputs"),
                                  {"type": "Cancelled", "message": "cancelled while it waited"})
            log.info("run %s cancelled while it waited", run_id)
            self.wake(run_id)
            for hub in (self.computer, self.browsing):
                if hub is not None:
                    hub.end(run_id)
            return "cancelled"
        if task is None:
            raise ServeError(409, "not_active", f"run {run_id} is not executing")
        task.cancel()
        await asyncio.wait({task}, timeout=30)
        return self.get_run(run_id)["status"]

    async def decide(self, run_id: str, node: str, approved: bool, args_hash: str, by: str,
                     resume_after: bool = True) -> dict:
        run = self.get_run(run_id)
        if not self.store.decide(run_id, node, approved, by, args_hash=args_hash):
            current = self.store.approval(run_id, node)
            if current is None:
                raise ServeError(404, "no_approval", f"run {run_id} has no approval request for {node!r}")
            if current["status"] != "pending":
                raise ServeError(409, "already_decided", f"{node} was already {current['status']}")
            raise ServeError(409, "args_changed", "the request's arguments are not the ones you saw; review it "
                             "again (GET the run) and decide with its current args_hash")
        resumed = await self._continue(run_id, resume_after)
        return {"run_id": run["run_id"], "node": node, "decision": "approved" if approved else "denied",
                "resumed": resumed}

    async def _continue(self, run_id: str, resume_after: bool) -> bool:
        """After a decision or an answer: resume the run once nothing else waits for the person."""
        if not resume_after or self.waiting_on_person(run_id):
            return False
        if run_id in self.tasks:  # still pausing: resume when it stops
            self.auto_resume.add(run_id)
            return False
        if self.get_run(run_id)["status"] == "waiting":
            await self.resume(run_id)
            return True
        return False

    async def answer(self, run_id: str, node: str, args_hash: str, by: str, answer=None, decline: bool = False,
                     note: str | None = None, resume_after: bool = True) -> dict:
        """The person's answer to a human.* question, checked (ael.person) before it is stored."""
        run = self.get_run(run_id)
        q = self.store.question(run_id, node)
        if q is None:
            raise ServeError(404, "no_question", f"run {run_id} has no question at {node!r}")
        if q["status"] != "pending":
            raise ServeError(409, "already_answered", f"{node} was already {q['status']}")
        if q["args_hash"] != args_hash:
            raise ServeError(409, "args_changed", "the question is not the one you saw; GET the run and answer the "
                             "current one with its args_hash")
        if note is not None and len(note) > 2000:
            raise ServeError(400, "bad_field", "note is at most 2000 characters")
        value = None
        if not decline:
            try:
                value, _grants = person.check_answer(q["capability"], q["request"], answer, base=run["workdir"],
                                                     policy=self.policy(), scopes=self.registry().scopes())
            except person.AnswerError as exc:
                raise ServeError(422, "bad_answer", str(exc)) from None
        if not self.store.answer(run_id, node, "declined" if decline else "answered", value, by, args_hash, note):
            raise ServeError(409, "already_answered", f"{node} was answered meanwhile")
        resumed = await self._continue(run_id, resume_after)
        return {"run_id": run["run_id"], "node": node, "status": "declined" if decline else "answered",
                "resumed": resumed}

    def message(self, run_id: str, text: str, by: str, to: str | None = None) -> dict:
        """Something the person writes into a task: queued until a loop agent's next turn takes it."""
        run = self.get_run(run_id)
        if run["status"] in FINISHED:
            raise ServeError(409, "finished", f"run {run_id} has {run['status']}: start a follow-up task instead")
        seq = self.store.add_message(run_id, text, by, to)
        self.wake(run_id)
        return {"run_id": run_id, "seq": seq, "status": "queued"}

    def pause(self, run_id: str) -> dict:
        self.get_run(run_id)
        if run_id not in self.tasks:
            raise ServeError(409, "not_active", f"run {run_id} is not executing")
        self.control.pause(run_id)
        return {"run_id": run_id, "status": "pausing"}

    async def replay(self, run_id: str) -> dict:
        run = self.get_run(run_id)
        if run["status"] not in REPLAYABLE:
            raise ServeError(409, "not_replayable", f"run {run_id} is {run['status']}; only succeeded or failed "
                             "runs can be replayed")
        new: dict[str, str] = {}
        loop = self.loop

        def on_event(ev: dict) -> None:
            def deliver() -> None:
                if ev["event"] == "run_started":
                    new["id"] = ev["run_id"]
                    self.profile.save_spec(ev["run_id"], {"mode": "replay", "creator": "app", "created": now(),
                                                          "parent_run_id": run_id})
                if "id" in new:
                    self.wake(new["id"])

            try:
                loop.call_soon_threadsafe(deliver)
            except RuntimeError:
                pass

        try:
            report = await replay(self.store, run_id, RunOptions(on_event=on_event))
        except StoreError as exc:
            raise ServeError(409, "not_replayable", str(exc)) from None
        return report.to_dict()

    async def shutdown(self) -> None:
        """Cancel what is executing; those runs end `cancelled` and can be resumed later."""
        tasks = list(self.tasks.values())
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.wait(tasks, timeout=10)
