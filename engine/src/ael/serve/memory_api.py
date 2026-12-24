"""`/v1/memory`: the Memory screen's view of the memory index (ael.memory) and the watched folders (ael.ingest).

Every endpoint needs the app token: memories hold the person's documents and what agents kept. Watched folders
are not changed here: they live in the policy (`[[memory.watch]]`), which changes only through PUT /v1/policy
with the user-presence token. See docs/SERVE.md.
"""
from __future__ import annotations

import asyncio
from typing import Any

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .runs import ServeError

MAX_ITEMS = 500
MAX_QUERY = 2000
STATUS = {"MemoryUnavailable": 503, "EmbeddingModelChanged": 409, "InvalidCollection": 400, "InvalidItem": 400,
          "InputTooLong": 400, "ModelUnavailable": 409, "ModelError": 502}


def problem(exc) -> ServeError:
    kind = getattr(exc, "type", "MemoryError")
    message = getattr(exc, "message", None) or str(exc)
    return ServeError(STATUS.get(kind, 500), kind, message)


def memory_routes(manager, ingest) -> list[Route]:
    from ..memory import MemoryError_, PostgresMemory, check_collection
    from .app import body, field, require

    def index():
        if manager.memory is None:
            raise ServeError(503, "MemoryUnavailable", manager.memory_error or "the memory index is not open")
        return manager.memory

    def collection_of(request: Request) -> str:
        try:
            return check_collection(request.path_params["name"])
        except MemoryError_ as exc:
            raise problem(exc) from None

    def embed(text: str) -> tuple[list[float], str]:
        from ..capabilities.impl.vector import embed_texts
        from ..runtime.bindings import CallContext
        from ..runtime.errors import AELRuntimeError

        policy = manager.policy()
        ctx = CallContext("memory-screen", "search", "memory.search", 1, models=policy.models, policy=policy)
        try:
            vectors, model = embed_texts(ctx, "embed", [text])
        except AELRuntimeError as exc:
            raise problem(exc) from None
        return vectors[0], model

    async def overview(request: Request):
        require(request, app_only=True)
        watches = ingest.status() if ingest is not None else {"watches": [], "watch_error": None}
        if manager.memory is None:
            return JSONResponse({"available": False, "error": manager.memory_error, "backend": None,
                                 "collections": [], **watches})
        backend = "postgres" if isinstance(manager.memory, PostgresMemory) else "sqlite"
        collections = await asyncio.to_thread(manager.memory.collections)
        for c in collections:
            c["agent"] = c["name"][len("agent."):] if c["name"].startswith("agent.") else None
        return JSONResponse({"available": True, "error": None, "backend": backend, "collections": collections,
                             **watches})

    async def list_items(request: Request):
        require(request, app_only=True)
        memory, name = index(), collection_of(request)
        q = request.query_params
        try:
            offset, limit = int(q.get("offset", 0)), int(q.get("limit", 50))
        except ValueError:
            raise ServeError(400, "bad_query", "offset and limit must be whole numbers") from None
        if offset < 0 or not 1 <= limit <= MAX_ITEMS:
            raise ServeError(400, "bad_query", f"offset must be 0 or more, limit 1 to {MAX_ITEMS}")
        found = await asyncio.to_thread(memory.collection, name)
        if found is None:
            raise ServeError(404, "no_collection", f"no memory collection {name!r}")
        items = await asyncio.to_thread(memory.items, name, offset, limit, q.get("source"))
        sources = await asyncio.to_thread(memory.sources, name)
        return JSONResponse({"collection": found, "items": items, "offset": offset, "sources": sources})

    async def search(request: Request):
        require(request, app_only=True)
        memory, name = index(), collection_of(request)
        data = await body(request, {"query", "top_k", "source"}, {"query"})
        query = field(data, "query", str).strip()
        top_k = field(data, "top_k", int, 10)
        if not query or len(query) > MAX_QUERY:
            raise ServeError(400, "bad_field", f"query must be 1 to {MAX_QUERY} characters")
        if not 1 <= top_k <= 100:
            raise ServeError(400, "bad_field", "top_k must be 1 to 100")
        if await asyncio.to_thread(memory.collection, name) is None:
            raise ServeError(404, "no_collection", f"no memory collection {name!r}")
        vector, model = await asyncio.to_thread(embed, query)
        try:
            hits = await asyncio.to_thread(memory.search, name, model, vector, top_k, None,
                                           field(data, "source", str))
        except MemoryError_ as exc:
            raise problem(exc) from None
        return JSONResponse({"collection": name, "hits": hits})

    async def edit_item(request: Request):
        require(request, app_only=True)
        memory, name = index(), collection_of(request)
        data = await body(request, {"text"}, {"text"})
        text = field(data, "text", str)
        ident = request.path_params["item"]
        old = await asyncio.to_thread(memory.item, name, ident)
        if old is None:
            raise ServeError(404, "no_item", f"no item {ident!r} in {name!r}")
        if not text.strip():
            raise ServeError(400, "bad_field", "text is empty: delete the item instead")
        vector, model = await asyncio.to_thread(embed, text)
        item: dict[str, Any] = {"id": ident, "text": text, "source": old["source"], "metadata": old["metadata"]}
        try:
            await asyncio.to_thread(memory.upsert, name, model, [item], [vector])
        except MemoryError_ as exc:
            raise problem(exc) from None
        return JSONResponse(await asyncio.to_thread(memory.item, name, ident))

    async def delete_items(request: Request):
        require(request, app_only=True)
        memory, name = index(), collection_of(request)
        data = await body(request, {"ids", "source"})
        ids, source = field(data, "ids", list), field(data, "source", str)
        if (ids is None) == (source is None):
            raise ServeError(400, "bad_field", "give ids or source, not both")
        if ids is not None and (len(ids) > MAX_ITEMS or not all(isinstance(i, str) for i in ids)):
            raise ServeError(400, "bad_field", f"ids must be at most {MAX_ITEMS} strings")
        deleted = await asyncio.to_thread(memory.delete, name, ids, source)
        return JSONResponse({"collection": name, "deleted": deleted})

    async def drop(request: Request):
        require(request, app_only=True)
        memory, name = index(), collection_of(request)
        if not await asyncio.to_thread(memory.drop, name):
            raise ServeError(404, "no_collection", f"no memory collection {name!r}")
        return JSONResponse({"collection": name, "deleted": True})

    return [
        Route("/v1/memory", overview, methods=["GET"]),
        Route("/v1/memory/collections/{name}", list_items, methods=["GET"]),
        Route("/v1/memory/collections/{name}", drop, methods=["DELETE"]),
        Route("/v1/memory/collections/{name}/search", search, methods=["POST"]),
        Route("/v1/memory/collections/{name}/delete", delete_items, methods=["POST"]),
        Route("/v1/memory/collections/{name}/items/{item}", edit_item, methods=["PUT"]),
    ]
