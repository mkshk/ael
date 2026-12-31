"""One connector call: the request an operation describes, with the account's credentials, to the service.

- **Where it goes.** The URL is the manifest's `base` with the account's fields filled in, then the operation's
  path. It must be covered by one of the manifest's `hosts` (filled in the same way), and every redirect is
  refused: a credential goes only where the manifest says. Private addresses are refused as for http.request,
  unless the policy sets web.allow_private (tests, a local bridge).
- **Credentials** come from the account (ael.connectors.accounts): templates of its fields for a header or Basic
  auth; a client ID and secret traded for a short-lived token (`client_credentials`, kept in memory); or an
  access token from the desktop app for an OAuth sign-in. A 401 gets one more try with a fresh token.
- **The answer** is the JSON the service sends (or the part `result` names), a text body as text, and nothing for
  an empty one. An HTTP error fails the step with the service's own message; 429 and 5xx answers to reads may be
  retried. GraphQL errors fail it too.
- **Outbound mail** (an operation marked `outbound_mail`) runs under the mail rules (decision 0013, item 6): the
  suppression list, the daily cap, and the postal address and unsubscribe line in a marketing message.
"""
from __future__ import annotations

import base64
import json
import re
import threading
import time
from dataclasses import replace
from typing import Any, Callable
from urllib.parse import quote, urlencode, urlsplit, urlunsplit

from .. import redact
from ..permissions import URLPattern
from ..runtime.errors import CapabilityError, PermissionDenied
from .accounts import Account, of_service
from .spec import ACCOUNT_INPUT, FIELD_PLACE, LINK_PART, PLACE, Operation, Service

TIMEOUT_MS = 60_000
MAX_ERROR_TEXT = 400
USER_AGENT = "AEL"
RECIPIENTS = ("to", "cc", "bcc")

# The low-level request (ael.web.request's signature). Tests and the recorder replace it (ael.connectors.replay).
Transport = Callable[..., tuple[int, dict, bytes, bool]]


