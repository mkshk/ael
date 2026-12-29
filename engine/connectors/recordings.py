"""Make the recorded calls that the connector tests play back (engine/tests/connectors/recordings/<service>.json).

    python connectors/recordings.py make stripe github      # or --all: a call for each read operation
    python connectors/recordings.py missing                 # the read operations no recording holds

Each read operation is run through AEL's own call path (ael.connectors.call.call) with a transport that answers
with a sample and keeps the exchange, so the recorded request is the one AEL sends. The sample answer is the spec's
own example ("spec-example") or one built from its response schema ("spec-schema"); an operation written by hand
in the selection takes its answer from connectors/answers/<service>.json, written from the service's API reference
("docs"). Calls recorded live from a test account ("sandbox", connectors/record.py) are kept as they are.

A dev tool: it reads the cached specs (generate.py fetch) and is not shipped.
"""
from __future__ import annotations

import argparse
import datetime
import json
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "src"))

from generate import Refs, all_services, load_specs, operations_of, selection  # noqa: E402

from ael.connectors import call as connector_call  # noqa: E402
from ael.connectors import replay, spec  # noqa: E402
from ael.connectors.accounts import Account  # noqa: E402
from ael.policy import Policy  # noqa: E402

RECORDINGS = HERE.parent / "tests" / "connectors" / "recordings"
ANSWERS = HERE / "answers"
MAX_ITEMS = 1  # a list in a sample answer keeps this many items
MAX_TEXT = 300
MAX_DEPTH = 5

# The accounts the recordings are made with: made-up values for the non-secret fields. Secret fields get
# placeholders while recording and replaying (ael.connectors.replay.Playing): no recording holds one.
ACCOUNTS: dict[str, dict[str, str]] = {
    "cloudflare": {"account_id": "0123456789abcdef0123456789abcdef"},
    "confluence": {"site": "example-team", "email": "ada@example.com"},
    "gitlab": {},
    "jira": {"site": "example-team", "email": "ada@example.com"},
    "paypal": {"host": "api-m.sandbox.paypal.com", "client_id": "A" * 48},
    "plausible": {},
    "quickbooks": {"host": "sandbox-quickbooks.api.intuit.com", "realm_id": "9130350000000000"},
    "shopify": {"shop": "example-shop", "client_id": "0123456789abcdef0123456789abcdef"},
    "vercel": {},
    "woocommerce": {"site": "shop.example.com", "consumer_key": "ck_" + "0" * 40},
    "xero": {"tenant_id": "00000000-0000-4000-8000-000000000001"},
}
def account_of(svc: spec.Service) -> Account:
    settings = {k: v for k, v in ACCOUNTS.get(svc.name, {}).items() if v}
    return Account("test", svc.name, tuple(sorted(settings.items())))


def token_urls(svc: spec.Service, account: Account) -> tuple[str, ...]:
    if svc.auth.get("kind") != "client_credentials":
        return ()
    return (connector_call.fill(svc.auth["token_url"], account),)


# ---------------------------------------------------------------- sample inputs

NAMED = {"owner": "octo-org", "repo": "hello-world", "email": "ada@example.com", "query": "launch", "q": "launch",
         "search": "launch", "term": "launch", "jql": "project = DEMO", "cql": "type = page", "domain": "example.com",
         "site_id": "example.com", "path": "docs/README.md", "zone_id": "023e105f4ecef8ad9ca31a8372d0c353",
         "account_id": "0123456789abcdef0123456789abcdef", "project_name": "demo", "branch": "main", "ref": "main",
         "date_range": "7d", "period": "month", "channel": "C0123456789", "ts": "1700000000.000100",
         "user": "U0123456789", "file": "F0123456789", "guild_id": "111111111111111111",
         "channel_id": "222222222222222222", "message_id": "333333333333333333", "team_id": "team_example0001",
         "file_key": "aBcDeFgHiJkLmNoPqRsTuV", "project_id": "demo-project-123456", "branch_id": "br-demo-123456",
         "property": "properties/123456789"}


def sample_value(name: str, type_: str) -> Any:
    base = type_.rstrip("?")
    if name in NAMED and base in ("String", "Any"):
        return NAMED[name]
    if base == "Int":
        return 10 if name in ("per_page", "limit", "page_size", "count", "first", "max_results", "top") else 1
    if base == "Number":
        return 1.5
    if base == "Bool":
        return True
    if base.startswith("List<"):
        inner = base[5:-1]
        return [sample_value(name.rstrip("s"), inner)] if inner in ("String", "Int") else []
    if base.startswith("Map<"):
        return {}
    if any(w in name for w in ("date", "since", "until")) or name in ("after", "before", "from", "to"):
        return "2026-01-01"
    if name == "id" or name.endswith("_id") or name.endswith("id"):
        return "id-123"
    return "example"


