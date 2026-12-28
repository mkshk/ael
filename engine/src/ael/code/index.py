"""The code index of one project folder.

The index lives in SQLite next to the policy: `<base>/.ael/code/<key>.sqlite3`, one file per folder, where the key
is a hash of the folder's real path. Each use brings it up to date first:

- **Files.** ripgrep lists them (`rg --files`, which skips what `.gitignore` ignores without running git, so a
  repository's own config runs nothing); without ripgrep, a walk that reads the top `.gitignore`. Dependency and
  build folders (`node_modules`, `.venv`, `dist` ...) are skipped either way. A file whose size and modification
  time are unchanged is not read again; one that changed is hashed (SHA-256), and parsed again only if its hash
  changed.
- **The Merkle tree.** Each folder's hash is the hash of its entries' names and hashes, so the root hash names the
  whole snapshot: equal roots, equal trees. `code.index_status` reports it, and a folder whose hash is unchanged
  holds no change.
- **Symbols.** A file in a language with a grammar (`langs`) is parsed with tree-sitter; its tags query gives what
  it defines (name, kind, lines, the first line as a signature) and the names it uses. Without the `code` extra
  the index keeps files and hashes only.

Files over MAX_PARSE bytes, binary files and files that are not UTF-8 are listed but not parsed. Paths in the
index are relative to the folder, with forward slashes.
"""
from __future__ import annotations

import fnmatch
import hashlib
import os
import shutil
import sqlite3
import subprocess
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Callable, Iterator

from . import langs

SCHEMA = 2
SKIP_DIRS = {".git", ".hg", ".svn", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache",
             ".ruff_cache", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", ".tox", ".parcel-cache", "dist",
             "build", "target", "out", "coverage", ".gradle", ".idea", ".vscode", ".ael"}
MAX_FILES = 50_000  # files listed; past this the index stops and says so
MAX_PARSE = 1_000_000  # bytes: larger files are listed and hashed, not parsed
MAX_REFS = 4000  # names used, per file
CHUNK_LINES = 80  # a definition longer than this is cut into parts, for semantic search
TEXT_CHUNK = 60  # lines per part of a file without definitions (Markdown, say)
CHUNK_TEXT = {"markdown", "text", "html", "css", "vue", "svelte", "astro", "sql", "yaml", "toml"}
SIGNATURE = 160  # characters of a definition's first line
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def key_of(root: str) -> str:
    return hashlib.sha256(os.path.realpath(root).encode("utf-8")).hexdigest()[:24]


def ripgrep() -> str | None:
    configured = os.environ.get("AEL_RG")
    if configured and os.path.isfile(configured):
        return configured
    return shutil.which("rg")


