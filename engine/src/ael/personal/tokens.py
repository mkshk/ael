"""Access tokens for Google and Microsoft accounts, from the desktop app (decision 0013, item 8).

The app holds the person's sign-in (the refresh token, in its keychain store) and follows
`GET /v1/accounts/jobs`. For a call, the engine asks it for an access token:

    {"op": "token", "account": "work", "kind": "google", "fresh": false}
        ->  {"access_token": "...", "expires_in": 3599}

`fresh` is true after the provider refused the last token (401): the app refreshes instead of answering from
its own cache.

The engine keeps the access token in memory until a minute before it expires, never on disk, and never sees
the refresh token. Then the REST helper below calls the provider's API with it.
"""
from __future__ import annotations

import http.client
import json
import ssl
import threading
import time
from typing import Any
from urllib.parse import urlencode, urlsplit

from ..appjobs import AppJobs
from ..runtime.errors import CapabilityError
from .accounts import Account

APP_ENV = "AEL_APP_ACCOUNTS"  # "1" when the desktop app starts `ael serve` and holds account sign-ins
TIMEOUT_S = 30
MAX_BYTES = 32 * 1024 * 1024
ROOTS = {
    ("google", "gmail"): ("https://gmail.googleapis.com", "/gmail/v1"),
    ("google", "calendar"): ("https://www.googleapis.com", "/calendar/v3"),
    ("google", "people"): ("https://people.googleapis.com", "/v1"),
    ("microsoft", "graph"): ("https://graph.microsoft.com", "/v1.0"),
}
APP_ERRORS = {"not_signed_in": "AccountNotReady", "refused": "AccountRefused", "gone": "AccountUnavailable",
              "failed": "AccountUnavailable"}


LINKEDIN_KEY = "linkedin:member"  # the cache key of the LinkedIn sign-in; no account name has a colon

