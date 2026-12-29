"""A connector's manifest: one online service, its account fields, its auth and its operations.

Manifests are written by the generator (engine/connectors/generate.py) from each service's own API description
and a reviewed selection, and shipped in `ael/connectors/manifests/<service>.json`. Nothing here reads the
network. Each operation becomes a capability `<service>.<operation>` (see `contracts`), bound to one
implementation (ael.capabilities.impl.connector) that sends the request (ael.connectors.call).

    {"connector_version": 1, "service": "stripe", "title": "Stripe", "domain": "payments", "version": "1.0.0",
     "summary": "...", "docs": "https://docs.stripe.com/api",
     "source": {"kind": "openapi", "url": "...", "sha256": "...", "retrieved": "2026-12-29", "licence": "MIT"},
     "base": "https://api.stripe.com", "hosts": ["https://api.stripe.com"],
     "fields": [{"name": "key", "label": "Secret key", "secret": true, "pattern": "(sk|rk)_(test|live)_[A-Za-z0-9]+"}],
     "auth": {"kind": "header", "header": "Authorization", "value": "Bearer {key}"},
     "headers": {"Stripe-Version": "2026-11-17"}, "check": "get_balance",
     "operations": [{"name": "list_customers", "title": "List customers", "description": "...",
                     "method": "GET", "path": "/v1/customers", "effect": "read", "verb": "read",
                     "objects": ["customer"], "params": [{"name": "limit", "in": "query", "type": "Int?"}]}]}

- `base` and `hosts` may name fields in braces (`https://{shop}/admin/api/2026-10`): the account's values go
  there. A request goes only to a URL that one of `hosts` covers, after the fields are filled in, so a field's
  value cannot send a secret elsewhere; a field used in an address has a `pattern` it must match whole.
- `auth` says how the secrets travel: `header` (a header whose value is a template of fields), `basic` (user
  and password templates), `client_credentials` (the engine trades a client ID and secret for a short-lived
  token at `token_url`), `oauth` (the desktop app holds the person's sign-in and gives access tokens) or `none`.
- An operation's `effect` is reviewed: reads are `read`, ordinary changes `write`, deletes `irreversible`, and
  what sends, pays, deploys or publishes `external` (decision 0026, item 1: only those and deletes ask).
- A param may have a `default` (an optional query or body param, one value), sent when the call leaves it out
  and shown in the tool's inputs. An operation's `links` add a field to each item of its result, from a
  template of the item's values and the account's fields that are not secret: a Shopify product's `cartUrl`
  (decision 0027).
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from functools import lru_cache
from importlib import resources
from typing import Any

from ..types import EFFECTS

CONNECTOR_VERSION = 1
SERVICE = re.compile(r"^[a-z][a-z0-9_]{1,30}$")
OPERATION = re.compile(r"^[a-z][a-z0-9_]{1,60}$")
FIELD = re.compile(r"^[a-z][a-z0-9_]{0,30}$")
PLACE = re.compile(r"\{([a-z][a-z0-9_]*)\}")
LINK_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,40}")
LINK_PART = re.compile(r"\{(account|item):([A-Za-z0-9_.]+)(\|last)?\}")
FIELD_PLACE = re.compile(r"\{field:([a-z][a-z0-9_]*)\}")  # in a path: the account's value (Cloudflare's account id)
METHODS = ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE")
# adf: plain text as an Atlassian document. folder: a Path the engine reads into the inlined files a deploy takes
# (Vercel's `files`), within the task's read grants (ael.capabilities.impl.connector)
CONVERSIONS = ("adf", "folder")
# A folder an operation reads (convert = "folder", a deploy's files): where the task may read, as a folder given for
# code or one granted to read. Checked at the call (ael.capabilities.impl.connector), as every resource a capability
# touches.
FOLDER_SCOPES = ("workspace.read", "filesystem.read")
WHERE = ("path", "query", "body", "header", "engine")  # engine: read by the engine, never sent (Resend's marketing)
BODIES = ("json", "form", "bytes")  # bytes: one text input sent as it is, application/octet-stream
AUTH_KINDS = ("header", "basic", "client_credentials", "oauth", "none")
VERBS = ("create", "read", "update", "delete", "search", "run", "send", "transform")
SOURCE_KINDS = ("openapi", "swagger", "discovery", "graphql", "docs")
SCOPE_PREFIX = "connector."
# Input names an operation cannot use: `account` picks the connected account, and a step's own words and the
# language's keywords cannot be written as arguments (the generator renames such params: description -> details).
ACCOUNT_INPUT = "account"
_STEP_WORDS = {"use", "retry", "timeout", "verify", "after", "on_failure", "description"}  # ael.parser.STEP_RESERVED
_KEYWORDS = {"workflow", "step", "agent", "schema", "let", "if", "else", "for", "each", "in", "parallel", "verify",
             "expect", "check", "use", "true", "false", "null", "and", "or", "not"}  # ael.lexer.KEYWORDS
RESERVED_INPUTS = frozenset({ACCOUNT_INPUT, "input", "config", "result"} | _STEP_WORDS | _KEYWORDS)


class ConnectorError(ValueError):
    pass


@dataclass(frozen=True)
class Field:
    name: str
    label: str
    secret: bool = False
    pattern: str | None = None  # the value must match it whole
    help: str = ""
    example: str = ""
    optional: bool = False
    choices: tuple[tuple[str, str], ...] = ()  # (value, label): the person picks one
    derive: tuple[str, str] | None = None  # (field, regex): taken from another field's value, group 1; not asked
    default: str | None = None

    def to_dict(self) -> dict:
        out: dict[str, Any] = {"name": self.name, "label": self.label}
        for key in ("secret", "optional"):
            if getattr(self, key):
                out[key] = True
        for key in ("pattern", "help", "example", "default"):
            if getattr(self, key):
                out[key] = getattr(self, key)
        if self.choices:
            out["choices"] = [list(c) for c in self.choices]
        if self.derive:
            out["derive"] = {"from": self.derive[0], "pattern": self.derive[1]}
        return out


@dataclass(frozen=True)
class Param:
    name: str  # the capability's input name
    wire: str  # the name the API uses ("" for a body param that is the whole body)
    where: str  # path, query, body or header
    type: str  # AEL type syntax; ends with ? when optional
    description: str = ""
    slashes: bool = False  # a path param that is itself a path (a file in a repository): its / are kept
    # text the engine turns into the API's rich-text form before sending: "adf" (Atlassian Document Format)
    convert: str | None = None
    # what an optional param is sent as when the call leaves it out, shown in its contract: a site deployed from
    # its folder goes to production, not to a preview Vercel may keep behind a sign-in (decision 0027)
    default: str | int | float | bool | None = None

    @property
    def required(self) -> bool:
        return not self.type.endswith("?")

    def to_dict(self) -> dict:
        out: dict[str, Any] = {"name": self.name, "in": self.where, "type": self.type}
        if self.wire != self.name:
            out["wire"] = self.wire
        if self.description:
            out["description"] = self.description
        if self.slashes:
            out["slashes"] = True
        if self.convert:
            out["convert"] = self.convert
        if self.default is not None:
            out["default"] = self.default
        return out


@dataclass(frozen=True)
class Operation:
    name: str
    title: str
    description: str
    method: str
    path: str
    effect: str
    verb: str
    params: tuple[Param, ...] = ()
    objects: tuple[str, ...] = ()
    tags: tuple[str, ...] = ()
    body: str | None = None  # json or form, when the request has a body
    graphql: str | None = None  # a GraphQL document; the params are its variables
    result: str | None = None  # a dotted path to the part of the answer that is the result
    headers: tuple[tuple[str, str], ...] = ()  # fixed headers for this operation
    query: tuple[tuple[str, str], ...] = ()  # fixed query parameters for this operation
    outbound_mail: bool = False  # sends email: the mail rules apply (approval, daily cap, suppression list)
    phrases: tuple[str, ...] = ()
    # fixed body fields, by (dotted) wire: Confluence's body.representation = "storage"
    constants: tuple[tuple[str, Any], ...] = ()
    # fields added to each item of the result, (each, name, template): a template of the item's values
    # ({item:path}, {item:path|last} for the part after the last /) and the account's settings that are not
    # secret ({account:field}). A Shopify product's cart link: a local model wrote it wrong (decision 0027).
    links: tuple[tuple[str, str, str], ...] = ()

    def to_dict(self) -> dict:
        out: dict[str, Any] = {"name": self.name, "title": self.title, "description": self.description,
                               "method": self.method, "path": self.path, "effect": self.effect, "verb": self.verb}
        if self.objects:
            out["objects"] = list(self.objects)
        if self.tags:
            out["tags"] = list(self.tags)
        if self.phrases:
            out["phrases"] = list(self.phrases)
        if self.constants:
            out["constants"] = dict(self.constants)
        if self.links:
            out["links"] = [{"each": e, "name": n, "template": t} for e, n, t in self.links]
        if self.params:
            out["params"] = [p.to_dict() for p in self.params]
        for key in ("body", "graphql", "result"):
            if getattr(self, key):
                out[key] = getattr(self, key)
        if self.headers:
            out["headers"] = dict(self.headers)
        if self.query:
            out["query"] = dict(self.query)
        if self.outbound_mail:
            out["outbound_mail"] = True
        return out


@dataclass(frozen=True)
class Service:
    name: str
    title: str
    domain: str
    version: str
    summary: str
    docs: str
    base: str
    hosts: tuple[str, ...]
    fields: tuple[Field, ...]
    auth: dict
    operations: tuple[Operation, ...]
    headers: tuple[tuple[str, str], ...] = ()
    check: str | None = None  # the operation the app's Test button runs (a cheap read)
    source: dict = field(default_factory=dict)
    # query parameters on every call, templates of fields; one whose field has no value is left out (Vercel's
    # teamId when the account is a team's)
    query: tuple[tuple[str, str], ...] = ()
    # the header a write sends the engine's idempotency key in (Stripe, Xero): a retried call is not done twice
    idempotency: str | None = None
    # a field of every answer that is false when the call failed although the status was 200 (Slack's "ok")
    ok_field: str | None = None
    # other names a request may use for the service ("google docs" for Google Drive, "qbo" for QuickBooks)
    aliases: tuple[str, ...] = ()

    @property
    def scope(self) -> str:
        return SCOPE_PREFIX + self.name

    def operation(self, name: str) -> Operation | None:
        return next((op for op in self.operations if op.name == name), None)

    def field(self, name: str) -> Field | None:
        return next((f for f in self.fields if f.name == name), None)

    def asked(self) -> tuple[Field, ...]:
        """The fields the person fills in (a derived field is worked out from another)."""
        return tuple(f for f in self.fields if f.derive is None)

    def to_dict(self) -> dict:
        out: dict[str, Any] = {
            "connector_version": CONNECTOR_VERSION, "service": self.name, "title": self.title,
            "domain": self.domain, "version": self.version, "summary": self.summary, "docs": self.docs,
            "source": dict(self.source), "base": self.base, "hosts": list(self.hosts),
            "fields": [f.to_dict() for f in self.fields], "auth": dict(self.auth)}
        if self.headers:
            out["headers"] = dict(self.headers)
        if self.query:
            out["query"] = dict(self.query)
        if self.idempotency:
            out["idempotency"] = self.idempotency
        if self.ok_field:
            out["ok_field"] = self.ok_field
        if self.aliases:
            out["aliases"] = list(self.aliases)
        if self.check:
            out["check"] = self.check
        out["operations"] = [op.to_dict() for op in self.operations]
        return out

    def summary_dict(self) -> dict:
        """What the app's Connectors screen shows: no operations, but how many of each effect."""
        effects: dict[str, int] = {}
        for op in self.operations:
            effects[op.effect] = effects.get(op.effect, 0) + 1
        return {"service": self.name, "title": self.title, "domain": self.domain, "summary": self.summary,
                "docs": self.docs, "auth": self.auth.get("kind"), "fields": [f.to_dict() for f in self.asked()],
                "oauth": {k: v for k, v in self.auth.items() if k in ("authorize", "token", "scopes", "pkce",
                                                                        "client_secret", "register",
                                                                        "authorize_params", "token_auth")}
                if self.auth.get("kind") == "oauth" else None,
                "operations": len(self.operations), "effects": effects, "check": self.check,
                "source": {k: self.source[k] for k in ("kind", "url", "retrieved") if k in self.source}}


