"""The coding tools (`code.*`): the code index, reading and changing source files, and the project's commands.

Paths are relative to the run's working folder, or absolute. The runtime has checked the path argument against
the run's grants before the call (`workspace.read`, `workspace.write`, `terminal.run`); the code index lists only
files inside the folder it is asked about, and links that lead out of it are skipped.

- **Reading** (`code.index_status`, `search`, `symbols`, `definition`, `references`, `outline`, `repo_map`,
  `read`, `tree`, `find_files`, `project`, `packages`, `diagnostics`, `semantic_search`, `templates`) runs
  nothing of the project's. The index (ael.code.index) is brought up to date first; a language-server module,
  when installed, answers `definition`, `references`, `diagnostics` and `rename_symbol` from the types.
- **Changes** (`code.edit`, `create`, `move`, `delete`, `rename_symbol`, `new_project`) are approved as a diff,
  one by one (decision D9), except in a project the task created: see ael.code.review.
- **Commands** (`code.test`, `format`, `install`) are worked out from the project's files (ael.code.project)
  and run as `terminal.run` runs them, after the same approval.
"""
from __future__ import annotations

import difflib
import fnmatch
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

from ...code import index as code_index
from ...code import langs, lsp, project as code_project, repomap, scaffold
from ...runtime.errors import CapabilityError
from . import terminal as terminal_impl
from . import workspace

READ_CHARS = 6000  # per code.read
DIFF_PREVIEW = 400_000
MAX_RENAME_FILES = 200
CHUNK_LINES = 80
EMBED_CAP = 1500  # chunks embedded per semantic search call; the rest the next time


def _bad(message: str, kind: str = "InvalidArgument") -> CapabilityError:
    return CapabilityError(message, type=kind, retryable=False)


def _real(ctx, path: str | None) -> str:
    return os.path.realpath(ctx.resolve(path or "."))


def _shown(ctx, real: str) -> str:
    root = os.path.realpath(ctx.workdir)
    rel = os.path.relpath(real, root)
    if rel == ".":
        return "."
    return real if rel.startswith("..") else rel.replace(os.sep, "/")


def _base(ctx) -> str:
    base = getattr(ctx.policy, "base", None) if ctx.policy is not None else None
    if base:
        return base
    fallback = os.path.join(tempfile.gettempdir(), f"ael-code-{os.getuid() if hasattr(os, 'getuid') else 'user'}")
    os.makedirs(fallback, exist_ok=True, mode=0o700)
    return fallback


def _folder(ctx, path: str | None) -> str:
    real = _real(ctx, path)
    if not os.path.isdir(real):
        raise _bad(f"{path or '.'} is not a folder", "NotFound")
    return real


def _index(ctx, root: str) -> code_index.CodeIndex:
    idx = code_index.CodeIndex.at(_base(ctx), root)
    try:
        idx.update(allowed=lambda p: ctx.allowed("workspace.read", p))
    except OSError as exc:
        raise _bad(f"the code index could not read {root}: {exc}", "IndexFailed") from None
    return idx


def _project_root(ctx, path: str) -> str:
    real = _real(ctx, path)
    stop = real if os.path.isdir(real) else os.path.dirname(real)
    workdir = os.path.realpath(ctx.workdir)
    # up to the working folder when inside it, else only up to what may be read
    top = workdir if (real == workdir or real.startswith(workdir + os.sep)) else stop
    root = code_project.find_root(real, top)
    while root != stop and not ctx.allowed("workspace.read", root):
        root = stop
    return root


def _rel_in(root: str, real: str) -> str:
    return os.path.relpath(real, root).replace(os.sep, "/")


def _abs(root: str, rel: str) -> str:
    return os.path.join(root, *rel.split("/"))


# ====================================================================== reading

def index_status(args: dict, ctx) -> dict:
    root = _folder(ctx, args.get("path"))
    idx = code_index.CodeIndex.at(_base(ctx), root)
    changes = idx.update(allowed=lambda p: ctx.allowed("workspace.read", p))
    st = idx.status()
    servers = sorted({lang for lang in ("typescript", "python") if lsp.server_for(lang)})
    return {"root": _shown(ctx, root), "files": st["files"], "parsed": st["parsed"], "symbols": st["symbols"],
            "languages": st["languages"], "root_hash": st["root_hash"] or "", "updated": st["updated"] or "",
            "truncated": st["truncated"], "changed": changes["added"] + changes["changed"] + changes["removed"],
            "grammars": langs.available(), "language_servers": servers,
            "not_parsed": [f"{n['path']}: {n['why']}" for n in st["not_parsed"]]}


