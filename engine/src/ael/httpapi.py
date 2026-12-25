"""`http.request`: one call to an HTTP API (docs/decisions/0014, item 1).

- **Grants:** the scope is `web.request`, so grants are URL patterns, as for `web.fetch`. The URL, and every
  redirect target, must match one.
- **Methods:** GET, HEAD, POST, PUT, PATCH and DELETE. A body is JSON (`json`), a form (`form`) or text
  (`body`), at most 1 MiB; GET and HEAD carry none.
- **Redirects** are followed for GET and HEAD only (at most 5), and only to granted URLs. Any other method
  gets the 3xx answer back. On a redirect to another origin the workflow's Authorization and Cookie headers
  are dropped.
- **API keys** come from `[keys.<name>]` (ael.keys): the engine adds the header itself, so the key is never
  in the workflow, its record or a log. A key goes only where its `urls` say, over https (or to this
  computer).
- **Private addresses** are refused unless the policy sets `web.allow_private`; the connection goes to the
  checked addresses (ael.web.resolve). Proxy variables are ignored.
- robots.txt is not read: it is for crawlers, and an API call goes only where a grant names it.
- The answer: the status, the headers, the text of a text-like body (and the parsed JSON of a JSON one), up
  to `web.max_bytes`, and whether it was cut. A 4xx or 5xx answer fails the step unless `fail_on_error` is
  false. Never retried: the call may have changed something.
"""
from __future__ import annotations

import json
import re
from typing import Callable
from urllib.parse import urlencode, urljoin, urlsplit, urlunsplit

from . import keys as apikeys
from .runtime.errors import CapabilityError, PermissionDenied
from .web import MAX_REDIRECTS, TEXT_TYPES, WebConfig, _charset, refuse_denied, request

METHODS = ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE")
MAX_BODY = 1 << 20
TOKEN = re.compile(r"^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$")
# Headers that frame or route the request: http.client and the engine set them.
REFUSED = {"host", "content-length", "transfer-encoding", "connection", "te", "upgrade", "keep-alive", "trailer",
           "expect"}
CROSS_ORIGIN_DROPPED = {"authorization", "cookie"}


def _input(message: str) -> CapabilityError:
    return CapabilityError(message, type="InputError", retryable=False)


def _headers(given: dict | None) -> dict[str, str]:
    out: dict[str, str] = {}
    for name, value in (given or {}).items():
        if not isinstance(name, str) or not TOKEN.fullmatch(name):
            raise _input(f"{name!r} is not an HTTP header name")
        lower = name.lower()
        if lower in REFUSED or lower.startswith("proxy-"):
            raise _input(f"a workflow cannot set the {name} header")
        if not isinstance(value, str) or any(c in value for c in "\r\n\0") or len(value) > 8192:
            raise _input(f"the {name} header must be one line of text")
        if any(k.lower() == lower for k in out):
            raise _input(f"the {name} header is given twice")
        out[name] = value
    return out


def _url(url: str, query: dict | None) -> str:
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise _input(f"http.request calls http and https URLs only, not {url!r}")
    if parts.username or parts.password:
        raise _input("put credentials in a key ([keys] in the policy), not in the URL")
    if not query:
        return urlunsplit(parts._replace(fragment=""))
    if not all(isinstance(k, str) and isinstance(v, (str, int, float, bool)) for k, v in query.items()):
        raise _input("query must map names to text")
    extra = urlencode({k: str(v).lower() if isinstance(v, bool) else str(v) for k, v in query.items()})
    return urlunsplit(parts._replace(query=f"{parts.query}&{extra}" if parts.query else extra, fragment=""))


def _body(args: dict, method: str, headers: dict[str, str]) -> bytes | None:
    given = [k for k in ("json", "form", "body") if args.get(k) is not None]
    if not given:
        return None
    if len(given) > 1:
        raise _input(f"give one of json, form and body, not {' and '.join(given)}")
    if method in ("GET", "HEAD"):
        raise _input(f"a {method} request has no body")
    kind = given[0]
    if kind == "json":
        data, content_type = json.dumps(args["json"], ensure_ascii=False).encode(), "application/json"
    elif kind == "form":
        form = args["form"]
        if not isinstance(form, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in form.items()):
            raise _input("form must map names to text")
        data, content_type = urlencode(form).encode(), "application/x-www-form-urlencoded"
    else:
        data, content_type = str(args["body"]).encode(), "text/plain; charset=utf-8"
    if len(data) > MAX_BODY:
        raise _input(f"the body is {len(data)} bytes; http.request sends at most {MAX_BODY}")
    if not any(k.lower() == "content-type" for k in headers):
        headers["Content-Type"] = content_type
    return data


