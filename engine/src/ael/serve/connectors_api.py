"""`/v1/connectors`: the online services AEL connects to, the person's accounts at them, and their secrets
(Settings → Connectors; docs/decisions/0026).

- `GET /v1/connectors`: every service (its fields, how it signs in, how many operations of each effect), the
  accounts the policy connects (`[connectors.<account>]`), each with which of its fields still have no value and
  whether the policy grants it, and the `connector.<service>` grants. No secret is ever in an answer: only whether
  each secret field is set.
- `PUT /v1/connectors/{account}/secrets/{field}` with `{"value": "..."}`: the app hands the running engine a secret
  field of a connected account (it starts the engine with AEL_CONNECTOR_<ACCOUNT>__<FIELD> set, as it does API
  keys, decision 0022 item 2). The value must fit the field.
- `DELETE /v1/connectors/{account}/secrets/{field}`: unsets it.
- `POST /v1/connectors/{account}/test`: runs the service's check, a cheap read (its `check` operation), and says
  whether the service took the account's credentials.

Changing a secret and testing need the app token and the user-presence token (a click in the app). The value is kept
only in this process's environment and masked in the log and the run store from then on; it is never written to a
file, a run record or a log, and never returned. Connecting an account itself is a policy change (the app writes
`[connectors.<account>]` and the `connector.<service>` grant through PUT /v1/policy).
"""
from __future__ import annotations

import asyncio
import os

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .. import redact
from ..connectors.accounts import ACCOUNT, check_value, env_name
from ..connectors.spec import services
from .runs import ServeError

MAX_VALUE = 8192


def account_summary(account, policy=None) -> dict:
    svc = account.spec
    granted = bool(policy is not None and policy.permissions.allows(svc.scope, account.name, "/"))
    return {**account.to_dict(), "missing": account.missing(), "oauth": svc.auth.get("kind") == "oauth",
            "grant": svc.scope, "granted": granted}


def connectors_routes(manager) -> list[Route]:
    from .app import body, field, require

    def account_of(request: Request):
        name = request.path_params["account"]
        if not ACCOUNT.fullmatch(name):
            raise ServeError(400, "bad_name", "an account's name is lower-case letters, digits and -, at most 32")
        account = (manager.policy().connectors or {}).get(name)
        if account is None:
            raise ServeError(404, "no_account", f"the policy connects no account {name}: connect it first")
        return account

    def secret_field(account, request: Request):
        name = request.path_params["field"]
        f = account.spec.field(name)
        if f is None or not f.secret:
            raise ServeError(400, "bad_field", f"{account.spec.title} has no secret field {name!r}")
        return f

    async def list_connectors(request: Request):
        require(request, app_only=True)
        policy = manager.policy()
        known = services()
        return JSONResponse({
            "services": [svc.summary_dict() for svc in known.values()],
            "accounts": [account_summary(a, policy) for _, a in sorted((policy.connectors or {}).items())],
            "grants": {svc.scope: policy.permissions.grants[svc.scope] for svc in known.values()
                       if policy.permissions.grants.get(svc.scope)}})

    async def put_secret(request: Request):
        require(request, presence=True)
        account = account_of(request)
        f = secret_field(account, request)
        data = await body(request, {"value"}, {"value"})
        value = field(data, "value", str).strip()
        if not value or len(value) > MAX_VALUE or any(c in value for c in "\r\n\0"):
            raise ServeError(400, "bad_field", f"value must be 1 to {MAX_VALUE} characters on one line")
        redact.register(value)  # before it can reach anything that logs or stores
        try:
            check_value(f, value, f"{account.spec.title} {f.label}")
        except ValueError as exc:
            raise ServeError(400, "bad_field", redact.text(str(exc))) from None
        os.environ[env_name(account.name, f.name)] = value
        return JSONResponse({"account": account.name, "field": f.name, "set": True})

    async def delete_secret(request: Request):
        require(request, presence=True)
        account = account_of(request)
        f = secret_field(account, request)
        os.environ.pop(env_name(account.name, f.name), None)
        return JSONResponse({"account": account.name, "field": f.name, "set": False})

    async def test_account(request: Request):
        require(request, presence=True)
        account = account_of(request)
        svc = account.spec
        op = svc.operation(svc.check) if svc.check else None
        if op is None:
            raise ServeError(409, "no_check", f"{svc.title} has no check to run")
        missing = account.missing()
        if missing:
            return JSONResponse({"account": account.name, "ok": False, "operation": op.name, "error": {
                "type": "ConnectorNotReady", "message": f"fill in {', '.join(missing)} first"}})
        from ..connectors.call import call
        from ..runtime.errors import CapabilityError

        try:
            await asyncio.to_thread(call, svc, op, account, {}, manager.policy())
        except CapabilityError as exc:
            return JSONResponse({"account": account.name, "ok": False, "operation": op.name,
                                 "error": {"type": exc.type, "message": redact.text(exc.message)}})
        except Exception as exc:  # noqa: BLE001 - a test says what went wrong, it does not fail the request
            return JSONResponse({"account": account.name, "ok": False, "operation": op.name,
                                 "error": {"type": "ConnectorFailed", "message": redact.text(str(exc))[:400]}})
        return JSONResponse({"account": account.name, "ok": True, "operation": op.name})

    return [
        Route("/v1/connectors", list_connectors, methods=["GET"]),
        Route("/v1/connectors/{account}/secrets/{field}", put_secret, methods=["PUT"]),
        Route("/v1/connectors/{account}/secrets/{field}", delete_secret, methods=["DELETE"]),
        Route("/v1/connectors/{account}/test", test_account, methods=["POST"]),
    ]


__all__ = ["account_summary", "connectors_routes"]