def _default_transport(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
    from ..web import request

    return request(url, config, max_bytes, headers, shown=shown, method=method, body=body)


TRANSPORT: list[Transport] = [_default_transport]


def not_ready(message: str) -> CapabilityError:
    return CapabilityError(message, type="ConnectorNotReady", retryable=False)


# ---------------------------------------------------------------- accounts


def pick_account(svc: Service, accounts: dict[str, Account], named: str | None) -> Account:
    """The account named, or the only one of this service; a clear error otherwise."""
    if named is not None:
        account = accounts.get(named)
        if account is None or account.service != svc.name:
            have = ", ".join(a.name for a in of_service(accounts, svc.name)) or "none"
            raise not_ready(f"there is no {svc.title} account {named!r} (connected: {have})")
        return account
    mine = of_service(accounts, svc.name)
    if not mine:
        raise not_ready(f"no {svc.title} account is connected: the person connects one in Settings → Connectors")
    if len(mine) > 1:
        raise CapabilityError(f"{len(mine)} {svc.title} accounts are connected ({', '.join(a.name for a in mine)}): "
                              f"name one with `{ACCOUNT_INPUT}`", type="InputError", retryable=False)
    return mine[0]


def fill(template: str, account: Account, extra: dict[str, str] | None = None, where: str = "") -> str:
    """`{field}` replaced by the account's value. A missing value fails the call: the account is not complete."""
    def one(match: re.Match) -> str:
        name = match.group(1)
        value = (extra or {}).get(name) if extra and name in extra else account.value(name)
        if value is None:
            f = account.spec.field(name)
            label = f.label if f else name
            raise not_ready(f"the {account.spec.title} account {account.name} has no {label} yet: add it in Settings → "
                            "Connectors")
        if any(c in value for c in "\r\n\0"):
            raise not_ready(f"{account.name}: {name} is not one line")
        return value
    return PLACE.sub(one, template)


# ---------------------------------------------------------------- credentials


class _Tokens:
    """Short-lived tokens from client-credentials grants, in memory, by account and secret."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.cache: dict[tuple, tuple[str, float]] = {}

    def get(self, key: tuple) -> str | None:
        with self.lock:
            hit = self.cache.get(key)
            return hit[0] if hit and hit[1] > time.monotonic() else None

    def put(self, key: tuple, token: str, expires: float) -> None:
        with self.lock:
            self.cache[key] = (token, time.monotonic() + max(0.0, expires - 60))

    def drop(self, key: tuple) -> None:
        with self.lock:
            self.cache.pop(key, None)


TOKENS = _Tokens()


def _covered(svc: Service, account: Account, url: str) -> bool:
    return any(URLPattern.parse(fill(h, account)).matches(url) for h in svc.hosts)


def _client_token(svc: Service, account: Account, config, transport: Transport, fresh: bool) -> str:
    auth = svc.auth
    client_id = fill(auth.get("client_id", ""), account)
    secret = fill(auth.get("client_secret", ""), account)
    key = (account.name, client_id, hash(secret))
    if not fresh and (hit := TOKENS.get(key)):
        return hit
    url = fill(auth["token_url"], account)
    if not _covered(svc, account, url):
        raise PermissionDenied(f"{svc.title}: the token address {url} is not one of the connector's hosts")
    form = {"grant_type": "client_credentials", **({"scope": auth["scope"]} if auth.get("scope") else {})}
    headers = {"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json",
               "User-Agent": USER_AGENT}
    if auth.get("send") == "basic":
        headers["Authorization"] = "Basic " + base64.b64encode(f"{client_id}:{secret}".encode()).decode()
    else:
        form.update({"client_id": client_id, "client_secret": secret})
    status, _, data, _ = transport(url, config, 1 << 20, headers, method="POST", body=urlencode(form).encode(),
                                   shown=url)
    try:
        answer = json.loads(data)
    except ValueError:
        answer = {}
    token = answer.get("access_token") if isinstance(answer, dict) else None
    if status >= 400 or not isinstance(token, str) or not token or any(c in token for c in "\r\n\0"):
        detail = _message(answer) if isinstance(answer, dict) else ""
        raise CapabilityError(f"{svc.title} refused the account {account.name}'s client ID and secret (HTTP {status})"
                              f"{': ' + detail if detail else ''}: check them in Settings → Connectors",
                              type="ConnectorRefused", retryable=False)
    redact.register(token)
    expires = answer.get("expires_in", 3600)
    TOKENS.put(key, token, float(expires) if isinstance(expires, (int, float)) else 3600.0)
    return token


def _oauth_token(account: Account, fresh: bool) -> str:
    from ..personal.tokens import app_accounts

    hub = app_accounts()
    if hub is None:
        raise not_ready(f"the {account.spec.title} account {account.name} signs in through the desktop app, which is "
                        "not running this engine")
    token = hub.connector_token(account.name, fresh)
    redact.register(token)
    return token


def auth_headers(svc: Service, account: Account, config, transport: Transport, fresh: bool = False) -> dict:
    auth = svc.auth
    kind = auth["kind"]
    if kind == "none":
        return {}
    if kind == "basic":
        user, password = fill(auth.get("user", ""), account), fill(auth.get("password", ""), account)
        return {"Authorization": "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()}
    if kind == "header":
        return {auth.get("header", "Authorization"): fill(auth["value"], account)}
    token = _client_token(svc, account, config, transport, fresh) if kind == "client_credentials" \
        else _oauth_token(account, fresh)
    template = auth.get("value", "Bearer {access_token}")
    return {auth.get("header", "Authorization"): fill(template, account, {"access_token": token})}


# ---------------------------------------------------------------- the request


def _scalar(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (dict, list)):
        return json.dumps(value, separators=(",", ":"))
    if isinstance(value, float) and value.is_integer() and abs(value) < 2**53:
        return str(int(value))  # a count given as a number: 2, not 2.0
    return str(value)


def _flatten(prefix: str, value: Any, out: list[tuple[str, str]]) -> None:
    """A form body the way Stripe and Rails read nested values: a[b]=1, a[0]=x."""
    if isinstance(value, dict):
        for k, v in value.items():
            _flatten(f"{prefix}[{k}]", v, out)
    elif isinstance(value, list):
        for i, v in enumerate(value):
            _flatten(f"{prefix}[{i}]", v, out)
    elif value is not None:
        out.append((prefix, _scalar(value)))


INPUT_PLACE = re.compile(r"\{input:([a-z][a-z0-9_]*)\}")


def _put(body: dict, wire: str, value: Any, name: str = "") -> None:
    """fields.project.key: {"fields": {"project": {"key": value}}}."""
    *parents, last = wire.split(".")
    into = body
    for part in parents:
        into = into.setdefault(part, {})
        if not isinstance(into, dict):
            raise CapabilityError(f"{name or wire} cannot be set inside {part}", type="InputError", retryable=False)
    into[last] = value


def _merge(into: dict, more: dict) -> None:
    """Jira's {"fields": {...}} given whole joins the fields set one by one; it does not replace them."""
    for key, value in more.items():
        if isinstance(value, dict) and isinstance(into.get(key), dict):
            _merge(into[key], value)
        else:
            into[key] = value


def to_adf(value: Any) -> Any:
    """Plain text as an Atlassian document: a paragraph per block, a hard break per line. A value that is already a
    document (a dict) is sent as it is."""
    if not isinstance(value, str):
        return value
    content = []
    for block in re.split(r"\n\s*\n", value.strip()):
        parts: list[dict] = []
        for i, line in enumerate(block.split("\n")):
            if i:
                parts.append({"type": "hardBreak"})
            if line:
                parts.append({"type": "text", "text": line})
        content.append({"type": "paragraph", "content": parts} if parts else {"type": "paragraph"})
    return {"type": "doc", "version": 1, "content": content or [{"type": "paragraph"}]}


def build(svc: Service, op: Operation, account: Account, args: dict) -> tuple[str, dict, bytes | None]:
    """(url, headers without credentials, body) for one call."""
    given = {p.name: args.get(p.name) if args.get(p.name) is not None else p.default for p in op.params
             if args.get(p.name) is not None or p.default is not None}
    missing = [p.name for p in op.params if p.required and p.name not in given]
    if missing:
        raise CapabilityError(f"{svc.name}.{op.name} needs {', '.join(missing)}", type="InputError", retryable=False)
    path = op.path
    for p in op.params:
        if p.where == "path":
            value = _scalar(given[p.name])
            parts = value.split("/") if p.slashes else [value]
            if not value or any(part in ("", ".", "..") for part in parts):
                raise CapabilityError(f"{svc.name}.{op.name}: {p.name} {value!r} is empty or has . or .. in it",
                                      type="InputError", retryable=False)
            path = path.replace("{" + p.wire + "}", "/".join(quote(part, safe="") for part in parts))
    path = FIELD_PLACE.sub(lambda m: quote(fill("{" + m.group(1) + "}", account), safe=""), path)
    query: list[tuple[str, str]] = list(op.query)
    for name, template in svc.query:  # the account's own, when its fields are set
        if all(account.value(f) is not None for f in PLACE.findall(template)):
            query.append((name, fill(template, account)))
    headers: dict[str, str] = {**{k: fill(v, account) for k, v in svc.headers}, **dict(op.headers)}
    body: Any = {}
    for wire, value in op.constants:  # "{input:id}": the value of that input (Confluence wants the id twice)
        copied = INPUT_PLACE.fullmatch(value) if isinstance(value, str) else None
        if copied:
            if copied.group(1) in given:
                _put(body, wire, given[copied.group(1)])
        else:
            _put(body, wire, json.loads(json.dumps(value)))
    for p in op.params:
        if p.name not in given or p.where in ("path", "engine"):
            continue
        value = given[p.name]
        if p.where == "query":
            for v in value if isinstance(value, list) else [value]:
                query.append((p.wire, _scalar(v)))
        elif p.where == "header":
            text = _scalar(value)
            if any(c in text for c in "\r\n\0"):
                raise CapabilityError(f"{p.name} must be one line", type="InputError", retryable=False)
            headers[p.wire] = text
        elif p.wire == "" and op.body == "bytes":  # a file's content, sent as it is (a Dropbox upload)
            if not isinstance(value, str):
                raise CapabilityError(f"{p.name} must be text", type="InputError", retryable=False)
            body = value
        elif p.wire == "":  # the whole body: a list, or an object whose fields join the others
            if isinstance(value, list) and not body:
                body = value
            elif isinstance(value, dict) and isinstance(body, dict):
                _merge(body, value)
            else:
                raise CapabilityError(f"{p.name} must be an object (or, alone, a list)", type="InputError",
                                      retryable=False)
        elif isinstance(body, dict):
            if p.convert == "adf":
                value = to_adf(value)
            elif p.convert == "folder" and not isinstance(value, list):  # read by the binding (folder_files)
                raise CapabilityError(f"{p.name}: the folder was not read", type="InternalError", retryable=False)
            if p.convert == "folder" and body.get(p.wire) is not None:
                raise CapabilityError(f"give {p.name} or the files themselves, not both", type="InputError",
                                      retryable=False)
            _put(body, p.wire, value, p.name)
        else:
            raise CapabilityError(f"{p.name} cannot be given with a list body", type="InputError", retryable=False)
    base = fill(svc.base, account).rstrip("/")
    url = (path if path.startswith("https://") else base + path)  # a whole address: still only on the hosts
    url += ("&" if "?" in path else "?") + urlencode(query) if query else ""
    data: bytes | None = None
    if op.graphql is not None:
        data = json.dumps({"query": op.graphql, "variables": body}, ensure_ascii=False).encode()
        headers["Content-Type"] = "application/json"
    elif op.body == "json" and (body or op.method in ("POST", "PUT", "PATCH")):
        data = json.dumps(body, ensure_ascii=False).encode()
        headers["Content-Type"] = "application/json"
    elif op.body == "bytes":
        data = body.encode() if isinstance(body, str) else b""
        headers["Content-Type"] = "application/octet-stream"
    elif op.body == "form":
        if not isinstance(body, dict):
            raise CapabilityError(f"{svc.name}.{op.name} sends a form: give its fields", type="InputError",
                                  retryable=False)
        pairs: list[tuple[str, str]] = []
        for k, v in body.items():
            _flatten(k, v, pairs)
        data = urlencode(pairs).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    headers.setdefault("Accept", "application/json")
    headers["User-Agent"] = USER_AGENT
    return url, headers, data


# A folder sent as a deploy's files (convert = "folder"): its regular files, hidden ones and node_modules left out,
# links not followed (decision 0018: links are never followed in the person's folders).
FOLDER_FILES = 200
FOLDER_BYTES = 8 * 1024 * 1024
FOLDER_SKIP = ("node_modules",)
# what a deployed folder holds at its top: a page, or a project the host builds (M19: a model deployed the folder the
# person gave, whose site was two folders down, and the deploy went ahead with no home page)
SITE_TOP = {"index.html", "package.json", "vercel.json"}


def _plain_dir(path: str) -> bool:
    import os
    import stat

    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False


def folder_files(root: str) -> list[dict]:
    """The files under `root` as a deploy's inlined files: `{"file": "css/site.css", "data": <base64>, "encoding":
    "base64"}`, in name order. At most FOLDER_FILES files and FOLDER_BYTES bytes, or an InputError."""
    import os
    import stat

    try:
        top = os.lstat(root)
    except OSError as exc:
        raise CapabilityError(f"cannot read the folder {root}: {exc.strerror}", type="InputError", retryable=False)
    if stat.S_ISREG(top.st_mode):  # a model gave the site's index.html (decision 0027)
        raise CapabilityError(f"{root} is a file: give the folder that holds it, {os.path.dirname(root)}",
                              type="InputError", retryable=False)
    if not stat.S_ISDIR(top.st_mode):
        raise CapabilityError(f"{root} is not a folder", type="InputError", retryable=False)
    # A project whose site is in public/ (the static-site template), given whole: its site is what goes. A model
    # gave the project's folder for its public one (decision 0027). public/ itself is no link, so it stays inside.
    site = os.path.join(root, "public")
    if not os.path.lexists(os.path.join(root, "index.html")) and _plain_dir(site) and \
            os.path.isfile(os.path.join(site, "index.html")) and not os.path.islink(os.path.join(site, "index.html")):
        root = site
    found: list[tuple[str, str]] = []
    total = 0
    for here, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in FOLDER_SKIP
                         and not os.path.islink(os.path.join(here, d)))
        for name in sorted(files):
            full = os.path.join(here, name)
            info = os.lstat(full)
            if name.startswith(".") or not stat.S_ISREG(info.st_mode):
                continue
            total += info.st_size
            found.append((os.path.relpath(full, root).replace(os.sep, "/"), full))
            if len(found) > FOLDER_FILES or total > FOLDER_BYTES:
                raise CapabilityError(f"{root} holds more than {FOLDER_FILES} files or {FOLDER_BYTES // 1048576} MB: "
                                      "deploy the built site's folder (dist, build or out)", type="InputError",
                                      retryable=False)
    if not found:
        raise CapabilityError(f"{root} has no files to deploy", type="InputError", retryable=False)
    rels = {rel for rel, _ in found}
    if not rels & SITE_TOP:  # no page at its top, and nothing for the host to build: the site would be a 404
        pages = sorted((rel for rel in rels if rel.endswith("/index.html")), key=lambda r: (r.count("/"), r))
        dirs = [os.path.join(root, *os.path.dirname(rel).split("/")) for rel in pages[:3]]  # rel's "/" as the OS spells it
        where = (f": its page is in {dirs[0]}, so deploy that folder" if len(dirs) == 1
                 else f": pages are in {', '.join(dirs)}: deploy the site's folder" if dirs
                 else ": write the site's index.html first")
        raise CapabilityError(f"{root} has no index.html at its top, so the site would have no home page{where}",
                              type="InputError", retryable=False)
    out = []
    for rel, full in sorted(found):
        with open(full, "rb") as f:
            out.append({"file": rel, "data": base64.b64encode(f.read()).decode(), "encoding": "base64"})
    return out