def sample_args(op: spec.Operation, given: dict | None) -> dict:
    args = {p.name: sample_value(p.name, p.type) for p in op.params if not p.type.endswith("?")}
    args.update(given or {})
    return args


# ---------------------------------------------------------------- sample answers from a spec


def trim(value: Any, depth: int = 0) -> Any:
    if isinstance(value, (datetime.date, datetime.time)):  # a YAML spec's dates
        return value.isoformat()
    if isinstance(value, dict):
        return {k: trim(v, depth + 1) for k, v in list(value.items())[:25]} if depth < MAX_DEPTH else {}
    if isinstance(value, list):
        return [trim(v, depth + 1) for v in value[:MAX_ITEMS]] if depth < MAX_DEPTH else []
    if isinstance(value, str) and len(value) > MAX_TEXT:
        return value[:MAX_TEXT]
    return value


def from_schema(schema: Any, refs: Refs, depth: int = 0, seen: tuple = ()) -> Any:
    """A small value that fits the schema: its examples where it has them, else a plain value of each type; an
    object keeps its required properties, or its first eight when none is required."""
    ref = schema.get("$ref") if isinstance(schema, dict) else None
    if ref in seen or depth > MAX_DEPTH:
        return None
    schema = refs.get(schema)
    if not isinstance(schema, dict):
        return None
    seen = (*seen, ref) if ref else seen
    for key in ("example", "default"):
        if key in schema and schema[key] is not None:
            return trim(schema[key])
    if isinstance(schema.get("examples"), list) and schema["examples"]:
        return trim(schema["examples"][0])
    if isinstance(schema.get("enum"), list) and schema["enum"]:
        return schema["enum"][0]
    for key in ("allOf",):
        if isinstance(schema.get(key), list):
            out: dict = {}
            for part in schema[key]:
                got = from_schema(part, refs, depth + 1, seen)
                if isinstance(got, dict):
                    out.update(got)
            return out
    for key in ("oneOf", "anyOf"):
        if isinstance(schema.get(key), list) and schema[key]:
            options = [o for o in schema[key] if not (isinstance(o, dict) and o.get("type") == "null")]
            return from_schema((options or schema[key])[0], refs, depth + 1, seen)
    kind = schema.get("type")
    if isinstance(kind, list):
        kind = next((k for k in kind if k != "null"), None)
    props = schema.get("properties")
    if kind == "object" or isinstance(props, dict):
        props = props if isinstance(props, dict) else {}
        required = [k for k in schema.get("required") or [] if k in props]
        keys = required or list(props)[:8]
        out = {}
        for k in keys:
            v = from_schema(props[k], refs, depth + 1, seen)
            if v is not None:
                out[k] = v
        return out
    if kind == "array":
        item = from_schema(schema.get("items") or {}, refs, depth + 1, seen)
        return [item] if item is not None else []
    if kind == "integer":
        return 1
    if kind == "number":
        return 1.5
    if kind == "boolean":
        return True
    if kind == "string":
        fmt = schema.get("format")
        return {"date-time": "2026-01-01T00:00:00Z", "date": "2026-01-01", "email": "ada@example.com",
                "uri": "https://example.com", "url": "https://example.com", "uuid": "00000000-0000-4000-8000-000000000001",
                "int64": "1", "byte": "ZXhhbXBsZQ=="}.get(fmt, "example")
    return None


def spec_answer(entry: dict) -> tuple[Any, str, int, str]:
    """(answer, source, status, content type) of an operation's first success response."""
    op, refs = entry["op"], entry["refs"]
    if entry.get("discovery"):
        schema = op.get("response") or {}
        return from_schema(schema, refs), "spec-schema", 200, "application/json"
    responses = op.get("responses") or {}
    code = next((c for c in ("200", "201", "202", "2XX", "default") if c in responses), None)
    if code is None:
        code = next((c for c in responses if str(c).startswith("2")), None)
    if code is None or str(code) in ("204",):
        return None, "spec-schema", 204, "application/json"
    resp = refs.get(responses[code])
    status = 200 if code in ("2XX", "default") else int(code)
    content = resp.get("content") if isinstance(resp, dict) else None
    if isinstance(content, dict) and content:  # OpenAPI 3
        kind = next((k for k in content if "json" in k), next(iter(content)))
        media = content[kind] or {}
        if "example" in media:
            return trim(media["example"]), "spec-example", status, kind
        examples = media.get("examples")
        if isinstance(examples, dict) and examples:
            first = refs.get(next(iter(examples.values())))
            if isinstance(first, dict) and "value" in first:
                return trim(first["value"]), "spec-example", status, kind
        return from_schema(media.get("schema") or {}, refs), "spec-schema", status, kind
    if isinstance(resp, dict):  # Swagger 2
        examples = resp.get("examples") or {}
        if isinstance(examples, dict) and examples.get("application/json") is not None:
            return trim(examples["application/json"]), "spec-example", status, "application/json"
        if resp.get("schema"):
            return from_schema(resp["schema"], refs), "spec-schema", status, "application/json"
    return None, "spec-schema", status, "application/json"