class AppAccounts(AppJobs):
    what = "the app's account sign-ins"
    unavailable = "AccountNotReady"
    capability = "Google and Microsoft accounts"

    def __init__(self, expected: bool = False):
        super().__init__(expected, 10.0)
        self.cache: dict[str, tuple[str, float]] = {}
        self.cache_lock = threading.Lock()

    def token(self, account: Account, fresh: bool = False) -> str:
        with self.cache_lock:
            hit = self.cache.get(account.name)
            if hit and not fresh and hit[1] > time.monotonic():
                return hit[0]
        answer = self.submit({"op": "token", "account": account.name, "kind": account.kind, "fresh": fresh}, 90,
                             CapabilityError(f"account {account.name}: the app did not give a sign-in in time",
                                             type="AccountNotReady", retryable=True))
        error = answer.get("error") if isinstance(answer, dict) else {"code": "failed"}
        if error:
            code = error.get("code") if isinstance(error, dict) else "failed"
            message = str(error.get("message", ""))[:300] if isinstance(error, dict) else ""
            raise CapabilityError(f"account {account.name}: {message or 'the app has no sign-in for it'}",
                                  type=APP_ERRORS.get(code, "AccountUnavailable"), retryable=code == "gone")
        token, expires = answer.get("access_token"), answer.get("expires_in", 300)
        if not isinstance(token, str) or not 10 < len(token) < 8192 or not isinstance(expires, (int, float)):
            raise CapabilityError(f"account {account.name}: the app sent no usable sign-in", type="AccountNotReady",
                                  retryable=False)
        with self.cache_lock:
            self.cache[account.name] = (token, time.monotonic() + max(0.0, float(expires) - 60))
        return token

    def mcp_token(self, server: str, fresh: bool = False, scope: str | None = None) -> str:
        """An access token for an MCP server the app holds a sign-in for (docs/decisions/0014, item 5).
        `scope`, after a 403 insufficient_scope: what the server asked for; the app answers with a token that
        has it, or says to sign in again (that sign-in asks for the union of scopes)."""
        from ..mcp import MCPError

        key = f"mcp:{server}"
        with self.cache_lock:
            hit = self.cache.get(key)
            if hit and not fresh and hit[1] > time.monotonic():
                return hit[0]
        job = {"op": "token", "kind": "mcp", "server": server, "fresh": fresh}
        if scope is not None:
            job["scope"] = scope[:2000]
        answer = self.submit(job, 90, MCPError(f"MCP server {server}: the app did not give a sign-in in time",
                                               type="McpSignIn", retryable=True))
        error = answer.get("error") if isinstance(answer, dict) else {"code": "failed"}
        if error:
            message = str(error.get("message", ""))[:300] if isinstance(error, dict) else ""
            raise MCPError(f"MCP server {server}: {message or 'sign in to it in Settings → MCP servers'}",
                           type="McpSignIn", retryable=False)
        token, expires = answer.get("access_token"), answer.get("expires_in", 300)
        if not isinstance(token, str) or not 10 < len(token) < 16384 or not isinstance(expires, (int, float)):
            raise MCPError(f"MCP server {server}: the app sent no usable sign-in", type="McpSignIn", retryable=False)
        with self.cache_lock:
            self.cache[key] = (token, time.monotonic() + max(0.0, float(expires) - 60))
        return token

    def connector_token(self, account: str, fresh: bool = False) -> str:
        """An access token for a connector account the person signed in to with OAuth (ael.connectors, decision
        0026): the app keeps the refresh token and answers the job; the engine keeps the access token in memory."""
        key = f"connector:{account}"
        with self.cache_lock:
            hit = self.cache.get(key)
            if hit and not fresh and hit[1] > time.monotonic():
                return hit[0]
        answer = self.submit({"op": "token", "kind": "connector", "account": account, "fresh": fresh}, 90,
                             CapabilityError(f"connector account {account}: the app did not give a sign-in in time",
                                             type="ConnectorNotReady", retryable=True))
        error = answer.get("error") if isinstance(answer, dict) else {"code": "failed"}
        if error:
            message = str(error.get("message", ""))[:300] if isinstance(error, dict) else ""
            raise CapabilityError(f"connector account {account}: {message or 'sign in to it in Settings → Connectors'}",
                                  type="ConnectorNotReady", retryable=False)
        token, expires = answer.get("access_token"), answer.get("expires_in", 300)
        if not isinstance(token, str) or not 10 < len(token) < 16384 or not isinstance(expires, (int, float)) \
                or any(c in token for c in "\r\n\0"):
            raise CapabilityError(f"connector account {account}: the app sent no usable sign-in",
                                  type="ConnectorNotReady", retryable=False)
        with self.cache_lock:
            self.cache[key] = (token, time.monotonic() + max(0.0, float(expires) - 60))
        return token

    def linkedin_token(self, fresh: bool = False) -> tuple[str, str]:
        """The LinkedIn access token the app holds (decision 0015, item 3), and the member's id for
        urn:li:person:<id>, which the app read from OpenID Connect's userinfo when the person signed in."""
        key = LINKEDIN_KEY
        with self.cache_lock:
            hit = self.cache.get(key)
            if hit and not fresh and hit[1] > time.monotonic():
                token, _, member = hit[0].partition("\n")
                return token, member
        answer = self.submit({"op": "token", "kind": "linkedin", "fresh": fresh}, 90,
                             CapabilityError("LinkedIn: the app did not give a sign-in in time", type="LinkedInNotReady",
                                             retryable=True))
        error = answer.get("error") if isinstance(answer, dict) else {"code": "failed"}
        if error:
            message = str(error.get("message", ""))[:300] if isinstance(error, dict) else ""
            raise CapabilityError(f"LinkedIn: {message or 'sign in to LinkedIn in Settings → LinkedIn'}",
                                  type="LinkedInNotReady", retryable=False)
        token, expires, member = answer.get("access_token"), answer.get("expires_in", 300), answer.get("member")
        if (not isinstance(token, str) or not 10 < len(token) < 8192 or not isinstance(expires, (int, float))
                or not isinstance(member, str) or not 0 < len(member) <= 200 or "\n" in token + member):
            raise CapabilityError("LinkedIn: the app sent no usable sign-in", type="LinkedInNotReady", retryable=False)
        with self.cache_lock:
            self.cache[key] = (f"{token}\n{member}", time.monotonic() + max(0.0, float(expires) - 60))
        return token, member

    def forget(self, account: str | None = None) -> None:
        with self.cache_lock:
            if account is None:
                self.cache.clear()
            else:
                self.cache.pop(account, None)