PREVIEW_BODY = 20_000


def preview(svc: Service, op: Operation, account: Account, args: dict) -> dict:
    """What the approval card shows (decision 0026, item 1): the account, the operation and the request exactly as it
    would be sent, without its credentials: those are added at send time and never shown. A secret field's value in
    the address (a service that takes its key in the query) is masked."""
    url, _headers, data = build(svc, op, account, dict(args))
    for f in svc.fields:
        value = account.value(f.name) if f.secret else None
        if value:
            url = url.replace(quote(value, safe=""), "\u2022" * 8).replace(value, "\u2022" * 8)
    if data is None:
        body = None
    elif op.body == "bytes":
        body = f"({len(data)} bytes of file content)"
    else:
        text = data.decode("utf-8", "replace")
        if op.body == "json" or op.graphql is not None:
            try:
                sent = json.loads(text)
                for p in op.params:  # a folder's files: their names and sizes, not their content
                    files = sent.get(p.wire) if p.convert == "folder" and isinstance(sent, dict) else None
                    for f in files if isinstance(files, list) else []:
                        if isinstance(f, dict) and isinstance(f.get("data"), str):
                            f["data"] = f"({len(base64.b64decode(f['data']))} bytes)"
                text = json.dumps(sent, ensure_ascii=False, indent=2)
            except ValueError:
                pass
        body = redact.text(text[:PREVIEW_BODY]) + ("\n\u2026" if len(text) > PREVIEW_BODY else "")
    recipients = [str(v) for name in RECIPIENTS for v in (args.get(name) if isinstance(args.get(name), list)
                                                          else [args.get(name)] if args.get(name) else [])]
    return {"kind": "connector", "service": svc.name, "title": svc.title, "account": account.name,
            "label": account.label or account.name, "operation": op.name, "operation_title": op.title,
            "effect": op.effect, "method": op.method, "url": redact.text(url), "body": body,
            **({"recipients": recipients} if op.outbound_mail else {})}


