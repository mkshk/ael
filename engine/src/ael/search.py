"""Web search through a provider the person chose: `web.search` (docs/decisions/0010-web-search.md).

- **Providers** (policy `[web.search] provider`):
  - `brave`: the Brave Search API, `https://api.search.brave.com/res/v1/web/search`, with the
    person's key in the `X-Subscription-Token` header;
  - `mojeek`: the Mojeek Search API, `https://api.mojeek.com/search`, with the key in the
    `api_key` query parameter, so that request URL is never logged or put in an error;
  - `searxng`: the person's own SearXNG instance at `url`, through its JSON format (which the
    instance must enable). AEL does not install, run or configure SearXNG: which engines it asks,
    and on what terms, is the person's choice.
- **Keys** come from an environment variable (`key_env`, by default `AEL_KEY_BRAVE` or
  `AEL_KEY_MOJEEK`), which the app sets from Settings. A key is never logged, returned or put in
  an error.
- **Permission:** `web.search` is a URL scope, like `web.fetch`: the grant must cover the
  provider's endpoint (`"web.search" = ["*"]`, or `["api.search.brave.com"]`, ...).
- **robots.txt** is not read for the provider's API: an API made for programs, used with the
  person's own key or server under the provider's terms, is not crawling. The pages a search
  finds are fetched only by `web.fetch`, which obeys robots.txt.
- **Pacing:** `web.min_interval` between requests to the same host, shared with `web.fetch`.
- **Addresses:** Brave and Mojeek are fixed public hosts, and private addresses are refused for
  them. A SearXNG `url` comes only from the policy (the person's own server, often on this
  machine), so private addresses are allowed for it; plain http only to a loopback or private one.
- Nothing is cached. Titles, snippets and URLs are untrusted text from the provider.
"""
from __future__ import annotations

import html
import ipaddress
import json
import os
import re
import socket
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable, Mapping
from urllib.parse import quote, urlencode, urlsplit

from . import redact, web
from .runtime.errors import CapabilityError, PermissionDenied

KEYS = {"provider", "url", "key_env", "safesearch"}
SAFESEARCH = ("off", "moderate", "strict")
MAX_QUERY = 400
MAX_COUNT = 20
DEFAULT_COUNT = 10
ENV_RE = re.compile(r"^[A-Z_][A-Z0-9_]{0,63}$")
KEY_RE = re.compile(r"^[\x21-\x7e]{1,1024}$")
TAG = re.compile(r"<[^<>]{0,200}>")


@dataclass(frozen=True)
class Provider:
    name: str
    label: str
    endpoint: str | None  # None: the policy's url
    key_env: str | None   # the default environment variable for its key; None: no key


PROVIDERS = {
    "brave": Provider("brave", "Brave Search API", "https://api.search.brave.com/res/v1/web/search", "AEL_KEY_BRAVE"),
    "mojeek": Provider("mojeek", "Mojeek Search API", "https://api.mojeek.com/search", "AEL_KEY_MOJEEK"),
    "searxng": Provider("searxng", "SearXNG", None, None),
}


@dataclass(frozen=True)
class SearchConfig:
    provider: str
    url: str | None = None
    key_env: str | None = None
    safesearch: str = "moderate"

    @classmethod
    def from_dict(cls, data, where: str) -> "SearchConfig":
        if not isinstance(data, dict):
            raise ValueError(f"{where}: [web.search] must be a table")
        unknown = set(data) - KEYS
        if unknown:
            raise ValueError(f"{where}: unknown [web.search] keys {', '.join(sorted(unknown))}")
        name = data.get("provider")
        if name not in PROVIDERS:
            raise ValueError(f"{where}: web.search.provider must be one of {', '.join(PROVIDERS)}")
        provider = PROVIDERS[name]
        url = data.get("url")
        if provider.endpoint is None:
            if not isinstance(url, str):
                raise ValueError(f"{where}: web.search.url must be the address of your SearXNG instance")
            parts = urlsplit(url.strip())
            if parts.scheme not in ("http", "https") or not parts.hostname:
                raise ValueError(f"{where}: web.search.url must be an http or https address, not {url!r}")
            if parts.username is not None or parts.password is not None:
                raise ValueError(f"{where}: web.search.url must not hold a user name or password")
            if parts.query or parts.fragment:
                raise ValueError(f"{where}: web.search.url is the instance's address, without ?query or #fragment")
            url = url.strip().rstrip("/")
        elif url is not None:
            raise ValueError(f"{where}: web.search.url is only for provider = \"searxng\"")
        key_env = data.get("key_env", provider.key_env)
        if provider.key_env is None and "key_env" in data:
            raise ValueError(f"{where}: web.search.key_env is not used with provider = \"{name}\"")
        if key_env is not None and (not isinstance(key_env, str) or not ENV_RE.match(key_env)):
            raise ValueError(f"{where}: web.search.key_env must name an environment variable, like AEL_KEY_BRAVE")
        safesearch = data.get("safesearch", "moderate")
        if safesearch not in SAFESEARCH:
            raise ValueError(f"{where}: web.search.safesearch must be one of {', '.join(SAFESEARCH)}")
        return cls(name, url, key_env, safesearch)

    @property
    def label(self) -> str:
        return PROVIDERS[self.provider].label

    def endpoint(self) -> str:
        """The URL queries go to, without parameters: what the web.search grant must cover."""
        fixed = PROVIDERS[self.provider].endpoint
        return fixed if fixed is not None else f"{self.url}/search"

    def to_dict(self) -> dict:
        return {"provider": self.provider, "label": self.label, "url": self.url, "key_env": self.key_env,
                "safesearch": self.safesearch, "endpoint": self.endpoint()}

    def describe(self) -> str:
        key = f", key in ${self.key_env}" if self.key_env else ""
        return f"web.search: {self.label} at {self.endpoint()}{key}; what is searched for leaves this machine"


