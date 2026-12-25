"""A small MCP server, for tests: over stdio when run as a script, and over HTTP through `FakeHttpMcp`.

Over stdio, behaviour is chosen by environment variables:

FAKE_MCP_V2=1          searchNotes has a different input schema (contract drift)
FAKE_MCP_ERA=legacy    (default) the handshake era: `initialize`, then requests; server/discover is unknown
FAKE_MCP_ERA=modern    2026-07-28: server/discover, `_meta` on every request, no `initialize`
FAKE_MCP_ERA=silent    the handshake era, and no answer at all to a request before `initialize`
FAKE_MCP_ERA=future    a stateless server that speaks only a later version
"""
import base64
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

NOTES = {"cats": "Cats purr when content.", "dogs": "Dogs bark at the mail."}
MODERN = "2026-07-28"
META = "io.modelcontextprotocol/"

TOOLS = [
    {"name": "searchNotes", "description": "Find notes containing a word.",
     "inputSchema": {"type": "object", "properties": {
         "query": {"type": "string", "description": "the word"},
         "maxResults": {"type": "integer"}}, "required": ["query"]},
     "annotations": {"readOnlyHint": True}},
    {"name": "delete_note", "description": "Delete a note.",
     "inputSchema": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]},
     "annotations": {"destructiveHint": True, "idempotentHint": True}},
    {"name": "env", "description": "Which environment variables the server can see.",
     "inputSchema": {"type": "object", "properties": {}}, "annotations": {"readOnlyHint": True}},
    {"name": "fail", "description": "Always reports an error.", "inputSchema": {"type": "object"}},
    {"name": "slow", "description": "Takes a while.",
     "inputSchema": {"type": "object", "properties": {"seconds": {"type": "number"}}}},
    {"name": "ask_back", "description": "Asks the client for its roots first.", "inputSchema": {"type": "object"}},
]
HTTP_TOOLS = [
    {"name": "weather", "description": "The weather in a region.",
     "inputSchema": {"type": "object", "properties": {
         "region": {"type": "string", "x-mcp-header": "Region"},
         "options": {"type": "object", "properties": {"metric": {"type": "boolean", "x-mcp-header": "Metric"}}}},
         "required": ["region"]}},
    {"name": "bad_header", "description": "An x-mcp-header on a number: not allowed.",
     "inputSchema": {"type": "object", "properties": {"n": {"type": "number", "x-mcp-header": "N"}}}},
]


def text(value, **extra):
    return {"content": [{"type": "text", "text": value}], **extra}


def tools_for(era, http=False):
    tools = [dict(t) for t in TOOLS] + (HTTP_TOOLS if http else [])
    if os.environ.get("FAKE_MCP_V2"):
        tools[0] = json.loads(json.dumps(tools[0]))
        tools[0]["inputSchema"]["properties"]["query"] = {"type": "array", "items": {"type": "string"}}
    return tools


def run_tool(name, args, era):
    """(result, error) for tools/call."""
    if name == "searchNotes":
        hits = [k for k, v in NOTES.items() if str(args["query"]).lower() in v.lower()]
        hits = hits[: args.get("maxResults", 10)]
        return text("\n".join(NOTES[h] for h in hits), structuredContent={"hits": hits, "args": args}), None
    if name == "delete_note":
        return text(f"deleted {args['name']}"), None
    if name == "env":
        return text(",".join(sorted(os.environ))), None
    if name == "fail":
        return text("the disk is on fire", isError=True), None
    if name == "slow":
        time.sleep(float(args.get("seconds", 5)))
        return text("done"), None
    if name == "ask_back" and era == "modern":
        return {"resultType": "input_required", "inputRequests": {"r1": {"method": "roots/list", "params": {}}}}, None
    if name == "weather":
        return text(f"sunny in {args['region']}", structuredContent={"args": args}), None
    return None, {"code": -32602, "message": f"unknown tool {name}"}


def discover_result(versions=(MODERN,)):
    return {"resultType": "complete", "supportedVersions": list(versions), "capabilities": {"tools": {}},
            "_meta": {META + "serverInfo": {"name": "fake", "version": "1"}}}