class CodeIndex:
    def __init__(self, root: str, db: str | Path):
        self.root = os.path.realpath(root)
        self.db = Path(db)
        with _locks_guard:
            self.lock = _locks.setdefault(str(self.db), threading.Lock())

    @classmethod
    def at(cls, base: str | Path, root: str) -> "CodeIndex":
        return cls(root, Path(base) / ".ael" / "code" / f"{key_of(root)}.sqlite3")

    # ---------------------------------------------------------------- storage

    @contextmanager
    def _conn(self) -> Iterator[sqlite3.Connection]:
        self.db.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        new = not self.db.exists()
        conn = sqlite3.connect(self.db, timeout=30)
        try:
            if new and os.name != "nt":
                os.chmod(self.db, 0o600)  # the index quotes source lines
            conn.execute("PRAGMA journal_mode=WAL")
            self._schema(conn)
            yield conn
            conn.commit()
        finally:
            conn.close()

    def _schema(self, conn: sqlite3.Connection) -> None:
        conn.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
        row = conn.execute("SELECT value FROM meta WHERE key = 'schema'").fetchone()
        if row is not None and row[0] != str(SCHEMA):
            for table in ("files", "dirs", "defs", "refs", "chunks", "vectors"):
                conn.execute(f"DROP TABLE IF EXISTS {table}")
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER, mtime_ns INTEGER, sha256 TEXT,
                lang TEXT, lines INTEGER, parsed INTEGER, note TEXT);
            CREATE TABLE IF NOT EXISTS dirs (path TEXT PRIMARY KEY, hash TEXT, files INTEGER);
            CREATE TABLE IF NOT EXISTS defs (path TEXT, name TEXT, lname TEXT, kind TEXT, line INTEGER,
                end_line INTEGER, signature TEXT);
            CREATE TABLE IF NOT EXISTS refs (path TEXT, name TEXT, kind TEXT, line INTEGER);
            CREATE TABLE IF NOT EXISTS chunks (path TEXT, start_line INTEGER, end_line INTEGER, name TEXT,
                sha TEXT);
            CREATE TABLE IF NOT EXISTS vectors (sha TEXT, model TEXT, vector BLOB, PRIMARY KEY (sha, model));
            CREATE INDEX IF NOT EXISTS chunks_path ON chunks (path);
            CREATE INDEX IF NOT EXISTS defs_name ON defs (lname);
            CREATE INDEX IF NOT EXISTS defs_path ON defs (path);
            CREATE INDEX IF NOT EXISTS refs_name ON refs (name);
            CREATE INDEX IF NOT EXISTS refs_path ON refs (path);
        """)
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('schema', ?)", (str(SCHEMA),))
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('root', ?)", (self.root,))

    # ---------------------------------------------------------------- listing

    def list_files(self, allowed: Callable[[str], bool] | None = None) -> tuple[list[str], bool]:
        """(relative paths, cut short), skipping dependency folders and paths `allowed` refuses."""
        rg = ripgrep()
        paths = self._list_rg(rg) if rg else self._list_walk()
        out: list[str] = []
        for rel in sorted(paths):
            parts = rel.split("/")
            if any(p in SKIP_DIRS for p in parts[:-1]):
                continue
            full = os.path.join(self.root, *parts)
            if os.path.islink(full):
                real = os.path.realpath(full)
                if not (real == self.root or real.startswith(self.root + os.sep)):
                    continue  # a link that leads out of the folder
            if allowed is not None and not allowed(full):
                continue
            out.append(rel)
            if len(out) >= MAX_FILES:
                return out, True
        return out, False

    def _list_rg(self, rg: str) -> list[str]:
        argv = [rg, "--files", "--hidden", "--no-config", "--no-require-git", "--no-messages", "--glob", "!.git/"]
        for skipped in sorted(SKIP_DIRS):
            argv += ["--glob", f"!{skipped}/"]
        proc = subprocess.run(argv, cwd=self.root, capture_output=True, timeout=120, stdin=subprocess.DEVNULL,
                              env={k: v for k, v in os.environ.items() if not k.startswith("RIPGREP")})
        if proc.returncode not in (0, 1):
            return self._list_walk()
        return [line.replace(os.sep, "/").removeprefix("./")
                for line in proc.stdout.decode("utf-8", "replace").splitlines() if line]

    def _list_walk(self) -> list[str]:
        ignored = _gitignore(self.root)
        out: list[str] = []
        for dirpath, dirnames, filenames in os.walk(self.root, followlinks=False):
            rel_dir = os.path.relpath(dirpath, self.root).replace(os.sep, "/")
            rel_dir = "" if rel_dir == "." else rel_dir + "/"
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not ignored(rel_dir + d, True))
            out.extend(rel_dir + f for f in sorted(filenames) if not ignored(rel_dir + f, False))
            if len(out) > MAX_FILES:
                break
        return out

    # ---------------------------------------------------------------- update

    def update(self, allowed: Callable[[str], bool] | None = None) -> dict:
        """Brings the index up to date with the folder: what was added, changed and removed."""
        started = time.monotonic()
        if not os.path.isdir(self.root):
            raise FileNotFoundError(f"{self.root} is not a folder")
        listed, cut = self.list_files(allowed)
        with self.lock, self._conn() as conn:
            known = {r[0]: (r[1], r[2], r[3]) for r in conn.execute("SELECT path, size, mtime_ns, sha256 FROM files")}
            added = changed = parsed = 0
            seen: set[str] = set()
            for rel in listed:
                full = os.path.join(self.root, *rel.split("/"))
                try:
                    st = os.stat(full)
                except OSError:
                    continue
                if not os.path.isfile(full):
                    continue
                seen.add(rel)
                before = known.get(rel)
                if before is not None and before[0] == st.st_size and before[1] == st.st_mtime_ns:
                    continue
                try:
                    with open(full, "rb") as fh:
                        data = fh.read()
                except OSError:
                    continue
                digest = hashlib.sha256(data).hexdigest()
                if before is not None and before[2] == digest:
                    conn.execute("UPDATE files SET size = ?, mtime_ns = ? WHERE path = ?", (st.st_size, st.st_mtime_ns, rel))
                    continue
                added += before is None
                changed += before is not None
                parsed += self._index_file(conn, rel, data, digest, st)
            removed = [p for p in known if p not in seen]
            for rel in removed:
                for table in ("files", "defs", "refs", "chunks"):
                    conn.execute(f"DELETE FROM {table} WHERE path = ?", (rel,))
            root_hash = self._merkle(conn) if (added or changed or removed or not known) else self._meta(conn, "root_hash")
            if root_hash is None:
                root_hash = self._merkle(conn)
            conn.execute("INSERT OR REPLACE INTO meta VALUES ('updated', ?)", (_now(),))
            conn.execute("INSERT OR REPLACE INTO meta VALUES ('truncated', ?)", ("1" if cut else "0",))
        return {"files": len(seen), "added": added, "changed": changed, "removed": len(removed), "parsed": parsed,
                "root_hash": root_hash, "truncated": cut, "seconds": round(time.monotonic() - started, 3)}

    def _index_file(self, conn: sqlite3.Connection, rel: str, data: bytes, digest: str, st: os.stat_result) -> int:
        conn.execute("DELETE FROM defs WHERE path = ?", (rel,))
        conn.execute("DELETE FROM refs WHERE path = ?", (rel,))
        conn.execute("DELETE FROM chunks WHERE path = ?", (rel,))
        lang = langs.language_of(rel)
        lines = data.count(b"\n") + (1 if data and not data.endswith(b"\n") else 0)
        note, ok = None, 0
        if b"\0" in data[:8192]:
            note, lang = "binary", None
        elif len(data) > MAX_PARSE:
            note = "too large to parse"
        elif lang in langs.GRAMMARS:
            grammar = langs.grammar(lang)
            if grammar is None:
                note = "no grammar installed"
            else:
                try:
                    defs, refs = symbols(grammar, data)
                except Exception as exc:  # noqa: BLE001 (a file the grammar chokes on is listed without symbols)
                    note = f"not parsed: {type(exc).__name__}"
                else:
                    conn.executemany("INSERT INTO defs VALUES (?, ?, ?, ?, ?, ?, ?)",
                                     [(rel, d["name"], d["name"].lower(), d["kind"], d["line"], d["end_line"],
                                       d["signature"]) for d in defs])
                    conn.executemany("INSERT INTO refs VALUES (?, ?, ?, ?)",
                                     [(rel, r["name"], r["kind"], r["line"]) for r in refs[:MAX_REFS]])
                    conn.executemany("INSERT INTO chunks VALUES (?, ?, ?, ?, ?)",
                                     [(rel, *c) for c in chunks_of(data, defs)])
                    ok = 1
        elif lang in CHUNK_TEXT:
            conn.executemany("INSERT INTO chunks VALUES (?, ?, ?, ?, ?)", [(rel, *c) for c in chunks_of(data, [])])
        conn.execute("INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                     (rel, st.st_size, st.st_mtime_ns, digest, lang, lines, ok, note))
        return ok

    def _merkle(self, conn: sqlite3.Connection) -> str:
        """Each folder's hash from its entries' names and hashes, bottom up; returns the root's."""
        children: dict[str, list[tuple[str, str]]] = {}
        counts: dict[str, int] = {}
        for rel, digest in conn.execute("SELECT path, sha256 FROM files ORDER BY path"):
            parent, _, name = rel.rpartition("/")
            children.setdefault(parent, []).append((name, "f" + digest))
            node = parent
            while True:
                counts[node] = counts.get(node, 0) + 1
                if not node:
                    break
                node = node.rpartition("/")[0]
            node = parent
            while node:  # make sure every folder on the way is an entry of its parent
                up, _, name = node.rpartition("/")
                children.setdefault(up, [])
                children.setdefault(node, children.get(node, []))
                node = up
        folders: dict[str, set[str]] = {}
        for d in children:
            if d:
                up, _, name = d.rpartition("/")
                folders.setdefault(up, set()).add(name)
        hashes: dict[str, str] = {}
        for d in sorted(children, key=lambda p: -p.count("/") if p else 1):  # deepest first, the root last
            entries = list(children[d]) + [(name, "d" + hashes[(d + "/" if d else "") + name])
                                           for name in folders.get(d, ())]
            text = "\n".join(f"{name}\t{h}" for name, h in sorted(entries))
            hashes[d] = hashlib.sha256(text.encode("utf-8")).hexdigest()
        if "" not in hashes:
            hashes[""] = hashlib.sha256(b"").hexdigest()
        conn.execute("DELETE FROM dirs")
        conn.executemany("INSERT INTO dirs VALUES (?, ?, ?)", [(d, h, counts.get(d, 0)) for d, h in hashes.items()])
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('root_hash', ?)", (hashes[""],))
        return hashes[""]

    @staticmethod
    def _meta(conn: sqlite3.Connection, key: str) -> str | None:
        row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return row[0] if row else None

    # ---------------------------------------------------------------- queries

    def status(self) -> dict:
        with self.lock, self._conn() as conn:
            files = conn.execute("SELECT COUNT(*), COALESCE(SUM(parsed), 0) FROM files").fetchone()
            by_lang = dict(conn.execute("SELECT COALESCE(lang, 'other'), COUNT(*) FROM files GROUP BY lang "
                                        "ORDER BY COUNT(*) DESC").fetchall())
            defs = conn.execute("SELECT COUNT(*) FROM defs").fetchone()[0]
            notes = conn.execute("SELECT path, note FROM files WHERE note IS NOT NULL AND note != 'binary' "
                                 "ORDER BY path LIMIT 20").fetchall()
            return {"files": files[0], "parsed": files[1], "symbols": defs, "languages": by_lang,
                    "root_hash": self._meta(conn, "root_hash"), "updated": self._meta(conn, "updated"),
                    "truncated": self._meta(conn, "truncated") == "1",
                    "not_parsed": [{"path": p, "why": n} for p, n in notes]}

    def folder_hash(self, rel: str) -> str | None:
        with self.lock, self._conn() as conn:
            row = conn.execute("SELECT hash FROM dirs WHERE path = ?", (rel.strip("/"),)).fetchone()
            return row[0] if row else None

    def files(self, glob: str | None = None, limit: int = 2000) -> list[dict]:
        with self.lock, self._conn() as conn:
            rows = conn.execute("SELECT path, size, lang, lines FROM files ORDER BY path").fetchall()
        out = []
        for path, size, lang, lines in rows:
            if glob and not (fnmatch.fnmatch(path, glob) or fnmatch.fnmatch(path.rsplit("/", 1)[-1], glob)):
                continue
            out.append({"path": path, "size": size, "language": lang, "lines": lines})
            if len(out) >= limit:
                break
        return out

    def symbols(self, query: str, kind: str | None = None, limit: int = 50) -> list[dict]:
        """Definitions whose name matches: exact first, then by prefix, then containing the text."""
        q = query.strip().lower()
        with self.lock, self._conn() as conn:
            sql = "SELECT path, name, kind, line, end_line, signature FROM defs WHERE lname LIKE ? ESCAPE '\\'"
            params: list = ["%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"]
            if kind:
                sql += " AND kind = ?"
                params.append(kind)
            rows = conn.execute(sql + " LIMIT 2000", params).fetchall()
        def rank(r) -> tuple:
            name = r[1].lower()
            return (0 if name == q else 1 if name.startswith(q) else 2, len(name), r[0], r[3])
        return [_def(r) for r in sorted(rows, key=rank)[:limit]]

    def definitions(self, name: str, limit: int = 50) -> list[dict]:
        with self.lock, self._conn() as conn:
            rows = conn.execute("SELECT path, name, kind, line, end_line, signature FROM defs WHERE name = ? "
                                "ORDER BY path, line LIMIT ?", (name, limit)).fetchall()
        return [_def(r) for r in rows]

    def references(self, name: str, limit: int = 200) -> list[dict]:
        with self.lock, self._conn() as conn:
            rows = conn.execute("SELECT path, kind, line FROM refs WHERE name = ? ORDER BY path, line LIMIT ?",
                                (name, limit)).fetchall()
        return [{"path": p, "kind": k, "line": line} for p, k, line in rows]

    def outline(self, rel: str) -> list[dict]:
        with self.lock, self._conn() as conn:
            rows = conn.execute("SELECT path, name, kind, line, end_line, signature FROM defs WHERE path = ? "
                                "ORDER BY line, end_line DESC", (rel,)).fetchall()
        out: list[dict] = []
        stack: list[dict] = []
        for r in rows:
            d = _def(r)
            while stack and stack[-1]["end_line"] < d["line"]:
                stack.pop()
            d["depth"] = len(stack)
            if stack:
                d["parent"] = stack[-1]["name"]
            out.append(d)
            if d["end_line"] > d["line"]:
                stack.append(d)
        return out

    def pending_chunks(self, model: str, limit: int) -> list[dict]:
        """Chunks without an embedding from `model`; embeddings no chunk has any more are dropped first."""
        with self.lock, self._conn() as conn:
            conn.execute("DELETE FROM vectors WHERE model = ? AND sha NOT IN (SELECT sha FROM chunks)", (model,))
            rows = conn.execute("SELECT c.path, c.start_line, c.end_line, c.name, c.sha FROM chunks c "
                                "WHERE NOT EXISTS (SELECT 1 FROM vectors v WHERE v.sha = c.sha AND v.model = ?) "
                                "GROUP BY c.sha ORDER BY c.path, c.start_line LIMIT ?", (model, limit)).fetchall()
        return [{"path": p, "start_line": a, "end_line": b, "name": n, "sha": h} for p, a, b, n, h in rows]

    def store_chunks(self, model: str, items: list[tuple[dict, bytes]]) -> None:
        with self.lock, self._conn() as conn:
            conn.executemany("INSERT OR REPLACE INTO vectors VALUES (?, ?, ?)",
                             [(c["sha"], model, blob) for c, blob in items])

    def chunk_vectors(self, model: str) -> list[tuple[dict, "array"]]:
        from array import array

        with self.lock, self._conn() as conn:
            rows = conn.execute("SELECT c.path, c.start_line, c.end_line, c.name, c.sha, v.vector FROM chunks c "
                                "JOIN vectors v ON v.sha = c.sha AND v.model = ?", (model,)).fetchall()
        out = []
        for p, a, b, n, h, blob in rows:
            v = array("f")
            v.frombytes(blob)
            out.append(({"path": p, "start_line": a, "end_line": b, "name": n, "sha": h}, v))
        return out

    def graph_rows(self) -> tuple[list[tuple[str, str, str, int, str]], list[tuple[str, str, str]], list[tuple[str, int]]]:
        """(definitions as (path, name, kind, line, signature), references as (path, name, kind), files as
        (path, lines)) for the repo map."""
        with self.lock, self._conn() as conn:
            defs = conn.execute("SELECT path, name, kind, line, signature FROM defs").fetchall()
            refs = conn.execute("SELECT path, name, kind FROM refs").fetchall()
            files = conn.execute("SELECT path, COALESCE(lines, 0) FROM files").fetchall()
        return defs, refs, files


