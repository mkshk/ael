"""Tokens and the request guard of `ael serve`.

Three tokens, all random and at least 32 characters:

    app       the desktop app's main process: every endpoint
    editor    the editor extension: check, compile, draft, mock and dry runs, and the runs it started
    presence  proof that the person at the keyboard acted; sent as `X-AEL-Presence` next to the app
              token, and required to decide approvals and to change the policy

Tokens reach the server on stdin or in an owner-only file, never in the environment (capabilities
start child processes, which would inherit it) and never on the command line (other users can read
process arguments). The server never prints or logs them.

The guard runs before any route. In order, it refuses:
    a Host header that is not 127.0.0.1, localhost or [::1] with the server's own port (DNS rebinding)
    an Origin header that is not on the allowlist (empty by default: browsers get nothing)
    a missing or unknown bearer token
    a request body without Content-Length, or one over the size limit
It adds no CORS headers, and marks every response no-store and nosniff.
"""
from __future__ import annotations

import hmac
import json
import os
import secrets
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable

ROLES = ("app", "editor", "presence")
MIN_TOKEN_LENGTH = 32
MAX_BODY_BYTES = 4 * 1024 * 1024
# Bodies that may be larger, from the app only: a printed PDF in base64 (ael.desktop, MAX_PDF).
LARGE_BODIES = (("/v1/desktop/jobs/", 48 * 1024 * 1024),)
LOOPBACK_NAMES = ("127.0.0.1", "localhost", "[::1]")
PRESENCE_HEADER = b"x-ael-presence"
SECURITY_HEADERS = [
    (b"cache-control", b"no-store"),
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"no-referrer"),
    (b"content-security-policy", b"default-src 'none'; frame-ancestors 'none'"),
]


class TokenError(Exception):
    pass


@dataclass(frozen=True, repr=False)
class Tokens:
    app: str
    editor: str
    presence: str

    def __repr__(self) -> str:  # never show a token, even in a traceback
        return "Tokens(app=***, editor=***, presence=***)"

    @classmethod
    def generate(cls) -> "Tokens":
        return cls(*(secrets.token_urlsafe(32) for _ in ROLES))

    @classmethod
    def from_dict(cls, data: Any, where: str = "tokens") -> "Tokens":
        if not isinstance(data, dict) or set(data) != set(ROLES):
            raise TokenError(f"{where}: expected a JSON object with exactly the keys {', '.join(ROLES)}")
        for role in ROLES:
            value = data[role]
            if not isinstance(value, str) or len(value) < MIN_TOKEN_LENGTH:
                raise TokenError(f"{where}: the {role} token must be a string of at least {MIN_TOKEN_LENGTH} characters")
            if not all(33 <= ord(ch) <= 126 for ch in value):
                raise TokenError(f"{where}: the {role} token must be printable ASCII without spaces")
        if len({data[r] for r in ROLES}) != len(ROLES):
            raise TokenError(f"{where}: the three tokens must differ")
        return cls(data["app"], data["editor"], data["presence"])

    def to_dict(self) -> dict:
        return {"app": self.app, "editor": self.editor, "presence": self.presence}

    def role_of(self, token: str) -> str | None:
        """`app` or `editor` for a bearer token, else None. Compares against both in constant time."""
        given = token.encode("utf-8", "replace")
        is_app = hmac.compare_digest(given, self.app.encode())
        is_editor = hmac.compare_digest(given, self.editor.encode())
        return "app" if is_app else "editor" if is_editor else None

    def is_presence(self, token: str) -> bool:
        return hmac.compare_digest(token.encode("utf-8", "replace"), self.presence.encode())


def read_token_file(path: str | Path) -> Tokens:
    """Tokens from an owner-only JSON file. A missing file is created with new tokens (mode 0600)."""
    path = Path(path)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        tokens = Tokens.generate()
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(tokens.to_dict(), fh)
        return tokens
    if os.name == "posix":
        mode = path.stat().st_mode
        if mode & (stat.S_IRWXG | stat.S_IRWXO):
            raise TokenError(f"{path}: the token file is readable by other users; make it owner-only (chmod 600)")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise TokenError(f"{path}: cannot read the token file: {exc}") from None
    return Tokens.from_dict(data, str(path))


def read_token_line(line: bytes) -> Tokens:
    """Tokens from the first line of stdin: one JSON object."""
    tokens, store = read_launch_line(line)
    if store is not None:
        raise TokenError("stdin: unexpected key store")
    return tokens