def search(args: dict, ctx) -> dict:
    query = args["query"]
    if not isinstance(query, str) or not query:
        raise _bad("query must not be empty")
    root = _real(ctx, args.get("path"))
    if not os.path.exists(root):
        raise _bad(f"{args.get('path')} does not exist", "NotFound")
    limit = max(1, min(int(args.get("limit") or 50), 500))
    context = max(0, min(int(args.get("context") or 0), 5))
    rg = code_index.ripgrep()
    if rg is None:
        if args.get("regex") or context:
            raise _bad("a regular-expression or context search needs ripgrep, which is not available",
                       "Unavailable")
        found = workspace.search({"query": query, "path": args.get("path") or ".", "glob": args.get("glob"),
                                  "limit": limit}, ctx)
        return {"matches": [{**m, "before": [], "after": []} for m in found["matches"]], "truncated": found["truncated"]}
    argv = [rg, "--json", "--no-config", "--hidden", "--max-columns", "300", "--max-filesize", "4M"]
    for skipped in sorted(code_index.SKIP_DIRS):
        argv += ["--glob", f"!{skipped}/"]
    if not args.get("regex"):
        argv.append("--fixed-strings")
    if not args.get("case_sensitive"):
        argv.append("--smart-case")
    if args.get("word"):
        argv.append("--word-regexp")
    if context:
        argv += ["--context", str(context)]
    if args.get("glob"):
        argv += ["--glob", str(args["glob"])]
    argv += ["--regexp", query, "--", root]
    import subprocess

    proc = subprocess.run(argv, capture_output=True, timeout=120, stdin=subprocess.DEVNULL,
                          env={k: v for k, v in os.environ.items() if not k.startswith("RIPGREP")})
    if proc.returncode == 2 and not proc.stdout:
        raise _bad(f"the search failed: {proc.stderr.decode('utf-8', 'replace').strip()[:500]}")
    matches: list[dict] = []
    pending_before: list[str] = []
    more = False
    for raw in proc.stdout.splitlines():
        try:
            item = json.loads(raw)
        except ValueError:
            continue
        kind, data = item.get("type"), item.get("data") or {}
        if kind == "begin":
            pending_before = []
            continue
        path = (data.get("path") or {}).get("text")
        text = ((data.get("lines") or {}).get("text") or "").rstrip("\r\n")[:300]
        if kind == "context":
            n = data.get("line_number") or 0
            if matches and matches[-1]["path_real"] == path and n > matches[-1]["line"] and \
                    len(matches[-1]["after"]) < context and n - matches[-1]["line"] <= context:
                matches[-1]["after"].append(text)
            else:
                pending_before = (pending_before + [text])[-context:]
        elif kind == "match":
            if not path or not ctx.allowed("workspace.read", path):
                continue
            if len(matches) >= limit:
                more = True
                break
            matches.append({"path": _shown(ctx, path), "path_real": path, "line": data.get("line_number") or 0,
                            "text": text, "before": pending_before, "after": []})
            pending_before = []
    for m in matches:
        m.pop("path_real")
    return {"matches": matches, "truncated": more}


def _place(ctx, root: str, d: dict) -> dict:
    out = dict(d)
    out["path"] = _shown(ctx, _abs(root, d["path"]))
    return out


def symbols(args: dict, ctx) -> list[dict]:
    root = _folder(ctx, args.get("path"))
    idx = _index(ctx, root)
    query = str(args.get("query") or "").strip()
    if not query:
        raise _bad("query must not be empty: a name or part of one")
    found = idx.symbols(query, args.get("kind"), max(1, min(int(args.get("limit") or 30), 200)))
    return [_place(ctx, root, d) for d in found]


