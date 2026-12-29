"""How well the tool index finds the right tool (`ael tools eval`, and a test in CI).

Two sets:
  - labelled queries (tool_search_eval.json): a request and the tools that would do it. Measured: recall at 1, 5
    and 10 (the share of queries with an expected tool in the top k) and the mean reciprocal rank (MRR, of the
    first expected tool within the top 10).
  - held-out tasks: the planner's eval tasks and the packs' workflows, written before the catalogs existed. A
    task needs several tools; coverage at k is the share of the tools it needs (any of the alternatives) that
    the top k holds, averaged over the tasks.
"""
from __future__ import annotations

import json
import re
import statistics
import time
from importlib import resources
from pathlib import Path

from .toolindex import Searcher


def labelled() -> list[dict]:
    return json.loads(resources.files("ael").joinpath("tool_search_eval.json").read_text(encoding="utf-8"))["queries"]


def connector_queries() -> list[dict]:
    """Requests for a connector's operations: {"q", "expect", "connected"?} (connector_search_eval.json)."""
    return json.loads(resources.files("ael").joinpath("connector_search_eval.json").read_text(encoding="utf-8"))[
        "queries"]


def planner_tasks() -> list[dict]:
    """{"q", "need": [[alternatives], ...], "from"} for each planner eval task."""
    data = json.loads(resources.files("ael.planner").joinpath("eval_tasks.json").read_text(encoding="utf-8"))
    return [{"q": t["task"], "need": [u.split("|") for u in t["uses"]], "from": f"planner:{t['id']}"}
            for t in data["tasks"]]


WORKFLOW = re.compile(r"^workflow\s+(\w+)", re.M)


def pack_tasks(folder: str | Path) -> list[dict]:
    """One task per workflow of the packs below `folder`: its description, and the capabilities it uses."""
    out = []
    for path in sorted(Path(folder).glob("*/workflows/*.ael")):
        src = path.read_text(encoding="utf-8")
        starts = [m.start() for m in WORKFLOW.finditer(src)] + [len(src)]
        for begin, end in zip(starts, starts[1:]):
            body = src[begin:end]
            name = WORKFLOW.match(body).group(1)
            desc = re.search(r'description\s*[:=]?\s*"([^"]+)"', body)
            uses = sorted(set(re.findall(r"\buse\s+([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)", body)) - {"workflow"})
            uses = [u for u in uses if not u.startswith("workflow.")]
            if desc and uses:
                out.append({"q": desc.group(1), "need": [[u] for u in uses], "from": f"pack:{path.parts[-3]}/{name}"})
    return out


def evaluate(searcher: Searcher, queries: list[dict], tasks: list[dict], **search_kw) -> dict:
    """Recall, MRR and coverage. Searches are as a task's are with no connector account connected (`connected`
    empty), unless the caller says otherwise: a connector's tools take part only where a query names its service."""
    search_kw.setdefault("connected", ())
    ks = (1, 5, 10)
    found = {k: 0 for k in ks}
    reciprocal, misses, times, modes = [], [], [], set()
    for item in queries:
        started = time.perf_counter()
        hits, mode = searcher.search(item["q"], limit=10, **search_kw)
        times.append((time.perf_counter() - started) * 1000)
        modes.add(mode)
        names = [h.record["name"] for h in hits]
        rank = next((i for i, n in enumerate(names, 1) if n in item["expect"]), None)
        for k in ks:
            found[k] += rank is not None and rank <= k
        reciprocal.append(1 / rank if rank else 0.0)
        if rank != 1:
            misses.append({"q": item["q"], "expect": item["expect"], "rank": rank, "got": names[:5]})
    coverage = {10: [], 20: []}
    task_misses = []
    for task in tasks:
        hits, mode = searcher.search(task["q"], limit=20, **search_kw)
        modes.add(mode)
        names = [h.record["name"] for h in hits]
        for k in coverage:
            top = set(names[:k])
            coverage[k].append(sum(1 for alts in task["need"] if top & set(alts)) / len(task["need"]))
        lost = [alts for alts in task["need"] if not set(names[:10]) & set(alts)]
        if lost:
            task_misses.append({"q": task["q"], "from": task["from"], "missing": lost})
    n = max(1, len(queries))
    return {
        "mode": "hybrid" if "hybrid" in modes else "keyword",
        "queries": len(queries),
        "recall": {f"@{k}": round(found[k] / n, 4) for k in ks},
        "mrr": round(sum(reciprocal) / n, 4),
        "tasks": len(tasks),
        "coverage": {f"@{k}": round(statistics.fmean(v), 4) if v else None for k, v in coverage.items()},
        "search_ms": {"mean": round(statistics.fmean(times), 3) if times else None,
                      "p95": round(sorted(times)[int(0.95 * (len(times) - 1))], 3) if times else None},
        "misses": misses,
        "task_misses": task_misses,
    }


def evaluate_connectors(searcher: Searcher, queries: list[dict]) -> dict:
    """Recall and MRR on requests for connector operations, each searched as its person would: with the account
    it says it has (`connected`), or none (the request names its service)."""
    ks = (1, 5, 10)
    found = {k: 0 for k in ks}
    reciprocal, misses = [], []
    for item in queries:
        hits, _ = searcher.search(item["q"], limit=10, connected=tuple(item.get("connected", ())))
        names = [h.record["name"] for h in hits]
        rank = next((i for i, n in enumerate(names, 1) if n in item["expect"]), None)
        for k in ks:
            found[k] += rank is not None and rank <= k
        reciprocal.append(1 / rank if rank else 0.0)
        if rank != 1:
            misses.append({"q": item["q"], "expect": item["expect"], "rank": rank, "got": names[:5]})
    n = max(1, len(queries))
    return {"queries": len(queries), "unnamed": sum(1 for q in queries if q.get("connected")),
            "recall": {f"@{k}": round(found[k] / n, 4) for k in ks}, "mrr": round(sum(reciprocal) / n, 4),
            "misses": misses}
