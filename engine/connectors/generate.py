"""The connector generator: a service's own API description and a reviewed selection become its manifest.

Development tooling, not shipped. Each service has a selection file, `engine/connectors/services/<service>.toml`,
naming the operations AEL offers (by operationId, `METHOD /path`, or a Google discovery method id), with the
reviewed effect where the HTTP method alone would be wrong, and the account's fields and auth. Where a service
publishes no description (or uses GraphQL), the selection file defines its operations itself, from the
service's documentation (`[source] kind = "docs"` or `"graphql"`).

    python connectors/generate.py fetch stripe        # the spec, into .cache/connector-specs/, checked by sha256
    python connectors/generate.py ops stripe customer # the spec's operations whose path or id has "customer"
    python connectors/generate.py build stripe        # src/ael/connectors/manifests/stripe.json
    python connectors/generate.py build --all
    python connectors/generate.py check --all         # every manifest is what its selection and spec give

Run it from engine/ with the dev venv (PyYAML for YAML specs). Nothing here runs at AEL's run time.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import tomllib
import urllib.request
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parent
ROOT = ENGINE.parent
SERVICES = HERE / "services"
CACHE = ROOT / ".cache" / "connector-specs"
OUT = ENGINE / "src" / "ael" / "connectors" / "manifests"
sys.path.insert(0, str(ENGINE / "src"))

from ael.connectors.spec import RESERVED_INPUTS, parse  # noqa: E402

RENAMED = {"description": "details"}
HTTP_METHODS = ("get", "put", "post", "delete", "patch", "head")
MAX_PARAMS = 24
# reserved words that are common cursor names: a clearer name than after_value
DEFAULT_RENAME = {"after": "after_id"}
MAX_DEPTH = 6
USER_AGENT = "ael-connector-generator"
HTML_TAGS = ("a|abbr|b|blockquote|br|code|dd|del|details|div|dl|dt|em|h[1-6]|hr|i|img|kbd|li|ol|p|pre|s|small|span|"
             "strong|sub|summary|sup|table|tbody|td|th|thead|tr|u|ul")


class GenerateError(Exception):
    pass


# ---------------------------------------------------------------- the selection file and the spec


def selection(service: str) -> dict:
    path = SERVICES / f"{service}.toml"
    if not path.is_file():
        raise GenerateError(f"no selection file {path}")
    with open(path, "rb") as fh:
        data = tomllib.load(fh)
    if data.get("service") != service:
        raise GenerateError(f"{path}: service must be {service!r}")
    return data


def spec_files(sel: dict) -> list[tuple[str, str, str | None]]:
    """(cache file name, url, pinned sha256) of each spec file: one, or `[[source.specs]]` for a service that
    publishes one per product (PayPal)."""
    source = sel.get("source") or {}
    if source.get("specs"):
        return [(f"{sel['service']}-{s['name']}{_suffix(s['url'])}", s["url"], s.get("sha256")) for s in source["specs"]]
    if source.get("kind") in ("docs", "graphql"):
        return []
    url = source.get("spec") or source.get("url")
    return [(f"{sel['service']}{_suffix(url)}", url, source.get("sha256"))]


def _suffix(url: str) -> str:
    return ".yaml" if str(url).split("?")[0].endswith((".yaml", ".yml")) else ".json"


def fetch(sel: dict, force: bool = False) -> list[Path]:
    return [_fetch_one(sel, name, url, want, force) for name, url, want in spec_files(sel)]


def _fetch_one(sel: dict, name: str, url: str, want: str | None, force: bool) -> Path:
    path = CACHE / name
    if force or not path.is_file():
        CACHE.mkdir(parents=True, exist_ok=True)
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=120) as resp:
            data = resp.read()
        path.write_bytes(data)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if want and want != digest:
        raise GenerateError(f"{sel['service']}: {path.name} has sha256 {digest}, the selection pins {want}: "
                            "review the changes, then pin the new one")
    return path


def load_specs(sel: dict) -> list[dict]:
    out = []
    for path in fetch(sel):
        text = path.read_text(encoding="utf-8")
        if path.suffix == ".yaml":
            import yaml  # dev only

            out.append(yaml.safe_load(text))
        else:
            out.append(json.loads(text))
    return out


def _doc_prefix(sel: dict, entry: dict) -> str:
    """The path from the service's base to the server of the spec file an operation comes from: Pipedrive's v1 and
    v2 files share https://api.pipedrive.com, at /v1 and /api/v2."""
    if not (sel.get("source") or {}).get("specs"):
        return ""
    servers = (entry.get("doc") or {}).get("servers") or []
    url = (servers[0].get("url") if servers else "") or ""
    base = sel.get("base", "").rstrip("/")
    return url[len(base):].rstrip("/") if base and url.startswith(base) else ""


