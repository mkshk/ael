"""A small client for language servers (the Language Server Protocol over stdio), for the code tools.

The servers are optional modules (Settings → Modules, decision 0023, item 3): TypeScript 7's own server
(`tsc --lsp --stdio`, for TypeScript and JavaScript) and pyright (`pyright-langserver --stdio`, for Python).
Without one, the code tools answer from the code index instead (tree-sitter: names, not types).

A server is started per project folder and language on first use and kept for IDLE_S seconds after its last
use. It reads the project's files itself; it runs none of the project's code (pyright and tsc analyse, they do
not execute). The client opens the files it asks about (`didOpen`), so answers reflect what is on disk now.
"""
from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urlsplit

IDLE_S = 600
REQUEST_S = 30.0
DIAGNOSTICS_S = 15.0
LANGUAGE_IDS = {"typescript": "typescript", "tsx": "typescriptreact", "javascript": "javascript",
                "python": "python"}
EXT_LANGUAGE = {".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx", ".js": "javascript",
                ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript", ".py": "python", ".pyi": "python"}
SEVERITY = {1: "error", 2: "warning", 3: "information", 4: "hint"}

# language -> the server's command line; filled from the installed language-server modules (ael.modules)
_servers: dict[str, list[str]] = {}
_clients: dict[tuple[str, str], "Client"] = {}
_lock = threading.Lock()


class LSPError(Exception):
    pass


def register(languages: list[str], argv: list[str]) -> None:
    for lang in languages:
        _servers[lang] = list(argv)


def server_for(language: str) -> list[str] | None:
    if not _servers:
        _from_modules()
    return _servers.get(language)


def _from_modules() -> None:
    try:
        from ..modules import installed
    except Exception:  # noqa: BLE001
        return
    try:
        for inst in installed().values():
            runtime = inst.manifest.runtime or {}
            if runtime.get("kind") != "lsp":
                continue
            argv = lsp_command(inst)
            if argv:
                register(list(runtime.get("languages") or []), argv)
    except Exception:  # noqa: BLE001 (a broken module: the index answers instead)
        return


def lsp_command(inst: Any) -> list[str] | None:
    """An installed language-server module's command line: its variant's `command` (or `runtime.command`), with
    `{files}` the folder its archives were unpacked into and `{node}` the Node.js the app installed for modules.
    None when a part is missing (no Node yet, a binary not there)."""
    from ..modules import modules_node

    runtime = inst.manifest.runtime
    variant = inst.manifest.variants.get(inst.variant)
    command = (variant.command if variant is not None and variant.command else None) or runtime.get("command") or []
    files = Path(inst.home) / "files"
    node = None
    argv = []
    for part in command:
        if part == "{node}":
            node = node or modules_node()
            if node is None:
                return None
            argv.append(str(node))
        else:
            argv.append(str(files / part[len("{files}/"):]) if part.startswith("{files}/") else part)
    if not argv or not os.path.isfile(argv[0]):
        return None
    for part, value in zip(command, argv):  # every file the command names must be there
        if part.startswith("{files}/") and not os.path.exists(value):
            return None
    return argv


def reset() -> None:
    """Forget the servers registered from modules (a module was installed or removed): the next use looks again."""
    with _lock:
        _servers.clear()
    stop_all()


def language_of(path: str) -> str | None:
    return EXT_LANGUAGE.get(os.path.splitext(path)[1].lower())


def to_uri(path: str) -> str:
    p = Path(path).resolve().as_posix()
    return "file://" + quote(p if p.startswith("/") else "/" + p, safe="/:")


def from_uri(uri: str) -> str:
    parts = urlsplit(uri)
    path = unquote(parts.path)
    if os.name == "nt" and len(path) > 2 and path[0] == "/" and path[2] == ":":
        path = path[1:]
    return os.path.normpath(path)


class Client:
    def __init__(self, argv: list[str], root: str, language: str):
        self.root, self.language = root, language
        env = {k: v for k, v in os.environ.items() if not k.startswith("AEL_")}
        self.proc = subprocess.Popen(argv, cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, env=env)
        self.next_id = 0
        self.pending: dict[int, dict] = {}
        self.cv = threading.Condition()
        self.diagnostics: dict[str, list[dict]] = {}
        self.diag_at: dict[str, float] = {}
        self.opened: dict[str, int] = {}
        self.last_used = time.monotonic()
        self.dead = False
        self.write_lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True, name="ael-lsp").start()
        caps = {"textDocument": {"definition": {}, "references": {}, "rename": {"prepareSupport": False},
                                 "publishDiagnostics": {}, "diagnostic": {}, "documentSymbol": {}},
                "workspace": {"workspaceEdit": {"documentChanges": True}, "configuration": False}}
        uri = to_uri(root)
        self.request("initialize", {"processId": os.getpid(), "rootUri": uri, "capabilities": caps,
                                    "workspaceFolders": [{"uri": uri, "name": os.path.basename(root) or "project"}]},
                     timeout=60)
        self.notify("initialized", {})

    # ------------------------------------------------------------ wire

    def _send(self, message: dict) -> None:
        data = json.dumps(message).encode("utf-8")
        with self.write_lock:
            if self.proc.stdin is None or self.proc.poll() is not None:
                raise LSPError("the language server has stopped")
            self.proc.stdin.write(b"Content-Length: %d\r\n\r\n" % len(data) + data)
            self.proc.stdin.flush()

    def _read(self) -> None:
        out = self.proc.stdout
        assert out is not None
        try:
            while True:
                headers = {}
                while True:
                    line = out.readline()
                    if not line:
                        raise EOFError
                    line = line.strip()
                    if not line:
                        break
                    k, _, v = line.decode("ascii", "replace").partition(":")
                    headers[k.strip().lower()] = v.strip()
                n = int(headers.get("content-length", "0"))
                body = json.loads(out.read(n)) if n else {}
                self._handle(body)
        except (EOFError, ValueError, OSError):
            pass
        with self.cv:
            self.dead = True
            self.cv.notify_all()

    def _handle(self, m: dict) -> None:
        if "id" in m and "method" in m:  # a request from the server: answer with nothing useful
            result: Any = None
            if m["method"] == "workspace/configuration":
                result = [None for _ in (m.get("params") or {}).get("items") or []]
            try:
                self._send({"jsonrpc": "2.0", "id": m["id"], "result": result})
            except LSPError:
                pass
            return
        if m.get("method") == "textDocument/publishDiagnostics":
            params = m.get("params") or {}
            path = from_uri(params.get("uri", ""))
            with self.cv:
                self.diagnostics[path] = params.get("diagnostics") or []
                self.diag_at[path] = time.monotonic()
                self.cv.notify_all()
            return
        if "id" in m:
            with self.cv:
                self.pending[m["id"]] = m
                self.cv.notify_all()

    def request(self, method: str, params: dict, timeout: float = REQUEST_S) -> Any:
        with self.cv:
            self.next_id += 1
            rid = self.next_id
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        deadline = time.monotonic() + timeout
        with self.cv:
            while rid not in self.pending:
                if self.dead:
                    raise LSPError("the language server stopped")
                left = deadline - time.monotonic()
                if left <= 0:
                    raise LSPError(f"the language server did not answer {method} within {timeout:.0f} s")
                self.cv.wait(left)
            m = self.pending.pop(rid)
        if "error" in m:
            raise LSPError(f"{method}: {(m['error'] or {}).get('message', 'failed')}")
        self.last_used = time.monotonic()
        return m.get("result")

    def notify(self, method: str, params: dict) -> None:
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    # ------------------------------------------------------------ documents

    def open(self, path: str) -> str:
        """Opens (or refreshes) a file with its current text; returns its URI."""
        path = os.path.realpath(path)
        uri = to_uri(path)
        with open(path, encoding="utf-8", errors="replace") as fh:
            text = fh.read()
        lang = LANGUAGE_IDS.get(language_of(path) or self.language, self.language)
        if path in self.opened:
            self.opened[path] += 1
            self.notify("textDocument/didChange", {"textDocument": {"uri": uri, "version": self.opened[path]},
                                                   "contentChanges": [{"text": text}]})
        else:
            self.opened[path] = 1
            self.notify("textDocument/didOpen", {"textDocument": {"uri": uri, "languageId": lang, "version": 1,
                                                                  "text": text}})
        return uri

    def file_diagnostics(self, path: str, timeout: float = DIAGNOSTICS_S) -> list[dict]:
        path = os.path.realpath(path)
        since = time.monotonic()
        uri = self.open(path)
        try:  # pull diagnostics, where the server has them
            result = self.request("textDocument/diagnostic", {"textDocument": {"uri": uri}}, timeout=timeout)
            if isinstance(result, dict) and isinstance(result.get("items"), list):
                return result["items"]
        except LSPError:
            pass
        deadline = since + timeout
        with self.cv:
            while self.diag_at.get(path, 0) < since:
                left = deadline - time.monotonic()
                if left <= 0 or self.dead:
                    break
                self.cv.wait(left)
            return list(self.diagnostics.get(path) or [])

    def close(self) -> None:
        try:
            self.request("shutdown", {}, timeout=5)
            self.notify("exit", {})
        except LSPError:
            pass
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def client(root: str, language: str) -> Client | None:
    """The running server for this project and language, started if need be; None when no module serves it."""
    family = "typescript" if language in ("typescript", "tsx", "javascript") else language
    argv = server_for(family) or server_for(language)
    if argv is None:
        return None
    key = (os.path.realpath(root), family)
    with _lock:
        _reap()
        c = _clients.get(key)
        if c is not None and not c.dead and c.proc.poll() is None:
            c.last_used = time.monotonic()
            return c
        try:
            c = Client(argv, key[0], family)
        except (OSError, LSPError):
            return None
        _clients[key] = c
        return c