def _lsp_at(ctx, file: str, line: int, name: str) -> tuple[lsp.Client, str, dict] | None:
    """A language server for `file`, the file's URI and the position of `name` on `line` (1-based)."""
    real = _real(ctx, file)
    language = lsp.language_of(real)
    if language is None or not os.path.isfile(real):
        return None
    root = _project_root(ctx, real)
    client = lsp.client(root, language)
    if client is None:
        return None
    try:
        with open(real, encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return None
    if not 1 <= line <= len(lines):
        raise _bad(f"{file} has {len(lines)} lines; line {line} is not one of them")
    text = lines[line - 1]
    m = re.search(rf"(?<![A-Za-z0-9_$]){re.escape(name)}(?![A-Za-z0-9_$])", text) if name else None
    if m is None:
        raise _bad(f"{name!r} is not on line {line} of {file}")
    col = len(text[:m.start()].encode("utf-16-le")) // 2
    try:
        uri = client.open(real)
    except (OSError, lsp.LSPError):
        return None
    return client, uri, {"line": line - 1, "character": col}


def _located(ctx, items) -> list[dict]:
    out = []
    for item in items or []:
        loc = lsp.location(item)
        if loc is None:
            continue
        inside = ctx.allowed("workspace.read", loc["path"])
        loc["path"] = _shown(ctx, loc["path"]) if inside else loc["path"]
        loc["text"] = _line(loc["path"] if not inside else _real(ctx, loc["path"]), loc["line"]) if inside else ""
        if not inside:
            loc["outside"] = True
        out.append(loc)
    return out


def _line(real: str, n: int) -> str:
    try:
        with open(real, encoding="utf-8", errors="replace") as fh:
            for i, line in enumerate(fh, start=1):
                if i == n:
                    return line.rstrip("\r\n")[:300]
    except OSError:
        pass
    return ""


def definition(args: dict, ctx) -> dict:
    name = str(args.get("name") or "").strip()
    if not name:
        raise _bad("name must not be empty")
    if args.get("file") and args.get("line"):
        at = _lsp_at(ctx, args["file"], int(args["line"]), name)
        if at is not None:
            client, uri, pos = at
            try:
                found = client.request("textDocument/definition", {"textDocument": {"uri": uri}, "position": pos})
                items = found if isinstance(found, list) else [found] if found else []
                return {"source": "language server", "definitions": _located(ctx, items)}
            except lsp.LSPError as exc:
                ctx.log(f"the language server failed ({exc}); answering from the index")
    root = _folder(ctx, args.get("path"))
    idx = _index(ctx, root)
    found = idx.definitions(name, 50) or idx.symbols(name, None, 10)
    return {"source": "index", "definitions": [{**_place(ctx, root, d), "column": 1,
                                                "text": d.get("signature") or ""} for d in found]}


def references(args: dict, ctx) -> dict:
    name = str(args.get("name") or "").strip()
    if not name:
        raise _bad("name must not be empty")
    limit = max(1, min(int(args.get("limit") or 100), 500))
    if args.get("file") and args.get("line"):
        at = _lsp_at(ctx, args["file"], int(args["line"]), name)
        if at is not None:
            client, uri, pos = at
            try:
                found = client.request("textDocument/references", {"textDocument": {"uri": uri}, "position": pos,
                                                                    "context": {"includeDeclaration": True}})
                located = _located(ctx, found)
                return {"source": "language server", "references": located[:limit], "truncated": len(located) > limit}
            except lsp.LSPError as exc:
                ctx.log(f"the language server failed ({exc}); answering from the index")
    root = _folder(ctx, args.get("path"))
    idx = _index(ctx, root)
    refs = idx.references(name, limit + 1)
    if not refs:  # names the tags do not mark as used (types, fields): a word search instead
        found = search({"query": name, "path": _shown(ctx, root), "word": True, "case_sensitive": True,
                        "limit": limit + 1}, ctx)
        out = [{"path": m["path"], "line": m["line"], "text": m["text"], "kind": "text"} for m in found["matches"]]
        return {"source": "text search", "references": out[:limit], "truncated": len(out) > limit}
    out = []
    for r in refs[:limit]:
        out.append({"path": _shown(ctx, _abs(root, r["path"])), "line": r["line"], "kind": r["kind"],
                    "text": _line(_abs(root, r["path"]), r["line"])})
    return {"source": "index", "references": out, "truncated": len(refs) > limit}


def outline(args: dict, ctx) -> list[dict]:
    real = _real(ctx, args["path"])
    if not os.path.isfile(real):
        raise _bad(f"{args['path']} is not a file", "NotFound")
    root = _project_root(ctx, real)
    idx = _index(ctx, root)
    rel = _rel_in(root, real)
    items = idx.outline(rel)
    if not items and langs.language_of(rel) not in langs.GRAMMARS:
        raise _bad(f"{args['path']} is not in a language the code index parses "
                   f"({', '.join(sorted(langs.GRAMMARS))})", "Unsupported")
    return [{k: v for k, v in d.items() if k != "path"} for d in items]


def repo_map(args: dict, ctx) -> dict:
    root = _folder(ctx, args.get("path"))
    idx = _index(ctx, root)
    focus = []
    for f in args.get("focus") or []:
        real = _real(ctx, f)
        if real.startswith(root + os.sep):
            focus.append(_rel_in(root, real))
    budget = max(500, min(int(args.get("budget") or repomap.DEFAULT_BUDGET), 40_000))
    m = repomap.build(idx, focus, list(args.get("mention") or []), budget)
    return {"root": _shown(ctx, root), "text": m["text"], "files": len(m["files"]), "other_files": m["other_files"]}


def read(args: dict, ctx) -> dict:
    real = _real(ctx, args["path"])
    if not os.path.isfile(real):
        raise _bad(f"{args['path']} is not a file", "NotFound")
    text = workspace._text(real, args["path"])
    lines = text.splitlines(keepends=True)
    start = int(args.get("start_line") or 1)
    end = args.get("end_line")
    symbol = args.get("symbol")
    if symbol:
        root = _project_root(ctx, real)
        found = [d for d in _index(ctx, root).outline(_rel_in(root, real)) if d["name"] == symbol]
        if not found:
            raise _bad(f"{args['path']} defines no {symbol!r} (code.outline lists what it defines)", "NotFound")
        start, end = found[0]["line"], found[0]["end_line"]
        # the comments and decorators right above it belong to it
        while start > 1 and lines[start - 2].strip().startswith(("#", "//", "/*", "*", "@")):
            start -= 1
    start = max(1, start)
    if start > max(len(lines), 1):
        raise _bad(f"{args['path']} has {len(lines)} lines; start_line {start} is past the end")
    end = len(lines) if end is None else max(start, min(int(end), len(lines)))
    taken, size = [], 0
    for line in lines[start - 1:end]:
        if taken and size + len(line) > READ_CHARS:
            break
        taken.append(line if taken else line[:READ_CHARS])
        size += len(taken[-1])
    last = start + len(taken) - 1
    return {"path": _shown(ctx, real), "content": "".join(taken), "start_line": start, "end_line": last,
            "total_lines": len(lines), "next_line": last + 1 if last < len(lines) else None}


def tree(args: dict, ctx) -> dict:
    root = _folder(ctx, args.get("path"))
    idx = _index(ctx, root)
    depth = max(1, min(int(args.get("depth") or 3), 10))
    limit = max(10, min(int(args.get("limit") or 400), 3000))
    files = idx.files(limit=code_index.MAX_FILES)
    folders: dict[str, list[str]] = {}
    counts: dict[str, int] = {}
    for f in files:
        parts = f["path"].split("/")
        for i in range(len(parts) - 1):
            counts["/".join(parts[:i + 1])] = counts.get("/".join(parts[:i + 1]), 0) + 1
        folders.setdefault("/".join(parts[:-1]), []).append(parts[-1])
    lines: list[str] = []
    cut = False

    def walk(folder: str, level: int) -> None:
        nonlocal cut
        subs = sorted({p[len(folder) + 1 if folder else 0:].split("/")[0] for p in counts
                       if (p.startswith(folder + "/") if folder else True) and p != folder})
        for sub in subs:
            full = f"{folder}/{sub}" if folder else sub
            if full not in counts:
                continue
            if len(lines) >= limit:
                cut = True
                return
            if level >= depth:
                lines.append("  " * level + f"{sub}/  ({counts[full]} files)")
            else:
                lines.append("  " * level + f"{sub}/")
                walk(full, level + 1)
        for name in sorted(folders.get(folder, [])):
            if len(lines) >= limit:
                cut = True
                return
            lines.append("  " * level + name)

    walk("", 0)
    return {"root": _shown(ctx, root), "text": "\n".join(lines), "files": len(files),
            "folders": len(counts), "truncated": cut}


def find_files(args: dict, ctx) -> list[dict]:
    root = _folder(ctx, args.get("path"))
    pattern = str(args.get("pattern") or "").strip()
    if not pattern:
        raise _bad("pattern must not be empty: a glob such as *.tsx, or part of a file name")
    idx = _index(ctx, root)
    limit = max(1, min(int(args.get("limit") or 100), 1000))
    glob = pattern if any(c in pattern for c in "*?[") else None
    out = []
    for f in idx.files(limit=code_index.MAX_FILES):
        if glob:
            if not (fnmatch.fnmatch(f["path"], glob) or fnmatch.fnmatch(f["path"].rsplit("/", 1)[-1], glob)):
                continue
        elif pattern.lower() not in f["path"].lower():
            continue
        out.append({**f, "path": _shown(ctx, _abs(root, f["path"])), "language": f["language"] or ""})
        if len(out) >= limit:
            break
    return out


def project(args: dict, ctx) -> dict:
    root = _project_root(ctx, args.get("path") or ".")
    p = code_project.detect(root)
    out = p.to_dict()
    out["root"] = _shown(ctx, root)
    out["git"] = os.path.isdir(os.path.join(root, ".git"))
    return {k: ("" if v is None else v) for k, v in out.items()}


def packages(args: dict, ctx) -> list[dict]:
    root = _project_root(ctx, args.get("path") or ".")
    return code_project.packages(code_project.detect(root))


def templates(args: dict, ctx) -> list[dict]:
    return [{"id": t["id"], "name": t["name"], "description": t["description"], "language": t["language"],
             "needs": t["needs"], "network": bool(t.get("network")), "files": t["files"],
             "test_command": (t.get("commands") or {}).get("test") or "",
             "dev_command": (t.get("commands") or {}).get("dev") or ""} for t in scaffold.templates()]


def diagnostics(args: dict, ctx) -> dict:
    real = _real(ctx, args.get("path"))
    if not os.path.exists(real):
        raise _bad(f"{args.get('path')} does not exist", "NotFound")
    limit = max(1, min(int(args.get("limit") or 100), 500))
    root = _project_root(ctx, real)
    if os.path.isfile(real):
        files = [real]
    else:
        idx = _index(ctx, real)
        listed = [f for f in idx.files(limit=code_index.MAX_FILES) if f["language"] in langs.GRAMMARS]
        files = [_abs(real, f["path"]) for f in listed]
    items: list[dict] = []
    sources: set[str] = set()
    checked = 0
    by_lang: dict[str, list[str]] = {}
    for f in files:
        by_lang.setdefault(lsp.language_of(f) or "", []).append(f)
    for language, group in by_lang.items():
        client = lsp.client(root, language) if language else None
        if client is not None:
            # a folder: the most recently changed files first, at most 60 (each is opened in the server)
            group = sorted(group, key=lambda p: -os.path.getmtime(p))[:60] if len(group) > 1 else group
            for f in group:
                try:
                    found = client.file_diagnostics(f)
                except (OSError, lsp.LSPError) as exc:
                    ctx.log(f"the language server failed on {f}: {exc}")
                    continue
                checked += 1
                sources.add("language server")
                for d in found:
                    item = lsp.diagnostic(_shown(ctx, f), d)
                    if item["severity"] in ("error", "warning"):
                        items.append(item)
            continue
        for f in group:
            checked += 1
            sources.add("syntax")
            items.extend(_syntax(ctx, f))
    items.sort(key=lambda d: (d["severity"] != "error", d["path"], d["line"]))
    return {"diagnostics": items[:limit], "errors": sum(d["severity"] == "error" for d in items),
            "warnings": sum(d["severity"] == "warning" for d in items), "files": checked,
            "source": " and ".join(sorted(sources)) or "none", "truncated": len(items) > limit}


def _syntax(ctx, real: str) -> list[dict]:
    """Syntax errors from tree-sitter: ERROR and MISSING nodes. No types: those need a language server."""
    lang = langs.language_of(real)
    grammar = langs.grammar(lang) if lang in langs.GRAMMARS else None
    if grammar is None:
        return []
    try:
        with open(real, "rb") as fh:
            data = fh.read()
    except OSError:
        return []
    if len(data) > code_index.MAX_PARSE or b"\0" in data[:8192]:
        return []
    import tree_sitter as ts

    tree = ts.Parser(grammar.language).parse(data)
    out: list[dict] = []
    if not tree.root_node.has_error:
        return out
    stack = [tree.root_node]
    while stack and len(out) < 50:
        node = stack.pop()
        if node.is_missing:
            out.append({"path": _shown(ctx, real), "line": node.start_point[0] + 1,
                        "column": node.start_point[1] + 1, "severity": "error",
                        "message": f"missing {node.type!r}", "source": f"syntax ({lang})"})
        elif node.type == "ERROR":
            text = data[node.start_byte:node.end_byte].decode("utf-8", "replace").split("\n")[0][:80]
            out.append({"path": _shown(ctx, real), "line": node.start_point[0] + 1,
                        "column": node.start_point[1] + 1, "severity": "error",
                        "message": f"syntax error near {text!r}", "source": f"syntax ({lang})"})
            continue
        if node.has_error:
            stack.extend(reversed(node.children))
    return out


def semantic_search(args: dict, ctx) -> list[dict]:
    """Chunks of code by meaning, with the policy's `embed` role (optional: without one, this says so)."""
    from ...toolindex import _dot, _unit
    from .vector import embed_texts

    query = str(args.get("query") or "").strip()
    if not query:
        raise _bad("query must not be empty")
    models = getattr(ctx, "models", None)
    if models is None or "embed" not in getattr(models, "roles", {}):
        raise _bad("searching code by meaning needs an embedding model (the embed role in Settings → Models); "
                   "use code.search or code.symbols instead", "Unavailable")
    root = _folder(ctx, args.get("path"))
    idx = _index(ctx, root)
    model = models.role("embed").model
    pending = idx.pending_chunks(model, EMBED_CAP)
    if pending:
        texts = [_chunk_text(root, c) for c in pending]
        vectors, _ = embed_texts(ctx, "embed", texts)
        idx.store_chunks(model, [(c, _unit(v).tobytes()) for c, v in zip(pending, vectors)])
        ctx.log(f"embedded {len(pending)} chunks of code", chunks=len(pending))
    vectors, _ = embed_texts(ctx, "embed", [query])
    q = _unit(vectors[0])
    limit = max(1, min(int(args.get("limit") or 10), 50))
    scored = sorted(((_dot(q, v), c) for c, v in idx.chunk_vectors(model)), key=lambda x: -x[0])[:limit]
    out = []
    for score, c in scored:
        text = _chunk_text(root, c, header=False)
        out.append({"path": _shown(ctx, _abs(root, c["path"])), "start_line": c["start_line"],
                    "end_line": c["end_line"], "symbol": c["name"] or "", "score": round(score, 4),
                    "text": text[:1500]})
    return out


def _chunk_text(root: str, c: dict, header: bool = True) -> str:
    try:
        with open(_abs(root, c["path"]), encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()[c["start_line"] - 1:c["end_line"]]
    except OSError:
        lines = []
    body = "\n".join(lines)[:6000]
    return f"{c['path']}\n{body}" if header else body


# ====================================================================== changes

def _diff(old: str | None, new: str | None, shown: str) -> str:
    return "".join(difflib.unified_diff((old or "").splitlines(keepends=True), (new or "").splitlines(keepends=True),
                                        fromfile="/dev/null" if old is None else f"a/{shown}",
                                        tofile="/dev/null" if new is None else f"b/{shown}"))


def _not_in_git(ctx, real: str) -> None:
    if ".git" in Path(real).parts:
        raise _bad("the agent does not change files inside .git", "PermissionDenied")


def _write(real: str, data: bytes, keep_mode_of: str | None = None) -> None:
    parent = os.path.dirname(real)
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=parent, prefix=".ael-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        if keep_mode_of and os.path.exists(keep_mode_of):
            shutil.copymode(keep_mode_of, tmp)
        os.replace(tmp, real)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def edit(args: dict, ctx) -> dict:
    return workspace.edit(args, ctx)


def edit_preview(args: dict, ctx) -> dict:
    return workspace.edit_preview(args, ctx)


def _create_plan(args: dict, ctx) -> tuple[str, str]:
    real = _real(ctx, args["path"])
    _not_in_git(ctx, real)
    if os.path.lexists(real):
        raise _bad(f"{args['path']} already exists: change it with code.edit", "AlreadyExists")
    content = args.get("content")
    if not isinstance(content, str):
        raise _bad("content must be the new file's text")
    return real, content


def create(args: dict, ctx) -> dict:
    real, content = _create_plan(args, ctx)
    parent = os.path.dirname(real)
    if not os.path.isdir(parent):
        ctx.require("workspace.write", parent)
    data = content.encode("utf-8")
    _write(real, data)
    return {"path": _shown(ctx, real), "created": True, "replacements": 0, "bytes": len(data)}


def create_preview(args: dict, ctx) -> dict:
    real, content = _create_plan(args, ctx)
    shown = _shown(ctx, real)
    diff = _diff(None, content, shown)
    return {"kind": "diff", "path": shown, "created": True, "diff": diff[:DIFF_PREVIEW], "truncated": len(diff) > DIFF_PREVIEW}


def _move_plan(args: dict, ctx) -> tuple[str, str]:
    src, dst = _real(ctx, args["path"]), _real(ctx, args["to"])
    for p in (src, dst):
        _not_in_git(ctx, p)
    if not os.path.lexists(src):
        raise _bad(f"{args['path']} does not exist", "NotFound")
    if os.path.lexists(dst):
        raise _bad(f"{args['to']} already exists", "AlreadyExists")
    if dst.startswith(src + os.sep):
        raise _bad("a folder cannot move into itself")
    return src, dst


def move(args: dict, ctx) -> dict:
    src, dst = _move_plan(args, ctx)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    os.rename(src, dst)
    return {"from": _shown(ctx, src), "to": _shown(ctx, dst), "files": _count(dst)}


def move_preview(args: dict, ctx) -> dict:
    src, dst = _move_plan(args, ctx)
    a, b = _shown(ctx, src), _shown(ctx, dst)
    names = _listing(src)
    text = "".join(f"rename from {a}/{n}\nrename to {b}/{n}\n" if n else f"rename from {a}\nrename to {b}\n"
                   for n in names[:500])
    return {"kind": "diff", "path": f"{a} → {b}", "created": False, "diff": text, "truncated": len(names) > 500}


def _listing(path: str) -> list[str]:
    if not os.path.isdir(path):
        return [""]
    out = []
    for dirpath, dirnames, filenames in os.walk(path):
        dirnames.sort()
        for f in sorted(filenames):
            out.append(os.path.relpath(os.path.join(dirpath, f), path).replace(os.sep, "/"))
    return out


def _count(path: str) -> int:
    return 1 if not os.path.isdir(path) else len(_listing(path))


def _delete_plan(args: dict, ctx) -> str:
    real = _real(ctx, args["path"])
    _not_in_git(ctx, real)
    if not os.path.lexists(real):
        raise _bad(f"{args['path']} does not exist", "NotFound")
    if real == os.path.realpath(ctx.workdir) or os.path.dirname(real) == real:
        raise _bad("the working folder itself cannot be deleted")
    if os.path.isdir(real) and not os.path.islink(real) and os.path.isdir(os.path.join(real, ".git")):
        raise _bad("a folder holding a git repository is not deleted by the agent", "PermissionDenied")
    return real


def delete(args: dict, ctx) -> dict:
    real = _delete_plan(args, ctx)
    n = _count(real)
    if os.path.isdir(real) and not os.path.islink(real):
        for dirpath, dirnames, filenames in os.walk(real):  # every file inside must be writable by this run
            for f in filenames:
                ctx.require("workspace.write", os.path.join(dirpath, f))
        shutil.rmtree(real)
    else:
        os.unlink(real)
    return {"path": _shown(ctx, real), "files": n}


def delete_preview(args: dict, ctx) -> dict:
    real = _delete_plan(args, ctx)
    shown = _shown(ctx, real)
    if os.path.isdir(real) and not os.path.islink(real):
        names = _listing(real)
        parts, used = [], 0
        for n in names:
            part = _file_removal(os.path.join(real, *n.split("/")), f"{shown}/{n}")
            if used + len(part) > DIFF_PREVIEW:
                return {"kind": "diff", "path": shown, "created": False, "diff": "".join(parts), "truncated": True}
            parts.append(part)
            used += len(part)
        return {"kind": "diff", "path": shown, "created": False, "diff": "".join(parts), "truncated": False}
    part = _file_removal(real, shown)
    return {"kind": "diff", "path": shown, "created": False, "diff": part[:DIFF_PREVIEW], "truncated": len(part) > DIFF_PREVIEW}


def _file_removal(real: str, shown: str) -> str:
    try:
        data = Path(real).read_bytes()
    except OSError:
        return f"deleted file {shown}\n"
    if len(data) > 512 * 1024 or b"\0" in data[:8192]:
        return f"deleted file {shown} ({len(data)} bytes)\n"
    return _diff(data.decode("utf-8", "replace"), None, shown)


def _rename_plan(args: dict, ctx) -> dict[str, tuple[str, str]]:
    """{real path: (old text, new text)} for every file the rename changes."""
    name, new = str(args.get("name") or ""), str(args.get("new_name") or "")
    if not re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", name) or not re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", new):
        raise _bad("name and new_name must be identifiers")
    if name == new:
        raise _bad("new_name is the same as name")
    if args.get("file") and args.get("line"):
        at = _lsp_at(ctx, args["file"], int(args["line"]), name)
        if at is not None:
            client, uri, pos = at
            try:
                result = client.request("textDocument/rename", {"textDocument": {"uri": uri}, "position": pos,
                                                                 "newName": new})
            except lsp.LSPError as exc:
                raise _bad(f"the language server cannot rename it: {exc}", "RenameFailed") from None
            plan = {}
            for path, edits in lsp.text_edits(result or {}).items():
                real = os.path.realpath(path)
                ctx.require("workspace.write", real)
                _not_in_git(ctx, real)
                old = workspace._text(real, _shown(ctx, real))
                plan[real] = (old, lsp.apply_edits(old, edits))
            if not plan:
                raise _bad(f"the language server found nothing to rename at {args['file']}:{args['line']}")
            return plan
    root = _folder(ctx, args.get("path"))
    idx = _index(ctx, root)
    files = {d["path"] for d in idx.definitions(name, 500)} | {r["path"] for r in idx.references(name, 5000)}
    if not files:
        raise _bad(f"the code index knows no {name!r} in {args.get('path') or '.'}", "NotFound")
    if len(files) > MAX_RENAME_FILES:
        raise _bad(f"{name!r} is in {len(files)} files, more than {MAX_RENAME_FILES}: rename it in parts")
    word = re.compile(rf"(?<![A-Za-z0-9_$]){re.escape(name)}(?![A-Za-z0-9_$])")
    plan = {}
    for rel in sorted(files):
        real = os.path.realpath(_abs(root, rel))
        ctx.require("workspace.write", real)
        _not_in_git(ctx, real)
        old = workspace._text(real, rel)
        changed = word.sub(new, old)
        if changed != old:
            plan[real] = (old, changed)
    return plan


def rename_symbol(args: dict, ctx) -> dict:
    plan = _rename_plan(args, ctx)
    count = 0
    for real, (old, new) in plan.items():
        count += sum(1 for a, b in zip(old.splitlines(), new.splitlines()) if a != b)
        _write(real, new.encode("utf-8"), keep_mode_of=real)
    return {"name": args["name"], "new_name": args["new_name"], "files": [_shown(ctx, p) for p in plan],
            "lines": count}


def rename_symbol_preview(args: dict, ctx) -> dict:
    plan = _rename_plan(args, ctx)
    diff = "".join(_diff(old, new, _shown(ctx, real)) for real, (old, new) in plan.items())
    return {"kind": "diff", "path": f"{len(plan)} file{'s' if len(plan) != 1 else ''}", "created": False,
            "diff": diff[:DIFF_PREVIEW], "truncated": len(diff) > DIFF_PREVIEW}


def _new_plan(args: dict, ctx) -> tuple[str, dict, list[tuple[str, bytes]]]:
    parent = _folder(ctx, args.get("path"))
    try:
        meta = scaffold.template(str(args.get("template") or ""))
        files = scaffold.plan(meta["id"], str(args.get("name") or ""), args.get("title"))
    except scaffold.TemplateError as exc:
        raise _bad(str(exc)) from None
    target = os.path.join(parent, str(args["name"]))
    if os.path.lexists(target):
        raise _bad(f"{args['name']} already exists in {args.get('path') or '.'}; pick another name", "AlreadyExists")
    return target, meta, files


def new_project(args: dict, ctx) -> dict:
    target, meta, _ = _new_plan(args, ctx)
    try:
        root, files = scaffold.create(os.path.dirname(target), meta["id"], str(args["name"]), args.get("title"))
    except (scaffold.TemplateError, FileExistsError) as exc:
        raise _bad(str(exc), "AlreadyExists") from None
    commands = meta.get("commands") or {}
    return {"path": _shown(ctx, root), "template": meta["id"], "files": files,
            "install_command": commands.get("install") or "", "test_command": commands.get("test") or "",
            "dev_command": commands.get("dev") or "", "port": int(meta.get("port") or 0)}


def new_project_preview(args: dict, ctx) -> dict:
    target, meta, files = _new_plan(args, ctx)
    return {"kind": "new_project", "path": _shown(ctx, target), "template": meta["id"], "name": meta["name"],
            "needs": meta.get("needs") or "", "network": bool(meta.get("network")),
            "files": [rel for rel, _ in files]}


# ====================================================================== commands

def _command(args: dict, ctx, kind: str) -> tuple[str, str]:
    """(command, folder) for code.test, code.format or code.install."""
    root = _project_root(ctx, args.get("path") or ".")
    given = args.get("command")
    if given:
        return terminal_impl.check_command(given), root
    p = code_project.detect(root)
    if kind == "test":
        command = p.test
    elif kind == "format":
        command = p.format
    else:
        try:
            command = code_project.install_command(p, list(args.get("packages") or []), bool(args.get("dev")))
        except ValueError as exc:
            raise _bad(str(exc)) from None
    if not command:
        raise _bad(f"no {kind} command is known for {_shown(ctx, root)} (code.project shows what was found); "
                   "give one with command", "NoCommand")
    return command, root


async def _run_kind(args: dict, ctx, kind: str) -> dict:
    command, root = _command(args, ctx, kind)
    terminal_impl.approved(ctx, command)
    result = await terminal_impl.execute(command, root, int(args.get("timeout_s") or 600), ctx)
    result["passed"] = result["exit_code"] == 0 and not result["timed_out"]
    return result


async def test(args: dict, ctx) -> dict:
    return await _run_kind(args, ctx, "test")


def test_preview(args: dict, ctx) -> dict:
    command, root = _command(args, ctx, "test")
    return terminal_impl.command_preview(command, root, ctx)


async def format(args: dict, ctx) -> dict:  # noqa: A001 (the tool's name)
    return await _run_kind(args, ctx, "format")


def format_preview(args: dict, ctx) -> dict:
    command, root = _command(args, ctx, "format")
    return terminal_impl.command_preview(command, root, ctx)


async def install(args: dict, ctx) -> dict:
    return await _run_kind(args, ctx, "install")


def install_preview(args: dict, ctx) -> dict:
    command, root = _command(args, ctx, "install")
    return terminal_impl.command_preview(command, root, ctx)
