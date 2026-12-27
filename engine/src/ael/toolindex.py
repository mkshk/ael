"""The tool index: every capability the registry offers, searchable by words and by meaning.

Each capability becomes a record: its contract, its roster metadata and its catalog (domain, verb, objects, tags,
phrases, when to use it; see docs/CAPABILITIES.md). Capabilities without a catalog (MCP tools, saved tools,
extra manifests) get one derived from their name, effect and description. The records live in a SQLite file
with an FTS5 table (BM25, words stemmed by the Porter stemmer) and, when the policy has an `embed` model role,
one embedding per record. A search ranks both ways and merges the two rankings by reciprocal rank fusion; with
no embeddings it is a keyword search.

The file holds derived data only. `sync()` brings it in line with a registry by each record's content hash, so
a changed tool is re-indexed and re-embedded and an unchanged one is not; deleting the file loses nothing. It is
`<profile>/.ael/tools-index.sqlite3`, left out of backups, and stays SQLite when the run store is Postgres.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
import threading
import time
from array import array
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable

from .capabilities.contract import DOMAINS, VERBS, CapabilitySpec

SCHEMA = 1
INDEX_FILE = "tools-index.sqlite3"
RRF_K = 60  # reciprocal rank fusion: score = sum of 1 / (RRF_K + rank), as in Cormack et al. 2009
CANDIDATES = 50  # each ranking contributes its top this many to the fusion
KEYWORD_WEIGHT = 0.33  # the keyword ranking's weight when there is a meaning ranking too: chosen on half the eval set
MAX_LIMIT = 100
# BM25 weights of the FTS5 columns, in their order: a word in the name or the title counts most
COLUMNS = ("name", "title", "phrases", "tags", "description", "use_when")
WEIGHTS = (6.0, 4.0, 3.0, 2.5, 1.5, 1.0)
SOURCES = ("builtin", "mcp", "tool", "manifest")
EFFECTS = ("read", "write", "external", "irreversible")
TEXT_VERSION = 1  # bump when embed_text() changes, so every record is embedded again

# Words that say nothing about which tool is wanted.
STOP = frozenset("""a an the to of in on at by for from into onto with without about as and or but if then than
so not no is are was were be been being am do does did done can could should would will shall may might must
i me my mine we us our you your it its this that these those there here what which who whom whose when where
why how all any each every some such please want need like get got make let lets help just also very much
many more most other another one ones thing things something way using use""".split())

# A few words people use for what the catalogs call otherwise. Porter stemming already joins inflections
# (rename, renames, renaming); these join different words, and British and American spellings.
SYNONYMS: dict[str, tuple[str, ...]] = {
    "remove": ("delete",), "erase": ("delete",), "trash": ("delete",), "rm": ("delete",),
    "rename": ("move",), "relocate": ("move",), "mv": ("move",),
    "directory": ("folder",), "directories": ("folder",), "dir": ("folder",),
    "email": ("mail",), "emails": ("mail",), "e-mail": ("mail",), "inbox": ("mail",),
    "spreadsheet": ("csv", "table", "xlsx"), "excel": ("xlsx", "spreadsheet"), "sheet": ("table", "spreadsheet"),
    "photo": ("image",), "photos": ("image",), "picture": ("image",), "pictures": ("image",),
    "movie": ("video",), "clip": ("video",), "mp4": ("video",),
    "website": ("web", "page", "site"), "webpage": ("web", "page"), "url": ("web", "page"), "link": ("url",),
    "summarize": ("summarise", "summary"), "summarise": ("summarize", "summary"), "tldr": ("summary",),
    "organize": ("organise",), "organise": ("organize",), "analyze": ("analyse",), "analyse": ("analyze",),
    "color": ("colour",), "colour": ("color",),
    "doc": ("document",), "docs": ("document",),
    "zip": ("archive", "compress"), "unzip": ("extract", "archive"),
    "grep": ("search", "text"), "lookup": ("search",), "look": ("search",),
    "run": ("execute",), "execute": ("run",), "script": ("code",), "python": ("code",),
    "screenshot": ("screen",), "click": ("mouse",), "keystroke": ("keyboard",),
    "meeting": ("event", "calendar"), "appointment": ("event", "calendar"),
    "remind": ("notify",), "reminder": ("notify",), "alert": ("notify",),
    "checksum": ("hash",), "sha256": ("hash",), "md5": ("hash",),
    "deploy": ("hosting", "publish"), "host": ("hosting",), "publish": ("deploy",),
}

# The query instruction and document prefix an embedding model expects, by a part of its name. Qwen3-Embedding
# takes an instruction for the query only; nomic-embed-text takes a prefix on both sides.
EMBED_PREFIXES: tuple[tuple[str, str, str], ...] = (
    ("qwen3-embedding", "Instruct: Given a task a person wants done, retrieve the tool that does it\nQuery: ", ""),
    ("nomic-embed", "search_query: ", "search_document: "),
    ("mxbai-embed", "Represent this sentence for searching relevant passages: ", ""),
)

# A capability without a catalog: its verb, from the words of its name, else from its effect.
VERB_WORDS = {
    "create": ("create", "add", "new", "make", "insert", "upload", "generate", "write", "save"),
    "read": ("get", "read", "fetch", "list", "show", "view", "download", "describe", "info", "status", "retrieve"),
    "update": ("update", "edit", "set", "modify", "patch", "rename", "move", "change", "replace"),
    "delete": ("delete", "remove", "destroy", "drop", "cancel", "archive", "purge"),
    "search": ("search", "find", "query", "lookup", "match"),
    "run": ("run", "execute", "start", "trigger", "deploy", "build", "invoke", "call"),
    "send": ("send", "email", "notify", "message", "post", "publish", "reply"),
    "transform": ("convert", "transform", "format", "parse", "render", "translate", "summarize", "extract"),
}
EFFECT_VERBS = {"read": "read", "write": "update", "irreversible": "delete", "external": "send"}


class ToolIndexError(Exception):
    pass


@dataclass
class Hit:
    record: dict
    score: float
    keyword_rank: int | None
    meaning_rank: int | None

    def to_dict(self) -> dict:
        r = self.record
        matched = [m for m, rank in (("keyword", self.keyword_rank), ("meaning", self.meaning_rank)) if rank]
        return {"name": r["name"], "version": r["version"], "title": r["title"], "summary": r["summary"],
                "category": r["category"], "icon": r["icon"], "domain": r["domain"], "verb": r["verb"],
                "effect": r["effect"], "source": r["source"], "score": round(self.score, 6), "matched": matched}


# ---------------------------------------------------------------- records


def source_of(spec: CapabilitySpec) -> str:
    if spec.name.startswith("mcp."):
        return "mcp"
    if spec.is_tool:
        return "tool"
    return "builtin" if spec.source.startswith("builtin:") else "manifest"


def _words(name: str) -> list[str]:
    return [w for w in re.split(r"[._\-\s]+", name.lower()) if w]


def derived_catalog(spec: CapabilitySpec) -> dict:
    """A catalog for a capability that has none: an MCP tool, a saved tool or a manifest of the user's."""
    source = source_of(spec)
    words = _words(spec.name)[1:] if source in ("mcp", "tool") else _words(spec.name)
    if source == "mcp":
        words = words[1:]  # mcp.<server>.<tool>: the server's name is a tag, not a verb
    verb = next((v for w in words for v, ws in VERB_WORDS.items() if w in ws), EFFECT_VERBS.get(spec.effect, "run"))
    tags = [w for w in _words(spec.name) if w not in ("mcp", "tool")][:12]
    first = re.split(r"(?<=[.!?])\s", spec.description.strip(), maxsplit=1)[0][:200]
    return {"domain": {"mcp": "mcp", "tool": "tools"}.get(source, "tools"), "verb": verb, "objects": [],
            "tags": tags, "phrases": [], "use_when": first, "avoid_when": "", "examples": []}


