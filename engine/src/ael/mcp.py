"""The MCP bridge: tools of MCP servers as AEL capabilities.

The operator lists servers in the trusted policy, local ones as a program and remote ones as a URL:

    [mcp.servers.notes]
    command = ["python", "notes_server.py"]   # started over stdio; never a shell
    env = { NOTES_DIR = "/data/notes" }        # the only variables it gets, with PATH, HOME, LANG
    trust_annotations = false                  # the default: every tool counts as an `external` effect
    effects = { search = "read" }              # the operator's classification wins over everything

    [mcp.servers.tracker]
    url = "https://mcp.tracker.example/mcp"    # Streamable HTTP; plain http only to this computer
    key = "tracker"                            # a key from [keys] (ael.keys) ...
    # oauth = true                             # ... or a sign-in the desktop app holds

`ael mcp sync` connects to each server, lists its tools and writes a manifest for it
(`.ael/mcp/<server>.json`). From then on every tool is a capability,
`mcp.<server>.<tool>`, with typed inputs from its JSON Schema, an effect, and
the permission scope `mcp.<server>`. A workflow uses it like any capability, so
it is checked statically, needs the scope granted, and is subject to approvals
and checkpoints.

The manifest pins each tool's input schema by hash. If a server later changes
a tool, calling it fails with `McpContractChanged` until the manifest is synced
again. A server cannot quietly change what a checked workflow does.

Both eras of the protocol (docs/decisions/0014, item 3): the client asks `server/discover` first and speaks
2026-07-28 (no handshake; the version, capabilities and client in each request's `_meta`; over HTTP the
`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` and `Mcp-Param-*` headers). A server that answers anything
else gets `initialize` with 2025-11-25 (or the older version it names), and over HTTP its `Mcp-Session-Id`.
AEL declares no client capabilities: a tool that needs sampling, elicitation or roots fails with
`McpUnsupported`.

Server processes run on the host with the user's rights, like any implementation, and a remote server gets
the arguments of every call to it: configure only servers you trust.
"""
from __future__ import annotations

import atexit
import base64
import hashlib
import http.client
import json
import os
import re
import ssl
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from . import __version__
from .keys import NAME as KEY_NAME
from .keys import loopback
from .runtime.errors import CapabilityError

PROTOCOL_VERSION = "2026-07-28"  # the stateless era
LEGACY_VERSION = "2025-11-25"  # the handshake era: the version AEL asks for in `initialize`
LEGACY_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")  # versions a server may answer with
META = "io.modelcontextprotocol/"
CLIENT_INFO = {"name": "ael", "version": __version__}
SERVER_KEYS = {"command", "url", "key", "oauth", "env", "env_pass", "cwd", "timeout", "trust_annotations",
               "effects"}
LOCAL_ONLY = {"env", "env_pass", "cwd"}
EFFECTS = ("read", "write", "external", "irreversible")
NAME = re.compile(r"^[a-z][a-z0-9_]*$")
BASE_ENV = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "SYSTEMROOT")
NODE_PROGRAM = "ael-node"  # in a command: the desktop app's Node.js ($AEL_NODE)
PROBE_S = 5.0  # how long a stdio server has to answer server/discover before `initialize` is tried as well
MAX_MESSAGE = 32 * 1024 * 1024
TOKEN = re.compile(r"^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")  # an HTTP field name (RFC 9110, 5.6.2)
HEADER_TYPES = ("string", "integer", "boolean")
# JSON-RPC errors of the 2026-07-28 revision
HEADER_MISMATCH, MISSING_CAPABILITY, UNSUPPORTED_VERSION = -32020, -32021, -32022


# ---------------------------------------------------------------- configuration


@dataclass(frozen=True)
class ServerConfig:
    name: str
    command: tuple[str, ...] = ()
    env: tuple[tuple[str, str], ...] = ()
    env_pass: tuple[str, ...] = ()
    cwd: str | None = None
    timeout_ms: int = 60_000
    trust_annotations: bool = False
    effects: tuple[tuple[str, str], ...] = ()
    url: str | None = None  # Streamable HTTP instead of a local program
    key: str | None = None  # the [keys] entry whose header goes with each request
    oauth: bool = False  # the desktop app holds a sign-in for it

    @property
    def transport(self) -> str:
        return "http" if self.url else "stdio"

    @property
    def where(self) -> str:
        return self.url or " ".join(self.command)

    @property
    def remote(self) -> bool:
        """Whether calls leave this computer: an HTTP server on another host."""
        return bool(self.url) and not loopback(urlsplit(self.url).hostname or "")

    def argv(self) -> list[str]:
        """The program and its arguments. The program `ael-node` is the Node.js the desktop app ships, which it
        names in $AEL_NODE (the curated local servers of Settings → MCP servers run on it; decision 0014)."""
        command = list(self.command)
        if command and command[0] == NODE_PROGRAM:
            node = os.environ.get("AEL_NODE", "")
            if not node or not os.path.isabs(node) or not os.path.isfile(node):
                raise MCPError(f"cannot start MCP server {self.name}: {NODE_PROGRAM} is the Node.js of the AEL "
                               "desktop app, and this engine was not started by it", type="McpUnavailable",
                               retryable=False)
            command[0] = node
        return command

    def environment(self) -> dict[str, str]:
        """What the server process gets: a few basics, the configured values and the named pass-throughs.
        Not the rest of AEL's environment, which may hold secrets the server has no business with."""
        out = {k: os.environ[k] for k in BASE_ENV if k in os.environ}
        out.update({k: os.environ[k] for k in self.env_pass if k in os.environ})
        out.update(dict(self.env))
        return out

    def to_dict(self) -> dict:
        return {"name": self.name, "transport": self.transport, "where": self.where, "remote": self.remote,
                "command": list(self.command), "url": self.url, "env": dict(self.env), "env_pass": list(self.env_pass),
                "key": self.key, "oauth": self.oauth, "trust_annotations": self.trust_annotations,
                "effects": dict(self.effects), "timeout_ms": self.timeout_ms}