def meta_problem(params):
    meta = params.get("_meta") or {}
    if meta.get(META + "protocolVersion") != MODERN or not isinstance(meta.get(META + "clientCapabilities"), dict):
        return {"code": -32602, "message": "missing _meta"}
    return None


# ---------------------------------------------------------------- stdio


def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def result(rid, value):
    send({"jsonrpc": "2.0", "id": rid, "result": value})


def error(rid, err):
    send({"jsonrpc": "2.0", "id": rid, "error": err})


def stdio_main():
    era = os.environ.get("FAKE_MCP_ERA", "legacy")
    initialized = False
    print("fake server starting", file=sys.stderr)
    for line in sys.stdin:
        msg = json.loads(line)
        method, rid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
        if era in ("modern", "future"):
            if method == "server/discover":
                result(rid, discover_result(("2027-01-01",) if era == "future" else (MODERN,)))
                continue
            if era == "future" and rid is not None:
                error(rid, {"code": -32022, "message": "unsupported version",
                            "data": {"supported": ["2027-01-01"], "requested": MODERN}})
                continue
            if rid is not None and method != "initialize" and meta_problem(params):
                error(rid, meta_problem(params))
                continue
        if method == "initialize":
            if era in ("modern", "future"):
                error(rid, {"code": -32601, "message": "method not found"})
                continue
            initialized = True
            result(rid, {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}},
                         "serverInfo": {"name": "fake", "version": "1"}})
        elif era == "silent" and not initialized:
            continue  # some servers of the handshake era drop requests that come before `initialize`
        elif method == "tools/list":
            tools = tools_for(era)
            if not params.get("cursor"):  # two pages, to exercise pagination
                result(rid, {"tools": tools[:2], "nextCursor": "page2"})
            else:
                result(rid, {"tools": tools[2:]})
        elif method == "tools/call":
            name, args = params["name"], params.get("arguments") or {}
            send({"jsonrpc": "2.0", "method": "notifications/message", "params": {"level": "info", "data": name}})
            if name == "ask_back" and era != "modern":
                send({"jsonrpc": "2.0", "id": "srv-1", "method": "roots/list", "params": {}})
                answer = json.loads(sys.stdin.readline())
                result(rid, text(json.dumps(answer.get("error", {}).get("code"))))
                continue
            out, err = run_tool(name, args, era)
            if err:
                error(rid, err)
            else:
                result(rid, out)
        elif rid is not None:
            error(rid, {"code": -32601, "message": "method not found"})


# ---------------------------------------------------------------- HTTP


def b64(value):
    if value.startswith("=?base64?") and value.endswith("?="):
        return base64.b64decode(value[9:-2]).decode()
    return value