def _reap() -> None:
    now = time.monotonic()
    for key, c in list(_clients.items()):
        if c.dead or c.proc.poll() is not None or now - c.last_used > IDLE_S:
            _clients.pop(key, None)
            threading.Thread(target=c.close, daemon=True).start()


def stop_all() -> None:
    with _lock:
        for key, c in list(_clients.items()):
            _clients.pop(key, None)
            c.close()


def location(loc: dict) -> dict | None:
    """An LSP Location or LocationLink as {path, line, column, end_line} (1-based lines)."""
    uri = loc.get("uri") or loc.get("targetUri")
    rng = loc.get("range") or loc.get("targetSelectionRange") or loc.get("targetRange")
    if not uri or not rng:
        return None
    return {"path": from_uri(uri), "line": rng["start"]["line"] + 1, "column": rng["start"]["character"] + 1,
            "end_line": rng["end"]["line"] + 1}


def diagnostic(path: str, d: dict) -> dict:
    rng = d.get("range") or {"start": {"line": 0, "character": 0}}
    code = d.get("code")
    return {"path": path, "line": rng["start"]["line"] + 1, "column": rng["start"]["character"] + 1,
            "severity": SEVERITY.get(d.get("severity") or 1, "error"), "message": str(d.get("message", ""))[:500],
            "source": str(d.get("source") or "") + (f" {code}" if code is not None else "")}