# ---------------------------------------------------------------- requests


def _local(host: str, port: int) -> bool:
    """Every address of `host` is loopback or private (plain http is allowed only there)."""
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise CapabilityError(f"cannot resolve {host}: {exc.strerror}", type="SearchFailed", retryable=True) from None
    ips = [ipaddress.ip_address(info[4][0].split("%")[0]) for info in infos]
    return bool(ips) and all(ip.is_loopback or ip.is_private for ip in ips)


def _request(cfg: SearchConfig, query: str, count: int, key: str | None) -> tuple[str, dict]:
    """The URL with its parameters, and the extra headers, for one search."""
    endpoint = cfg.endpoint()
    if cfg.provider == "brave":
        params = {"q": query, "count": count, "safesearch": cfg.safesearch, "text_decorations": "false"}
        return f"{endpoint}?{urlencode(params, quote_via=quote)}", {"X-Subscription-Token": key or "",
                                                                     "Accept": "application/json"}
    if cfg.provider == "mojeek":
        params = {"q": query, "t": count, "fmt": "json", "safe": 0 if cfg.safesearch == "off" else 1,
                  "api_key": key or ""}
        return f"{endpoint}?{urlencode(params, quote_via=quote)}", {"Accept": "application/json"}
    params = {"q": query, "format": "json", "pageno": 1, "safesearch": SAFESEARCH.index(cfg.safesearch)}
    return f"{endpoint}?{urlencode(params, quote_via=quote)}", {"Accept": "application/json"}


def _detail(body: bytes) -> tuple[str, str]:
    """An error answer's code and message, if it is JSON that has them (Brave's `error.code`, `error.detail`)."""
    try:
        data = json.loads(body.decode("utf-8", "replace"))
    except ValueError:
        return "", ""
    error = data.get("error") if isinstance(data, dict) else None
    if not isinstance(error, dict):
        return "", ""
    code = error.get("code") if isinstance(error.get("code"), str) else ""
    detail = error.get("detail") if isinstance(error.get("detail"), str) else ""
    return code[:64], " ".join(detail.split())[:200]


def _failure(cfg: SearchConfig, status: int, headers: dict, body: bytes) -> CapabilityError:
    code, detail = _detail(body)
    said = f": {detail}" if detail else ""
    where = cfg.endpoint()
    if 300 <= status < 400:
        to = f" to {headers.get('location')}" if cfg.provider == "searxng" and headers.get("location") else ""
        hint = "; set web.search.url to the address it redirects to" if cfg.provider == "searxng" else ""
        return CapabilityError(f"{where} answered with a redirect{to} (HTTP {status}){hint}", type="SearchFailed",
                               retryable=False)
    if status == 403 and cfg.provider == "searxng":
        return CapabilityError(f"{where} refused the search (HTTP 403). SearXNG answers 403 when its JSON format "
                               "is off: add json to search.formats in its settings.yml", type="SearchRefused",
                               retryable=False)
    if status in (401, 403, 422) or (status == 404 and code == "SUBSCRIPTION_NOT_FOUND"):
        key = f" the key in ${cfg.key_env}" if cfg.key_env else " the search"
        return CapabilityError(f"{cfg.label} refused{key} (HTTP {status}{f' {code}' if code else ''}){said}",
                               type="SearchRefused", retryable=False)
    if status == 429:
        quota = code == "QUOTA_LIMITED"
        what = "the plan's quota is used up" if quota else "too many searches for the plan right now"
        return CapabilityError(f"{cfg.label}: {what} (HTTP 429){said}", type="SearchLimited", retryable=not quota)
    return CapabilityError(f"{where} answered HTTP {status}{said}", type="SearchFailed", retryable=status >= 500)


# ---------------------------------------------------------------- results


def _clean(value, limit: int) -> str:
    text = html.unescape(TAG.sub("", value if isinstance(value, str) else ""))
    return " ".join(text.split())[:limit]


def _date(value) -> str | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value > 0:  # Mojeek's pdate: seconds since 1970
        try:
            return datetime.fromtimestamp(value, timezone.utc).date().isoformat()
        except (OverflowError, OSError, ValueError):
            return None
    return _clean(value, 64) or None