# ---------------------------------------------------------------- parsing


def _err(where: str, message: str) -> ConnectorError:
    return ConnectorError(f"{where}: {message}")


def _str(data: dict, key: str, where: str, default: str | None = None, limit: int = 2000) -> str:
    value = data.get(key, default)
    if not isinstance(value, str) or (default is None and not value.strip()) or len(value) > limit:
        raise _err(where, f"{key} must be text (at most {limit} characters)")
    return value


def _strings(value: Any, where: str, key: str) -> tuple[str, ...]:
    if value is None:
        return ()
    if not isinstance(value, list) or not all(isinstance(v, str) and v for v in value):
        raise _err(where, f"{key} must be a list of text")
    return tuple(value)


def _pairs(value: Any, where: str, key: str) -> tuple[tuple[str, str], ...]:
    if value is None:
        return ()
    if not isinstance(value, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in value.items()):
        raise _err(where, f"{key} must map names to text")
    return tuple(sorted(value.items()))


def _field(raw: Any, where: str) -> Field:
    if not isinstance(raw, dict):
        raise _err(where, "a field must be an object")
    unknown = set(raw) - {"name", "label", "secret", "pattern", "help", "example", "optional", "choices", "derive",
                          "default"}
    if unknown:
        raise _err(where, f"unknown field keys {', '.join(sorted(unknown))}")
    name = _str(raw, "name", where)
    if not FIELD.fullmatch(name):
        raise _err(where, f"field name {name!r} must be lower-case letters, digits and _")
    pattern = raw.get("pattern")
    if pattern is not None:
        try:
            re.compile(pattern)
        except (re.error, TypeError):
            raise _err(where, f"field {name}: pattern is not a regular expression") from None
    choices = raw.get("choices") or []
    if not isinstance(choices, list) or not all(isinstance(c, list) and len(c) == 2 and all(isinstance(x, str)
                                                                                           for x in c) for c in choices):
        raise _err(where, f"field {name}: choices must be [value, label] pairs")
    derive = raw.get("derive")
    if derive is not None:
        if not isinstance(derive, dict) or set(derive) != {"from", "pattern"}:
            raise _err(where, f"field {name}: derive is {{from, pattern}}")
        derive = (str(derive["from"]), str(derive["pattern"]))
    return Field(name, _str(raw, "label", where, limit=80), bool(raw.get("secret")), pattern,
                 _str(raw, "help", where, "", 500), _str(raw, "example", where, "", 200), bool(raw.get("optional")),
                 tuple((c[0], c[1]) for c in choices), derive, raw.get("default"))


