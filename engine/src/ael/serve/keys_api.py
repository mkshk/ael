"""`/v1/keys/{name}`: the desktop app hands the running engine an API key's value (docs/decisions/0022, item 2).

The app keeps each key in the operating system's key store and starts the engine with `AEL_APIKEY_<NAME>` set
(decision 0014). A key saved while the engine runs (Settings → API keys, or the card a task shows when it asks for
one) reaches it here instead, so the engine need not restart and cut off the tasks it is running:

- `PUT /v1/keys/{name}` with `{"value": "..."}`: sets `AEL_APIKEY_<NAME>` in this process. The policy must name the
  key (`[keys.<name>]`, which says where it may be sent), so a key never goes anywhere the policy does not say.
- `DELETE /v1/keys/{name}`: unsets it.

Both need the app token and the user-presence token: only the person, with a click in the app, changes a key. The
value is kept only in this process's environment, and masked in the log and the run store from now on; it is never
written to a file, a run record or a log, and never returned. The answers say only whether the key is set.
"""
from __future__ import annotations

import os

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .. import redact
from ..keys import NAME, env_name
from .runs import ServeError

MAX_VALUE = 8192  # as the app's Settings → API keys takes


def keys_routes(manager) -> list[Route]:
    from .app import body, field, require

    def name_of(request: Request) -> str:
        name = request.path_params["name"]
        if not NAME.fullmatch(name):
            raise ServeError(400, "bad_name", "a key's name is lowercase letters, digits, - and _ (32 at most)")
        return name

    async def put_key(request: Request):
        require(request, presence=True)
        name = name_of(request)
        data = await body(request, {"value"}, {"value"})
        value = field(data, "value", str).strip()
        if not value or len(value) > MAX_VALUE or any(c in value for c in "\r\n\0"):
            raise ServeError(400, "bad_field", f"value must be 1 to {MAX_VALUE} characters on one line")
        if name not in manager.policy().keys:
            raise ServeError(409, "no_key", f"the policy has no [keys.{name}]: save where the key may be sent first")
        redact.register(value)  # before it can reach anything that logs or stores
        os.environ[env_name(name)] = value
        return JSONResponse({"name": name, "set": True})

    async def delete_key(request: Request):
        require(request, presence=True)
        name = name_of(request)
        os.environ.pop(env_name(name), None)
        return JSONResponse({"name": name, "set": False})

    return [
        Route("/v1/keys/{name}", put_key, methods=["PUT"]),
        Route("/v1/keys/{name}", delete_key, methods=["DELETE"]),
    ]


__all__ = ["keys_routes"]
