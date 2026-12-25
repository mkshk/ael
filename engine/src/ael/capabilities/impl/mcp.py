"""Tools of MCP servers, bound through their synced contracts (see ael.mcp)."""
from __future__ import annotations

from ... import mcp
from ...runtime.errors import CapabilityError


def auth(policy) -> mcp.Auth:
    """The policy's keys, and the desktop app's sign-ins when it runs this engine."""
    from ...personal.tokens import app_accounts

    hub = app_accounts()
    return mcp.Auth(getattr(policy, "keys", None) or {}, hub.mcp_token if hub is not None else None)


def call(args: dict, ctx) -> dict:
    binding = (ctx.contract.get("binding") or {}).get("mcp")
    if not binding:
        raise CapabilityError(f"{ctx.capability} has no MCP binding in its contract", type="InternalError")
    policy = getattr(ctx, "policy", None)
    server = policy.mcp.servers.get(binding["server"]) if policy is not None else None
    if server is None:
        raise CapabilityError(f"{ctx.capability} needs MCP server {binding['server']!r}, which the policy does "
                              "not configure ([mcp.servers.NAME] in ael.toml)", type="McpUnavailable",
                              retryable=False)
    result = mcp.call(binding, args, server, auth=auth(policy))
    ctx.log("mcp call", server=binding["server"], tool=binding["tool"])
    return result