def _param(raw: Any, where: str) -> Param:
    if not isinstance(raw, dict):
        raise _err(where, "a param must be an object")
    unknown = set(raw) - {"name", "wire", "in", "type", "description", "slashes", "convert", "default"}
    if unknown:
        raise _err(where, f"unknown param keys {', '.join(sorted(unknown))}")
    name = _str(raw, "name", where)
    if not FIELD.fullmatch(name) or name in RESERVED_INPUTS:
        raise _err(where, f"param name {name!r} must be lower-case letters, digits and _, and not "
                          f"{', '.join(sorted(RESERVED_INPUTS))}")
    place = raw.get("in")
    if place not in WHERE:
        raise _err(where, f"param {name}: in must be one of {', '.join(WHERE)}")
    wire = raw.get("wire", name)
    if not isinstance(wire, str) or (not wire and place != "body"):
        raise _err(where, f"param {name}: wire must be the API's name for it")
    if raw.get("slashes") and place != "path":
        raise _err(where, f"param {name}: only a path param keeps its slashes")
    if "." in wire and (place != "body" or any(not part for part in wire.split("."))):
        raise _err(where, f"param {name}: a dotted wire is a path into the body (fields.summary)")
    convert = raw.get("convert")
    if convert is not None and convert not in CONVERSIONS:
        raise _err(where, f"param {name}: convert must be one of {', '.join(CONVERSIONS)}")
    if convert == "folder" and (place != "body" or str(raw.get("type")) not in ("Path", "Path?")):
        raise _err(where, f"param {name}: a folder is a Path in the body")
    default = raw.get("default")
    if default is not None and (not isinstance(default, (str, int, float, bool)) or
                                not str(raw.get("type", "")).endswith("?") or place in ("path", "header")):
        raise _err(where, f"param {name}: a default is one value, for an optional query or body param")
    return Param(name, wire, place, _str(raw, "type", where, limit=200), _str(raw, "description", where, "", 400),
                 bool(raw.get("slashes")), convert, default)