def operations_of(sel: dict, docs: list[dict]) -> dict[str, dict]:
    """Every operation of the service's spec files, each entry with its own document and $ref resolver."""
    table: dict[str, dict] = {}
    for doc in docs:
        refs = Refs(doc)
        found = discovery_ops(doc) if sel["source"].get("kind") == "discovery" else openapi_ops(doc)
        for key, entry in found.items():
            entry["doc"], entry["refs"] = doc, refs
            table.setdefault(key, entry)
    return table


# ---------------------------------------------------------------- reading descriptions


def snake(name: str) -> str:
    name = re.sub(r"[\[\]]+", "_", name)
    name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name)
    name = re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_").lower()
    if not name or not name[0].isalpha():
        name = "p_" + name
    return name


def input_name(wire: str, taken: set[str]) -> str:
    name = snake(wire)
    if name in RESERVED_INPUTS:
        name = RENAMED.get(name, f"{name}_value")
    base, n = name, 2
    while name in taken:
        name, n = f"{base}_{n}", n + 1
    taken.add(name)
    return name


def plain(text: Any, limit: int) -> str:
    """One or two sentences of plain text from a description that may hold Markdown or HTML."""
    if not isinstance(text, str):
        return ""
    text = re.sub(rf"</?({HTML_TAGS})(\s[^<>]*)?/?>", " ", text, flags=re.I)  # HTML, not <placeholders> in prose
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)  # Markdown links: their words
    text = re.sub(r"`+|\*\*|__|^#+ |^> ", "", text, flags=re.M)  # code marks, bold, headings, quotes
    text = re.sub(r"(?<![\w*])\*(?=\S)([^*]+?)\*(?![\w*])", r"\1", text)  # *emphasis*; snake_case stays
    text = " ".join(text.split())
    text = re.sub(r"\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*", "", text)  # GitHub's admonitions
    text = re.sub(r" ([.,;:)])(?=\s|$)", r"\1", text)
    if len(text) <= limit:
        return text
    cut = text[:limit]
    stop = max(cut.rfind(". "), cut.rfind("; "))
    return (cut[: stop + 1] if stop > limit // 3 else cut.rsplit(" ", 1)[0] + " …").strip()


class Refs:
    """Local $ref resolution for OpenAPI 3, Swagger 2 and discovery documents."""

    def __init__(self, doc: dict):
        self.doc = doc

    def get(self, node: Any, depth: int = 0) -> Any:
        while isinstance(node, dict) and "$ref" in node and depth < 20:
            ref = node["$ref"]
            if not isinstance(ref, str):
                break
            if ref.startswith("#/"):
                target: Any = self.doc
                for part in ref[2:].split("/"):
                    part = part.replace("~1", "/").replace("~0", "~")
                    target = target.get(part) if isinstance(target, dict) else None
                node = target
            else:  # discovery: a schema name
                node = (self.doc.get("schemas") or {}).get(ref)
            depth += 1
        return node if node is not None else {}


def ael_type(schema: Any, refs: Refs, depth: int = 0) -> str:
    schema = refs.get(schema)
    if not isinstance(schema, dict) or depth > MAX_DEPTH:
        return "Any"
    for key in ("oneOf", "anyOf"):
        if key in schema:
            options = [refs.get(s) for s in schema[key]]
            kinds = {ael_type(s, refs, depth + 1) for s in options if (refs.get(s) or {}).get("type") != "null"}
            return kinds.pop() if len(kinds) == 1 else "Any"
    if "allOf" in schema and len(schema["allOf"]) == 1:
        return ael_type(schema["allOf"][0], refs, depth + 1)
    kind = schema.get("type")
    if isinstance(kind, list):
        kinds = [k for k in kind if k != "null"]
        kind = kinds[0] if len(kinds) == 1 else None
    if kind == "string":
        return "String"
    if kind == "integer":
        return "Int"
    if kind == "number":
        return "Float"
    if kind == "boolean":
        return "Bool"
    if kind == "array":
        return f"List<{ael_type(schema.get('items'), refs, depth + 1)}>"
    if kind == "object" or "properties" in schema:
        extra = schema.get("additionalProperties")
        if not schema.get("properties") and isinstance(extra, dict):
            inner = ael_type(extra, refs, depth + 1)
            return f"Map<String, {inner}>"
        return "Map<String, Any>"
    return "Any"


def described(schema: Any, refs: Refs, text: Any, limit: int = 220) -> str:
    schema = refs.get(schema) if schema is not None else {}
    out = plain(text if text else (schema or {}).get("description"), limit)
    enum = (schema or {}).get("enum") or ((schema or {}).get("items") or {}).get("enum") if isinstance(schema, dict) else None
    if isinstance(enum, list) and enum and all(isinstance(e, (str, int)) for e in enum):
        shown = ", ".join(str(e) for e in enum[:10]) + (", …" if len(enum) > 10 else "")
        out = f"{out} One of: {shown}." if out else f"One of: {shown}."
    return out[: limit + 120]


# ---------------------------------------------------------------- operations from a spec


def openapi_ops(doc: dict) -> dict[str, dict]:
    """Every operation of an OpenAPI 3 or Swagger 2 document, by operationId and by "METHOD /path"."""
    out: dict[str, dict] = {}
    for path, item in (doc.get("paths") or {}).items():
        if not isinstance(item, dict):
            continue
        shared = item.get("parameters") or []
        for method in HTTP_METHODS:
            op = item.get(method)
            if not isinstance(op, dict):
                continue
            entry = {"method": method.upper(), "path": path, "op": op, "shared": shared}
            out[f"{method.upper()} {path}"] = entry
            if op.get("operationId"):
                out[str(op["operationId"])] = entry
    return out


def discovery_ops(doc: dict) -> dict[str, dict]:
    out: dict[str, dict] = {}

    def walk(resources: dict) -> None:
        for res in (resources or {}).values():
            for method in (res.get("methods") or {}).values():
                out[method["id"]] = {"method": method["httpMethod"], "path": "/" + method["path"].lstrip("/"),
                                     "op": method, "discovery": True}
            walk(res.get("resources") or {})

    walk(doc.get("resources") or {})
    return out


def _params_openapi(entry: dict, refs: Refs, swagger: bool) -> tuple[list[dict], str | None, dict]:
    """(params, body kind, body schema) of an OpenAPI or Swagger operation, wire names as given."""
    params: list[dict] = []
    seen: set[tuple[str, str]] = set()
    body_kind, body_schema = None, {}
    body_required = False
    for raw in list(entry["op"].get("parameters") or []) + list(entry.get("shared") or []):
        p = refs.get(raw)
        where = p.get("in")
        if (where, p.get("name")) in seen:
            continue
        seen.add((where, p.get("name")))
        if where == "body":  # Swagger 2
            body_kind, body_schema = "json", refs.get(p.get("schema"))
            body_required = bool(p.get("required"))
            continue
        if where == "formData":
            body_kind = "form"
            params.append({"wire": p["name"], "in": "body", "schema": p, "required": bool(p.get("required")),
                           "description": p.get("description")})
            continue
        if where not in ("path", "query", "header"):
            continue
        if where == "header" and p.get("name", "").lower() in ("authorization", "content-type", "accept",
                                                                "user-agent"):
            continue
        schema = p.get("schema") if not swagger else p
        params.append({"wire": p["name"], "in": where, "schema": schema,
                       "required": bool(p.get("required")) or where == "path", "description": p.get("description")})
    body = refs.get(entry["op"].get("requestBody"))
    if isinstance(body, dict) and body.get("content"):
        content = body["content"]
        for mime, kind in (("application/json", "json"), ("application/x-www-form-urlencoded", "form"),
                           ("application/vnd.api+json", "json"), ("multipart/form-data", "form")):
            match = next((v for k, v in content.items() if k.split(";")[0].strip() == mime), None)
            if match is not None:
                body_kind, body_schema = kind, refs.get(match.get("schema"))
                break
        else:
            first = next(iter(content.values()))
            if isinstance(first, dict) and "json" in next(iter(content)):
                body_kind, body_schema = "json", refs.get(first.get("schema"))
    if body_kind and isinstance(body_schema, dict):
        schema = body_schema
        if "allOf" in schema:
            merged: dict = {"properties": {}, "required": []}
            for part in schema["allOf"]:
                part = refs.get(part)
                merged["properties"].update(part.get("properties") or {})
                merged["required"] += part.get("required") or []
            schema = merged
        variants = [refs.get(v) for v in schema.get("oneOf") or schema.get("anyOf") or []]
        variants = [v for v in variants if isinstance(v, dict) and (v.get("properties") or v.get("allOf"))]
        if variants:  # alternatives (a DNS record of each type): every field any of them has, required if all need it
            merged = {"properties": dict(schema.get("properties") or {}), "required": list(schema.get("required") or [])}
            needed = None
            for v in variants:
                parts = [refs.get(x) for x in v.get("allOf") or [v]]
                props = {k: x for part in parts for k, x in (part.get("properties") or {}).items()}
                req = {r for part in parts for r in part.get("required") or []}
                for k, x in props.items():
                    merged["properties"].setdefault(k, x)
                needed = req if needed is None else needed & req
            merged["required"] = sorted(set(merged["required"]) | (needed or set()))
            schema = merged
        props = schema.get("properties") or {}
        required = set(schema.get("required") or [])
        for name, prop in props.items():
            prop_r = refs.get(prop)
            if isinstance(prop_r, dict) and prop_r.get("readOnly"):
                continue
            params.append({"wire": name, "in": "body", "schema": prop, "required": name in required,
                           "description": (prop_r or {}).get("description") if isinstance(prop_r, dict) else None})
        if not props and schema:
            whole = "a list" if schema.get("type") == "array" else "an object"
            params.append({"wire": "", "in": "body", "schema": schema, "required": bool(body.get("required"))
                           if isinstance(body, dict) else body_required,
                           "description": plain(schema.get("description"), 160) or f"the request's body, as {whole}"})
    return params, body_kind, body_schema


def _params_discovery(entry: dict, refs: Refs) -> tuple[list[dict], str | None, dict]:
    method = entry["op"]
    params = []
    for name, p in (method.get("parameters") or {}).items():
        if p.get("location") not in ("path", "query"):
            continue
        params.append({"wire": name, "in": p["location"], "schema": p, "required": bool(p.get("required")),
                       "description": p.get("description")})
    body_kind, body_schema = None, {}
    if method.get("request"):
        body_kind, body_schema = "json", refs.get(method["request"])
        for name, prop in (body_schema.get("properties") or {}).items():
            prop_r = refs.get(prop)
            if isinstance(prop_r, dict) and prop_r.get("readOnly"):
                continue
            params.append({"wire": name, "in": "body", "schema": prop, "required": False,
                           "description": (prop_r or {}).get("description") if isinstance(prop_r, dict) else None})
    return params, body_kind, body_schema


def effect_of(method: str) -> str:
    return {"GET": "read", "HEAD": "read", "DELETE": "irreversible"}.get(method, "write")


def verb_of(method: str, name: str) -> str:
    if method in ("GET", "HEAD"):
        return "search" if re.search(r"search|query|find", name) else "read"
    if method == "DELETE":
        return "delete"
    if re.search(r"(^|_)(send|post_message|invite|notify|email)", name):
        return "send"
    if re.search(r"(^|_)(search|query|find|report|run_report)", name):
        return "search"
    if re.search(r"(^|_)(deploy|publish|trigger|run|start|execute|cancel|retry|redeploy|rollback|build)", name):
        return "run"
    if re.match(r"(update|set|change|edit|rename|move|add_tags|tag|mark|assign|transition|archive)_", name + "_"):
        return "update"
    if re.match(r"(delete|remove)_", name):
        return "delete"
    if method == "POST":
        return "create"
    return "update"


def _ae_param(raw: dict, taken: set[str], refs: Refs, override: dict, sel_types: dict, rename: dict,
              defaults: dict | None = None) -> dict:
    defaults = defaults or {}
    wire = raw["wire"]
    name = rename.get(wire) or input_name(wire or "body", taken)
    if rename.get(wire):
        taken.add(name)
    kind = sel_types.get(wire) or ael_type(raw.get("schema"), refs)
    if not raw.get("required") and not kind.endswith("?"):
        kind += "?"
    if raw.get("required") and kind.endswith("?"):
        kind = kind[:-1]
    out = {"name": name, "in": raw["in"], "type": kind}
    if wire != name:
        out["wire"] = wire
    desc = override.get(wire) or described(raw.get("schema"), refs, raw.get("description"), 200)
    if desc:
        out["description"] = desc
    if wire in defaults:  # sent when the call leaves it out (the selection's `default`)
        out["default"] = defaults[wire]
    return out


def from_spec(name: str, choice: dict, ops: dict[str, dict], sel: dict) -> dict:
    key = choice.get("op")
    entry = ops.get(key)
    if entry is None:
        raise GenerateError(f"{sel['service']}.{name}: the spec has no operation {key!r}")
    op, doc, refs = entry["op"], entry["doc"], entry["refs"]
    swagger = str(doc.get("swagger", "")).startswith("2")
    if entry.get("discovery"):
        params, body_kind, _ = _params_discovery(entry, refs)
        base_path = ""
    else:
        params, body_kind, _ = _params_openapi(entry, refs, swagger)
        base_path = choice.get("path_prefix", sel.get("path_prefix", _doc_prefix(sel, entry)))
    if entry["method"] in ("GET", "HEAD"):  # some specs give a GET an (empty) body: it is never sent
        params, body_kind = [p for p in params if p["in"] != "body"], None
    wanted = choice.get("params")
    drop = set(choice.get("drop") or []) | set(sel.get("defaults", {}).get("drop") or [])
    must = set(choice.get("required") or [])  # fields the spec leaves optional that the call cannot do without
    keep = []
    for p in params:
        if p["wire"] in drop:
            continue
        if p["wire"] in must:
            p = {**p, "required": True}
        if p["required"] or wanted is None or p["wire"] in (wanted or []) or (p["in"] == "body" and p["wire"] == ""):
            keep.append(p)
    unknown = [w for w in (wanted or []) + sorted(must) if w not in {p["wire"] for p in params}]
    if unknown:
        raise SystemExit(f"{sel['service']}.{name}: the spec's operation has no {', '.join(unknown)}; it has "
                         f"{', '.join(p['wire'] for p in params) or 'no parameters'}")
    if wanted is None and len(keep) > MAX_PARAMS:
        keep = [p for p in keep if p["required"]] + [p for p in keep if not p["required"]][: MAX_PARAMS]
    order = {w: i for i, w in enumerate(wanted or [])}
    keep.sort(key=lambda p: (not p["required"], order.get(p["wire"], 999)))
    taken: set[str] = set()
    path_wires = set(re.findall(r"\{([^}]+)\}", entry["path"]))
    out_params = []
    path = base_path + entry["path"]
    for wire in sel.get("fields_in_path") or []:  # given by the account, not by the model
        if "{" + wire + "}" in path:
            path = path.replace("{" + wire + "}", "{field:" + wire + "}")
            keep = [p for p in keep if not (p["in"] == "path" and p["wire"] == wire)]
    for p in [p for p in keep if p["in"] == "path"] + [p for p in keep if p["in"] != "path"]:
        ap = _ae_param(p, taken, refs, {**(sel.get("defaults", {}).get("describe") or {}), **(choice.get("describe") or {})},
                       choice.get("types") or {},
                       {**DEFAULT_RENAME, **(sel.get("defaults", {}).get("rename") or {}), **(choice.get("rename") or {})},
                       choice.get("default") or {})
        if p["in"] == "path" and p["wire"] in path_wires:
            # path placeholders must be plain names: {owner}, not {repo-name}
            plain_name = ap.get("wire", ap["name"])
            if not re.fullmatch(r"[a-z][a-z0-9_]*", plain_name):
                fixed = snake(plain_name)
                path = path.replace("{" + plain_name + "}", "{" + fixed + "}")
                ap["wire"] = fixed
                if ap["wire"] == ap["name"]:
                    del ap["wire"]
        out_params.append(ap)
    for ap in out_params:
        if ap["name"] in (choice.get("slashes") or []):
            ap["slashes"] = True
    for extra in choice.get("extra_params") or []:
        out_params.append(dict(extra))
    method = entry["method"]
    title = choice.get("title") or plain(op.get("summary") or op.get("description") or name.replace("_", " "), 70)
    description = choice.get("description") or plain(op.get("description") or op.get("summary"), 400) or title
    out: dict[str, Any] = {
        "name": name, "title": title.rstrip("."), "description": description,
        "method": method, "path": path,
        "effect": choice.get("effect") or effect_of(method),
        "verb": choice.get("verb") or verb_of(method, name),
    }
    for k in ("objects", "tags", "phrases", "result", "headers", "query", "outbound_mail", "constants"):
        if k in choice:
            out[k] = choice[k]
    if out_params:
        out["params"] = out_params
    if any(p["in"] == "body" for p in out_params):
        out["body"] = choice.get("body") or body_kind or sel.get("defaults", {}).get("body", "json")
    elif method in ("POST", "PUT", "PATCH") and body_kind:
        out["body"] = body_kind
    return out


def curated(name: str, choice: dict, sel: dict) -> dict:
    """An operation defined in the selection file itself (a service without a description, or GraphQL)."""
    out = {"name": name, **{k: v for k, v in choice.items() if k not in ("op", "required")}}
    out.setdefault("description", out.get("title", name.replace("_", " ")))
    if "graphql" in out:  # a query or a mutation, both POSTed: a query is a read
        out.setdefault("method", "POST")
        out.setdefault("path", sel.get("graphql_path", "/graphql"))
        out.setdefault("effect", "write" if out["graphql"].lstrip().startswith("mutation") else "read")
        if out["effect"] == "read":
            out.setdefault("verb", "search" if name.startswith(("search", "find")) else "read")
    out.setdefault("effect", effect_of(out.get("method", "GET")))
    out.setdefault("verb", verb_of(out.get("method", "GET"), name))
    if any(p.get("in") == "body" for p in out.get("params") or []) and "graphql" not in out:
        out.setdefault("body", sel.get("defaults", {}).get("body", "json"))
    return out


SELECTION_KEYS = {"service", "title", "domain", "version", "summary", "docs", "base", "hosts", "check", "headers",
                  "query", "idempotency", "ok_field", "aliases", "fields_in_path", "path_prefix", "graphql_path", "source", "auth",
                  "fields", "defaults", "ops"}
OP_KEYS = {"op", "params", "drop", "rename", "types", "describe", "slashes", "title", "description", "effect", "verb",
           "objects", "tags", "phrases", "result", "headers", "query", "outbound_mail", "extra_params", "required",
           "path_prefix", "method", "path", "body", "graphql", "constants", "default", "links"}
CURATED_ONLY = {"method", "path", "graphql"}


def _check_keys(service: str, sel: dict) -> None:
    """A misspelt key would be ignored without a word: refuse it."""
    unknown = set(sel) - SELECTION_KEYS
    if unknown:
        raise GenerateError(f"{service}.toml: unknown keys {', '.join(sorted(unknown))}")
    for name, choice in (sel.get("ops") or {}).items():
        unknown = set(choice) - OP_KEYS
        if unknown:
            raise GenerateError(f"{service}.{name}: unknown keys {', '.join(sorted(unknown))}")
        if "op" in choice and CURATED_ONLY & set(choice):
            raise GenerateError(f"{service}.{name}: an operation from the spec takes no "
                                f"{', '.join(sorted(CURATED_ONLY & set(choice)))}")


def build(service: str) -> dict:
    sel = selection(service)
    _check_keys(service, sel)
    docs = load_specs(sel)
    ops = operations_of(sel, docs)
    operations = []
    for name, choice in (sel.get("ops") or {}).items():
        if "op" in choice:
            if not docs:
                raise GenerateError(f"{service}.{name}: names a spec operation, but the selection has no spec")
            operations.append(from_spec(name, choice, ops, sel))
        else:
            operations.append(curated(name, choice, sel))
    note = sel.get("defaults", {}).get("note")
    if note:  # what every operation's caller must know, such as Stripe's amounts in cents (M21)
        for op in operations:
            op["description"] = f"{op['description'].rstrip()} {note.strip()}"
    source = dict(sel["source"])
    source.pop("spec", None)
    if "specs" in source:
        source["specs"] = [{k: v for k, v in sp.items() if k in ("name", "url", "sha256")} for sp in source["specs"]]
    manifest = {
        "connector_version": 1, "service": service, "title": sel["title"], "domain": sel["domain"],
        "version": sel.get("version", "1.0.0"), "summary": sel["summary"], "docs": sel["docs"], "source": source,
        "base": sel["base"], "hosts": sel["hosts"], "fields": sel.get("fields") or [], "auth": sel["auth"],
    }
    if sel.get("headers"):
        manifest["headers"] = sel["headers"]
    if sel.get("query"):
        manifest["query"] = sel["query"]
    for key in ("idempotency", "ok_field", "aliases"):
        if sel.get(key):
            manifest[key] = sel[key]
    if sel.get("check"):
        manifest["check"] = sel["check"]
    manifest["operations"] = operations
    parse(manifest, f"{service}.toml")  # the runtime's own rules: a manifest it would refuse is not written
    return manifest


def write(service: str) -> Path:
    manifest = build(service)
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / f"{service}.json"
    path.write_text(json.dumps(manifest, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return path


def all_services() -> list[str]:
    return sorted(p.stem for p in SERVICES.glob("*.toml"))


# ---------------------------------------------------------------- the command line


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="generate.py", description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    for cmd in ("fetch", "build", "check"):
        p = sub.add_parser(cmd)
        p.add_argument("services", nargs="*")
        p.add_argument("--all", action="store_true")
        if cmd == "fetch":
            p.add_argument("--force", action="store_true")
    p = sub.add_parser("ops")
    p.add_argument("service")
    p.add_argument("grep", nargs="?")
    args = ap.parse_args(argv)
    try:
        if args.cmd == "ops":
            sel = selection(args.service)
            docs = load_specs(sel)
            if not docs:
                print("this service has no spec: its operations are in the selection file")
                return 0
            table = operations_of(sel, docs)
            seen = set()
            for key, entry in table.items():
                if id(entry) in seen:
                    continue
                seen.add(id(entry))
                ident = entry["op"].get("operationId") or entry["op"].get("id") or ""
                line = f"{entry['method']:6} {entry['path']}  {ident}  — {plain(entry['op'].get('summary'), 80)}"
                if not args.grep or re.search(args.grep, line, re.I):
                    print(line)
            return 0
        names = all_services() if args.all else args.services
        if not names:
            ap.error("name services, or --all")
        failed = 0
        for name in names:
            if args.cmd == "fetch":
                for path in fetch(selection(name), args.force):
                    print(f"{name}: {path.name} sha256 {hashlib.sha256(path.read_bytes()).hexdigest()}")
            elif args.cmd == "build":
                path = write(name)
                print(f"{name}: {len(json.loads(path.read_text())['operations'])} operations -> {path.relative_to(ENGINE)}")
            else:
                want = json.dumps(build(name), indent=1, ensure_ascii=False) + "\n"
                have = (OUT / f"{name}.json").read_text(encoding="utf-8") if (OUT / f"{name}.json").is_file() else ""
                if want != have:
                    failed += 1
                    print(f"{name}: the manifest differs from what its selection gives: run build")
        return 1 if failed else 0
    except GenerateError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
