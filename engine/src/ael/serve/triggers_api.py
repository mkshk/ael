"""`/v1/triggers`: the Automations screen's view of the policy's triggers (docs/decisions/0014; ael.triggers).

- `GET /v1/triggers`: `{paused, webhook_port, webhooks_listening, triggers: [...]}`: each trigger as the policy has
  it, with when it last fired, its last run, the times it was skipped (its run was busy) or missed (AEL was not
  running), the next scheduled time, and the problem that stops it (its workflow changed, does not compile, ...).
- `POST /v1/triggers/{name}/run`: start a schedule or webhook trigger's run now (presence).
- `POST /v1/triggers/pause`: `{"paused": true|false}`: stop every trigger, or start them again (presence).

Triggers themselves are policy sections, changed only through `PUT /v1/policy` (presence). See docs/SERVE.md.
"""
from __future__ import annotations

import asyncio

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .automations import Busy, Refused
from .runs import ServeError


def triggers_routes(automations) -> list[Route]:
    from .app import body, field, require

    async def list_triggers(request: Request):
        require(request, app_only=True)
        return JSONResponse(await asyncio.to_thread(automations.status))

    async def run_now(request: Request):
        require(request, presence=True)
        name = request.path_params["name"]
        try:
            run_id = await asyncio.to_thread(automations.run_now, name)
        except KeyError:
            raise ServeError(404, "no_trigger", f"the policy has no automation {name!r}") from None
        except Busy as exc:
            raise ServeError(429, "busy", str(exc)) from None
        except Refused as exc:
            raise ServeError(409, "refused", str(exc)) from None
        return JSONResponse({"run_id": run_id}, status_code=202)

    async def pause(request: Request):
        require(request, presence=True)
        data = await body(request, {"paused"}, {"paused"})
        await asyncio.to_thread(automations.pause, field(data, "paused", bool))
        return JSONResponse({"paused": automations.paused})

    return [
        Route("/v1/triggers", list_triggers, methods=["GET"]),
        Route("/v1/triggers/pause", pause, methods=["POST"]),
        Route("/v1/triggers/{name}/run", run_now, methods=["POST"]),
    ]
