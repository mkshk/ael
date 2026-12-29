"""`/v1/packs`, `/v1/tables` and `/v1/desktop`: the Packs screen, its tables (the CRM view), and the desktop app's
jobs (notifications and PDF printing). See docs/SERVE.md and docs/PACKS.md.

Packs (decision 0015):
- `GET /v1/packs`: the installed packs, each with its grant (`[packs.<id>]` in the policy) and whether the pack
  changed since it was granted.
- `POST /v1/packs/inspect {path}`: the inspection report of a pack file or folder (ael.packs.check). Nothing is
  installed. The app verifies the signature itself and sends the manifest hash the person saw with the install.
- `POST /v1/packs/install {path, sha256}`: installs it; needs the user-presence token. Grants are not written
  here: the app writes `[packs.<id>]` through PUT /v1/policy, also with the presence token.
- `GET /v1/packs/{id}`, `GET /v1/packs/{id}/files/{name}`, `POST /v1/packs/{id}/test`, and
  `DELETE /v1/packs/{id}` (presence).

Tables: `GET /v1/tables`, `GET /v1/tables/{name}` (`?format=csv` for a CSV file), `PUT` and `DELETE`
`/v1/tables/{name}/rows/{key}`, and `DELETE /v1/tables/{name}` (presence).

Every endpoint needs the app token.
"""
from __future__ import annotations

import asyncio
import csv
import io
import os
import re

from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from ..packs import ID as PACK_ID, MANIFEST, PackError, check, read_pack, run_tests, validate_manifest, workflow_entries
from ..tables import MAX_LIMIT, TableError, Tables
from .runs import ServeError

JOB_ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
MAX_PATH = 4096
FORMULA = ("=", "+", "-", "@", "\t", "\r")  # cells a spreadsheet would run as a formula


def _pack_error(exc: PackError, status: int = 422) -> ServeError:
    return ServeError(status, "bad_pack", str(exc), problems=exc.problems[:50])


def _cell(value) -> str:
    if value is None:
        return ""
    if isinstance(value, (dict, list)):
        import json

        text = json.dumps(value, ensure_ascii=False)
    elif isinstance(value, bool):
        text = "true" if value else "false"
    else:
        text = str(value)
    return "'" + text if text.startswith(FORMULA) else text


def to_csv(rows: list[dict]) -> str:
    """Rows as CSV: key, the fields in the order they first appear, created, updated. Cells that start like a
    formula get a leading apostrophe, so a spreadsheet shows them as text."""
    fields: list[str] = []
    seen = set()
    for r in rows:
        for name in r["row"]:
            if name not in seen and name not in ("key", "created", "updated"):
                seen.add(name)
                fields.append(name)
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\r\n")
    writer.writerow(["key", *fields, "created", "updated"])
    for r in rows:
        writer.writerow([_cell(r["key"]), *(_cell(r["row"].get(f)) for f in fields), r["created"], r["updated"]])
    return out.getvalue()