def _results(cfg: SearchConfig, data) -> list[tuple]:
    """(title, url, snippet, published) from each provider's answer."""
    if not isinstance(data, dict):
        return []
    if cfg.provider == "brave":
        web_part = data.get("web")
        items = web_part.get("results") if isinstance(web_part, dict) else None
        return [(r.get("title"), r.get("url"), r.get("description"), r.get("page_age") or r.get("age"))
                for r in items or [] if isinstance(r, dict)]
    if cfg.provider == "mojeek":
        response = data.get("response")
        items = response.get("results") if isinstance(response, dict) else None
        return [(r.get("title"), r.get("url"), r.get("desc"), r.get("pdate")) for r in items or [] if isinstance(r, dict)]
    return [(r.get("title"), r.get("url"), r.get("content"), r.get("publishedDate"))
            for r in data.get("results") or [] if isinstance(r, dict)]


def _mojeek_status(data) -> CapabilityError | None:
    response = data.get("response") if isinstance(data, dict) else None
    status = response.get("status") if isinstance(response, dict) else None
    if status is None or status == "OK":
        return None
    said = " ".join(str(status).split())[:200]
    if "limit" in said.lower():
        return CapabilityError(f"Mojeek Search API: {said}", type="SearchLimited", retryable=False)
    return CapabilityError(f"Mojeek Search API: {said}", type="SearchFailed", retryable=False)


# ---------------------------------------------------------------- search


def search(query, count, config: web.WebConfig, allowed: Callable[[str], bool],
           log: Callable[..., None] = lambda *a, **k: None, pace: web.Pacer = web.PACER,
           env: Mapping[str, str] = os.environ) -> dict:
    cfg: SearchConfig | None = config.search
    if cfg is None:
        raise CapabilityError("web.search has no search provider: choose one in the app (Settings → Web search), "
                              "or set [web.search] in the policy", type="SearchNotConfigured", retryable=False)
    text = " ".join(str(query).split()) if isinstance(query, str) else ""
    if not text:
        raise CapabilityError("web.search needs something to search for", type="InputError", retryable=False)
    if len(text) > MAX_QUERY:
        raise CapabilityError(f"a search is at most {MAX_QUERY} characters", type="InputError", retryable=False)
    n = DEFAULT_COUNT if count is None else count
    if isinstance(n, bool) or not isinstance(n, int) or not 1 <= n <= MAX_COUNT:
        raise CapabilityError(f"count must be from 1 to {MAX_COUNT}", type="InputError", retryable=False)
    endpoint = cfg.endpoint()
    if not allowed(endpoint):
        raise PermissionDenied(f"web.search needs a grant covering {endpoint} ({cfg.label})")
    key = None
    if cfg.key_env:
        key = env.get(cfg.key_env)
        redact.register(key)  # masked in the log and the run store
        if not key:
            raise CapabilityError(f"web.search uses the {cfg.label} with the key in ${cfg.key_env}, which is not set: "
                                  "save the key in the app (Settings → Web search)", type="SearchNotConfigured",
                                  retryable=False)
        if not KEY_RE.match(key):
            raise CapabilityError(f"the key in ${cfg.key_env} is not a one-line key without spaces",
                                  type="SearchNotConfigured", retryable=False)
    url, headers = _request(cfg, text, n, key)
    parts = urlsplit(endpoint)
    if parts.scheme == "http" and not _local(parts.hostname or "", parts.port or 80):
        raise PermissionDenied(f"{endpoint} is plain http to a public address, which would send searches "
                               "unencrypted: use https", type="InsecureSearchURL")
    waited = pace.wait(endpoint, config.min_interval_ms / 1000)
    status, answer_headers, body, truncated = web.request(url, config, config.max_bytes, headers,
                                                          allow_private=True if cfg.provider == "searxng" else None,
                                                          shown=endpoint)
    if not 200 <= status < 300:
        log("searched", provider=cfg.provider, status=status, waited_ms=round(waited * 1000))
        raise _failure(cfg, status, answer_headers, body)
    if truncated:
        raise CapabilityError(f"{endpoint} answered with more than web.max_bytes ({config.max_bytes} bytes)",
                              type="SearchFailed", retryable=False)
    try:
        data = json.loads(body.decode("utf-8", "replace"))
    except ValueError:
        raise CapabilityError(f"{endpoint} did not answer with JSON", type="SearchFailed", retryable=False) from None
    if cfg.provider == "mojeek" and (problem := _mojeek_status(data)) is not None:
        raise problem
    results, seen = [], set()
    for title, link, snippet, published in _results(cfg, data):
        target = urlsplit(link) if isinstance(link, str) else None
        if target is None or target.scheme not in ("http", "https") or not target.hostname or link in seen:
            continue  # only web pages, once each
        seen.add(link)
        results.append({"title": _clean(title, 300) or link, "url": link, "snippet": _clean(snippet, 1000),
                        "published": _date(published)})
        if len(results) == n:
            break
    log("searched", provider=cfg.provider, status=status, results=len(results), waited_ms=round(waited * 1000))
    return {"query": text, "provider": cfg.provider, "results": results}