def _def(r) -> dict:
    path, name, kind, line, end_line, signature = r
    return {"path": path, "name": name, "kind": kind, "line": line, "end_line": end_line, "signature": signature}


def chunks_of(data: bytes, defs: list[dict]) -> list[tuple[int, int, str, str]]:
    """Parts of a file for semantic search: (start line, end line, name, SHA-256 of the text). Each outermost
    definition is a part (cut every CHUNK_LINES lines); a file without definitions is cut every TEXT_CHUNK lines."""
    lines = data.decode("utf-8", "replace").splitlines()
    spans: list[tuple[int, int, str]] = []
    end_seen = 0
    for d in sorted(defs, key=lambda d: (d["line"], -d["end_line"])):
        if d["line"] <= end_seen:
            continue  # inside a definition already taken
        start, end = d["line"], max(d["line"], d["end_line"])
        end_seen = end
        for a in range(start, end + 1, CHUNK_LINES):
            spans.append((a, min(end, a + CHUNK_LINES - 1), d["name"]))
    if not spans:
        for a in range(1, len(lines) + 1, TEXT_CHUNK):
            spans.append((a, min(len(lines), a + TEXT_CHUNK - 1), ""))
    out = []
    for a, b, name in spans:
        text = "\n".join(lines[a - 1:b])
        if text.strip():
            out.append((a, b, name, hashlib.sha256(text.encode("utf-8")).hexdigest()))
    return out