class FakeHttpMcp:
    """A Streamable HTTP server. era: "modern" or "legacy". token: the bearer token it wants, or None.
    `stream`: answer tools/call as an event stream. Every request is kept in `seen`."""

    def __init__(self, era="modern", token=None, stream=False):
        self.era, self.token, self.stream = era, token, stream
        self.seen, self.sessions, self.answers = [], set(), []
        self.scope_needed = None  # a scope tools/call needs: 403 insufficient_scope without it
        self.granted = {}  # token -> scope
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def reply(self, status, body=None, headers=None, kind="application/json"):
                data = b"" if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
                self.send_response(status)
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                if data:
                    self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_DELETE(self):
                fake.seen.append({"verb": "DELETE", "headers": self.headers, "message": None})
                fake.sessions.discard(self.headers.get("Mcp-Session-Id"))
                self.reply(200 if fake.era == "legacy" else 405)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                msg = json.loads(self.rfile.read(length) or b"{}")
                fake.seen.append({"verb": "POST", "headers": self.headers, "message": msg})
                auth = self.headers.get("Authorization")
                if fake.token and auth != f"Bearer {fake.token}" and auth not in {f"Bearer {t}" for t in fake.granted}:
                    return self.reply(401, {"error": "unauthorized"},
                                      {"WWW-Authenticate": 'Bearer resource_metadata="http://x/.well-known/oauth-'
                                                           'protected-resource"'})
                if "method" not in msg:  # a response to a request the server made
                    fake.answers.append(msg)
                    return self.reply(202)
                return fake.modern(self, msg) if fake.era == "modern" else fake.legacy(self, msg)

            def log_message(self, *a):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}/mcp"
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def respond(self, h, rid, out, err, events=False):
        message = {"jsonrpc": "2.0", "id": rid, **({"error": err} if err else {"result": out})}
        if not events:
            return h.reply(400 if err and err["code"] in (-32020, -32602, -32022) else 200, message)
        notice = {"jsonrpc": "2.0", "method": "notifications/progress", "params": {"progress": 1}}
        ask = {"jsonrpc": "2.0", "id": "srv-9", "method": "sampling/createMessage", "params": {}}
        parts = [f"event: message\ndata: {json.dumps(notice)}\n\n", ": a comment\n\n"]
        if self.era == "legacy":
            parts.append(f"id: 1\ndata: {json.dumps(ask)}\n\n")
        parts.append(f"data: {json.dumps(message)}\n\n")
        h.reply(200, "".join(parts).encode(), {"Cache-Control": "no-cache"}, "text/event-stream")

    def modern(self, h, msg):
        method, rid, params = msg["method"], msg.get("id"), msg.get("params") or {}
        if rid is None:
            return h.reply(202)
        headers = h.headers
        if headers.get("MCP-Protocol-Version") != MODERN or headers.get("Mcp-Method") != method:
            return self.respond(h, rid, None, {"code": -32020, "message": "Header mismatch: method or version"})
        if meta_problem(params):
            return self.respond(h, rid, None, meta_problem(params))
        if method == "server/discover":
            return self.respond(h, rid, discover_result(), None)
        if method == "tools/list":
            return self.respond(h, rid, {"tools": tools_for("modern", http=True)}, None)
        if method == "tools/call":
            if b64(headers.get("Mcp-Name") or "") != params.get("name"):
                return self.respond(h, rid, None, {"code": -32020, "message": "Header mismatch: Mcp-Name"})
            args = params.get("arguments") or {}
            if params.get("name") == "weather":
                region = headers.get("Mcp-Param-Region")
                metric = headers.get("Mcp-Param-Metric")
                expected = (args.get("options") or {}).get("metric")
                if b64(region or "") != args.get("region") or \
                        (metric != (None if expected is None else str(expected).lower())):
                    return self.respond(h, rid, None, {"code": -32020, "message": "Header mismatch: Mcp-Param"})
            if self.scope_needed:
                token = (headers.get("Authorization") or "").removeprefix("Bearer ")
                if self.scope_needed not in self.granted.get(token, "").split():
                    return h.reply(403, {"error": "insufficient_scope"},
                                   {"WWW-Authenticate": f'Bearer error="insufficient_scope", scope="{self.scope_needed}"'})
            out, err = run_tool(params["name"], args, "modern")
            return self.respond(h, rid, out, err, events=self.stream)
        return self.respond(h, rid, None, {"code": -32601, "message": "method not found"})

    def legacy(self, h, msg):
        method, rid, params = msg["method"], msg.get("id"), msg.get("params") or {}
        session = h.headers.get("Mcp-Session-Id")
        if method == "initialize":
            sid = f"s{len(self.sessions) + len(self.seen)}"
            self.sessions.add(sid)
            out = {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}},
                   "serverInfo": {"name": "fake", "version": "1"}}
            return h.reply(200, {"jsonrpc": "2.0", "id": rid, "result": out}, {"Mcp-Session-Id": sid})
        if not session:
            return h.reply(400, {"jsonrpc": "2.0", "id": None,
                                 "error": {"code": -32000, "message": "Bad Request: No valid session ID provided"}})
        if session not in self.sessions:
            return h.reply(404, {"error": "session not found"})
        if h.headers.get("MCP-Protocol-Version") != "2025-11-25":
            return h.reply(400, {"error": "bad protocol version header"})
        if rid is None:
            return h.reply(202)
        if method == "tools/list":
            return self.respond(h, rid, {"tools": tools_for("legacy", http=True)}, None)
        if method == "tools/call":
            out, err = run_tool(params["name"], params.get("arguments") or {}, "legacy")
            return self.respond(h, rid, out, err, events=self.stream)
        return self.respond(h, rid, None, {"code": -32601, "message": "method not found"})


if __name__ == "__main__":
    stdio_main()