def packs_routes(manager, profile, desktop) -> list[Route]:
    from .app import body, field, require, stream

    store = manager.packs

    def policy_or_none():
        try:
            return profile.policy()
        except Exception:  # noqa: BLE001 - a broken policy shows every pack as not granted
            return None

    def pack_id_of(request: Request) -> str:
        pack_id = request.path_params["pack_id"]
        if not PACK_ID.fullmatch(pack_id):
            raise ServeError(404, "no_pack", f"no installed pack {pack_id!r}")
        return pack_id

    def grant_of(policy, pack_id: str, sha: str | None) -> dict:
        grant = policy.packs.get(pack_id) if policy is not None else None
        if grant is None:
            return {"granted": False, "grant": None, "changed": False}
        return {"granted": True, "changed": sha is not None and grant.sha256 != sha,
                "grant": {"version": grant.version, "sha256": grant.sha256, "permissions": grant.written}}

    def summary(pack_id: str, policy) -> dict:
        folder = store.folder(pack_id)
        try:
            pack = store.get(pack_id)
        except PackError as exc:
            return {"id": pack_id, "folder": str(folder), "ok": False, "problems": exc.problems[:20],
                    **grant_of(policy, pack_id, None)}
        m = pack.manifest
        problems = validate_manifest(pack)
        return {"id": pack_id, "name": m.get("name"), "version": pack.version, "summary": m.get("summary"),
                "publisher": m.get("publisher"), "sha256": pack.sha256, "signed": pack.signature is not None,
                "folder": str(folder), "ok": not problems, "problems": problems[:20],
                "workflows": [{"workflow": w.get("workflow"), "title": w.get("title"), "summary": w.get("summary"),
                               "file": w.get("file")} for w in workflow_entries(pack)],
                "automations": m.get("automations", []) if isinstance(m.get("automations"), list) else [],
                **grant_of(policy, pack_id, pack.sha256)}

    def installed(pack_id: str):
        if not store.folder(pack_id).is_dir():
            raise ServeError(404, "no_pack", f"no installed pack {pack_id!r}")
        try:
            return store.get(pack_id)
        except PackError as exc:
            raise _pack_error(exc, 409) from None

    def path_of(data: dict) -> str:
        path = field(data, "path", str)
        if not path or len(path) > MAX_PATH or not os.path.isabs(path):
            raise ServeError(400, "bad_field", "path must be the absolute path of a pack file or folder")
        if not os.path.exists(path):
            raise ServeError(404, "no_file", "there is no file or folder at that path")
        return path

    def read(path: str):
        try:
            return read_pack(path)
        except PackError as exc:
            raise _pack_error(exc) from None

    # ---------------------------------------------------------------- packs
    async def list_packs(request: Request):
        require(request, app_only=True)
        policy = policy_or_none()
        packs = await asyncio.to_thread(lambda: [summary(i, policy) for i in store.ids()])
        granted_only = sorted(set(policy.packs) - set(store.ids())) if policy is not None else []
        return JSONResponse({"packs": packs, "folder": str(store.root), "granted_not_installed": granted_only})

    async def inspect(request: Request):
        require(request, app_only=True)
        data = await body(request, {"path"}, {"path"})
        path = path_of(data)
        pack = await asyncio.to_thread(read, path)
        report = await asyncio.to_thread(check, pack, manager.registry())
        policy = policy_or_none()
        current = None
        if isinstance(pack.id, str) and PACK_ID.fullmatch(pack.id) and store.folder(pack.id).is_dir():
            current = await asyncio.to_thread(summary, pack.id, policy)
        return JSONResponse({**report, "installed": current, **grant_of(policy, pack.id, pack.sha256)})

    async def install(request: Request):
        require(request, presence=True)
        data = await body(request, {"path", "sha256"}, {"path", "sha256"})
        path, sha = path_of(data), field(data, "sha256", str)
        pack = await asyncio.to_thread(read, path)
        report = await asyncio.to_thread(check, pack, manager.registry())
        if not report["ok"]:
            raise ServeError(422, "bad_pack", "the pack has problems", problems=report["problems"][:50])
        try:
            folder = await asyncio.to_thread(store.install, pack, sha)
        except PackError as exc:
            raise _pack_error(exc, 409) from None
        return JSONResponse({"id": pack.id, "version": pack.version, "sha256": pack.sha256, "folder": str(folder)})

    async def get_pack(request: Request):
        require(request, app_only=True)
        pack_id = pack_id_of(request)
        pack = await asyncio.to_thread(installed, pack_id)
        report = await asyncio.to_thread(check, pack, manager.registry())
        policy = policy_or_none()
        return JSONResponse({**report, "folder": str(store.folder(pack_id)), **grant_of(policy, pack_id, pack.sha256)})

    async def pack_file(request: Request):
        require(request, app_only=True)
        pack_id = pack_id_of(request)
        name = request.path_params["name"]
        pack = await asyncio.to_thread(installed, pack_id)
        if name == MANIFEST:
            text = pack.manifest_bytes.decode("utf-8")
        elif name in pack.files:
            text = pack.text(name)
        else:
            raise ServeError(404, "no_file", f"pack {pack_id} has no file {name!r}")
        return JSONResponse({"name": name, "text": text})

    async def test_pack(request: Request):
        require(request, app_only=True)
        pack_id = pack_id_of(request)
        data = await body(request, {"test"})
        only = field(data, "test", str)
        pack = await asyncio.to_thread(installed, pack_id)
        results = await run_tests(pack, manager.registry(), only)
        if only is not None and not results:
            raise ServeError(404, "no_test", f"pack {pack_id} has no test {only!r}")
        return JSONResponse({"results": results, "ok": all(r["ok"] for r in results)})

    async def remove_pack(request: Request):
        require(request, presence=True)
        pack_id = pack_id_of(request)
        try:
            removed = await asyncio.to_thread(store.remove, pack_id)
        except (PackError, OSError) as exc:
            raise ServeError(409, "not_removed", f"pack {pack_id} was not removed: {exc}") from None
        if not removed:
            raise ServeError(404, "no_pack", f"no installed pack {pack_id!r}")
        return JSONResponse({"removed": pack_id})

    # ---------------------------------------------------------------- tables
    def tables() -> Tables:
        return Tables.at(profile.policy_path.parent)

    def table_call(fn):
        try:
            return fn()
        except TableError as exc:
            raise ServeError(400, "bad_table", str(exc)) from None

    async def list_tables(request: Request):
        require(request, app_only=True)
        return JSONResponse({"tables": await asyncio.to_thread(tables().tables)})

    async def get_table(request: Request):
        require(request, app_only=True)
        name = request.path_params["name"]
        q = request.query_params
        if q.get("format") == "csv":
            rows = await asyncio.to_thread(table_call, lambda: tables().dump(name))
            return Response(to_csv(rows), media_type="text/csv; charset=utf-8",
                            headers={"content-disposition": f'attachment; filename="{name}.csv"'})
        try:
            offset, limit = int(q.get("offset", 0)), int(q.get("limit", 100))
        except ValueError:
            raise ServeError(400, "bad_query", "offset and limit must be whole numbers") from None
        if offset < 0 or not 1 <= limit <= MAX_LIMIT:
            raise ServeError(400, "bad_query", f"offset must be 0 or more, limit 1 to {MAX_LIMIT}")
        order_by = q.get("order_by") or None
        descending = q.get("descending", "true") not in ("0", "false")
        t = tables()

        def page():
            total = t.count(name)
            rows = t.query(name, order_by=order_by, descending=descending, limit=limit, offset=offset)
            return total, rows

        total, rows = await asyncio.to_thread(table_call, page)
        return JSONResponse({"table": name, "total": total, "offset": offset, "rows": rows})

    async def put_row(request: Request):
        require(request, app_only=True)
        name, key = request.path_params["name"], request.path_params["key"]
        data = await body(request, {"row", "merge"}, {"row"})
        row, merge = field(data, "row", dict), field(data, "merge", bool, True)
        return JSONResponse(await asyncio.to_thread(table_call, lambda: tables().upsert(name, key, row, merge)))

    async def delete_row(request: Request):
        require(request, app_only=True)
        name, key = request.path_params["name"], request.path_params["key"]
        if not await asyncio.to_thread(table_call, lambda: tables().delete(name, key)):
            raise ServeError(404, "no_row", f"table {name} has no row {key!r}")
        return JSONResponse({"deleted": key})

    async def drop_table(request: Request):
        require(request, presence=True)
        name = request.path_params["name"]
        return JSONResponse({"table": name, "deleted_rows": await asyncio.to_thread(table_call,
                                                                                   lambda: tables().drop(name))})

    # ---------------------------------------------------------------- desktop jobs
    async def desktop_jobs(request: Request):
        require(request, app_only=True)
        return stream(desktop.follow())

    async def desktop_done(request: Request):
        require(request, app_only=True)
        job_id = request.path_params["job_id"]
        if not JOB_ID.fullmatch(job_id):
            raise ServeError(404, "no_job", "no desktop job is waiting for this answer")
        data = await body(request, {"pdf", "png", "error"})
        error = field(data, "error", dict)
        if error is not None:
            if not isinstance(error.get("code"), str) or not isinstance(error.get("message", ""), str):
                raise ServeError(400, "bad_field", "error must be {code, message}")
            result = {"error": {"code": error["code"][:40], "message": error.get("message", "")[:1000]}}
        else:
            # A printed page answers {pdf}; a drawn picture answers {png} (both base64).
            answers = {name: field(data, name, str) for name in ("pdf", "png")}
            given = {name: value for name, value in answers.items() if value is not None}
            if len(given) != 1:
                raise ServeError(400, "bad_field", "an answer is {pdf} or {png} (base64), or {error}")
            result = given
        if not desktop.complete(job_id, result):
            raise ServeError(404, "no_job", "no desktop job is waiting for this answer")
        return JSONResponse({"ok": True})

    return [
        Route("/v1/packs", list_packs, methods=["GET"]),
        Route("/v1/packs/inspect", inspect, methods=["POST"]),
        Route("/v1/packs/install", install, methods=["POST"]),
        Route("/v1/packs/{pack_id}", get_pack, methods=["GET"]),
        Route("/v1/packs/{pack_id}", remove_pack, methods=["DELETE"]),
        Route("/v1/packs/{pack_id}/files/{name:path}", pack_file, methods=["GET"]),
        Route("/v1/packs/{pack_id}/test", test_pack, methods=["POST"]),
        Route("/v1/tables", list_tables, methods=["GET"]),
        Route("/v1/tables/{name}", get_table, methods=["GET"]),
        Route("/v1/tables/{name}", drop_table, methods=["DELETE"]),
        Route("/v1/tables/{name}/rows/{key:path}", put_row, methods=["PUT"]),
        Route("/v1/tables/{name}/rows/{key:path}", delete_row, methods=["DELETE"]),
        Route("/v1/desktop/jobs", desktop_jobs, methods=["GET"]),
        Route("/v1/desktop/jobs/{job_id}", desktop_done, methods=["POST"]),
    ]