def symbols(grammar: "langs.Grammar", data: bytes) -> tuple[list[dict], list[dict]]:
    """What a file defines and the names it uses, from its tags query."""
    import tree_sitter as ts
    tree = ts.Parser(grammar.language).parse(data)
    defs: list[dict] = []
    refs: list[dict] = []
    seen: set[tuple] = set()
    for _, caps in ts.QueryCursor(grammar.query).matches(tree.root_node):
        names = caps.get("name")
        role = next((k for k in caps if k.startswith(("definition.", "reference."))), None)
        if not names or role is None:
            continue
        name_node, node = names[0], caps[role][0]
        name = name_node.text.decode("utf-8", "replace") if name_node.text else ""
        if not name or len(name) > 200:
            continue
        kind = role.split(".", 1)[1]
        line = node.start_point[0] + 1
        key = (role, name, line)
        if key in seen:
            continue
        seen.add(key)
        if role.startswith("definition."):
            start = data.rfind(b"\n", 0, node.start_byte) + 1
            first = data[start:data.find(b"\n", node.start_byte) if b"\n" in data[node.start_byte:] else len(data)]
            defs.append({"name": name, "kind": kind, "line": line, "end_line": node.end_point[0] + 1,
                         "signature": first.decode("utf-8", "replace").strip()[:SIGNATURE]})
        else:
            if _member(data, name_node.start_byte):
                kind = "member"
            refs.append({"name": name, "kind": kind, "line": name_node.start_point[0] + 1})
    defs.sort(key=lambda d: (d["line"], d["end_line"]))
    refs.sort(key=lambda r: r["line"])
    return defs, refs


