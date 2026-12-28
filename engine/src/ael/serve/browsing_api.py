"""`/v1/browsing`: browser windows for runs, opened and driven by the desktop app (decision 0024; ael.browsing).

- `GET /v1/browsing/jobs`: a server-sent event stream of `job` events, one per step of a `browser.*` call, and the
  notices `handoff` and `end`, which the app follows while the engine runs.
- `POST /v1/browsing/gate`: the app asks before each navigation of a tab while the agent drives; the run's rules
  answer (`{"allow": bool, "reason"}`). A gate id exists only while its run has a window.
- `POST /v1/browsing/jobs/{id}`: the app's answer to a job: the step's result, or `{"error": {"code", "message"}}`.

Every endpoint needs the app token: the editor server's token cannot reach them. See docs/SERVE.md.
"""
from __future__ import annotations

import asyncio
import re

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .runs import ServeError

ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
MAX_URL = 8192
METHODS = {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"}
# what the app's answers hold, across the ops (ael.browsing)
ANSWER_KEYS = {"error", "tab", "url", "title", "status", "dialogs", "text", "elements", "truncated", "note", "element",
               "navigated", "found", "file", "name", "mime", "width", "height", "image", "tabs", "closed"}


def browsing_routes(hub) -> list[Route]:
    from ..browsing import APP_ERRORS
    from .app import body, field, require, stream

    async def jobs(request: Request):
        require(request, app_only=True)
        return stream(hub.follow())

    async def gate(request: Request):
        require(request, app_only=True)
        data = await body(request, {"gate", "url", "method"}, {"gate", "url"})
        gate_id = field(data, "gate", str)
        url = field(data, "url", str)
        method = (field(data, "method", str, "GET") or "GET").upper()[:16]
        if not ID.fullmatch(gate_id):
            raise ServeError(400, "bad_field", "gate must be a gate id from a job")
        if not url or len(url) > MAX_URL:
            raise ServeError(400, "bad_field", f"url must be 1 to {MAX_URL} characters")
        if method not in METHODS:
            return JSONResponse({"allow": False, "reason": f"method {method}"})
        why = await asyncio.to_thread(hub.decide, gate_id, url, method)
        return JSONResponse({"allow": True} if why is None else {"allow": False, "reason": why})

    async def done(request: Request):
        require(request, app_only=True)
        job_id = request.path_params["job_id"]
        if not ID.fullmatch(job_id):
            raise ServeError(404, "no_job", "no browser step is waiting for this answer")
        data = await body(request, ANSWER_KEYS)
        error = data.get("error")
        if error is not None:
            if not isinstance(error, dict) or error.get("code") not in APP_ERRORS \
                    or not isinstance(error.get("message", ""), str):
                raise ServeError(400, "bad_field", f"error.code must be one of {', '.join(sorted(APP_ERRORS))}")
            data = {"error": {"code": error["code"], "message": error.get("message", "")[:1000]}}
        # Each tool checks the fields it reads (ael.capabilities.impl.browser): here only the shape.
        if not hub.complete(job_id, data):
            raise ServeError(404, "no_job", "no browser step is waiting for this answer")
        return JSONResponse({"ok": True})

    return [
        Route("/v1/browsing/jobs", jobs, methods=["GET"]),
        Route("/v1/browsing/gate", gate, methods=["POST"]),
        Route("/v1/browsing/jobs/{job_id}", done, methods=["POST"]),
    ]
