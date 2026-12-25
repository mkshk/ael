"""`linkedin.post`: a text post on the person's own LinkedIn profile, through LinkedIn's Posts API
(decision 0015, item 3; plan section 4.6).

The desktop app holds the sign-in (OAuth with PKCE, `openid profile w_member_social`) and answers token jobs
(ael.personal.tokens.AppAccounts.linkedin_token) with the access token and the member's id. Every post waits
for the person's approval (policy.ALWAYS_APPROVED). Nothing else in AEL talks to LinkedIn: the web tools refuse
its site (ael.web.DENIED_HOSTS).

    [linkedin]                 # written by the app when the person signs in
    name = "Ada Lovelace"      # shown in Settings and the policy view
    version = "202609"         # the Posts API version (LinkedIn-Version); LinkedIn retires one after a year

The commentary is in LinkedIn's "little text format", where | { } @ [ ] ( ) < > # \\ * _ ~ are escaped.
"""
from __future__ import annotations

import http.client
import json
import re
import ssl
from dataclasses import dataclass
from urllib.parse import quote, urlsplit

from .runtime.errors import CapabilityError

API = "https://api.linkedin.com"
DEFAULT_VERSION = "202609"  # the newest version LinkedIn's versioning page confirmed on 2026-12-25
MAX_TEXT = 3000
TIMEOUT_S = 30
RESERVED = re.compile(r"([|{}@\[\]()<>#\\*_~])")
VISIBILITY = ("PUBLIC", "CONNECTIONS")
KEYS = {"name", "version", "api_url"}


@dataclass
class LinkedInConfig:
    name: str = ""
    version: str = DEFAULT_VERSION
    api_url: str = API

    @classmethod
    def from_dict(cls, data, where: str) -> "LinkedInConfig":
        if not isinstance(data, dict):
            raise ValueError(f"{where}: [linkedin] must be a table")
        unknown = set(data) - KEYS
        if unknown:
            raise ValueError(f"{where}: unknown [linkedin] keys {', '.join(sorted(unknown))}")
        config = cls()
        if "name" in data:
            if not isinstance(data["name"], str) or len(data["name"]) > 200:
                raise ValueError(f"{where}: linkedin.name must be a short string")
            config.name = data["name"].strip()
        if "version" in data:
            if not isinstance(data["version"], str) or not re.fullmatch(r"20\d{2}(0[1-9]|1[0-2])", data["version"]):
                raise ValueError(f"{where}: linkedin.version must be YYYYMM, such as {DEFAULT_VERSION}")
            config.version = data["version"]
        if "api_url" in data:  # tests only: LinkedIn's paths on this computer
            from .personal.accounts import is_loopback

            url = str(data["api_url"]).rstrip("/")
            parts = urlsplit(url)
            if parts.scheme not in ("http", "https") or not is_loopback(parts.hostname or ""):
                raise ValueError(f"{where}: linkedin.api_url may only point at this computer (loopback)")
            config.api_url = url
        return config

    def describe(self) -> str:
        who = f" as {self.name}" if self.name else ""
        return f"LinkedIn: posts to your own profile{who}, each one after you approve it (API version {self.version})"


def commentary(text: str) -> str:
    return RESERVED.sub(r"\\\1", text)


def _send(config: LinkedInConfig, token: str, body: dict) -> tuple[int, dict, bytes]:
    url = urlsplit(config.api_url)
    cls = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    kwargs = {"context": ssl.create_default_context()} if url.scheme == "https" else {}
    conn = cls(url.hostname, url.port, timeout=TIMEOUT_S, **kwargs)
    headers = {"Authorization": f"Bearer {token}", "LinkedIn-Version": config.version,
               "X-Restli-Protocol-Version": "2.0.0", "Content-Type": "application/json", "User-Agent": "AEL"}
    try:
        conn.request("POST", (url.path or "") + "/rest/posts", body=json.dumps(body).encode(), headers=headers)
        resp = conn.getresponse()
        data = resp.read(64 * 1024)
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, data
    except OSError as exc:
        raise CapabilityError(f"LinkedIn: {type(exc).__name__}: {str(exc)[:160]}", type="LinkedInUnavailable",
                              retryable=False) from None
    finally:
        conn.close()


def post(text: str, visibility: str | None, config: LinkedInConfig | None, hub) -> dict:
    if config is None:
        raise CapabilityError("LinkedIn is not set up: sign in in Settings → LinkedIn", type="LinkedInNotReady",
                              retryable=False)
    if hub is None:
        raise CapabilityError("LinkedIn posts go through the desktop app, which holds your sign-in and is not running "
                              "this engine", type="LinkedInNotReady", retryable=False)
    text = text.strip()
    if not text:
        raise CapabilityError("a post needs text", type="InputError", retryable=False)
    if len(text) > MAX_TEXT:
        raise CapabilityError(f"a LinkedIn post is at most {MAX_TEXT} characters; this one has {len(text)}",
                              type="InputError", retryable=False)
    shown = (visibility or "PUBLIC").upper()
    if shown not in VISIBILITY:
        raise CapabilityError("visibility must be PUBLIC or CONNECTIONS", type="InputError", retryable=False)
    for attempt in (0, 1):
        token, member = hub.linkedin_token(fresh=attempt == 1)
        body = {"author": f"urn:li:person:{member}", "commentary": commentary(text), "visibility": shown,
                "distribution": {"feedDistribution": "MAIN_FEED", "targetEntities": [],
                                 "thirdPartyDistributionChannels": []},
                "lifecycleState": "PUBLISHED", "isReshareDisabledByAuthor": False}
        status, headers, data = _send(config, token, body)
        if status == 401 and attempt == 0:
            continue
        break
    if status in (200, 201):
        urn = headers.get("x-restli-id") or headers.get("x-linkedin-id") or ""
        link = f"https://www.linkedin.com/feed/update/{quote(urn, safe=':')}/" if urn else None
        return {"id": urn, "url": link, "visibility": shown}
    detail = ""
    try:
        detail = str(json.loads(data.decode("utf-8", "replace")).get("message", ""))[:300]
    except (ValueError, AttributeError):
        pass
    if status == 401:
        raise CapabilityError("LinkedIn refused the sign-in: sign in again in Settings → LinkedIn (sign-ins last 60 "
                              "days)", type="LinkedInNotReady", retryable=False)
    if status == 403:
        raise CapabilityError(f"LinkedIn refused the post ({detail or 'forbidden'}): the app's LinkedIn client needs "
                              "the Share on LinkedIn product (w_member_social)", type="LinkedInRefused", retryable=False)
    if status == 426:
        raise CapabilityError(f"LinkedIn retired API version {config.version}: set a newer [linkedin] version",
                              type="LinkedInRefused", retryable=False)
    if status == 429:
        raise CapabilityError("LinkedIn: too many posts today; try tomorrow", type="LinkedInRefused", retryable=False)
    raise CapabilityError(f"LinkedIn answered HTTP {status}{f': {detail}' if detail else ''}", type="LinkedInRefused",
                          retryable=status >= 500)
