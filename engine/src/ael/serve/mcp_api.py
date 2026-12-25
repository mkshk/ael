"""`/v1/mcp`: the MCP servers of the policy, for Settings → MCP servers (docs/decisions/0014, item 6).

- `GET /v1/mcp`: each server in `[mcp.servers.*]` (where it is, whether it is remote, how it signs in, the
  effects the policy gives its tools) and its synced manifest: when it was synced and each tool's capability,
  effect and description. Nothing is started.
- `POST /v1/mcp/{name}/check`: connects to the server and compares its tools with the manifest: each tool is
  `same`, `changed` (its input schema drifted), `new` (not synced yet) or `gone`. Also the protocol era and
  version it speaks, and the tools left out because their `x-mcp-header` annotations are invalid.
- `POST /v1/mcp/{name}/sync`: writes the manifest from the server's tools as they are now, as `ael mcp sync`
  does. Syncing accepts what the server offers, so only the person does it: it needs the user-presence token.

Servers themselves, their effects and the `mcp.<name>` grant are policy sections, changed only through
`PUT /v1/policy` (presence). See docs/SERVE.md and docs/MCP.md.
"""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .runs import ServeError

STATUS = {"McpSignIn": 409, "KeyMissing": 409, "McpRefused": 403, "McpTimeout": 504, "McpUnsupported": 422,
          "McpUnavailable": 502, "McpError": 502, "McpContractChanged": 409}


def mcp_routes(manager) -> list[Route]:
    from .. import mcp
    from ..capabilities.impl.mcp import auth
    from .app import require

    def server_of(request: Request):
        policy = manager.policy()
        name = request.path_params["name"]
        server = policy.mcp.servers.get(name)
        if server is None:
            raise ServeError(404, "no_server", f"the policy has no MCP server {name!r}")
        return policy, server

    def manifest_of(policy, name: str) -> tuple[dict | None, str | None]:
        path = mcp.manifest_dir(policy.base or str(manager.profile.root)) / f"{name}.json"
        if not path.is_file():
            return None, None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None, None
        synced = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(timespec="seconds")
        return data, synced

    def tools_of(data: dict | None) -> list[dict]:
        out = []
        for cap in (data or {}).get("capabilities", []):
            binding = (cap.get("binding") or {}).get("mcp") or {}
            out.append({"capability": cap.get("name"), "tool": binding.get("tool"), "effect": cap.get("effect"),
                        "idempotent": cap.get("idempotent", False), "description": cap.get("description", ""),
                        "schema_sha256": binding.get("schema_sha256")})
        return out

    def failure(exc) -> ServeError:
        kind = getattr(exc, "type", "McpError")
        return ServeError(STATUS.get(kind, 502), kind, getattr(exc, "message", None) or str(exc))

    async def list_servers(request: Request):
        require(request, app_only=True)
        policy = manager.policy()
        servers = []
        for name, server in sorted(policy.mcp.servers.items()):
            data, synced = manifest_of(policy, name)
            servers.append({**server.to_dict(), "synced": synced, "tools": tools_of(data),
                            "granted": bool(policy.permissions.grants.get(f"mcp.{name}"))})
        return JSONResponse({"servers": servers})

    async def check(request: Request):
        require(request, app_only=True)
        policy, server = server_of(request)
        data, synced = manifest_of(policy, server.name)
        pinned = {t["tool"]: t["schema_sha256"] for t in tools_of(data)}

        def look() -> tuple:
            mcp.POOL.drop(server)  # a fresh connection: the tools as the server has them now
            client = mcp.POOL.get(server, auth(policy))
            return client, client.list_tools()

        try:
            client, live = await asyncio.to_thread(look)
        except mcp.MCPError as exc:
            raise failure(exc) from None
        tools = []
        for name, tool in sorted(live.items()):
            status = "new" if name not in pinned else \
                ("same" if pinned[name] == mcp.schema_hash(tool) else "changed")
            tools.append({"tool": name, "status": status})
        tools.extend({"tool": name, "status": "gone"} for name in sorted(set(pinned) - set(live)))
        info = client.info.get("serverInfo") or (client.info.get("_meta") or {}).get(mcp.META + "serverInfo") or {}
        return JSONResponse({"name": server.name, "era": client.era, "version": client.version,
                             "server": {"name": str(info.get("name", ""))[:200],
                                        "version": str(info.get("version", ""))[:100]},
                             "synced": synced, "tools": tools, "excluded": client.excluded,
                             "drift": any(t["status"] != "same" for t in tools)})

    async def sync(request: Request):
        require(request, presence=True)
        policy, server = server_of(request)
        try:
            path = await asyncio.to_thread(mcp.sync, server, policy.base or str(manager.profile.root), mcp.POOL,
                                           auth(policy))
        except mcp.MCPError as exc:
            raise failure(exc) from None
        manager.forget_registry()
        data, synced = manifest_of(policy, server.name)
        return JSONResponse({"name": server.name, "path": str(path), "synced": synced, "tools": tools_of(data)})

    return [
        Route("/v1/mcp", list_servers, methods=["GET"]),
        Route("/v1/mcp/{name}/check", check, methods=["POST"]),
        Route("/v1/mcp/{name}/sync", sync, methods=["POST"]),
    ]