def _server_url(url: Any, at: str) -> str:
    if not isinstance(url, str):
        raise ValueError(f"{at}.url must be an http(s) URL")
    parts = urlsplit(url.strip())
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError(f"{at}.url must be an http(s) URL")
    if parts.username or parts.password:
        raise ValueError(f"{at}.url must not carry a user or password: use key or oauth")
    if parts.scheme == "http" and not loopback(parts.hostname):
        raise ValueError(f"{at}.url: plain http only to this computer; use https")
    if parts.fragment:
        raise ValueError(f"{at}.url must not have a #fragment")
    return url.strip()


@dataclass(frozen=True)
class MCPConfig:
    servers: dict[str, ServerConfig] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: dict, where: str, base: str, duration: Callable[[Any, str], int]) -> "MCPConfig":
        if not isinstance(data, dict) or set(data) - {"servers"}:
            raise ValueError(f"{where}: [mcp] holds only [mcp.servers.NAME] tables")
        servers = {}
        for name, raw in (data.get("servers") or {}).items():
            at = f"{where}: mcp.servers.{name}"
            if not NAME.match(name):
                raise ValueError(f"{at}: server names are lower_case identifiers")
            if not isinstance(raw, dict):
                raise ValueError(f"{at} must be a table")
            unknown = set(raw) - SERVER_KEYS
            if unknown:
                raise ValueError(f"{at}: unknown keys {', '.join(sorted(unknown))}")
            if ("command" in raw) == ("url" in raw):
                raise ValueError(f"{at}: give command (a program on this computer) or url (a server over HTTP)")
            command, url, key, oauth = (), None, raw.get("key"), raw.get("oauth", False)
            if "command" in raw:
                command = raw["command"]
                if isinstance(command, str):
                    command = [command]
                if not isinstance(command, list) or not command or not all(isinstance(c, str) and c
                                                                           for c in command):
                    raise ValueError(f"{at}.command must be a list of strings (the program and its arguments)")
                if key is not None or oauth:
                    raise ValueError(f"{at}: key and oauth are for servers with a url; give a program its "
                                     "variables with env or env_pass")
            else:
                url = _server_url(raw["url"], at)
                if set(raw) & LOCAL_ONLY:
                    raise ValueError(f"{at}: {', '.join(sorted(set(raw) & LOCAL_ONLY))} are for servers started "
                                     "with command")
                if key is not None and (not isinstance(key, str) or not KEY_NAME.fullmatch(key)):
                    raise ValueError(f"{at}.key must name a key of the policy's [keys]")
                if not isinstance(oauth, bool):
                    raise ValueError(f"{at}.oauth must be true or false")
                if key is not None and oauth:
                    raise ValueError(f"{at}: give key or oauth, not both")
            env = raw.get("env") or {}
            if not isinstance(env, dict) or not all(isinstance(v, str) for v in env.values()):
                raise ValueError(f"{at}.env must map names to strings")
            env_pass = raw.get("env_pass") or []
            if not isinstance(env_pass, list) or not all(isinstance(v, str) for v in env_pass):
                raise ValueError(f"{at}.env_pass must be a list of variable names")
            effects = raw.get("effects") or {}
            if not isinstance(effects, dict) or any(v not in EFFECTS for v in effects.values()):
                raise ValueError(f"{at}.effects must map tool names to one of {', '.join(EFFECTS)}")
            trust = raw.get("trust_annotations", False)
            if not isinstance(trust, bool):
                raise ValueError(f"{at}.trust_annotations must be true or false")
            cwd = raw.get("cwd")
            if cwd is not None:
                cwd = cwd if os.path.isabs(os.path.expanduser(cwd)) else os.path.join(base, cwd)
            servers[name] = ServerConfig(
                name, tuple(command), tuple(sorted(env.items())), tuple(env_pass), (cwd or base) if command else None,
                duration(raw["timeout"], f"mcp.servers.{name}.timeout") if "timeout" in raw else 60_000,
                trust, tuple(sorted(effects.items())), url, key, oauth)
        return cls(servers)

    def check_keys(self, keys: dict, where: str) -> None:
        """Each server's `key` must be in [keys] and cover its URL."""
        for server in self.servers.values():
            if server.key is None:
                continue
            key = keys.get(server.key)
            if key is None:
                raise ValueError(f"{where}: mcp.servers.{server.name}.key names {server.key!r}, which [keys] does "
                                 "not have")
            if not key.covers(server.url):
                raise ValueError(f"{where}: the key {server.key!r} may not be sent to {server.url} (its urls do "
                                 "not cover it)")

    def describe(self) -> list[str]:
        out = []
        for s in self.servers.values():
            line = f"mcp server {s.name}: {s.where}"
            if s.remote:
                line += " (remote: each call's arguments go to this server)"
            if s.key:
                line += f" with the key {s.key}"
            elif s.oauth:
                line += " with a sign-in held by the app"
            out.append(line + (" (annotations trusted)" if s.trust_annotations else ""))
        return out


