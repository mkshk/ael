"""`/v1/browser`: the desktop app renders `browser.fetch` pages in its own Chromium (docs/decisions/0011).

- `GET /v1/browser/jobs`: a server-sent event stream of `job` events, one per `browser.fetch` call, which the
  app follows while the engine runs.
- `POST /v1/browser/gate`: the app asks about every request of the page; the call's Gate (ael.browser) answers
  with the rules of `web.fetch`. A gate id exists only while its call runs.
- `POST /v1/browser/jobs/{id}`: the rendered page, or why it did not render.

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
METHODS = {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"}
ERROR_CODES = {"blocked", "timeout", "load_failed", "gone"}
MAX_TEXT = 3_500_000  # characters; the body limit (4 MiB) is checked first


def browser_routes(hub) -> list[Route]:
    from .app import body, field, require, stream

    async def jobs(request: Request):
        require(request, app_only=True)
        return stream(hub.follow())

    async def gate(request: Request):
        require(request, app_only=True)
        data = await body(request, {"gate", "url", "method", "navigation"}, {"gate", "url", "method"})
        gate_id = field(data, "gate", str)
        url = field(data, "url", str)
        method = field(data, "method", str)
        navigation = field(data, "navigation", bool, False)
        if not ID.fullmatch(gate_id):
            raise ServeError(400, "bad_field", "gate must be a gate id from a job")
        if not url or len(url) > MAX_URL:
            raise ServeError(400, "bad_field", f"url must be 1 to {MAX_URL} characters")
        method = method.upper()
        if method not in METHODS:
            # an unknown method is refused by the gate anyway; say which, without echoing much
            method = method[:16]
        why = await asyncio.to_thread(hub.decide, gate_id, url, method, navigation)
        return JSONResponse({"allow": True} if why is None else {"allow": False, "reason": why})

    async def done(request: Request):
        require(request, app_only=True)
        job_id = request.path_params["job_id"]
        if not ID.fullmatch(job_id):
            raise ServeError(404, "no_job", "no browser.fetch call is waiting for this page")
        data = await body(request, {"final_url", "status", "title", "text", "truncated", "blocked", "blocked_count",
                                    "error"})
        error = field(data, "error", dict)
        if error is not None:
            if error.get("code") not in ERROR_CODES or not isinstance(error.get("message", ""), str):
                raise ServeError(400, "bad_field", f"error.code must be one of {', '.join(sorted(ERROR_CODES))}")
            result = {"error": {"code": error["code"], "message": error.get("message", "")[:1000]}}
        else:
            final = field(data, "final_url", str)
            status = field(data, "status", int, 0)
            title = field(data, "title", str)
            text = field(data, "text", str, "")
            truncated = field(data, "truncated", bool, False)
            blocked = field(data, "blocked", list, [])
            count = field(data, "blocked_count", int, len(blocked))
            if final is None or len(final) > MAX_URL:
                raise ServeError(400, "bad_field", "final_url must be the page's URL")
            if len(text) > MAX_TEXT:
                raise ServeError(400, "bad_field", "text is too long")
            if not all(isinstance(b, str) for b in blocked):
                raise ServeError(400, "bad_field", "blocked must be a list of strings")
            result = {"final_url": final, "status": status, "title": title, "text": text, "truncated": truncated,
                      "blocked": blocked[:50], "blocked_count": max(count, 0)}
        if not hub.complete(job_id, result):
            raise ServeError(404, "no_job", "no browser.fetch call is waiting for this page")
        return JSONResponse({"ok": True})

    return [
        Route("/v1/browser/jobs", jobs, methods=["GET"]),
        Route("/v1/browser/gate", gate, methods=["POST"]),
        Route("/v1/browser/jobs/{job_id}", done, methods=["POST"]),
    ]
