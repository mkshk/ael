"""Tool search for the desktop app: `GET /v1/capabilities/search` and `/v1/capabilities/index` (docs/SERVE.md).

The profile's index (`<profile>/.ael/tools-index.sqlite3`) is synced with the run manager's registry (built-in
tools, MCP tools and saved tools) before each search, and embedded in a background thread with the policy's
`embed` role when it has one. Until the embeddings are there, or when the model server is away, a search ranks
by keyword alone; it never waits for a model to load.
"""
from __future__ import annotations

import asyncio
import threading
import time

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .. import readiness
from ..policy import PolicyError
from ..toolindex import (DOMAINS, EFFECTS, MAX_LIMIT, SOURCES, VERBS, Searcher, ToolIndex, ToolIndexError,
                         index_path, policy_embedder)
from .runs import ServeError

MAX_QUERY = 500
RETRY_AFTER_S = 300  # after an embedding failure, the next attempt waits this long (or a POST to /index)


class ToolSearch:
    def __init__(self, manager, path) -> None:
        self.manager, self.path = manager, path
        self._searcher: Searcher | None = None
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.embedding = {"state": "idle", "error": None, "model": None, "failed_at": None}

    def _policy(self):
        try:
            return self.manager.profile.policy()
        except PolicyError:
            return None  # a broken policy: keyword search still works

    def searcher(self) -> tuple[Searcher, object]:
        """The searcher, synced with the current registry and the policy's embed role."""
        registry = self.manager.registry()
        policy = self._policy()
        with self._lock:
            if self._searcher is None:
                try:
                    self._searcher = Searcher(ToolIndex(self.path))
                except ToolIndexError as exc:
                    raise ServeError(503, "ToolIndexUnavailable", str(exc)) from None
            searcher = self._searcher
            searcher.embed, searcher.model = policy_embedder(policy) if policy is not None else (None, None)
            searcher.ensure(registry, key=self.manager.registry_key())
        return searcher, policy

    def start_embedding(self, searcher: Searcher, force: bool = False) -> None:
        """Embed what the index lacks, in a thread, unless that is running or failed a short while ago."""
        if searcher.embed is None or not searcher.model:
            return
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            failed = self.embedding["failed_at"]
            if not force and failed is not None and time.monotonic() - failed < RETRY_AFTER_S:
                return
            if not searcher.index.pending(searcher.model):
                self.embedding.update(state="done", error=None, model=searcher.model)
                return
            self.embedding.update(state="running", error=None, model=searcher.model)
            embed, model = searcher.embed, searcher.model
            self._thread = threading.Thread(target=self._embed, args=(searcher.index, embed, model),
                                            name="ael-tool-index", daemon=True)
            self._thread.start()

    def _embed(self, index: ToolIndex, embed, model: str) -> None:
        try:
            index.embed_pending(embed, model, should_stop=self._stop.is_set)
            self.embedding.update(state="done", error=None, failed_at=None)
        except Exception as exc:  # noqa: BLE001 - a model server that is away or refuses: keyword search goes on
            self.embedding.update(state="failed", error=str(exc)[:300], failed_at=time.monotonic())

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=10)
        with self._lock:
            if self._searcher is not None:
                self._searcher.index.close()
                self._searcher = None

    def status(self, searcher: Searcher) -> dict:
        state = {k: v for k, v in self.embedding.items() if k != "failed_at"}
        return {**searcher.index.status(searcher.model), "embedding": state if searcher.model else
                {"state": "off", "error": None, "model": None}}


def _values(request: Request, key: str, allowed: tuple[str, ...]) -> list[str]:
    out = []
    for raw in request.query_params.getlist(key):
        out += [v for v in raw.split(",") if v]
    unknown = sorted(set(out) - set(allowed))
    if unknown:
        raise ServeError(400, "bad_query", f"{key} must be among {', '.join(allowed)}; got {', '.join(unknown)}")
    return out


def tools_search_routes(manager, profile) -> tuple[list[Route], ToolSearch]:
    from .app import require

    search = ToolSearch(manager, index_path(profile.root))

    async def find(request: Request):
        q = request.query_params
        query = q.get("q", "")
        if len(query) > MAX_QUERY:
            raise ServeError(400, "bad_query", f"q is at most {MAX_QUERY} characters")
        try:
            limit = int(q.get("limit", 20))
        except ValueError:
            raise ServeError(400, "bad_query", "limit must be a whole number") from None
        if not 1 <= limit <= MAX_LIMIT:
            raise ServeError(400, "bad_query", f"limit must be 1 to {MAX_LIMIT}")
        filters = {"domains": _values(request, "domain", DOMAINS), "verbs": _values(request, "verb", VERBS),
                   "effects": _values(request, "effect", EFFECTS), "sources": _values(request, "source", SOURCES)}
        ready_only = q.get("ready", "") in ("1", "true")

        def run():
            searcher, policy = search.searcher()
            search.start_embedding(searcher)
            hits, mode = searcher.search(query, limit=MAX_LIMIT if ready_only else limit, **filters)
            registry = manager.registry()
            out = []
            for hit in hits:
                spec = registry.resolve(hit.record["name"])
                status = readiness.status(spec.requirements if spec else None, policy)
                if ready_only and status["state"] != "ready":
                    continue
                out.append({**hit.to_dict(), "status": status})
            return {"query": query, "mode": mode, "results": out[:limit]}

        try:
            return JSONResponse(await asyncio.to_thread(run))
        except ToolIndexError as exc:
            raise ServeError(400, "bad_query", str(exc)) from None

    async def index_status(request: Request):
        def run():
            searcher, _ = search.searcher()
            search.start_embedding(searcher)
            return search.status(searcher)

        return JSONResponse(await asyncio.to_thread(run))

    async def index_embed(request: Request):
        require(request, app_only=True)

        def run():
            searcher, _ = search.searcher()
            search.start_embedding(searcher, force=True)
            return search.status(searcher)

        return JSONResponse(await asyncio.to_thread(run))

    routes = [
        Route("/v1/capabilities/search", find, methods=["GET"]),
        Route("/v1/capabilities/index", index_status, methods=["GET"]),
        Route("/v1/capabilities/index", index_embed, methods=["POST"]),
    ]
    return routes, search
