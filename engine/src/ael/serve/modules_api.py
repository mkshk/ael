"""`/v1/modules`: the optional modules for the app's Modules screen (desktop plan M8; docs/modules.md).

- `GET /v1/modules`: each module in the catalogue, how well it and each model fit this computer (compatible,
  slow or unsupported, with the reasons), the variant it would use, download sizes, licences, what is
  installed and whether a module server is running. `?refresh=1` probes the machine again first.
- `POST /v1/modules/{id}/plan` `{"models": [...], "accept_licences": [...]}`: what the app downloads and
  copies to install the module with those models here (ael.modules.plan), every file pinned by SHA-256.
  Refused when the module or a model does not run on this computer (409 unsupported), when a model's
  licence was not accepted (409 licence), or for an unknown model (400).
- `POST /v1/modules/{id}/release`: stops the module's server, if it runs, and forgets what the engine keeps
  about it, so the app can replace or remove its files. Refused (409) while a call is using the module.

The app installs and removes modules; the engine only reads `<data>/modules/<id>/installed.json` and runs
what is there. Reading needs the app token; nothing here changes what a workflow may do.
"""
from __future__ import annotations

import asyncio

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .runs import ServeError


def modules_routes() -> list[Route]:
    from .. import modules
    from ..modules import jobs
    from ..modules.servers import POOL
    from .app import require

    def known(module_id: str) -> None:
        manifests, _ = modules.catalog()
        if module_id not in manifests and modules.read_installed(module_id) is None:
            raise ServeError(404, "no_module", f"there is no module {module_id!r}")

    async def list_modules(request: Request):
        require(request, app_only=True)
        refresh = request.query_params.get("refresh") in ("1", "true")
        report = await asyncio.to_thread(modules.machine_report, refresh)
        view = await asyncio.to_thread(modules.view, report)
        running = POOL.status()
        for item in view["modules"]:
            server = running.get(item["id"])
            item["running"] = bool(server and server["alive"])
            item["busy"] = jobs.active(item["id"]) > 0
        return JSONResponse(view)

    async def plan(request: Request):
        require(request, app_only=True)
        module_id = request.path_params["module_id"]
        try:
            body = await request.json()
        except ValueError:
            raise ServeError(400, "bad_request", "the body must be JSON") from None
        models = body.get("models", []) if isinstance(body, dict) else None
        accepted = body.get("accept_licences", []) if isinstance(body, dict) else None
        if not (isinstance(models, list) and all(isinstance(m, str) for m in models) and len(models) <= 32
                and isinstance(accepted, list) and all(isinstance(m, str) for m in accepted)):
            raise ServeError(400, "bad_request", "models and accept_licences must be lists of model ids")
        report = await asyncio.to_thread(modules.machine_report)
        try:
            found = await asyncio.to_thread(modules.plan, module_id, models, accepted, report)
        except modules.PlanRefused as exc:
            status = {"no_module": 404, "bad_request": 400}.get(exc.code, 409)
            raise ServeError(status, exc.code, exc.message) from None
        return JSONResponse(found)

    async def release(request: Request):
        require(request, app_only=True)
        module_id = request.path_params["module_id"]
        known(module_id)
        if jobs.active(module_id):
            raise ServeError(409, "module_busy", "the module is working on a call: wait for it to finish, or "
                                                 "cancel the run")
        stopped = await asyncio.to_thread(POOL.stop, module_id)
        if module_id == "ocr":
            from .. import ocr

            ocr._choose.cache_clear()
        from ..code import lsp

        await asyncio.to_thread(lsp.reset)  # a language-server module: its servers stop and are looked up again
        return JSONResponse({"id": module_id, "stopped": stopped})

    return [
        Route("/v1/modules", list_modules, methods=["GET"]),
        Route("/v1/modules/{module_id}/plan", plan, methods=["POST"]),
        Route("/v1/modules/{module_id}/release", release, methods=["POST"]),
    ]
