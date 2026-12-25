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
"""
from __future__ import annotations

import asyncio
import logging
import os
import uuid
from datetime import datetime, timezone
from typing import Any, AsyncIterator

from ..capabilities import ManifestError, Registry
from ..mcp import manifest_dir
from ..planner.synth import sample_inputs, synth_bindings
from ..policy import Policy, PolicyError
from ..runtime import BindingError, Bindings, MockProvider, RunOptions, Runtime, replay, resume
from ..runtime.persist import REPLAYABLE
from ..store import StoreError
from ..tools import Tool, ToolLibrary
from .profile import RUN_ID, Profile

log = logging.getLogger("ael.serve")

MODES = ("run", "mock", "dry_run")
FINISHED = ("succeeded", "failed", "cancelled")
HEARTBEAT_S = 15.0
NOWHERE = "/nonexistent"  # the working directory of mock and dry runs: nothing real is read or written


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
        self.background: set[asyncio.Task] = set()
        self._registry: tuple[tuple, Registry, dict[str, Tool]] | None = None
        self.computer = None  # ael.computer.AppComputer: a run that ends ends its computer-use session
        self.library = ToolLibrary(profile.tools_dir)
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
        return bindings, RunOptions(max_workers=policy.max_workers, timeout_ms=policy.timeout_ms,
                                    max_iterations=policy.max_iterations, resources=policy.resources,
                                    policy=policy, approver=None, on_event=on_event, store=self.store,
                                    run_id=run_id, workdir=spec.get("workdir") or str(self.profile.workdir),
                                    memory=self.memory)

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

    def _finished(self, run_id: str, task: asyncio.Task) -> None:
        if self.tasks.get(run_id) is task:
            del self.tasks[run_id]
        if not task.cancelled() and task.exception() is not None:
            exc = task.exception()
            log.error("run %s stopped with %s: %s", run_id, type(exc).__name__, exc)
        self.wake(run_id)
        if self.computer is not None:
            run = self.store.get_run(run_id)
            if run is None or run["status"] != "waiting":  # a pause keeps the session; an end ends it
                self.computer.end(run_id)
        if run_id in self.auto_resume:
            self.auto_resume.discard(run_id)
            run = self.store.get_run(run_id)
            if run is not None and run["status"] == "waiting" and not self.store.approvals(run_id):
                follow_up = self.loop.create_task(self._resume_quietly(run_id))
                self.background.add(follow_up)
                follow_up.add_done_callback(self.background.discard)

    async def _resume_quietly(self, run_id: str) -> None:
        try:
            await self.resume(run_id)
        except ServeError as exc:
            log.warning("run %s was not resumed: %s", run_id, exc.message)

    async def start(self, doc: dict, workflow: str, inputs: dict, mode: str, creator: str,
                    mocks: dict | None = None, workdir: str | None = None) -> str:
        if mode not in MODES:
            raise ServeError(400, "bad_request", f"mode must be one of {', '.join(MODES)}")
        if mode == "dry_run":
            wf = doc["workflows"][workflow]
            inputs = {**sample_inputs(wf, doc.get("types", {})), **inputs}
        run_id = uuid.uuid4().hex[:12]
        spec = {"mode": mode, "creator": creator, "created": now(), "mocks": mocks or None,
                **({"workdir": workdir} if workdir else {})}
        bindings_and_options = lambda on_event: self._prepare(run_id, doc, spec, on_event)  # noqa: E731
        # check the bindings before anything is stored
        bindings_and_options(None)
        self.profile.save_spec(run_id, spec)
        await self._launch(run_id, lambda b, o: Runtime(doc, b, o).run(workflow, inputs), bindings_and_options)
        return run_id

    async def resume(self, run_id: str, force: bool = False) -> None:
        if run_id in self.tasks:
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
            # A paused run: nothing executes it, so it just ends (computer use's Stop cancels the runs it
            # stopped). Its pending approvals stay in the store but are no longer listed; a resume reaches them
            # and asks again.
            self.store.finish_run(run_id, "cancelled", run.get("outputs"),
                                  {"type": "Cancelled", "message": "cancelled while it waited for approval"})
            log.info("run %s cancelled while it waited for approval", run_id)
            self.wake(run_id)
            if self.computer is not None:
                self.computer.end(run_id)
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
        resumed = False
        if resume_after and not self.store.approvals(run_id):
            if run_id in self.tasks:  # still pausing: resume when it stops
                self.auto_resume.add(run_id)
            elif self.get_run(run_id)["status"] == "waiting":
                await self.resume(run_id)
                resumed = True
        return {"run_id": run["run_id"], "node": node, "decision": "approved" if approved else "denied",
                "resumed": resumed}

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