def _member(data: bytes, start: int) -> bool:
    """Whether the name at `start` follows `.`, `->` or `::`: a method or field of something, whose owner the
    tags do not say."""
    i = start - 1
    while i >= 0 and data[i:i + 1] in (b" ", b"\t", b"\n", b"\r"):
        i -= 1
    return i >= 0 and (data[i:i + 1] == b"." or data[max(i - 1, 0):i + 1] in (b"->", b"::", b"?."))


def _gitignore(root: str) -> Callable[[str, bool], bool]:
    """A small reading of the top .gitignore for the walk without ripgrep: globs, `/` anchors, `dir/`, `!`."""
    rules: list[tuple[bool, bool, bool, str]] = []  # (negated, directory only, anchored, pattern)
    try:
        with open(os.path.join(root, ".gitignore"), encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                line = raw.rstrip("\r\n")
                if not line.strip() or line.startswith("#"):
                    continue
                negated = line.startswith("!")
                line = line[1:] if negated else line
                dir_only = line.endswith("/")
                line = line.rstrip("/")
                anchored = "/" in line
                rules.append((negated, dir_only, anchored, line.lstrip("/")))
    except OSError:
        pass

    def ignored(rel: str, is_dir: bool) -> bool:
        result = False
        name = rel.rsplit("/", 1)[-1]
        for negated, dir_only, anchored, pattern in rules:
            if dir_only and not is_dir:
                continue
            if fnmatch.fnmatch(rel if anchored else name, pattern) or (anchored and fnmatch.fnmatch(rel, pattern + "/*")):
                result = not negated
        return result

    return ignored
