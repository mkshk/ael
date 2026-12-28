"""A ranked map of a project: its most used definitions, file by file, within a size budget.

The method is the one aider made known (aider.chat/docs/repomap.html): files are nodes of a graph, and a file that
uses a name another file defines gets an edge to it, weighted by how often it uses it. PageRank over that graph
ranks the files; each file's rank is then shared among the definitions others use, and the map lists the best
ones, with their first lines, until the budget is spent. Files the task names (`focus`) start with more weight,
so the map leans towards what they use and what uses them; names the task mentions (`mention`) weigh more too.

Pure Python: a project of a few thousand files ranks in well under a second.
"""
from __future__ import annotations

import math
from collections import defaultdict

from .index import CodeIndex

DAMPING = 0.85
ITERATIONS = 40
COMMON = 3  # a name defined in more files than this is too common to say which one is meant (`init`, `get`)
DEFAULT_BUDGET = 6000  # characters
# Names so common in the languages' own libraries that a use of one says nothing about which file is meant.
BUILTIN = frozenset("""
    __init__ __call__ __enter__ __exit__ __repr__ __str__ __eq__ __hash__ __len__ __iter__ __next__ __getitem__
    abs add all any append apply assert bind bool call catch chr clear close concat copy count debug decode delete
    dict dir dump dumps emit encode endswith entries enumerate error every exists extend fetch filter find flush
    float forEach format from get getattr has hasattr hash id includes index info insert int isinstance
    issubclass items iter join json keys len list load loads log lower map match max min next now object on once
    open ord parse pop print push range read readline reduce remove repr replace resolve reversed round run search
    send set setattr shift slice some sort sorted splice split startswith str strip sum super test then toString
    trim tuple type unshift update upper value values wait warn write zip
""".split())


def pagerank(nodes: list[str], edges: dict[tuple[str, str], float], personal: dict[str, float] | None = None,
             damping: float = DAMPING, iterations: int = ITERATIONS) -> dict[str, float]:
    """PageRank with weighted edges (from, to) and an optional personalization; rank mass of nodes with no way
    out goes back by the personalization."""
    if not nodes:
        return {}
    total = sum(personal.values()) if personal else 0.0
    teleport = {n: (personal.get(n, 0.0) / total if total else 1 / len(nodes)) for n in nodes} if personal \
        else {n: 1 / len(nodes) for n in nodes}
    out: dict[str, list[tuple[str, float]]] = defaultdict(list)
    weight: dict[str, float] = defaultdict(float)
    for (a, b), w in edges.items():
        out[a].append((b, w))
        weight[a] += w
    rank = dict(teleport)
    for _ in range(iterations):
        dangling = sum(rank[n] for n in nodes if weight[n] == 0)
        nxt = {n: (1 - damping) * teleport[n] + damping * dangling * teleport[n] for n in nodes}
        for a, targets in out.items():
            share = damping * rank[a] / weight[a]
            for b, w in targets:
                nxt[b] += share * w
        delta = sum(abs(nxt[n] - rank[n]) for n in nodes)
        rank = nxt
        if delta < 1e-9:
            break
    return rank


def build(index: CodeIndex, focus: list[str] | None = None, mention: list[str] | None = None,
          budget: int = DEFAULT_BUDGET) -> dict:
    """The map: `text` for the model and `files` with their ranked definitions."""
    defs, refs, files = index.graph_rows()
    focus_set = set(focus or [])
    mention_set = {m.lower() for m in (mention or []) if m}
    defined_in: dict[str, set[str]] = defaultdict(set)
    by_file: dict[str, list[tuple[str, str, int, str]]] = defaultdict(list)
    for path, name, kind, line, signature in defs:
        defined_in[name].add(path)
        by_file[path].append((name, kind, line, signature))
    uses: dict[tuple[str, str], float] = defaultdict(float)  # (file, name) -> times used, a member use counting less
    for path, name, kind in refs:
        if name in defined_in and name not in BUILTIN:
            uses[(path, name)] += 0.25 if kind == "member" else 1.0

    edges: dict[tuple[str, str], float] = defaultdict(float)
    edge_names: dict[tuple[str, str], dict[str, float]] = defaultdict(lambda: defaultdict(float))
    for (src, name), count in uses.items():
        targets = defined_in[name] - {src}
        if not targets or len(defined_in[name]) > COMMON:
            continue
        w = math.sqrt(count)
        if name.lower() in mention_set:
            w *= 10
        if len(name) >= 8 and ("_" in name.strip("_") or (name != name.lower() and name != name.upper())):
            w *= 4  # a distinctive name such as `needs_approval` or `CodeIndex` says which definition is meant
        if name.startswith("_"):
            w *= 0.1
        for dst in targets:
            edges[(src, dst)] += w / len(targets)
            edge_names[(src, dst)][name] += w / len(targets)
    nodes = sorted({p for p, _ in files} | {p for pair in edges for p in pair})
    personal = None
    if focus_set or mention_set:
        personal = {n: 1.0 for n in nodes}
        for n in nodes:
            if n in focus_set:
                personal[n] = 100.0
            elif any(name.lower() in mention_set for name, *_ in by_file.get(n, ())):
                personal[n] = 10.0
    rank = pagerank(nodes, dict(edges), personal)

    # A definition's score: the rank that flows to its file along edges for its name, plus a little of the
    # file's own rank so files nobody uses still show their top definitions.
    score: dict[tuple[str, str], float] = defaultdict(float)
    out_weight: dict[str, float] = defaultdict(float)
    for (src, _), w in edges.items():
        out_weight[src] += w
    for (src, dst), names in edge_names.items():
        total = sum(names.values())
        flow = rank[src] * DAMPING * edges[(src, dst)] / max(out_weight[src], 1e-12)
        for name, w in names.items():
            score[(dst, name)] += flow * w / total
    ranked: list[tuple[float, str, str, str, int, str]] = []
    for path, items in by_file.items():
        for name, kind, line, signature in items:
            s = score.get((path, name), 0.0) + rank.get(path, 0.0) * 0.01
            if name.lower() in mention_set:
                s *= 10
            ranked.append((s, path, name, kind, line, signature))
    ranked.sort(key=lambda r: (-r[0], r[1], r[4]))

    chosen: dict[str, list[tuple[int, str, str, str]]] = defaultdict(list)
    used = 0
    for s, path, name, kind, line, signature in ranked:
        entry = f"{line:>5}│ {signature or name}\n"
        cost = len(entry) + (0 if path in chosen else len(path) + 2)
        if used + cost > budget:
            if used == 0:
                continue
            break
        chosen[path].append((line, name, kind, signature))
        used += cost
    order = sorted(chosen, key=lambda p: (focus_set and p not in focus_set, -rank.get(p, 0.0), p))
    text = []
    listed = []
    for path in order:
        items = sorted(chosen[path])
        text.append(f"{path}:")
        text.extend(f"{line:>5}│ {signature or name}" for line, name, _, signature in items)
        listed.append({"path": path, "rank": round(rank.get(path, 0.0), 6),
                       "symbols": [{"name": n, "kind": k, "line": line} for line, n, k, _ in items]})
    without = sorted(p for p, _ in files if p not in chosen)
    return {"text": "\n".join(text), "files": listed, "other_files": len(without), "characters": used}
