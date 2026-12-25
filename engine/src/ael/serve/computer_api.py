"""`/v1/computer`: computer use through the desktop app (docs/decisions/0012, ael.computer).

- `GET /v1/computer/jobs`: a server-sent event stream of `job` events (observe, target, act, end), which the
  app follows while the engine runs.
- `POST /v1/computer/jobs/{id}`: the app's answer to a job: a JSON object, or `{"error": {"code", "message"}}`.
  The engine checks every field of it (ael.computer) before using it.
- `POST /v1/computer/status`: the app's helper says what it can do here: `backend`, `accessibility`,
  `permissions` (macOS), `note`, or `error` when it cannot start. The Tools roster reads it.

Every endpoint needs the app token: the editor server's token cannot reach them. See docs/SERVE.md.
"""
from __future__ import annotations

import json
import re

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .runs import ServeError

ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
STATUS_KEYS = {"backend", "accessibility", "accessibility_note", "permissions", "note", "error", "platform", "size"}


def computer_routes(hub) -> list[Route]:
    from .app import require, stream

    async def jobs(request: Request):
        require(request, app_only=True)
        return stream(hub.follow())

    async def answer(request: Request):
        require(request, app_only=True)
        job_id = request.path_params["job_id"]
        if not ID.fullmatch(job_id):
            raise ServeError(404, "no_job", "no computer-use call is waiting for this answer")
        try:
            data = json.loads(await request.body() or b"{}")
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise ServeError(400, "bad_json", "the body is not valid JSON") from None
        if not isinstance(data, dict):
            raise ServeError(400, "bad_json", "the body must be a JSON object")
        error = data.get("error")
        if error is not None and (not isinstance(error, dict) or not isinstance(error.get("code"), str)
                                  or not isinstance(error.get("message", ""), str)):
            raise ServeError(400, "bad_field", "error must be {code, message}")
        if not hub.complete(job_id, data):
            raise ServeError(404, "no_job", "no computer-use call is waiting for this answer")
        return JSONResponse({"ok": True})

    async def status(request: Request):
        require(request, app_only=True)
        try:
            data = json.loads(await request.body() or b"{}")
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise ServeError(400, "bad_json", "the body is not valid JSON") from None
        if not isinstance(data, dict):
            raise ServeError(400, "bad_json", "the body must be a JSON object")
        clean: dict = {}
        for key in STATUS_KEYS & set(data):
            value = data[key]
            if key == "permissions":
                if isinstance(value, dict):
                    clean[key] = {str(k)[:40]: v for k, v in list(value.items())[:8] if isinstance(v, bool)}
            elif key in ("accessibility",):
                if isinstance(value, bool):
                    clean[key] = value
            elif key == "size":
                if isinstance(value, dict):
                    clean[key] = {k: v for k, v in value.items() if k in ("width", "height") and isinstance(v, int)}
            elif isinstance(value, str):
                clean[key] = value[:500]
        hub.status = clean
        return JSONResponse({"ok": True})

    return [
        Route("/v1/computer/jobs", jobs, methods=["GET"]),
        Route("/v1/computer/jobs/{job_id}", answer, methods=["POST"]),
        Route("/v1/computer/status", status, methods=["POST"]),
    ]