def record(spec: CapabilitySpec) -> dict:
    """The searchable record of one capability. Its JSON, hashed, decides whether the index must update it."""
    catalog = spec.catalog or derived_catalog(spec)
    ui = spec.ui or {}
    source = source_of(spec)
    summary = ui.get("summary") or re.split(r"(?<=[.!?])\s", spec.description.strip(), maxsplit=1)[0][:160]
    return {
        "name": spec.name, "version": spec.version, "source": source,
        "title": ui.get("display_name") or spec.name, "summary": summary, "description": spec.description,
        "category": ui.get("category") or {"mcp": "mcp", "tool": "tools"}.get(source, "other"),
        "icon": ui.get("icon") or "", "effect": spec.effect, "idempotent": spec.idempotent,
        "domain": catalog["domain"], "verb": catalog["verb"], "objects": list(catalog.get("objects") or []),
        "tags": list(catalog.get("tags") or []), "phrases": list(catalog.get("phrases") or []),
        "use_when": catalog.get("use_when") or "", "avoid_when": catalog.get("avoid_when") or "",
        "examples": list(catalog.get("examples") or []), "derived": spec.catalog is None,
        "inputs": [{"name": p.name, "type": p.type_text, "required": p.required,
                    **({"default": p.default} if not p.required and p.default is not None else {}),
                    **({"description": p.description} if p.description else {})} for p in spec.inputs.values()],
        "output": spec.output_text,
        "permissions": [{"scope": p.scope, **({"target": p.target} if p.target else {})} for p in spec.permissions],
    }