def read_launch_line(line: bytes) -> tuple[Tokens, str | None]:
    """The first line of stdin: the tokens, and optionally `store`, the run store URL.

    A Postgres URL holds a password, so it comes this way rather than on the command line, which
    other local users can read, or in the environment, which child processes inherit."""
    try:
        data = json.loads(line.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise TokenError("stdin: the first line must be a JSON object of tokens") from None
    store = None
    if isinstance(data, dict) and "store" in data:
        data = dict(data)
        store = data.pop("store")
        if not isinstance(store, str) or not store.startswith(("sqlite:///", "postgresql://", "postgres://")):
            raise TokenError("stdin: store must be a sqlite:/// or postgresql:// URL")
    return Tokens.from_dict(data, "stdin"), store


# ---------------------------------------------------------------- ASGI guard

ASGIApp = Callable[[dict, Callable[[], Awaitable[dict]], Callable[[dict], Awaitable[None]]], Awaitable[None]]


def error_body(status: int, code: str, message: str) -> bytes:
    return json.dumps({"error": {"status": status, "code": code, "message": message}}).encode()


class Guard:
    """Wraps the Starlette app. Sets `scope["ael.role"]` (app or editor) and `scope["ael.presence"]`."""

    def __init__(self, app: ASGIApp, tokens: Tokens, allow_origins: tuple[str, ...] = (),
                 max_body: int = MAX_BODY_BYTES):
        self.app = app
        self.tokens = tokens
        self.allow_origins = frozenset(o.rstrip("/") for o in allow_origins)
        self.max_body = max_body

    async def __call__(self, scope: dict, receive, send) -> None:
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return
        if scope["type"] != "http":  # no websockets
            await send({"type": "websocket.close", "code": 1008})
            return
        headers: dict[bytes, list[bytes]] = {}
        for name, value in scope["headers"]:
            headers.setdefault(name.lower(), []).append(value)

        def one(name: bytes) -> str | None:
            values = headers.get(name)
            if not values:
                return None
            if len(values) > 1:
                return "\0"  # repeated: never valid
            return values[0].decode("latin-1")

        port = (scope.get("server") or ("", 0))[1]
        host = one(b"host")
        if host is None or host.lower() not in {f"{name}:{port}" for name in LOOPBACK_NAMES}:
            return await self.refuse(send, 403, "bad_host", "the Host header must name this server on the loopback "
                                                            "interface (127.0.0.1, localhost or [::1] with its port)")
        origin = one(b"origin")
        if origin is not None and origin.rstrip("/") not in self.allow_origins:
            return await self.refuse(send, 403, "bad_origin", "requests from this origin are not allowed")
        auth = one(b"authorization") or ""
        scheme, _, token = auth.partition(" ")
        role = self.tokens.role_of(token.strip()) if scheme.lower() == "bearer" and token.strip() else None
        if role is None:
            return await self.refuse(send, 401, "unauthorized", "a valid bearer token is required",
                                     [(b"www-authenticate", b'Bearer realm="ael"')])
        presence = one(PRESENCE_HEADER)
        if scope["method"] in ("POST", "PUT", "PATCH", "DELETE"):
            length = one(b"content-length")
            if length is None:
                if b"transfer-encoding" in headers:
                    return await self.refuse(send, 411, "length_required", "send the body with a Content-Length")
            elif not length.isdigit():
                return await self.refuse(send, 400, "bad_request", "invalid Content-Length")
            else:
                limit = self.max_body
                if role == "app":
                    limit = next((max(n, limit) for prefix, n in LARGE_BODIES if scope["path"].startswith(prefix)),
                                 limit)
                if int(length) > limit:
                    return await self.refuse(send, 413, "too_large", f"the body is over {limit} bytes")
        scope["ael.role"] = role
        scope["ael.presence"] = bool(presence) and role == "app" and self.tokens.is_presence(presence)

        async def secured_send(message: dict) -> None:
            if message["type"] == "http.response.start":
                message = {**message, "headers": [*message.get("headers", []), *SECURITY_HEADERS]}
            await send(message)

        await self.app(scope, receive, secured_send)

    async def refuse(self, send, status: int, code: str, message: str, extra: list | None = None) -> None:
        body = error_body(status, code, message)
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
                                *SECURITY_HEADERS, *(extra or [])]})
        await send({"type": "http.response.body", "body": body})