_APP: AppAccounts | None = None


def install(hub: AppAccounts | None, previous: AppAccounts | None = None) -> None:
    global _APP
    if hub is None and previous is not None and _APP is not previous:
        return
    _APP = hub


def app_accounts() -> AppAccounts | None:
    return _APP if _APP is not None and _APP.active else None


def hub_or_fail(account: Account) -> AppAccounts:
    hub = app_accounts()
    if hub is None:
        raise CapabilityError(f"account {account.name} ({account.kind}) signs in through the desktop app, which is not "
                              "running this engine", type="AccountNotReady", retryable=False)
    return hub


def call(account: Account, api: str, method: str, path: str, params: dict | None = None, body: Any = None,
         raw: bytes | None = None, content_type: str | None = None, accept_raw: bool = False,
         headers: dict | None = None) -> Any:
    """One request to the provider's API with the account's access token: JSON in and out, or raw bytes."""
    origin, prefix = ROOTS[(account.kind, api)]
    if account.get("api_url"):  # tests and local bridges: the same paths on this computer
        origin = account.get("api_url")
    url = urlsplit(origin)
    target = prefix + path + (f"?{urlencode(params, doseq=True)}" if params else "")
    hub = hub_or_fail(account)
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    for attempt in (0, 1):
        token = hub.token(account, fresh=attempt == 1)
        send = {"Authorization": f"Bearer {token}", "User-Agent": "AEL", "Accept": "*/*" if accept_raw else
                "application/json", **(headers or {})}
        if data is not None:
            send["Content-Type"] = content_type or "application/json"
        cls = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        kwargs = {"context": ssl.create_default_context()} if url.scheme == "https" else {}
        conn = cls(url.hostname, url.port, timeout=TIMEOUT_S, **kwargs)
        try:
            conn.request(method, target, body=data, headers=send)
            resp = conn.getresponse()
            payload = resp.read(MAX_BYTES + 1)
        except OSError as exc:
            raise CapabilityError(f"account {account.name}: {type(exc).__name__}: {str(exc)[:160]}",
                                  type="AccountUnavailable", retryable=method == "GET") from None
        finally:
            conn.close()
        if resp.status == 401 and attempt == 0:
            hub.forget(account.name)
            continue
        break
    if len(payload) > MAX_BYTES:
        raise CapabilityError(f"account {account.name}: the answer is over {MAX_BYTES} bytes", type="AccountUnavailable",
                              retryable=False)
    if resp.status >= 400:
        try:
            detail = json.loads(payload).get("error", {})
            detail = detail.get("message") if isinstance(detail, dict) else str(detail)
        except (ValueError, AttributeError):
            detail = payload[:200].decode("utf-8", "replace")
        kind = ("AccountRefused" if resp.status in (401, 403) else "InputError" if resp.status in (400, 404)
                else "AccountUnavailable")
        raise CapabilityError(f"account {account.name}: {method} {path.split('?')[0]} answered {resp.status}: "
                              f"{str(detail)[:200]}", type=kind, retryable=resp.status in (429, 500, 502, 503, 504)
                              and method == "GET")
    if accept_raw:
        return payload
    if not payload:
        return {}
    try:
        return json.loads(payload)
    except ValueError:
        raise CapabilityError(f"account {account.name}: the answer is not JSON", type="AccountUnavailable",
                              retryable=False) from None