def _shown(url: str) -> str:
    parts = urlsplit(url)
    return urlunsplit(parts._replace(query="", fragment=""))


def _message(answer: Any) -> str:
    """The service's own words for an error, from the usual places."""
    if isinstance(answer, dict):
        for key in ("message", "error_description", "detail", "error", "errors", "title", "Message", "Detail",
                    "Fault"):
            value = answer.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:MAX_ERROR_TEXT]
            if isinstance(value, dict):
                inner = _message(value)
                if inner:
                    return inner
            if isinstance(value, list) and value:
                parts = [_message(v) if isinstance(v, dict) else str(v) for v in value[:3]]
                text = "; ".join(p for p in parts if p)
                if text:
                    return text[:MAX_ERROR_TEXT]
    return ""


def _decode(data: bytes, content_type: str) -> Any:
    if not data:
        return None
    mime = content_type.split(";")[0].strip().lower()
    textual = (not mime or mime.startswith("text/") or mime.endswith(("+json", "+xml", "/json", "/xml", "/csv",
                                                                       "/yaml", "/javascript", "/x-ndjson")))
    if not textual:  # a PDF or an image from a file store: its bytes, not mangled text
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            return {"content_type": mime, "size": len(data), "base64": base64.b64encode(data).decode()}
    else:
        text = data.decode("utf-8", "replace")
    if mime == "application/json" or mime.endswith("+json") or (not mime and text[:1] in "{["):
        try:
            return json.loads(text)
        except ValueError:
            return text
    return text


