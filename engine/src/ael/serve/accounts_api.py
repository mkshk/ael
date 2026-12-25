"""`/v1/accounts` and `/v1/mail`: the person's accounts through the desktop app (docs/decisions/0013).

- `GET /v1/accounts/jobs`: a server-sent event stream of `job` events (`{"op": "token", "account", "kind",
  "fresh"}`, or `{"op": "token", "kind": "mcp", "server", "fresh", "scope"?}` for an MCP server), which the app
  follows: it answers with an access token for a Google or Microsoft account, or an MCP server, it holds the
  sign-in of. The engine keeps the token in memory only, until a minute before it expires.
- `{"op": "token", "kind": "linkedin", "fresh"}` asks for the LinkedIn sign-in (decision 0015, item 3); the app
  answers `{"access_token", "expires_in", "member"}`, where `member` is the OpenID Connect `sub`.
- `POST /v1/accounts/jobs/{id}`: the app's answer: `{"access_token", "expires_in"}`, or
  `{"error": {"code", "message"}}` (codes `not_signed_in`, `refused`, `gone`, `failed`).
- `POST /v1/accounts/forget`: `{"account": name}`, `{"mcp": server}`, `{"linkedin": true}` or `{}`: drop the
  engine's cached access tokens (the person signed out, or changed the account, the MCP server or LinkedIn).
- `GET /v1/mail`: the suppression list, today's sent counts per account, and the `[mail]` settings.
- `DELETE /v1/mail/suppressed/{address}`: takes an address off the suppression list. Only the person does it:
  it needs the user-presence token. Workflows only add to the list (mail.suppress).

Every endpoint needs the app token. Accounts and grants themselves are policy sections, written with
`PUT /v1/policy` (presence). See docs/SERVE.md.
"""
from __future__ import annotations

import json
import re
from urllib.parse import unquote

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from ..mcp import NAME as MCP_NAME
from ..personal.accounts import NAME, MailConfig
from ..personal.mail import MailState
from ..personal.tokens import LINKEDIN_KEY
from .runs import ServeError

ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


def accounts_routes(hub, profile) -> list[Route]:
    from .app import require, stream

    async def jobs(request: Request):
        require(request, app_only=True)
        return stream(hub.follow())

    async def answer(request: Request):
        require(request, app_only=True)
        job_id = request.path_params["job_id"]
        if not ID.fullmatch(job_id):
            raise ServeError(404, "no_job", "no account call is waiting for this answer")
        data = await _json(request)
        error = data.get("error")
        if error is not None and (not isinstance(error, dict) or not isinstance(error.get("code"), str)
                                  or not isinstance(error.get("message", ""), str)):
            raise ServeError(400, "bad_field", "error must be {code, message}")
        if error is None and (not isinstance(data.get("access_token"), str)
                              or not isinstance(data.get("expires_in", 0), (int, float))):
            raise ServeError(400, "bad_field", "an answer is {access_token, expires_in} or {error}")
        if not hub.complete(job_id, data):
            raise ServeError(404, "no_job", "no account call is waiting for this answer")
        return JSONResponse({"ok": True})

    async def forget(request: Request):
        require(request, app_only=True)
        data = await _json(request)
        name, server, linkedin = data.get("account"), data.get("mcp"), data.get("linkedin")
        if sum(v is not None for v in (name, server, linkedin)) > 1:
            raise ServeError(400, "bad_field", "give one of account, mcp and linkedin, or none")
        if name is not None and (not isinstance(name, str) or not NAME.fullmatch(name)):
            raise ServeError(400, "bad_field", "account must be an account name")
        if server is not None:
            # an MCP server's sign-in (Settings → MCP servers): its tokens are cached as mcp:<server>
            if not isinstance(server, str) or not MCP_NAME.fullmatch(server):
                raise ServeError(400, "bad_field", "mcp must be the name of an MCP server")
            name = f"mcp:{server}"
        if linkedin is not None:  # Settings → LinkedIn: the person signed out (decision 0015, item 3)
            if linkedin is not True:
                raise ServeError(400, "bad_field", "linkedin must be true")
            name = LINKEDIN_KEY
        hub.forget(name)
        return JSONResponse({"ok": True})

    def state_and_config():
        try:
            policy = profile.policy()
        except Exception:  # a broken policy still shows the list
            policy = None
        config = getattr(policy, "mail", None) or MailConfig()
        state = MailState.of(policy) if policy is not None else MailState(profile.root / ".ael" / "mail")
        return policy, state, config

    async def mail(request: Request):
        require(request, app_only=True)
        policy, state, config = state_and_config()
        accounts = sorted(n for n, a in (getattr(policy, "accounts", None) or {}).items() if "mail" in a.services)
        listed = [{"address": a, **v} for a, v in sorted(state.suppressed().items())]
        return JSONResponse({"suppressed": listed, "sent_today": {n: state.sent_today(n) for n in accounts},
                             "config": {"daily_limit": config.daily_limit, "postal_address": config.postal_address,
                                        "unsubscribe": config.unsubscribe}})

    async def unsuppress(request: Request):
        require(request, presence=True)
        address = unquote(request.path_params["address"]).strip()
        if not address or len(address) > 254:
            raise ServeError(400, "bad_field", "not an address")
        _, state, _ = state_and_config()
        if not state.unsuppress(address):
            raise ServeError(404, "not_found", "that address is not on the suppression list")
        return JSONResponse({"ok": True})

    return [
        Route("/v1/accounts/jobs", jobs, methods=["GET"]),
        Route("/v1/accounts/jobs/{job_id}", answer, methods=["POST"]),
        Route("/v1/accounts/forget", forget, methods=["POST"]),
        Route("/v1/mail", mail, methods=["GET"]),
        Route("/v1/mail/suppressed/{address:path}", unsuppress, methods=["DELETE"]),
    ]


async def _json(request: Request) -> dict:
    try:
        data = json.loads(await request.body() or b"{}")
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise ServeError(400, "bad_json", "the body is not valid JSON") from None
    if not isinstance(data, dict):
        raise ServeError(400, "bad_json", "the body must be a JSON object")
    return data