def _operation(raw: Any, where: str, service: str) -> Operation:
    if not isinstance(raw, dict):
        raise _err(where, "an operation must be an object")
    unknown = set(raw) - {"name", "title", "description", "method", "path", "effect", "verb", "params", "objects",
                          "tags", "phrases", "body", "graphql", "result", "headers", "query", "outbound_mail",
                          "constants", "links"}
    if unknown:
        raise _err(where, f"unknown operation keys {', '.join(sorted(unknown))}")
    name = _str(raw, "name", where)
    if not OPERATION.fullmatch(name):
        raise _err(where, f"operation name {name!r} must be lower-case letters, digits and _")
    at = f"{where} {name}"
    method = raw.get("method")
    if method not in METHODS:
        raise _err(at, f"method must be one of {', '.join(METHODS)}")
    path = _str(raw, "path", at)
    if not path.startswith("/") and not re.match(r"https://[a-z0-9.-]+\.[a-z]{2,}/", path):
        raise _err(at, "path must start with /, or be a whole https address on one of the hosts")
    effect, verb = raw.get("effect"), raw.get("verb")
    if effect not in EFFECTS:
        raise _err(at, f"effect must be one of {', '.join(EFFECTS)}")
    if verb not in VERBS:
        raise _err(at, f"verb must be one of {', '.join(VERBS)}")
    params = tuple(_param(p, at) for p in raw.get("params") or [])
    names = [p.name for p in params]
    if len(set(names)) != len(names):
        raise _err(at, "two params have the same name")
    for place in PLACE.findall(path):
        if not any(p.where == "path" and p.wire == place for p in params):
            raise _err(at, f"path has {{{place}}} but no path param gives it")
    for p in params:
        if p.where == "path" and (p.wire not in PLACE.findall(path) or not p.required):
            raise _err(at, f"path param {p.name} must be required and appear in the path as {{{p.wire}}}")
    body = raw.get("body")
    if body is not None and body not in BODIES:
        raise _err(at, f"body must be one of {', '.join(BODIES)}")
    if body == "bytes" and [p.type for p in params if p.where == "body"] != ["String"]:
        raise _err(at, "a bytes body is one required String input with wire \"\"")
    if any(p.where == "body" for p in params) and body is None and raw.get("graphql") is None:
        raise _err(at, "an operation with body params says how the body is sent (body: json or form)")
    if method in ("GET", "HEAD") and (body or any(p.where == "body" for p in params)):
        raise _err(at, f"a {method} request has no body")
    graphql = raw.get("graphql")
    if graphql is not None and (not isinstance(graphql, str) or method != "POST"):
        raise _err(at, "graphql is a document sent with POST")
    if effect == "read" and method not in ("GET", "HEAD") and verb not in ("read", "search"):
        # a read sent with POST (a search, a report query, a GraphQL query) is reviewed as such
        raise _err(at, "a read operation sent with POST must have the verb read or search")
    if method == "DELETE" and effect != "irreversible":
        raise _err(at, "a DELETE is irreversible: deletes ask (decision 0026, item 1)")
    constants = raw.get("constants") or {}
    if not isinstance(constants, dict) or (constants and body is None):
        raise _err(at, "constants are fixed body fields: an object, on an operation with a body")
    for wire, value in constants.items():
        copied = re.fullmatch(r"\{input:([a-z][a-z0-9_]*)\}", value) if isinstance(value, str) else None
        if copied and not any(p.name == copied.group(1) for p in params):
            raise _err(at, f"constant {wire} copies {copied.group(1)}, which is not an input")
    constants = tuple(sorted(constants.items()))
    links = []
    for link in raw.get("links") or []:
        if not isinstance(link, dict) or set(link) != {"each", "name", "template"} or \
                not all(isinstance(link[k], str) for k in link) or not LINK_NAME.fullmatch(link["name"]):
            raise _err(at, "a link is {each, name, template}: strings, its name a plain name")
        braces = re.findall(r"\{[^}]*\}", link["template"])
        if not braces or not all(LINK_PART.fullmatch(b) for b in braces):
            raise _err(at, f"link {link['name']}: its template takes {{item:path}} and {{account:field}} only")
        links.append((link["each"], link["name"], link["template"]))
    return Operation(name, _str(raw, "title", at, limit=80), _str(raw, "description", at, limit=600), method, path,
                     effect, verb, params, _strings(raw.get("objects"), at, "objects"),
                     _strings(raw.get("tags"), at, "tags"), body, graphql, raw.get("result"),
                     _pairs(raw.get("headers"), at, "headers"), _pairs(raw.get("query"), at, "query"),
                     bool(raw.get("outbound_mail")), _strings(raw.get("phrases"), at, "phrases"), constants,
                     tuple(links))


