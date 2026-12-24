"""vector.rank ranks vectors by cosine similarity to a query: pure and deterministic (ties keep index order).

vector.index and vector.search use the run's memory index (ael.memory) and the policy's embed role. Their
grants name collections: `memory.write` for index, `memory.read` for search."""
from __future__ import annotations

import math

from ...runtime.errors import CapabilityError


def rank(args: dict, ctx) -> list[dict]:
    query, vectors = args["query"], args["vectors"]
    top_k, min_score = args.get("top_k", 5), args.get("min_score")
    if top_k < 1:
        raise CapabilityError("top_k must be at least 1", type="InvalidArgument", retryable=False)
    qn = math.sqrt(sum(x * x for x in query))
    scored = []
    for i, vec in enumerate(vectors):
        if len(vec) != len(query):
            raise CapabilityError(f"vector {i} has {len(vec)} dimensions, the query {len(query)}",
                                  type="DimensionMismatch", retryable=False)
        vn = math.sqrt(sum(x * x for x in vec))
        score = sum(a * b for a, b in zip(query, vec)) / (qn * vn) if qn and vn else 0.0
        if min_score is None or score >= min_score:
            scored.append((-round(score, 12), i, score))
    scored.sort()
    return [{"index": i, "score": round(score, 6)} for _, i, score in scored[:top_k]]


# ------------------------------------------------------------ the memory index (ael.memory)
ITEM_FIELDS = ("text", "source", "id", "metadata")
EMBED_BATCH = 64  # texts per embedding call, within the role's max_input_chars


def _memory(ctx):
    index = getattr(ctx, "memory", None)
    if index is None:
        raise CapabilityError(f"{ctx.capability} needs the memory index, and this run has none open: run it with "
                              "`ael run` or the desktop app (a run with --no-store has no memory)",
                              type="MemoryUnavailable", retryable=False)
    return index


def _failure(exc) -> CapabilityError:
    return CapabilityError(str(exc), type=exc.type, retryable=exc.type == "MemoryUnavailable")


def embed_texts(ctx, role_name: str, texts: list[str]) -> tuple[list[list[float]], str]:
    """Embeddings for `texts` with the policy's role, in batches that fit the role's input limit. Returns the
    vectors and the model a collection records (the role's configured model)."""
    from ...models import client
    from .llm import _setup

    config, role = _setup(ctx, role_name, [])
    vectors: list[list[float]] = []
    batch: list[str] = []
    size = 0
    for text in texts + [None]:
        if text is not None and len(text) > role.max_input_chars:
            raise CapabilityError(f"a text has {len(text)} characters; role {role.name} accepts at most "
                                  f"{role.max_input_chars} (models.max_input_chars): chunk it first (document.chunk)",
                                  type="InputTooLong", retryable=False)
        if batch and (text is None or len(batch) >= EMBED_BATCH or size + len(text) > role.max_input_chars):
            got, model, used = client.embed(role, batch, allow_remote=config.allow_remote)
            ctx.log("model call", role=role.name, model=model, input_tokens=used, texts=len(batch))
            vectors.extend(got)
            batch, size = [], 0
        if text is not None:
            batch.append(text)
            size += len(text)
    return vectors, role.model


def _item(raw: dict) -> dict:
    item = {k: raw.get(k) for k in ITEM_FIELDS if raw.get(k) is not None}
    extra = {k: v for k, v in raw.items() if k not in ITEM_FIELDS and v is not None}
    if extra:  # a chunk's index, start and end
        item["metadata"] = {**extra, **(item.get("metadata") or {})}
    return item


def index(args: dict, ctx) -> dict:
    from ...memory import MemoryError_, check_collection, item_id
    from .llm import _setup

    memory = _memory(ctx)
    try:
        name = check_collection(args["collection"])
    except MemoryError_ as exc:
        raise _failure(exc) from None
    items = [_item(i) for i in args["items"]]
    replace = args.get("replace_source")
    role = args.get("role") or "embed"
    model = _setup(ctx, role, [])[1].model if items else ""
    try:  # items stored already with the same text, source and metadata are not embedded again
        same = memory.unchanged(name, model, items) if items else set()
    except MemoryError_ as exc:
        raise _failure(exc) from None
    fresh = [i for i in items if (i.get("id") or item_id(i.get("text", ""), i.get("source"))) not in same]
    vectors, _ = embed_texts(ctx, role, [i["text"] for i in fresh]) if fresh else ([], model)
    try:
        count, removed = memory.upsert(name, model, fresh, vectors, replace_source=replace, keep=same)
    except MemoryError_ as exc:
        raise _failure(exc) from None
    found = memory.collection(name)
    ctx.log("memory", collection=name, indexed=count, unchanged=len(same), removed=removed)
    return {"collection": name, "indexed": count, "unchanged": len(same), "removed": removed,
            "model": (found or {}).get("model", model), "dimensions": (found or {}).get("dimensions", 0)}


def search(args: dict, ctx) -> list[dict]:
    from ...memory import MemoryError_, check_collection

    memory = _memory(ctx)
    top_k = args.get("top_k", 5)
    if top_k < 1:
        raise CapabilityError("top_k must be at least 1", type="InvalidArgument", retryable=False)
    try:
        name = check_collection(args["collection"])
    except MemoryError_ as exc:
        raise _failure(exc) from None
    if memory.collection(name) is None:
        return []
    vectors, model = embed_texts(ctx, args.get("role") or "embed", [args["query"]])
    try:
        return memory.search(name, model, vectors[0], top_k, args.get("min_score"), args.get("source"))
    except MemoryError_ as exc:
        raise _failure(exc) from None