def text_edits(edit: dict) -> dict[str, list[dict]]:
    """A WorkspaceEdit as {path: [TextEdit]}."""
    out: dict[str, list[dict]] = {}
    for uri, edits in (edit.get("changes") or {}).items():
        out.setdefault(from_uri(uri), []).extend(edits)
    for change in edit.get("documentChanges") or []:
        if "textDocument" in change:
            out.setdefault(from_uri(change["textDocument"]["uri"]), []).extend(change.get("edits") or [])
        else:
            raise LSPError("the rename would create, move or delete files; rename them with code.move")
    return out


def apply_edits(text: str, edits: list[dict]) -> str:
    """The text with LSP TextEdits applied (positions in UTF-16 code units, as LSP counts them)."""
    lines = text.splitlines(keepends=True)
    starts = [0]
    for line in lines:
        starts.append(starts[-1] + len(line))

    def offset(pos: dict) -> int:
        n = pos["line"]
        if n >= len(lines):
            return len(text)
        line = lines[n]
        units = pos["character"]
        i = count = 0
        while i < len(line) and count < units:
            count += 2 if ord(line[i]) > 0xFFFF else 1
            i += 1
        return starts[n] + i

    spans = sorted(((offset(e["range"]["start"]), offset(e["range"]["end"]), e.get("newText", "")) for e in edits),
                   reverse=True)
    for a, b, new in spans:
        text = text[:a] + new + text[b:]
    return text