def parse(data: Any, source: str = "connector") -> Service:
    if not isinstance(data, dict):
        raise _err(source, "a connector manifest must be a JSON object")
    if data.get("connector_version") != CONNECTOR_VERSION:
        raise _err(source, f"connector_version must be {CONNECTOR_VERSION}")
    unknown = set(data) - {"connector_version", "service", "title", "domain", "version", "summary", "docs", "source",
                           "base", "hosts", "fields", "auth", "headers", "query", "idempotency", "ok_field", "check",
                           "aliases", "operations"}
    if unknown:
        raise _err(source, f"unknown keys {', '.join(sorted(unknown))}")
    name = _str(data, "service", source)
    if not SERVICE.fullmatch(name):
        raise _err(source, f"service {name!r} must be lower-case letters, digits and _")
    where = f"{source} ({name})"
    from ..capabilities.contract import DOMAINS, VERSION_RE

    domain = data.get("domain")
    if domain not in DOMAINS:
        raise _err(where, f"domain must be one of {', '.join(DOMAINS)}")
    version = _str(data, "version", where)
    if not VERSION_RE.match(version):
        raise _err(where, "version must be MAJOR.MINOR.PATCH")
    fields = tuple(_field(f, where) for f in data.get("fields") or [])
    if len({f.name for f in fields}) != len(fields):
        raise _err(where, "two fields have the same name")
    known = {f.name for f in fields}
    base = _str(data, "base", where)
    hosts = _strings(data.get("hosts"), where, "hosts")
    if not hosts or not all(h.startswith("https://") or h.startswith("http://localhost") for h in hosts):
        raise _err(where, "hosts must list https addresses")
    for text in (base, *hosts):
        for place in PLACE.findall(text):
            f = next((f for f in fields if f.name == place), None)
            if f is None:
                raise _err(where, f"{text} names {{{place}}}, which is not a field")
            if f.secret or not (f.pattern or f.choices or f.derive):
                raise _err(where, f"field {place} is part of an address: it must not be secret, and needs a pattern "
                                  "or choices")
    auth = data.get("auth")
    if not isinstance(auth, dict) or auth.get("kind") not in AUTH_KINDS:
        raise _err(where, f"auth.kind must be one of {', '.join(AUTH_KINDS)}")
    for value in auth.values():
        for place in PLACE.findall(value) if isinstance(value, str) else ():
            if place not in known and place not in ("access_token",):
                raise _err(where, f"auth names {{{place}}}, which is not a field")
    for value in [*(data.get("query") or {}).values(), *(data.get("headers") or {}).values()]:
        for place in PLACE.findall(str(value)):
            if place not in known:
                raise _err(where, f"a query or header names {{{place}}}, which is not a field")
    for f in fields:
        if f.derive and f.derive[0] not in known:
            raise _err(where, f"field {f.name} is derived from {f.derive[0]}, which is not a field")
    ops = tuple(_operation(op, where, name) for op in data.get("operations") or [])
    for op in ops:
        for place in FIELD_PLACE.findall(op.path):
            f = next((f for f in fields if f.name == place), None)
            if f is None or f.secret or not (f.pattern or f.choices):
                raise _err(where, f"{op.name}: {{field:{place}}} must name a field that is not secret and has a pattern")
        for _each, link, template in op.links:  # a result never carries a secret
            for kind, place, _last in LINK_PART.findall(template):
                f = next((f for f in fields if f.name == place), None) if kind == "account" else None
                if kind == "account" and (f is None or f.secret or not (f.pattern or f.choices)):
                    raise _err(where, f"{op.name}: link {link}: {{account:{place}}} must name a field that is not "
                                      "secret and has a pattern")
    if not ops:
        raise _err(where, "a connector has operations")
    if len({op.name for op in ops}) != len(ops):
        raise _err(where, "two operations have the same name")
    check = data.get("check")
    if check is not None and not any(op.name == check and op.effect == "read" for op in ops):
        raise _err(where, f"check names {check!r}, which is not a read operation")
    src = data.get("source") or {}
    if not isinstance(src, dict) or src.get("kind") not in SOURCE_KINDS:
        raise _err(where, f"source.kind must be one of {', '.join(SOURCE_KINDS)}")
    return Service(name, _str(data, "title", where, limit=60), domain, version, _str(data, "summary", where, limit=200),
                   _str(data, "docs", where), base, hosts, fields, dict(auth), ops,
                   _pairs(data.get("headers"), where, "headers"), check, dict(src),
                   _pairs(data.get("query"), where, "query"), data.get("idempotency"), data.get("ok_field"),
                   _aliases(data.get("aliases"), where))