def records(specs: Iterable[CapabilitySpec]) -> list[dict]:
    """One record per capability name: the newest version, as the registry resolves a name without a pin."""
    newest: dict[str, CapabilitySpec] = {}
    for spec in specs:
        have = newest.get(spec.name)
        if have is None or tuple(map(int, spec.version.split("."))) > tuple(map(int, have.version.split("."))):
            newest[spec.name] = spec
    return [record(s) for _, s in sorted(newest.items())]


def content_hash(rec: dict) -> str:
    return hashlib.sha256(json.dumps(rec, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def _fts_row(rec: dict) -> tuple[str, ...]:
    notes = [e.get("note", "") for e in rec["examples"] if isinstance(e, dict)]
    return (" ".join([rec["name"], *_words(rec["name"])]), rec["title"],
            "\n".join(rec["phrases"] + [n for n in notes if n]),
            " ".join(rec["tags"] + rec["objects"] + [rec["domain"], rec["verb"]]),
            rec["description"], rec["use_when"])


def embed_text(rec: dict) -> str:
    """What a record's embedding is made from: what it does and how people ask for it, not its parameters."""
    parts = [f"{rec['title']} ({rec['name']}): {rec['summary']}.", rec["description"]]
    if rec["use_when"]:
        parts.append(f"Use it {rec['use_when'][0].lower()}{rec['use_when'][1:]}")
    if rec["phrases"]:
        parts.append("For example: " + "; ".join(rec["phrases"]) + ".")
    return " ".join(parts)[:2000]


def prefixes(model: str) -> tuple[str, str]:
    """(query prefix, document prefix) for an embedding model."""
    low = model.lower()
    for part, query, document in EMBED_PREFIXES:
        if part in low:
            return query, document
    return "", ""


# ---------------------------------------------------------------- queries


TOKEN = re.compile(r"[\w][\w.+#-]*", re.UNICODE)


def terms(query: str) -> list[str]:
    """The words of a query worth matching, with their synonyms: at most 32."""
    out: list[str] = []
    for raw in TOKEN.findall(query.lower()):
        word = raw.strip(".-")
        if not word or word in STOP or (len(word) < 2 and not word.isdigit()):
            continue
        for w in (word, *SYNONYMS.get(word, ())):
            if w not in out:
                out.append(w)
    return out[:32]


def fts_query(words: list[str]) -> str:
    """An FTS5 query that matches any of the words. Each is a quoted string, so no word is FTS5 syntax."""
    return " OR ".join('"' + w.replace('"', '""') + '"' for w in words)


def _unit(vector: Iterable[float]) -> array:
    values = array("f", (float(v) for v in vector))
    norm = math.sqrt(math.fsum(v * v for v in values))
    if not values or not math.isfinite(norm) or norm == 0:
        raise ToolIndexError("an embedding is empty, zero or not finite")
    return array("f", (v / norm for v in values))


_sumprod = getattr(math, "sumprod", None)  # Python 3.12; 3.11 adds up a generator


def _dot(a, b) -> float:
    return _sumprod(a, b) if _sumprod is not None else sum(x * y for x, y in zip(a, b))


# ---------------------------------------------------------------- the index


def index_path(base: str | os.PathLike[str]) -> Path:
    return Path(base) / ".ael" / INDEX_FILE


def has_fts5() -> bool:
    con = sqlite3.connect(":memory:")
    try:
        con.execute("CREATE VIRTUAL TABLE t USING fts5(x)")
        return True
    except sqlite3.OperationalError:
        return False
    finally:
        con.close()


class ToolIndex:
    """One SQLite file (or memory, for tests). Thread-safe: every call holds the index's lock."""

    def __init__(self, path: str | os.PathLike[str] | None = None) -> None:
        self.path = str(path) if path is not None else ":memory:"
        if path is not None:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._con = sqlite3.connect(self.path, check_same_thread=False, timeout=10)
        self._con.row_factory = sqlite3.Row
        self._vectors: dict[str, tuple[int, dict[str, array]]] = {}  # model -> (generation, name -> unit vector)
        self._records: tuple[int, dict[str, dict]] | None = None
        try:
            self._setup()
        except sqlite3.DatabaseError as exc:
            self._con.close()
            raise ToolIndexError(f"cannot open the tool index {self.path}: {exc}") from None

    def _setup(self) -> None:
        con = self._con
        if self.path != ":memory:":
            con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA synchronous=NORMAL")
        con.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        row = con.execute("SELECT value FROM meta WHERE key = 'schema'").fetchone()
        if row is not None and int(row[0]) != SCHEMA:  # derived data: start again rather than migrate
            for table in ("tools", "tools_fts", "embeddings"):
                con.execute(f"DROP TABLE IF EXISTS {table}")
            con.execute("DELETE FROM meta")
        con.execute("""CREATE TABLE IF NOT EXISTS tools (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, source TEXT NOT NULL, domain TEXT NOT NULL,
            verb TEXT NOT NULL, effect TEXT NOT NULL, hash TEXT NOT NULL, record TEXT NOT NULL)""")
        try:
            con.execute(f"CREATE VIRTUAL TABLE IF NOT EXISTS tools_fts USING fts5({', '.join(COLUMNS)}, "
                        "tokenize = 'porter unicode61 remove_diacritics 2')")
        except sqlite3.OperationalError as exc:
            raise ToolIndexError(f"this Python's SQLite has no FTS5 ({exc}); AEL's own Python has it") from None
        con.execute("""CREATE TABLE IF NOT EXISTS embeddings (
            name TEXT NOT NULL, model TEXT NOT NULL, hash TEXT NOT NULL, vector BLOB NOT NULL,
            PRIMARY KEY (name, model))""")
        con.execute("INSERT OR IGNORE INTO meta VALUES ('schema', ?)", (str(SCHEMA),))
        con.execute("INSERT OR IGNORE INTO meta VALUES ('generation', '0')")
        con.commit()

    def close(self) -> None:
        with self._lock:
            self._con.close()

    def _generation(self) -> int:
        return int(self._con.execute("SELECT value FROM meta WHERE key = 'generation'").fetchone()[0])

    # -------------------------------------------------------- keeping it up to date

    def sync(self, recs: list[dict]) -> dict:
        """Make the index hold exactly `recs`: add new records, replace changed ones, remove the rest."""
        with self._lock:
            con = self._con
            have = {r["name"]: (r["id"], r["hash"]) for r in con.execute("SELECT id, name, hash FROM tools")}
            added = updated = removed = 0
            wanted = set()
            with con:
                for rec in recs:
                    name, digest = rec["name"], content_hash(rec)
                    wanted.add(name)
                    row = (rec["source"], rec["domain"], rec["verb"], rec["effect"], digest,
                           json.dumps(rec, ensure_ascii=False))
                    if name not in have:
                        cur = con.execute("INSERT INTO tools (name, source, domain, verb, effect, hash, record) "
                                          "VALUES (?, ?, ?, ?, ?, ?, ?)", (name, *row))
                        con.execute(f"INSERT INTO tools_fts (rowid, {', '.join(COLUMNS)}) VALUES (?, ?, ?, ?, ?, ?, ?)",
                                    (cur.lastrowid, *_fts_row(rec)))
                        added += 1
                    elif have[name][1] != digest:
                        rowid = have[name][0]
                        con.execute("UPDATE tools SET source = ?, domain = ?, verb = ?, effect = ?, hash = ?, "
                                    "record = ? WHERE id = ?", (*row, rowid))
                        con.execute("DELETE FROM tools_fts WHERE rowid = ?", (rowid,))
                        con.execute(f"INSERT INTO tools_fts (rowid, {', '.join(COLUMNS)}) VALUES (?, ?, ?, ?, ?, ?, ?)",
                                    (rowid, *_fts_row(rec)))
                        updated += 1
                for name, (rowid, _) in have.items():
                    if name not in wanted:
                        con.execute("DELETE FROM tools WHERE id = ?", (rowid,))
                        con.execute("DELETE FROM tools_fts WHERE rowid = ?", (rowid,))
                        con.execute("DELETE FROM embeddings WHERE name = ?", (name,))
                        removed += 1
                if added or updated or removed:
                    con.execute("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'generation'")
                    con.execute("INSERT OR REPLACE INTO meta VALUES ('synced_at', ?)", (str(int(time.time())),))
            return {"added": added, "updated": updated, "removed": removed, "total": len(wanted)}

    def pending(self, model: str) -> list[tuple[str, str, str]]:
        """(name, text to embed, its hash) of the records that have no embedding from `model` for their content."""
        with self._lock:
            rows = self._con.execute(
                "SELECT t.name, t.hash, t.record, e.hash AS done FROM tools t "
                "LEFT JOIN embeddings e ON e.name = t.name AND e.model = ? ORDER BY t.name", (model,)).fetchall()
        _, document = prefixes(model)
        out = []
        for row in rows:
            want = f"{row['hash']}:{TEXT_VERSION}"
            if row["done"] != want:
                out.append((row["name"], document + embed_text(json.loads(row["record"])), want))
        return out

    def store(self, model: str, items: list[tuple[str, str, list[float]]]) -> int:
        """Keep embeddings: (name, the hash pending() gave, vector). A record that changed meanwhile is skipped."""
        with self._lock, self._con:
            current = {r["name"]: r["hash"] for r in self._con.execute("SELECT name, hash FROM tools")}
            kept = 0
            for name, digest, vector in items:
                if current.get(name) is None or f"{current[name]}:{TEXT_VERSION}" != digest:
                    continue
                self._con.execute("INSERT OR REPLACE INTO embeddings VALUES (?, ?, ?, ?)",
                                  (name, model, digest, _unit(vector).tobytes()))
                kept += 1
            if kept:
                self._con.execute("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'generation'")
            return kept

    def embed_pending(self, embed: Callable[[list[str]], tuple[list[list[float]], str]], model: str,
                      batch: int = 32, should_stop: Callable[[], bool] = lambda: False) -> int:
        """Embed every pending record with `embed(texts) -> (vectors, model)`, `batch` at a time."""
        todo, done = self.pending(model), 0
        for start in range(0, len(todo), batch):
            if should_stop():
                break
            chunk = todo[start:start + batch]
            vectors, _ = embed([text for _, text, _ in chunk])
            done += self.store(model, [(name, digest, v) for (name, _, digest), v in zip(chunk, vectors)])
        return done

    # -------------------------------------------------------- reading

    def _all_records(self) -> dict[str, dict]:
        generation = self._generation()
        if self._records is None or self._records[0] != generation:
            rows = self._con.execute("SELECT name, record FROM tools").fetchall()
            self._records = (generation, {r["name"]: json.loads(r["record"]) for r in rows})
        return self._records[1]

    def _model_vectors(self, model: str) -> dict[str, array]:
        generation = self._generation()
        cached = self._vectors.get(model)
        if cached is None or cached[0] != generation:
            vectors = {}
            for row in self._con.execute("SELECT name, vector FROM embeddings WHERE model = ?", (model,)):
                v = array("f")
                v.frombytes(row["vector"])
                vectors[row["name"]] = v
            cached = (generation, vectors)
            self._vectors = {model: cached}  # one model at a time is the common case
        return cached[1]

    def describe(self, name: str) -> dict | None:
        with self._lock:
            return self._all_records().get(name)

    def status(self, model: str | None = None) -> dict:
        with self._lock:
            con = self._con
            total = con.execute("SELECT COUNT(*) FROM tools").fetchone()[0]
            by_source = {r[0]: r[1] for r in con.execute("SELECT source, COUNT(*) FROM tools GROUP BY source")}
            embedded = con.execute("SELECT COUNT(*) FROM embeddings e JOIN tools t ON t.name = e.name "
                                   "WHERE e.model = ? AND e.hash = t.hash || ':' || ?",
                                   (model or "", str(TEXT_VERSION))).fetchone()[0] if model else 0
            synced = con.execute("SELECT value FROM meta WHERE key = 'synced_at'").fetchone()
            return {"tools": total, "by_source": by_source, "model": model, "embedded": embedded,
                    "synced_at": int(synced[0]) if synced else None}

    def search(self, query: str, *, limit: int = 10, domains: Iterable[str] = (), verbs: Iterable[str] = (),
               effects: Iterable[str] = (), sources: Iterable[str] = (), query_vector: list[float] | None = None,
               model: str | None = None) -> list[Hit]:
        """The best `limit` records for `query`, by keyword and (with `query_vector` from `model`) by meaning.
        Filters keep only records whose domain, verb, effect or source is one of those given."""
        limit = max(1, min(int(limit), MAX_LIMIT))
        filters = {"domain": set(domains), "verb": set(verbs), "effect": set(effects), "source": set(sources)}
        for key, allowed in (("domain", DOMAINS), ("verb", VERBS), ("effect", EFFECTS), ("source", SOURCES)):
            unknown = filters[key] - set(allowed)
            if unknown:
                raise ToolIndexError(f"unknown {key} {', '.join(sorted(unknown))}; one of {', '.join(allowed)}")
        with self._lock:
            recs = self._all_records()
            keep = {n for n, r in recs.items() if all(not v or r[k] in v for k, v in filters.items())}
            words = terms(query)
            if not query.strip():  # no query: everything that passes the filters, by name
                return [Hit(recs[n], 0.0, None, None) for n in sorted(keep)[:limit]]
            keyword = self._keyword(words, filters, keep) if words else []
            meaning: list[str] = []
            if query_vector is not None and model:
                meaning = self._meaning(_unit(query_vector), self._model_vectors(model), keep)
        exact = [n for n in dict.fromkeys(m.group(0) for m in re.finditer(r"[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+",
                                                                         query.lower())) if n in keep]
        scores: dict[str, float] = {}
        ranks: dict[str, list[int | None]] = {}
        for which, ranking, weight in ((0, keyword, KEYWORD_WEIGHT if meaning else 1.0), (1, meaning, 1.0)):
            for rank, name in enumerate(ranking, 1):
                scores[name] = scores.get(name, 0.0) + weight / (RRF_K + rank)
                ranks.setdefault(name, [None, None])[which] = rank
        for name in exact:  # a tool named in the query comes first
            scores[name] = scores.get(name, 0.0) + 1.0
            ranks.setdefault(name, [None, None])
        order = sorted(scores, key=lambda n: (-scores[n], ranks[n][0] or CANDIDATES + 1, n))
        return [Hit(recs[n], scores[n], ranks[n][0], ranks[n][1]) for n in order[:limit]]

    def _keyword(self, words: list[str], filters: dict[str, set[str]], keep: set[str]) -> list[str]:
        weights = ", ".join(str(w) for w in WEIGHTS)
        where, params = [], [fts_query(words)]
        for column, allowed in filters.items():  # column names are this module's own, never the caller's
            if allowed:
                where.append(f"t.{column} IN ({', '.join('?' * len(allowed))})")
                params.extend(sorted(allowed))
        sql = (f"SELECT t.name FROM tools_fts f JOIN tools t ON t.id = f.rowid WHERE tools_fts MATCH ? "
               f"{''.join(' AND ' + w for w in where)} ORDER BY bm25(tools_fts, {weights}), t.name LIMIT ?")
        try:
            rows = self._con.execute(sql, (*params, CANDIDATES)).fetchall()
        except sqlite3.OperationalError as exc:  # not expected: every word is quoted
            raise ToolIndexError(f"cannot search for {' '.join(words)!r}: {exc}") from None
        return [r["name"] for r in rows if r["name"] in keep]

    @staticmethod
    def _meaning(query: array, vectors: dict[str, array], keep: set[str]) -> list[str]:
        scored = [(_dot(query, v), n) for n, v in vectors.items() if n in keep and len(v) == len(query)]
        scored.sort(key=lambda s: (-s[0], s[1]))
        return [n for _, n in scored[:CANDIDATES]]


# ---------------------------------------------------------------- using it with a registry and a policy


class Searcher:
    """A ToolIndex kept in step with a registry, with the policy's `embed` role when it has one. The CLI makes
    one per command; `ael serve` keeps one and embeds in the background."""

    def __init__(self, index: ToolIndex, embed: Callable[[list[str]], tuple[list[list[float]], str]] | None = None,
                 model: str | None = None) -> None:
        self.index, self.embed, self.model = index, embed, model
        self._synced: object = None

    def ensure(self, registry, key: object = None) -> dict | None:
        """Sync with `registry` unless it was synced with the same `key` (the registry itself by default)."""
        key = key if key is not None else id(registry)
        if key == self._synced:
            return None
        report = self.index.sync(records(registry.all()))
        self._synced = key
        return report

    def search(self, query: str, **kw) -> tuple[list[Hit], str]:
        """Hits, and how they were ranked: "hybrid", "keyword" (no embed role, no embeddings yet, or the
        embedding server is unreachable: a search never fails for want of a model) or, with no query, "list"."""
        if not query.strip():
            return self.index.search("", **kw), "list"
        vector = None
        if self.embed is not None and self.model and query.strip() and self.index.status(self.model)["embedded"]:
            try:
                vectors, _ = self.embed([prefixes(self.model)[0] + query])
                vector = vectors[0]
            except Exception:  # noqa: BLE001 - the model server is down or refuses: words alone still work
                vector = None
        hits = self.index.search(query, query_vector=vector, model=self.model, **kw)
        return hits, "hybrid" if vector is not None else "keyword"


def policy_embedder(policy) -> tuple[Callable[[list[str]], tuple[list[list[float]], str]] | None, str | None]:
    """The policy's `embed` role as a function, and its model; (None, None) without one."""
    models = getattr(policy, "models", None)
    if models is None or "embed" not in getattr(models, "roles", {}):
        return None, None
    from .capabilities.impl.vector import embed_texts
    from .runtime.bindings import CallContext

    def embed(texts: list[str]) -> tuple[list[list[float]], str]:
        ctx = CallContext("tool-index", "embed", "tools.index", 1, models=policy.models, policy=policy)
        return embed_texts(ctx, "embed", texts)

    return embed, models.role("embed").model