def _origin(url: str) -> tuple:
    parts = urlsplit(url)
    return parts.scheme, (parts.hostname or "").lower(), parts.port or (443 if parts.scheme == "https" else 80)


def _shown(url: str) -> str:
    """The URL without its query, for logs and errors: a query may carry what the workflow was given."""
    parts = urlsplit(url)
    return urlunsplit(parts._replace(query="", fragment=""))


def _key(keys: dict, url: str, named: str | None, hop: int):
    """The key for this hop. The first request uses the key named, or the only one covering the URL, and
    fails if it may not go there. A redirect target gets a key only where one covers it and only over https
    (or to this computer); otherwise the request goes on without one."""
    try:
        if not hop:
            return apikeys.pick(keys, url, named)
        if named is not None:
            return apikeys.pick(keys, url, named) if keys[named].covers(url) else None
        return apikeys.pick(keys, url, None)
    except PermissionError as exc:
        if hop:
            return None
        raise PermissionDenied(str(exc)) from None
    except LookupError as exc:
        raise _input(str(exc)) from None


def call(args: dict, config: WebConfig, keys: dict, allowed: Callable[[str], bool],
         log: Callable[..., None] = lambda *a, **k: None) -> dict:
    method = str(args.get("method") or "GET").upper()
    if method not in METHODS:
        raise _input(f"method must be one of {', '.join(METHODS)}, not {method!r}")
    url = _url(str(args["url"]), args.get("query"))
    headers = _headers(args.get("headers"))
    body = _body(args, method, headers)
    named = args.get("key")
    max_bytes = min(int(args.get("max_bytes") or config.max_bytes), config.max_bytes)
    if max_bytes < 1:
        raise _input("max_bytes must be at least 1")
    fail = args.get("fail_on_error")
    fail = True if fail is None else bool(fail)

    current, first = url, _origin(url)
    for hop in range(MAX_REDIRECTS + 1):
        refuse_denied(current)
        if not allowed(current):
            raise PermissionDenied(f"{_shown(url)} redirects to {_shown(current)}, which no web.request grant covers"
                                   if hop else f"http.request needs a web.request grant covering {_shown(current)}")
        sent = dict(headers)
        if hop and _origin(current) != first:
            sent = {k: v for k, v in sent.items() if k.lower() not in CROSS_ORIGIN_DROPPED}
        key = _key(keys, current, named, hop)
        if key is not None:
            if any(k.lower() == key.header.lower() for k in sent):
                raise _input(f"the {key.header} header comes from the key {key.name!r}; the workflow cannot set it")
            value = key.value()
            if value is None:
                raise CapabilityError(f"the key {key.name!r} is not set: add it in Settings → API keys (the engine "
                                      f"reads {key.env})", type="KeyMissing", retryable=False)
            sent[key.header] = value
        if not any(k.lower() == "accept" for k in sent):
            sent["Accept"] = "application/json, text/*;q=0.9, */*;q=0.5"
        status, answer, data, truncated = request(current, config, max_bytes, sent, method=method, body=body,
                                                  shown=_shown(current))
        log("requested", method=method, url=_shown(current), status=status, bytes=len(data),
            key=key.name if key else None)
        if method in ("GET", "HEAD") and status in (301, 302, 303, 307, 308) and answer.get("location"):
            current = urljoin(current, answer["location"])
            continue
        break
    else:
        raise CapabilityError(f"{_shown(url)}: more than {MAX_REDIRECTS} redirects", type="FetchFailed",
                              retryable=False)

    content_type = answer.get("content-type", "")
    mime = content_type.split(";")[0].strip().lower()
    text = parsed = None
    if data and (mime.startswith(TEXT_TYPES) or mime.endswith(("+json", "+xml"))):
        try:
            text = data.decode(_charset(content_type), "replace")
        except LookupError:
            text = data.decode("utf-8", "replace")
        if (mime == "application/json" or mime.endswith("+json")) and not truncated:
            try:
                parsed = json.loads(text)
            except ValueError:
                parsed = None
    if fail and status >= 400:
        detail = f": {text[:300]}" if text else ""
        raise CapabilityError(f"{_shown(current)} answered HTTP {status}{detail}", type="HTTPError", retryable=False)
    answer.pop("set-cookie", None)  # a session for this engine, not data for the workflow
    return {"status": status, "url": _shown(current), "headers": answer,
            "content_type": mime, "text": text, "json": parsed, "bytes": len(data), "truncated": truncated}