def _dig(value: Any, path: str | None) -> Any:
    if not path:
        return value
    for part in path.split("."):
        if isinstance(value, dict):
            value = value.get(part)
        elif isinstance(value, list) and part.isdigit() and int(part) < len(value):
            value = value[int(part)]
        else:
            return None
    return value


def _mail_rules(svc: Service, op: Operation, account: Account, args: dict, policy) -> tuple[Any, list[str]] | None:
    """The suppression list and the daily cap before an outbound mail is sent; the footer in a marketing one."""
    if not op.outbound_mail:
        return None
    from ..personal.mail import MailState, check_send, footer

    recipients: list[str] = []
    for name in RECIPIENTS:
        value = args.get(name)
        recipients += [str(v) for v in (value if isinstance(value, list) else [value] if value else [])]
    if not recipients:
        raise CapabilityError("a message needs at least one recipient", type="InputError", retryable=False)
    state = MailState.of(policy)
    config = policy.mail

    class Sender:
        name = f"{svc.name}:{account.name}"

    check_send(state, config, Sender, recipients)
    if args.get("marketing"):
        sender = str(args.get("from") or "")
        tail = footer(config, sender)
        if args.get("text"):
            args["text"] = str(args["text"]) + tail
        if args.get("html"):
            args["html"] = str(args["html"]) + tail.replace("\n", "<br>")
        if not args.get("text") and not args.get("html"):
            args["text"] = tail.lstrip()
        args["headers"] = {**(args.get("headers") or {}), "List-Unsubscribe": f"<mailto:{sender}?subject=unsubscribe>"}
    return state, recipients


