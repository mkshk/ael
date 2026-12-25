"""web.fetch: one page over http(s), under robots.txt, a per-host rate limit and the grants (see ael.web).
web.search: a search through the provider the policy names (see ael.search).
http.request: one call to an HTTP API, with the policy's API keys (see ael.httpapi)."""
from __future__ import annotations

from ... import httpapi
from ... import search as searching
from ... import web


def _config(ctx) -> web.WebConfig:
    policy = getattr(ctx, "policy", None)
    return policy.web if policy is not None else web.WebConfig()


def fetch(args: dict, ctx) -> dict:
    return web.fetch(args["url"], _config(ctx), lambda url: ctx.allowed("web.fetch", url), args.get("max_bytes"),
                     log=ctx.log)


def search(args: dict, ctx) -> dict:
    return searching.search(args["query"], args.get("count"), _config(ctx),
                            lambda url: ctx.allowed("web.search", url), log=ctx.log)


def request(args: dict, ctx) -> dict:
    policy = getattr(ctx, "policy", None)
    return httpapi.call(args, _config(ctx), policy.keys if policy is not None else {},
                        lambda url: ctx.allowed("web.request", url), log=ctx.log)


def feed(args: dict, ctx) -> dict:
    from ... import feeds

    return feeds.read(args["url"], args.get("limit"), _config(ctx), lambda url: ctx.allowed("web.fetch", url),
                      log=ctx.log)