# ---------------------------------------------------------------- making the recordings


def _answers(service: str) -> dict:
    path = ANSWERS / f"{service}.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def record_one(svc: spec.Service, op: spec.Operation, account: Account, args: dict, answer: Any, status: int,
               content_type: str) -> dict:
    payload = answer if "json" in content_type or not isinstance(answer, str) else answer
    data = (json.dumps(payload).encode() if "json" in content_type and not isinstance(payload, str)
            else str(payload if payload is not None else "").encode())

    def answering(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        if method == "POST" and url in token_urls(svc, account):
            return 200, {"content-type": "application/json"}, json.dumps(
                {"access_token": replay.TEST_TOKEN, "expires_in": 3600}).encode(), False
        return status, {"content-type": content_type}, data, False

    recorder = replay.Recorder(answering, token_urls(svc, account))
    policy = Policy.permissive([svc.scope])
    with replay.Playing(svc, account):
        connector_call.call(svc, op, account, args, policy, transport=recorder)
    got = recorder.calls[-1]
    got["response"]["body"] = answer
    got["response"]["content_type"] = content_type
    return got


def make(service: str) -> tuple[Path, int, list[str]]:
    svc = spec.services()[service]
    sel = selection(service)
    account = account_of(svc)
    path = RECORDINGS / f"{service}.json"
    old = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    live = {c["op"]: c for c in old.get("calls", []) if c.get("source") == "sandbox"}
    docs = load_specs(sel) if any("op" in v for v in sel.get("ops", {}).values()) else []
    table = operations_of(sel, docs) if docs else {}
    answers = _answers(service)
    calls, missing = [], []
    for op in svc.operations:
        if op.effect != "read":
            continue
        if op.name in live:
            calls.append(live[op.name])
            continue
        choice = sel["ops"].get(op.name, {})
        given = answers.get(op.name)
        if given is not None:
            answer, source = given.get("answer"), "docs"
            status, kind = int(given.get("status", 200)), given.get("content_type", "application/json")
            args = sample_args(op, given.get("args"))
        elif "op" in choice:
            entry = table[choice["op"]]
            answer, source, status, kind = spec_answer(entry)
            args = sample_args(op, None)
        else:
            missing.append(op.name)
            continue
        try:
            exchange = record_one(svc, op, account, args, answer, status, kind)
        except Exception as exc:  # noqa: BLE001 - say which operation, and go on
            raise SystemExit(f"{service}.{op.name}: {type(exc).__name__}: {exc}") from None
        calls.append({"op": op.name, "args": args, "source": source, **exchange})
    out = {"service": service, "account": {"settings": dict(account.settings)}, "calls": calls}
    RECORDINGS.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return path, len(calls), missing


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="recordings.py", description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("make")
    p.add_argument("services", nargs="*")
    p.add_argument("--all", action="store_true")
    sub.add_parser("missing")
    args = ap.parse_args(argv)
    if args.cmd == "missing":
        for name, svc in spec.services().items():
            path = RECORDINGS / f"{name}.json"
            have = {c["op"] for c in json.loads(path.read_text())["calls"]} if path.exists() else set()
            lost = [op.name for op in svc.operations if op.effect == "read" and op.name not in have]
            if lost:
                print(f"{name}: {' '.join(lost)}")
        return 0
    names = all_services() if args.all else args.services
    if not names:
        ap.error("name services, or --all")
    status = 0
    for name in names:
        path, n, missing = make(name)
        print(f"{name}: {n} calls -> {path.relative_to(HERE.parent)}"
              + (f"; no answer for {' '.join(missing)} (connectors/answers/{name}.json)" if missing else ""))
        status |= bool(missing)
    return status


if __name__ == "__main__":
    raise SystemExit(main())