def call(svc: Service, op: Operation, account: Account, args: dict, policy, log: Callable[..., None] = lambda *a, **k: None,
         transport: Transport | None = None, idempotency_key: str = "") -> Any:
    transport = transport or TRANSPORT[0]
    args = dict(args)
    mail = _mail_rules(svc, op, account, args, policy)
    url, headers, data = build(svc, op, account, args)
    if svc.idempotency and idempotency_key and op.effect != "read":
        headers[svc.idempotency] = idempotency_key[:255]
    if not _covered(svc, account, url):
        raise PermissionDenied(f"{svc.title}: {_shown(url)} is not one of the connector's hosts "
                               f"({', '.join(svc.hosts)})")
    if urlsplit(url).scheme != "https" and urlsplit(url).hostname not in ("localhost", "127.0.0.1", "::1"):
        raise PermissionDenied(f"{svc.title}: credentials go over https only, not to {_shown(url)}")
    config = replace(policy.web, timeout_ms=max(policy.web.timeout_ms, TIMEOUT_MS))
    status = 0
    answer: dict = {}
    body = b""
    for attempt in (0, 1):
        sent = {**headers, **auth_headers(svc, account, config, transport, fresh=attempt == 1)}
        status, answer, body, truncated = transport(url, config, config.max_bytes, sent, method=op.method, body=data,
                                                    shown=_shown(url))
        log("connector call", service=svc.name, operation=op.name, account=account.name, method=op.method,
            url=_shown(url), status=status, bytes=len(body))
        if status == 401 and attempt == 0 and svc.auth.get("kind") in ("client_credentials", "oauth"):
            continue
        break
    if truncated:
        raise CapabilityError(f"{svc.name}.{op.name}: the answer is over {config.max_bytes} bytes (web.max_bytes); ask "
                              "for fewer items", type="ConnectorAnswerTooLarge", retryable=False)
    content_type = answer.get("content-type", "")
    result = _decode(body, content_type)
    if 300 <= status < 400:
        raise CapabilityError(f"{svc.title} answered {op.method} {_shown(url)} with a redirect (HTTP {status}); "
                              "connectors do not follow redirects", type="ConnectorFailed", retryable=False)
    if status >= 400:
        detail = _message(result) or (result[:MAX_ERROR_TEXT] if isinstance(result, str) else "")
        kind = ("ConnectorRefused" if status in (401, 403) else "NotFound" if status == 404
                else "RateLimited" if status == 429 else "InputError" if 400 <= status < 500 else "ConnectorFailed")
        hint = " (reconnect the account in Settings → Connectors if its key changed)" if status == 401 else ""
        raise CapabilityError(f"{svc.title} answered {op.method} {_shown(url)} with HTTP {status}"
                              f"{': ' + redact.text(detail) if detail else ''}{hint}", type=kind,
                              retryable=op.effect == "read" and (status == 429 or status >= 500))
    if svc.ok_field and isinstance(result, dict) and result.get(svc.ok_field) is False:
        detail = str(result.get("error") or _message(result) or "no reason given")
        kind = ("ConnectorRefused" if detail in ("not_authed", "invalid_auth", "token_revoked", "account_inactive",
                                                 "missing_scope", "not_allowed_token_type")
                else "RateLimited" if detail == "ratelimited" else "NotFound" if detail.endswith("_not_found")
                else "InputError")
        raise CapabilityError(f"{svc.title} refused {op.method} {_shown(url)}: {redact.text(detail)}", type=kind,
                              retryable=op.effect == "read" and kind == "RateLimited")
    if op.graphql is not None and isinstance(result, dict) and result.get("errors"):
        raise CapabilityError(f"{svc.title} refused the query: {redact.text(_message(result))}", type="InputError",
                              retryable=False)
    if op.graphql is not None and isinstance(result, dict) and isinstance(result.get("data"), dict):
        for answer in result["data"].values():  # a mutation's own refusals (Shopify's userErrors) fail it too
            refused = answer.get("userErrors") if isinstance(answer, dict) else None
            if isinstance(refused, list) and refused:
                text = "; ".join(str(e.get("message", e)) if isinstance(e, dict) else str(e) for e in refused[:5])
                raise CapabilityError(f"{svc.title} refused {op.name}: {redact.text(text)}", type="InputError",
                                      retryable=False)
    if mail is not None:
        state, recipients = mail
        state.count(f"{svc.name}:{account.name}", len(recipients))
    return _links(op, account, _dig(result, op.result))


def _links(op: Operation, account: Account, result: Any) -> Any:
    """The fields an operation adds to each item of its result (Operation.links), from the item's values, each
    quoted for an address, and the account's settings that are not secret (the manifest is checked for that). An
    item without one of the values gets no link."""
    for each, name, template in op.links:
        items = _dig(result, each) if each else result
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict) or name in item:
                continue

            def one(match: re.Match, item: dict = item) -> str:
                kind, place, last = match.groups()
                if kind == "account":
                    f = account.spec.field(place)
                    value = account.value(place) if f is not None and not f.secret else None
                else:
                    value = _dig(item, place)
                if value is None or isinstance(value, (dict, list, bool)):
                    raise LookupError(place)
                text = str(value).rsplit("/", 1)[-1] if last else str(value)
                return text if kind == "account" else quote(text, safe="")
            try:
                item[name] = LINK_PART.sub(one, template)
            except LookupError:
                continue
    return result


__all__ = ["TRANSPORT", "auth_headers", "build", "call", "fill", "pick_account"]
