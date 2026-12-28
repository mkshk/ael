"""`/v1/processes`: the dev servers and other long-running commands that tasks started (process.start, M14).

- `GET /v1/processes` (`?run_id=`, `?all=1` for those that exited too): the processes, newest first.
- `GET /v1/processes/{id}/logs` (`?lines=`): the end of a process's output.
- `POST /v1/processes/{id}/stop`: stops it and what it started.

A process outlives the task that started it, so the person can keep using the site it serves: it runs until the
person stops it here (the run card's Stop), the task is cancelled, or the engine stops. All three need the app
token; none grants anything.
"""
from __future__ import annotations

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from ..code.processes import PROCESSES
from .runs import ServeError

MAX_LINES = 2000


def stop_run_processes(run_id: str) -> int:
    """Stops the processes a run started (its cancel); how many were running."""
    stopped = 0
    for p in list(PROCESSES.items.values()):
        if p.run_id == run_id and p.running:
            PROCESSES.stop(p.id, "cancel")
            stopped += 1
    return stopped


def processes_routes() -> list[Route]:
    from .app import require

    def process_of(request: Request):
        p = PROCESSES.items.get(request.path_params["pid"])
        if p is None:
            raise ServeError(404, "not_found", f"no process {request.path_params['pid']}")
        return p

    async def list_processes(request: Request):
        require(request, app_only=True)
        run_id = request.query_params.get("run_id")
        every = request.query_params.get("all") in ("1", "true")
        items = [p for p in PROCESSES.items.values() if (every or p.running) and (not run_id or p.run_id == run_id)]
        return JSONResponse({"processes": [p.to_dict() for p in sorted(items, key=lambda p: -p.started)]})

    async def process_logs(request: Request):
        require(request, app_only=True)
        p = process_of(request)
        try:
            lines = max(1, min(int(request.query_params.get("lines") or 200), MAX_LINES))
        except ValueError:
            raise ServeError(400, "bad_query", "lines is a number") from None
        return JSONResponse(p.to_dict(lines))

    async def stop_process(request: Request):
        require(request, app_only=True)
        p = process_of(request)
        import asyncio

        await asyncio.to_thread(PROCESSES.stop, p.id, "person")
        return JSONResponse(p.to_dict(20))

    return [
        Route("/v1/processes", list_processes, methods=["GET"]),
        Route("/v1/processes/{pid}/logs", process_logs, methods=["GET"]),
        Route("/v1/processes/{pid}/stop", stop_process, methods=["POST"]),
    ]
