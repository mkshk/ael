"""A tiny language server for the tests (stdio, LSP framing): it knows only the documents opened in it.

definition: the first `function NAME` or `def NAME` in an opened document; references and rename: every word NAME
in them; textDocument/diagnostic: an error on each line that holds BAD. It writes each method it is sent to the
file named by the first argument, so a test can see what was asked."""
import json
import re
import sys
from urllib.parse import unquote, urlsplit

docs: dict[str, str] = {}
log = open(sys.argv[1], "a", encoding="utf-8") if len(sys.argv) > 1 else None


def read():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            return None
        line = line.strip()
        if not line:
            break
        k, _, v = line.decode().partition(":")
        headers[k.lower()] = v.strip()
    return json.loads(sys.stdin.buffer.read(int(headers["content-length"])))


def send(message):
    data = json.dumps(message).encode()
    sys.stdout.buffer.write(b"Content-Length: %d\r\n\r\n" % len(data) + data)
    sys.stdout.buffer.flush()


def word_at(uri, pos):
    line = docs[uri].splitlines()[pos["line"]]
    for m in re.finditer(r"[A-Za-z_$][A-Za-z0-9_$]*", line):
        if m.start() <= pos["character"] <= m.end():
            return m.group()
    return None


def occurrences(name):
    for uri, text in docs.items():
        for n, line in enumerate(text.splitlines()):
            for m in re.finditer(rf"(?<![A-Za-z0-9_$]){re.escape(name)}(?![A-Za-z0-9_$])", line):
                yield uri, {"start": {"line": n, "character": m.start()}, "end": {"line": n, "character": m.end()}}


def answer(method, params):
    if method == "initialize":
        return {"capabilities": {"definitionProvider": True, "referencesProvider": True, "renameProvider": True,
                                 "diagnosticProvider": {}}}
    if method == "shutdown":
        return None
    uri = (params.get("textDocument") or {}).get("uri")
    if method == "textDocument/diagnostic":
        items = [{"range": {"start": {"line": n, "character": 0}, "end": {"line": n, "character": 3}},
                  "severity": 1, "message": "BAD is not allowed", "source": "fake", "code": 1}
                 for n, line in enumerate(docs.get(uri, "").splitlines()) if "BAD" in line]
        return {"kind": "full", "items": items}
    name = word_at(uri, params["position"])
    if method == "textDocument/definition":
        for u, text in docs.items():
            for n, line in enumerate(text.splitlines()):
                m = re.search(rf"\b(function|def)\s+{re.escape(name)}\b", line)
                if m:
                    c = m.start(0) + len(m.group(1)) + 1
                    return [{"uri": u, "range": {"start": {"line": n, "character": c},
                                                 "end": {"line": n, "character": c + len(name)}}}]
        return []
    if method == "textDocument/references":
        return [{"uri": u, "range": r} for u, r in occurrences(name)]
    if method == "textDocument/rename":
        changes: dict[str, list] = {}
        for u, r in occurrences(name):
            changes.setdefault(u, []).append({"range": r, "newText": params["newName"]})
        return {"changes": changes}
    raise KeyError(method)


while True:
    m = read()
    if m is None:
        break
    method, params = m.get("method"), m.get("params") or {}
    if log and method:
        log.write(method + "\n")
        log.flush()
    if method in ("textDocument/didOpen", "textDocument/didChange"):
        td = params["textDocument"]
        docs[td["uri"]] = td.get("text") if method.endswith("didOpen") else params["contentChanges"][-1]["text"]
        continue
    if method == "exit":
        break
    if "id" not in m:
        continue
    try:
        send({"jsonrpc": "2.0", "id": m["id"], "result": answer(method, params)})
    except KeyError:
        send({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": f"no {method}"}})