def _aliases(value: Any, where: str) -> tuple[str, ...]:
    if value is None:
        return ()
    if not isinstance(value, list) or not all(isinstance(a, str) and re.fullmatch(r"[a-z0-9][a-z0-9 .-]{2,39}", a)
                                              for a in value):
        raise _err(where, "aliases must be a list of lowercase names of 3 to 40 characters")
    return tuple(value)


# ---------------------------------------------------------------- the shipped manifests


@lru_cache(maxsize=1)
def services() -> dict[str, Service]:
    """Every shipped connector, by service name. Parsed once per process: the files do not change."""
    out: dict[str, Service] = {}
    folder = resources.files("ael.connectors") / "manifests"
    if not folder.is_dir():
        return out
    for entry in sorted(folder.iterdir(), key=lambda e: e.name):
        if entry.name.endswith(".json"):
            svc = parse(json.loads(entry.read_text(encoding="utf-8")), f"builtin:connectors/{entry.name}")
            if svc.name in out or entry.name != f"{svc.name}.json":
                raise ConnectorError(f"builtin:connectors/{entry.name}: the file is named after its service")
            out[svc.name] = svc
    return out


def service(name: str) -> Service | None:
    return services().get(name)


def named(text: str) -> list[str]:
    """The services a request names, by name or title ("stripe", "google drive", "QuickBooks"), in manifest order."""
    text = f" {text.lower()} "
    out = []
    for svc in services().values():
        names = {svc.name.replace("_", " "), svc.title.lower(), *(svc.title.lower().split(" (")[:1]), *svc.aliases}
        if any(len(n) > 2 and re.search(rf"(?<![a-z0-9]){re.escape(n)}(?![a-z0-9])", text) for n in names):
            out.append(svc.name)
    return out