# ---------------------------------------------------------------- client


class MCPError(CapabilityError):
    pass


@dataclass
class Auth:
    """What an HTTP server's requests carry: the policy's keys, and a source of OAuth access tokens
    (`tokens(server, fresh, scope)`, from the desktop app; ael.personal.tokens)."""
    keys: dict = field(default_factory=dict)
    tokens: Callable[[str, bool, str | None], str] | None = None


class _Timeout(Exception):
    pass


class _Stdio:
    """A server process: newline-delimited JSON-RPC on its stdin and stdout."""

    def __init__(self, config: ServerConfig):
        self.config = config
        self.stderr_tail = b""
        self.write_lock = threading.Lock()
        self.cond = threading.Condition()
        self.inbox: dict[Any, dict] = {}
        self.closed = False
        try:
            self.proc = subprocess.Popen(config.argv(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, env=config.environment(), cwd=config.cwd)
        except OSError as exc:
            raise MCPError(f"cannot start MCP server {config.name} ({config.command[0]}): {exc.strerror}",
                           type="McpUnavailable", retryable=False) from None
        self.stderr_reader = threading.Thread(target=self._drain_stderr, daemon=True)
        self.stderr_reader.start()
        threading.Thread(target=self._read, daemon=True).start()

    @property
    def alive(self) -> bool:
        return not self.closed and self.proc.poll() is None

    def _drain_stderr(self) -> None:
        for chunk in iter(lambda: self.proc.stderr.read(4096), b""):
            self.stderr_tail = (self.stderr_tail + chunk)[-4096:]

    def _read(self) -> None:
        for line in iter(self.proc.stdout.readline, b""):
            try:
                message = json.loads(line)
            except ValueError:
                continue  # not protocol traffic (servers must not do this; tolerate it)
            if not isinstance(message, dict):
                continue
            if "method" in message:
                if "id" in message:  # a request from a server of the handshake era: AEL offers none
                    try:
                        self.send({"jsonrpc": "2.0", "id": message["id"],
                                   "error": {"code": -32601, "message": "not supported by AEL"}})
                    except MCPError:
                        pass
                continue  # notifications: logs and progress, not needed
            if "id" in message:
                with self.cond:
                    self.inbox[message["id"]] = message
                    if len(self.inbox) > 64:  # answers nobody waits for any more
                        for stale in list(self.inbox)[:32]:
                            self.inbox.pop(stale, None)
                    self.cond.notify_all()
        with self.cond:
            self.closed = True
            self.cond.notify_all()

    def send(self, message: dict) -> None:
        data = json.dumps(message, separators=(",", ":")).encode("utf-8") + b"\n"
        with self.write_lock:
            try:
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
            except (BrokenPipeError, OSError, ValueError):
                raise self.gone() from None

    def wait(self, ids: set, deadline: float) -> tuple[Any, dict]:
        with self.cond:
            while True:
                for rid in ids:
                    if rid in self.inbox:
                        return rid, self.inbox.pop(rid)
                if self.closed:
                    break
                left = deadline - time.monotonic()
                if left <= 0:
                    raise _Timeout()
                self.cond.wait(left)
        raise self.gone()

    def gone(self) -> MCPError:
        try:  # let it finish exiting, so its last words on stderr are in the message
            self.proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
        self.stderr_reader.join(timeout=1)
        tail = self.stderr_tail.decode("utf-8", "replace").strip()[-500:]
        return MCPError(f"MCP server {self.config.name} stopped" + (f": {tail}" if tail else ""),
                        type="McpUnavailable", retryable=True)

    def close(self) -> None:
        if self.proc.poll() is None:
            try:
                self.proc.stdin.close()
                self.proc.wait(timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                self.proc.kill()
                self.proc.wait()
        with self.cond:
            self.closed = True
            self.cond.notify_all()


class _AuthNeeded(Exception):
    def __init__(self, status: int, challenge: str):
        super().__init__(status)
        self.status, self.challenge = status, challenge

    @property
    def scope(self) -> str | None:
        match = re.search(r'scope="([^"]*)"', self.challenge)
        return match.group(1) if match else None

    @property
    def insufficient_scope(self) -> bool:
        return self.status == 403 and 'error="insufficient_scope"' in self.challenge


class _SessionGone(Exception):
    pass


class _Http:
    """A Streamable HTTP server: each JSON-RPC message is one POST; the answer is JSON or an event stream."""

    def __init__(self, config: ServerConfig):
        self.config = config
        parts = urlsplit(config.url)
        self.https = parts.scheme == "https"
        self.host, self.port = parts.hostname, parts.port or (443 if self.https else 80)
        self.path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
        self.session: str | None = None  # Mcp-Session-Id, in the handshake era
        self.closed = False

    alive = property(lambda self: not self.closed)

    def _connection(self, timeout: float) -> http.client.HTTPConnection:
        if self.https:
            return http.client.HTTPSConnection(self.host, self.port, timeout=timeout,
                                               context=ssl.create_default_context())
        return http.client.HTTPConnection(self.host, self.port, timeout=timeout)

    def _fail(self, message: str, kind: str = "McpUnavailable", retryable: bool = True) -> MCPError:
        return MCPError(f"MCP server {self.config.name}: {message}", type=kind, retryable=retryable)

    def post(self, message: dict, headers: dict, deadline: float, answer: Callable[[dict], None]) -> dict | None:
        """Send one message. For a request, return its response (a JSON-RPC error response included); for a
        notification, None. `answer` sends back a response to a request the server makes on the stream."""
        rid = message.get("id")
        body = json.dumps(message, separators=(",", ":")).encode("utf-8")
        sent = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                "User-Agent": f"ael-runtime/{__version__}", **headers}
        if self.session:
            sent["Mcp-Session-Id"] = self.session
        conn = self._connection(max(0.1, deadline - time.monotonic()))
        try:
            conn.request("POST", self.path, body=body, headers=sent)
            resp = conn.getresponse()
            kind = (resp.getheader("Content-Type") or "").split(";")[0].strip().lower()
            if resp.getheader("Mcp-Session-Id") and message.get("method") == "initialize":
                self.session = resp.getheader("Mcp-Session-Id")
            if resp.status in (401, 403):
                challenge = resp.getheader("WWW-Authenticate") or ""
                resp.read(65536)
                if resp.status == 401 or "insufficient_scope" in challenge:
                    raise _AuthNeeded(resp.status, challenge)
                raise self._fail("the server refused the request (HTTP 403)", "McpRefused", False)
            if resp.status == 404 and "Mcp-Session-Id" in sent:
                raise _SessionGone()
            if 300 <= resp.status < 400:
                raise self._fail(f"the server redirects (HTTP {resp.status}); AEL follows no redirects for MCP: "
                                 "put the address it gives in the policy", "McpUnavailable", False)
            if resp.status == 202 or rid is None:
                resp.read(65536)
                if resp.status >= 400:
                    raise self._fail(f"HTTP {resp.status} for a notification", retryable=resp.status >= 500)
                return None
            if kind == "text/event-stream" and resp.status == 200:
                return self._events(resp, rid, deadline, answer)
            data = resp.read(MAX_MESSAGE + 1)
            if len(data) > MAX_MESSAGE:
                raise self._fail("the answer is too large", retryable=False)
            try:
                parsed = json.loads(data) if kind == "application/json" or data[:1] == b"{" else None
            except ValueError:
                parsed = None
            if isinstance(parsed, dict) and parsed.get("id") == rid and ("result" in parsed or "error" in parsed):
                return parsed
            if isinstance(parsed, dict) and "error" in parsed and parsed.get("id") is None:
                return {**parsed, "id": rid}  # an error the server could not tie to the request
            raise self._fail(f"HTTP {resp.status} without an answer", retryable=resp.status >= 500
                             or resp.status == 429)
        except (_AuthNeeded, _SessionGone, MCPError):
            raise
        except TimeoutError:
            raise _Timeout() from None
        except ssl.SSLError as exc:
            raise self._fail(f"TLS failed: {exc.reason or exc}", retryable=False) from None
        except (OSError, http.client.HTTPException) as exc:
            raise self._fail(f"{type(exc).__name__}: {str(exc)[:200]}") from None
        finally:
            conn.close()

    def _events(self, resp, rid, deadline: float, answer: Callable[[dict], None]) -> dict:
        """Read server-sent events until the response to `rid` arrives."""
        data: list[str] = []
        total = 0
        while True:
            if time.monotonic() > deadline:
                raise _Timeout()
            line = resp.readline(MAX_MESSAGE)
            if not line:
                raise self._fail("the event stream ended before the answer")
            total += len(line)
            if total > MAX_MESSAGE:
                raise self._fail("the answer is too large", retryable=False)
            text = line.decode("utf-8", "replace").rstrip("\r\n")
            if text.startswith("data:"):
                data.append(text[5:].removeprefix(" "))
                continue
            if text or not data:
                continue  # event:, id:, retry: and comments; or an empty event
            try:
                message = json.loads("\n".join(data))
            except ValueError:
                message = None
            data = []
            if not isinstance(message, dict):
                continue
            if "method" in message:
                if "id" in message:  # a request of the handshake era: refuse it
                    answer({"jsonrpc": "2.0", "id": message["id"],
                            "error": {"code": -32601, "message": "not supported by AEL"}})
                continue
            if message.get("id") == rid:
                return message

    def end(self, headers: dict) -> None:
        """End a handshake-era session (DELETE); servers may refuse with 405."""
        if self.session:
            conn = self._connection(3)
            try:
                conn.request("DELETE", self.path, headers={"Mcp-Session-Id": self.session, **headers})
                conn.getresponse().read(65536)
            except (OSError, http.client.HTTPException):
                pass
            finally:
                conn.close()
        self.session = None

    def close(self) -> None:
        self.closed = True


def _safe_ascii(value: str) -> bool:
    return value == value.strip() and all(" " <= c <= "~" for c in value) \
        and not (value.startswith("=?base64?") and value.endswith("?="))


def header_value(value: Any) -> str:
    """A value for an `Mcp-Name` or `Mcp-Param-*` header (2026-07-28): plain ASCII as it is, anything else in
    the `=?base64?…?=` form."""
    if isinstance(value, bool):
        return "true" if value else "false"
    text = str(value)
    if _safe_ascii(text):
        return text
    return "=?base64?" + base64.b64encode(text.encode("utf-8")).decode("ascii") + "?="


def param_headers(tool: dict) -> tuple[list[tuple[tuple[str, ...], str]], str | None]:
    """The `x-mcp-header` annotations of a tool's input schema: ([(property path, header name)], problem).
    A problem makes the tool unusable over HTTP (the client must leave it out)."""
    found: list[tuple[tuple[str, ...], str]] = []
    seen: set[str] = set()

    def walk(schema: Any, path: tuple[str, ...]) -> str | None:
        if not isinstance(schema, dict) or len(path) > 8:
            return None
        for name, prop in (schema.get("properties") or {}).items():
            if not isinstance(prop, dict):
                continue
            header = prop.get("x-mcp-header")
            if header is not None:
                if not isinstance(header, str) or not header or not TOKEN.fullmatch(header):
                    return f"property {name}: x-mcp-header {header!r} is not a header name"
                if header.lower() in seen:
                    return f"x-mcp-header {header!r} is used twice"
                if prop.get("type") not in HEADER_TYPES:
                    return f"property {name}: x-mcp-header is only for strings, integers and booleans"
                seen.add(header.lower())
                found.append((path + (name,), header))
            problem = walk(prop, path + (name,))
            if problem:
                return problem
        return None

    problem = walk(tool.get("inputSchema") or {}, ())
    return found, problem


class Client:
    """One MCP server, either era, over stdio or HTTP. One request at a time."""

    def __init__(self, config: ServerConfig, auth: Auth | None = None):
        self.config = config
        self.auth = auth or Auth()
        self.lock = threading.Lock()
        self.next_id = 0
        self.tools: dict[str, dict] | None = None
        self.excluded: dict[str, str] = {}  # tools left out, and why
        self.era, self.version = "modern", PROTOCOL_VERSION
        self.info: dict = {}
        self.transport: _Stdio | _Http = _Http(config) if config.url else _Stdio(config)
        try:
            with self.lock:
                self._connect()
        except BaseException:
            self.transport.close()
            raise

    @property
    def closed(self) -> bool:
        return not self.transport.alive

    @property
    def timeout_s(self) -> float:
        return self.config.timeout_ms / 1000

    # -- messages

    def _message(self, method: str, params: dict | None, rid: int | None, era: str) -> dict:
        params = dict(params or {})
        if era == "modern":
            params["_meta"] = {**(params.get("_meta") or {}), META + "protocolVersion": PROTOCOL_VERSION,
                               META + "clientCapabilities": {}, META + "clientInfo": CLIENT_INFO}
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if rid is not None:
            message["id"] = rid
        return message

    def _new_id(self) -> int:
        self.next_id += 1
        return self.next_id

    def _auth_headers(self, fresh: bool = False, scope: str | None = None) -> dict:
        if self.config.key:
            from .keys import pick

            key = pick(self.auth.keys, self.config.url, self.config.key) if self.config.key in self.auth.keys \
                else None
            value = key.value() if key else None
            if value is None:
                raise MCPError(f"MCP server {self.config.name} needs the key {self.config.key!r}: add it in Settings "
                               "→ API keys", type="KeyMissing", retryable=False)
            return {key.header: value}
        if self.config.oauth:
            if self.auth.tokens is None:
                raise MCPError(f"MCP server {self.config.name} signs in through the desktop app, which is not "
                               "running this engine", type="McpSignIn", retryable=False)
            return {"Authorization": f"Bearer {self.auth.tokens(self.config.name, fresh, scope)}"}
        return {}

    def _http_headers(self, method: str, params: dict, era: str, tool: dict | None) -> dict:
        if era == "legacy":
            return {"MCP-Protocol-Version": self.version} if method != "initialize" else {}
        headers = {"MCP-Protocol-Version": PROTOCOL_VERSION, "Mcp-Method": method}
        if method == "tools/call":
            headers["Mcp-Name"] = header_value(params.get("name", ""))
            for path, name in param_headers(tool or {})[0]:
                value: Any = params.get("arguments") or {}
                for step in path:
                    value = value.get(step) if isinstance(value, dict) else None
                if value is not None:
                    headers[f"Mcp-Param-{name}"] = header_value(value)
        return headers

    def _send_http(self, message: dict, era: str, tool: dict | None, deadline: float) -> dict | None:
        transport = self.transport
        assert isinstance(transport, _Http)
        method, params = message["method"], message.get("params") or {}
        base = self._http_headers(method, params, era, tool)

        def answer(response: dict) -> None:  # a refusal of a request the server made on the stream
            try:
                transport.post(response, {**base, **self._auth_headers()}, time.monotonic() + 10, answer)
            except (MCPError, _AuthNeeded, _SessionGone, _Timeout):
                pass

        fresh, scope = False, None
        for attempt in range(3):
            try:
                return transport.post(message, {**base, **self._auth_headers(fresh, scope)}, deadline, answer)
            except _AuthNeeded as need:
                if attempt == 2 or not self.config.oauth:
                    what = f"the key {self.config.key!r}" if self.config.key else "requests without a key"
                    if need.insufficient_scope:
                        raise MCPError(f"MCP server {self.config.name} needs more access than the sign-in gives "
                                       f"({need.scope or 'more scopes'})", type="McpRefused", retryable=False)
                    raise MCPError(f"MCP server {self.config.name} refused {what} (HTTP {need.status})" +
                                   ("" if self.config.key else ": it needs a key or a sign-in"),
                                   type="McpRefused", retryable=False) from None
                fresh = True  # the token expired or was revoked: the app refreshes it, or says to sign in again
                if need.insufficient_scope:
                    scope = need.scope or ""
                continue
        raise AssertionError("unreachable")

    def _exchange(self, method: str, params: dict | None, era: str | None = None, tool: dict | None = None,
                  timeout_s: float | None = None) -> dict:
        """One request and its response message (result or error), under the client's lock."""
        era = era or self.era
        rid = self._new_id()
        message = self._message(method, params, rid, era)
        deadline = time.monotonic() + (timeout_s or self.timeout_s)
        try:
            if isinstance(self.transport, _Stdio):
                self.transport.send(message)
                return self.transport.wait({rid}, deadline)[1]
            response = self._send_http(message, era, tool, deadline)
            assert response is not None
            return response
        except _Timeout:
            self._cancel(rid, era)
            self.close()
            raise MCPError(f"MCP server {self.config.name} did not answer {method} within "
                           f"{round((timeout_s or self.timeout_s) * 1000)} ms", type="McpTimeout",
                           retryable=False) from None

    def _cancel(self, rid: int, era: str) -> None:
        try:
            self._notify("notifications/cancelled", {"requestId": rid, "reason": "timed out"}, era)
        except Exception:  # noqa: BLE001 - the server may be gone; it is closed next anyway
            pass

    def _notify(self, method: str, params: dict | None = None, era: str | None = None) -> None:
        era = era or self.era
        message = self._message(method, params, None, era)
        if isinstance(self.transport, _Stdio):
            self.transport.send(message)
        else:
            self._send_http(message, era, None, time.monotonic() + 10)

    def _result(self, method: str, response: dict) -> dict:
        if "error" in response:
            err = response.get("error") or {}
            code = err.get("code") if isinstance(err, dict) else None
            text = str(err.get("message", err) if isinstance(err, dict) else err)[:500]
            if code == MISSING_CAPABILITY:
                raise MCPError(f"MCP server {self.config.name}: {method} needs what AEL does not offer (sampling, "
                               f"elicitation or roots): {text}", type="McpUnsupported", retryable=False)
            if code == UNSUPPORTED_VERSION:
                self.close()  # the server changed: the next call finds out what it speaks now
                raise MCPError(f"MCP server {self.config.name} no longer accepts MCP {self.version}: {text}",
                               type="McpUnsupported", retryable=False)
            if code == HEADER_MISMATCH:
                self.close()
                raise MCPError(f"MCP server {self.config.name}: {method}: {text}; sync the server and check the "
                               "workflow again", type="McpContractChanged", retryable=False)
            raise MCPError(f"MCP server {self.config.name}: {method} failed: {text}", type="McpError",
                           retryable=False)
        result = response.get("result")
        if not isinstance(result, dict):
            result = {}
        kind = result.get("resultType", "complete")
        if kind == "input_required":
            raise MCPError(f"MCP server {self.config.name}: {method} asks for input (elicitation or sampling), "
                           "which AEL does not offer", type="McpUnsupported", retryable=False)
        if kind != "complete":
            raise MCPError(f"MCP server {self.config.name}: {method} returned an unknown result type {kind!r}",
                           type="McpError", retryable=False)
        return result

    # -- connecting

    @staticmethod
    def _discovered(response: dict | None) -> bool | None:
        """True: a server of the stateless era that speaks 2026-07-28; None: not a discover answer."""
        if not response or "result" not in response or not isinstance(response["result"], dict):
            return None
        versions = response["result"].get("supportedVersions")
        if not isinstance(versions, list):
            return None
        return PROTOCOL_VERSION in versions

    def _modern(self, response: dict) -> None:
        if not self._discovered(response):
            versions = (response.get("result") or {}).get("supportedVersions")
            raise MCPError(f"MCP server {self.config.name} speaks MCP {', '.join(map(str, versions or []))}; AEL "
                           f"speaks {PROTOCOL_VERSION} and {LEGACY_VERSION}", type="McpUnsupported",
                           retryable=False)
        self.era, self.version, self.info = "modern", PROTOCOL_VERSION, response["result"]

    def _version_refused(self, response: dict) -> bool:
        err = response.get("error")
        if isinstance(err, dict) and err.get("code") == UNSUPPORTED_VERSION:
            supported = (err.get("data") or {}).get("supported") if isinstance(err.get("data"), dict) else None
            raise MCPError(f"MCP server {self.config.name} speaks MCP {', '.join(map(str, supported or []))}; "
                           f"AEL speaks {PROTOCOL_VERSION} and {LEGACY_VERSION}", type="McpUnsupported",
                           retryable=False)
        return False

    def _connect(self) -> None:
        if isinstance(self.transport, _Http):
            try:
                response = self._exchange("server/discover", {}, era="modern")
            except MCPError as exc:
                if exc.type in ("McpRefused", "McpSignIn", "KeyMissing", "McpTimeout"):
                    raise
                response = None  # a handshake-era server: 400 without a session, or no such method
            if response is not None:
                self._version_refused(response)
                if self._discovered(response) is not None:
                    return self._modern(response)
            return self._initialize()
        # stdio: a server of the handshake era may not answer a request before `initialize` at all. Wait a few
        # seconds for discover, then send `initialize` too, and take whichever answer says what the server is.
        transport = self.transport
        probe = self._new_id()
        transport.send(self._message("server/discover", {}, probe, "modern"))
        try:
            _, response = transport.wait({probe}, time.monotonic() + min(PROBE_S, self.timeout_s))
        except _Timeout:
            response = None
        if response is not None:
            self._version_refused(response)
            if self._discovered(response) is not None:
                return self._modern(response)
            return self._initialize()
        init = self._new_id()
        transport.send(self._message("initialize", self._init_params(), init, "legacy"))
        waiting, deadline = {probe, init}, time.monotonic() + self.timeout_s
        while waiting:
            try:
                rid, response = transport.wait(waiting, deadline)
            except _Timeout:
                raise MCPError(f"MCP server {self.config.name} did not answer server/discover or initialize within "
                               f"{self.config.timeout_ms} ms", type="McpTimeout", retryable=False) from None
            waiting.discard(rid)
            if rid == probe:
                self._version_refused(response)
                if self._discovered(response) is not None:
                    return self._modern(response)
            elif "result" in response or not waiting:
                return self._initialized(self._result("initialize", response))
        raise AssertionError("unreachable")

    @staticmethod
    def _init_params() -> dict:
        return {"protocolVersion": LEGACY_VERSION, "capabilities": {}, "clientInfo": CLIENT_INFO}

    def _initialize(self) -> None:
        self.era, self.version = "legacy", LEGACY_VERSION
        if isinstance(self.transport, _Http):
            self.transport.session = None
        self._initialized(self._result("initialize", self._exchange("initialize", self._init_params(),
                                                                    era="legacy")))

    def _initialized(self, result: dict) -> None:
        version = result.get("protocolVersion")
        if version not in LEGACY_VERSIONS:
            raise MCPError(f"MCP server {self.config.name} answered initialize with MCP {version}, which AEL does not "
                           "speak", type="McpUnsupported", retryable=False)
        self.era, self.version, self.info = "legacy", version, result
        self._notify("notifications/initialized", era="legacy")

    # -- requests

    def request(self, method: str, params: dict | None = None, tool: dict | None = None) -> dict:
        with self.lock:
            for attempt in (0, 1):
                try:
                    return self._result(method, self._exchange(method, params, tool=tool))
                except _SessionGone:  # the server ended the session: start a new one, once
                    if attempt:
                        raise MCPError(f"MCP server {self.config.name} keeps ending the session", type="McpUnavailable",
                                       retryable=True) from None
                    self._initialize()
            raise AssertionError("unreachable")

    def list_tools(self) -> dict[str, dict]:
        if self.tools is None:
            tools, cursor = {}, None
            for _ in range(100):
                page = self.request("tools/list", {"cursor": cursor} if cursor else {})
                for tool in page.get("tools", []):
                    if not isinstance(tool, dict) or not isinstance(tool.get("name"), str):
                        continue
                    if self.config.url and self.era == "modern":
                        problem = param_headers(tool)[1]
                        if problem:  # 2026-07-28: an HTTP client must leave such a tool out
                            self.excluded[tool["name"]] = problem
                            continue
                    tools[tool["name"]] = tool
                cursor = page.get("nextCursor")
                if not cursor:
                    break
            self.tools = tools
        return self.tools

    def call(self, tool: str, arguments: dict) -> dict:
        schema = (self.tools or {}).get(tool)
        return self.request("tools/call", {"name": tool, "arguments": arguments}, tool=schema)

    def close(self) -> None:
        if isinstance(self.transport, _Http) and self.era == "legacy" and self.transport.alive:
            try:
                self.transport.end({"MCP-Protocol-Version": self.version, **self._auth_headers()})
            except MCPError:
                pass
        self.transport.close()


class Pool:
    """One client per server configuration, for the life of the process."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.clients: dict[ServerConfig, Client] = {}

    def get(self, config: ServerConfig, auth: Auth | None = None) -> Client:
        with self.lock:
            client = self.clients.get(config)
            if client is None or client.closed:
                client = self.clients[config] = Client(config, auth)
            elif auth is not None:
                client.auth = auth  # keys and the app's sign-ins as they are now
            return client

    def drop(self, config: ServerConfig) -> None:
        with self.lock:
            client = self.clients.pop(config, None)
        if client is not None:
            client.close()

    def close(self) -> None:
        with self.lock:
            clients, self.clients = list(self.clients.values()), {}
        for client in clients:
            client.close()


POOL = Pool()
atexit.register(POOL.close)


# ---------------------------------------------------------------- tools -> contracts


def schema_hash(tool: dict) -> str:
    return hashlib.sha256(json.dumps(tool.get("inputSchema") or {}, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def snake(name: str) -> str:
    s = re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name)
    s = re.sub(r"[^a-z0-9_]", "_", s.lower()).strip("_")
    s = re.sub(r"_+", "_", s)
    return s if s and s[0].isalpha() else "t_" + s


def type_text(schema: Any, depth: int = 0) -> str:
    """A JSON Schema as an AEL type. Anything this cannot express exactly becomes Any (checked by the server)."""
    if not isinstance(schema, dict) or depth > 6:
        return "Any"
    kind = schema.get("type")
    if isinstance(kind, list):
        kinds = [k for k in kind if k != "null"]
        base = type_text({**schema, "type": kinds[0]}, depth) if len(kinds) == 1 else "Any"
        return base + "?" if "null" in kind and base != "Any" else base
    if "enum" in schema and all(isinstance(v, str) for v in schema["enum"]):
        return "String"
    if kind == "string":
        return "String"
    if kind == "integer":
        return "Int"
    if kind == "number":
        return "Float"
    if kind == "boolean":
        return "Bool"
    if kind == "array":
        return f"List<{type_text(schema.get('items'), depth + 1)}>"
    if kind == "object" and not schema.get("properties") and isinstance(schema.get("additionalProperties"), dict):
        return f"Map<String, {type_text(schema['additionalProperties'], depth + 1)}>"
    return "Any"


def effect_of(tool: dict, config: ServerConfig) -> tuple[str, bool]:
    """(effect, idempotent). The operator's `effects` table wins; annotations count only when trusted;
    otherwise every tool is `external` (by default that needs approval)."""
    name = tool["name"]
    overrides = dict(config.effects)
    hints = tool.get("annotations") or {}
    if name in overrides:
        effect = overrides[name]
        return effect, effect == "read" or bool(config.trust_annotations and hints.get("idempotentHint"))
    if not config.trust_annotations:
        return "external", False
    if hints.get("readOnlyHint"):
        return "read", True
    if hints.get("destructiveHint", True):  # MCP's default for a tool that is not read-only
        return "irreversible", bool(hints.get("idempotentHint"))
    return ("external" if hints.get("openWorldHint", True) else "write"), bool(hints.get("idempotentHint"))


def contract(tool: dict, config: ServerConfig) -> dict:
    schema = tool.get("inputSchema") or {}
    props = schema.get("properties") or {}
    required = set(schema.get("required") or [])
    inputs, names = {}, {}
    for pname, pschema in props.items():
        local = snake(pname)
        while local in inputs:
            local += "_"
        names[local] = pname
        text = type_text(pschema)
        if pname not in required and not text.endswith("?"):
            text += "?"  # optional: the workflow may leave it out, and then it is not sent
        entry: dict[str, Any] = {"type": text}
        if isinstance(pschema, dict) and pschema.get("description"):
            entry["description"] = str(pschema["description"])[:300]
        inputs[local] = entry
    effect, idempotent = effect_of(tool, config)
    description = (tool.get("description") or tool.get("title") or "").strip().replace("\n", " ")
    return {
        "name": f"mcp.{config.name}.{snake(tool['name'])}",
        "version": "1.0.0",
        "description": (description[:400] + f" (MCP tool {tool['name']} of server {config.name})").strip(),
        "input": inputs,
        "output": "McpResult",
        "effect": effect,
        "idempotent": idempotent,
        "permissions": [{"scope": f"mcp.{config.name}"}],
        "timeout": f"{config.timeout_ms}ms",
        "implementation": "ael.capabilities.impl.mcp:call",
        "binding": {"mcp": {"server": config.name, "tool": tool["name"], "args": names,
                            "schema_sha256": schema_hash(tool)}},
    }


def manifest(tools: dict[str, dict], config: ServerConfig) -> dict:
    return {"manifest_version": 1,
            "description": f"MCP server {config.name} ({config.where}), synced by `ael mcp sync`",
            "capabilities": [contract(t, config) for _, t in sorted(tools.items())]}


def manifest_dir(base: str) -> Path:
    return Path(base) / ".ael" / "mcp"


def sync(config: ServerConfig, base: str, pool: Pool = POOL, auth: Auth | None = None) -> Path:
    pool.drop(config)  # a fresh connection: the tool list as the server has it now
    client = pool.get(config, auth)
    tools = client.list_tools()
    target = manifest_dir(base) / f"{config.name}.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(manifest(tools, config), indent=2) + "\n", encoding="utf-8")
    return target


# ---------------------------------------------------------------- calling


def call(binding: dict, args: dict, config: ServerConfig, pool: Pool = POOL, auth: Auth | None = None) -> dict:
    try:
        client = pool.get(config, auth)
        tool = client.list_tools().get(binding["tool"])
    except MCPError as exc:
        if exc.type in ("McpTimeout", "McpUnavailable"):
            pool.drop(config)
        raise
    if tool is None or schema_hash(tool) != binding["schema_sha256"]:
        what = "no longer offers" if tool is None else "changed the input schema of"
        raise MCPError(f"MCP server {config.name} {what} tool {binding['tool']} since `ael mcp sync`; "
                       "sync again and re-check the workflow", type="McpContractChanged", retryable=False)
    arguments = {binding["args"].get(k, k): v for k, v in args.items() if v is not None}
    try:
        result = client.call(binding["tool"], arguments)
    except MCPError as exc:
        if exc.type in ("McpTimeout", "McpUnavailable"):
            pool.drop(config)
        raise
    content = result.get("content") or []
    text = "\n".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text")
    if result.get("isError"):
        raise MCPError(f"MCP tool {binding['tool']} of {config.name} reported an error: {text[:1000]}",
                       type="McpToolError", retryable=False)
    return {"text": text, "structured": result.get("structuredContent"), "content": content}