def capability_name(service: str, operation: str) -> str:
    return f"{service}.{operation}"


def reads_folder(name: str) -> bool:
    """Whether the connector tool `<service>.<operation>` reads a folder on this computer (FOLDER_SCOPES)."""
    svc_name, _, op_name = name.partition(".")
    svc = services().get(svc_name)
    op = next((o for o in svc.operations if o.name == op_name), None) if svc else None
    return op is not None and any(p.convert == "folder" for p in op.params)


def as_tool(name: str) -> str | None:
    """A tool written with its permission scope's prefix, as a planner model does: `connector.github.list_issues`
    is `github.list_issues`, and `connector.github.*` or the scope `connector.github` is the pattern `github.*`.
    None when `name` is not such a name for a shipped service."""
    if not name.startswith(SCOPE_PREFIX):
        return None
    svc, _, rest = name[len(SCOPE_PREFIX):].partition(".")
    if svc not in services():
        return None
    return f"{svc}.{rest}" if rest and rest != "*" else f"{svc}.*"


def contract(svc: Service, op: Operation) -> dict:
    """The capability contract of one operation, in manifest form (ael.capabilities.contract)."""
    inputs: dict[str, dict] = {}
    for p in op.params:
        inputs[p.name] = {"type": p.type, **({"description": p.description} if p.description else {}),
                          **({"default": p.default} if p.default is not None else {})}
    inputs[ACCOUNT_INPUT] = {"type": "String?", "description": f"which connected {svc.title} account; needed only "
                                                              "when more than one is connected"}
    read = op.effect == "read"
    return {
        "name": capability_name(svc.name, op.name),
        "version": svc.version,
        "description": f"{op.description} ({svc.title} connector.)",
        "input": inputs,
        "output": "Any",
        "effect": op.effect,
        "idempotent": read,
        "permissions": [{"scope": svc.scope, "target": ACCOUNT_INPUT}],
        "timeout": "60s",
        "implementation": "ael.capabilities.impl.connector:call",
        "binding": {"connector": {"service": svc.name, "operation": op.name}},
        "ui": {"display_name": f"{svc.title}: {op.title}"[:60], "category": "connectors",
               "summary": op.description[:160]},
        "requirements": {"connector": svc.name},
        "catalog": {"domain": svc.domain, "verb": op.verb, "objects": list(op.objects)[:6],
                    "tags": list(dict.fromkeys([svc.name.replace("_", " "), *svc.title.lower().split(), *op.tags]))[:12],
                    "phrases": list(op.phrases)[:8] or [f"{op.title[0].lower()}{op.title[1:]} in {svc.title}"]},
    }


def manifest(svc: Service) -> dict:
    return {"manifest_version": 1, "description": f"{svc.title} connector {svc.version} ({svc.source.get('kind')})",
            "capabilities": [contract(svc, op) for op in svc.operations]}


__all__ = ["ACCOUNT_INPUT", "ConnectorError", "Field", "Operation", "Param", "Service", "capability_name",
           "contract", "manifest", "named", "parse", "service", "services"]
