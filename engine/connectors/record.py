"""Record a connector's read operations from a test account, scrubbed, into its recording.

    python connectors/record.py --env ~/ael-sandboxes.env stripe github
    python connectors/record.py --env ~/ael-sandboxes.env --all
    python connectors/record.py --env ... github --args github-ids.json     # {"get_issue": {"number": 3}, ...}

The env file holds one NAME=value per line (SANDBOX_VARS says which name fills which field). It is read here and
nowhere else: no value is printed, logged or written. Each read operation is called for real with the inputs its
recording already has (or those --args gives); a call the service refuses is reported and its recorded call kept.
A call that succeeds is scrubbed (ael.connectors.replay.Scrubber: emails, names, phone numbers, addresses, ids),
its account values mapped to the test account's, replayed against that account as the tests will, and only then
kept as "sandbox". Only read operations are called. Read the recording before committing it.

A dev tool, not shipped.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "src"))

from recordings import ACCOUNTS, RECORDINGS, account_of, token_urls  # noqa: E402

from ael.connectors import call as connector_call  # noqa: E402
from ael.connectors import replay, spec  # noqa: E402
from ael.connectors.accounts import Account, env_name  # noqa: E402
from ael.policy import Policy  # noqa: E402

# Which sandbox variable fills which account field (the list given to the owner, decision 0026)
SANDBOX_VARS: dict[str, dict[str, str]] = {
    "shopify": {"shop": "SHOPIFY_SHOP", "client_id": "SHOPIFY_CLIENT_ID", "client_secret": "SHOPIFY_CLIENT_SECRET"},
    "stripe": {"key": "STRIPE_KEY"},
    "vercel": {"token": "VERCEL_TOKEN"},
    "netlify": {"token": "NETLIFY_TOKEN"},
    "paypal": {"client_id": "PAYPAL_CLIENT_ID", "client_secret": "PAYPAL_SECRET"},
    "github": {"token": "GITHUB_TOKEN"},
    "gitlab": {"token": "GITLAB_TOKEN"},
    "cloudflare": {"token": "CLOUDFLARE_TOKEN", "account_id": "CLOUDFLARE_ACCOUNT_ID"},
    "notion": {"token": "NOTION_TOKEN"},
    "linear": {"api_key": "LINEAR_KEY"},
    "jira": {"site": "ATLASSIAN_SITE", "email": "ATLASSIAN_EMAIL", "token": "ATLASSIAN_TOKEN"},
    "confluence": {"site": "ATLASSIAN_SITE", "email": "ATLASSIAN_EMAIL", "token": "ATLASSIAN_TOKEN"},
    "slack": {"token": "SLACK_TOKEN"},
    "discord": {"token": "DISCORD_TOKEN"},
    "hubspot": {"token": "HUBSPOT_TOKEN"},
    "pipedrive": {"api_token": "PIPEDRIVE_TOKEN"},
    "mailchimp": {"api_key": "MAILCHIMP_KEY"},
    "resend": {"api_key": "RESEND_KEY"},
    "supabase": {"token": "SUPABASE_TOKEN"},
    "neon": {"api_key": "NEON_KEY"},
    "figma": {"token": "FIGMA_TOKEN"},
}
SANDBOX_ONLY = {"paypal": {"host": "api-m.sandbox.paypal.com"}}  # never a live account


def read_env(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, value = line.split("=", 1)
        value = value.strip().strip('"').strip("'")
        if value:
            out[name.strip()] = value
    return out


def live_account(svc: spec.Service, env: dict[str, str]) -> tuple[Account, dict[str, str]] | None:
    """The account the sandbox variables make, and its secret fields' values; None when a variable is missing."""
    wanted = SANDBOX_VARS.get(svc.name)
    if not wanted or any(var not in env for var in wanted.values()):
        return None
    settings, secrets = dict(SANDBOX_ONLY.get(svc.name, {})), {}
    for field_name, var in wanted.items():
        f = svc.field(field_name)
        (secrets if f is not None and f.secret else settings)[field_name] = env[var]
    for f in svc.fields:
        if f.name not in settings and not f.secret and f.default is not None and f.derive is None:
            settings[f.name] = f.default
    return Account("sandbox", svc.name, tuple(sorted(settings.items()))), secrets


def known_values(svc: spec.Service, live: Account, test: Account) -> dict[str, str]:
    """Each live account value (and the hosts it makes) mapped to the test account's, for the scrubber."""
    out: dict[str, str] = {}
    for f in svc.fields:
        if f.secret:
            continue
        real, fake = live.value(f.name), test.value(f.name)
        if real and fake and real != fake:
            out[real] = fake
    if svc.name == "mailchimp":  # its data centre comes from the key, the test key's is us21
        real = live.value("dc")
        if real and real != "us21":
            out[f"{real}.api.mailchimp.com"] = "us21.api.mailchimp.com"
    return out


def record(service: str, env: dict[str, str], given: dict, transport=None) -> tuple[int, list[str]]:
    svc = spec.services()[service]
    made = live_account(svc, env)
    if made is None:
        return 0, [f"no sandbox variables ({', '.join(SANDBOX_VARS.get(service, {}).values()) or 'none listed'})"]
    live, secrets = made
    test = account_of(svc)
    path = RECORDINGS / f"{service}.json"
    rec = json.loads(path.read_text(encoding="utf-8"))
    by_op = {c["op"]: i for i, c in enumerate(rec["calls"])}
    saved = {k: os.environ.get(k) for k in (env_name(live.name, f) for f in secrets)}
    for name, value in secrets.items():
        os.environ[env_name(live.name, name)] = value
    kept, problems = 0, []
    try:
        policy = Policy.permissive([svc.scope])
        for op in svc.operations:
            if op.effect != "read" or op.name not in by_op:
                continue
            args = given.get(op.name) or rec["calls"][by_op[op.name]].get("args") or {}
            recorder = replay.Recorder(transport or connector_call.TRANSPORT[0], token_urls(svc, live))
            connector_call.TOKENS.cache.clear()
            try:
                connector_call.call(svc, op, live, args, policy, transport=recorder)
            except Exception as exc:  # noqa: BLE001 - a refused call keeps its recording
                problems.append(f"{op.name}: {type(exc).__name__}: {str(exc)[:160]}")
                continue
            got = [{"op": op.name, "args": args, "source": "sandbox", **recorder.calls[-1]}]
            scrubbed = replay.Scrubber(known_values(svc, live, test)).scrub(got)[0]
            try:
                _replays(svc, test, scrubbed)
            except Exception as exc:  # noqa: BLE001 - the scrubbed call must still play back
                problems.append(f"{op.name}: recorded, but the scrubbed call does not play back: {exc}")
                continue
            rec["calls"][by_op[op.name]] = scrubbed
            kept += 1
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        connector_call.TOKENS.cache.clear()
    path.write_text(json.dumps(rec, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return kept, problems


def _replays(svc: spec.Service, test: Account, entry: dict) -> None:
    transport = replay.Replay([entry], token_urls(svc, test))
    with replay.Playing(svc, test):
        connector_call.call(svc, svc.operation(entry["op"]), test, entry["args"], Policy.permissive([svc.scope]),
                            transport=transport)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="record.py", description=__doc__.split("\n")[0])
    ap.add_argument("services", nargs="*")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--env", required=True, type=Path, help="the sandbox variables (NAME=value per line)")
    ap.add_argument("--args", type=Path, help="JSON: inputs by operation, for ids that exist in the test account")
    args = ap.parse_args(argv)
    env = read_env(args.env.expanduser())
    given = json.loads(args.args.read_text(encoding="utf-8")) if args.args else {}
    names = sorted(SANDBOX_VARS) if args.all else args.services
    if not names:
        ap.error("name services, or --all")
    for name in names:
        if name not in ACCOUNTS and name not in SANDBOX_VARS:
            print(f"{name}: no sandbox for this service")
            continue
        kept, problems = record(name, env, given.get(name, given) if args.all else given)
        print(f"{name}: {kept} calls recorded from the test account")
        for line in problems:
            print(f"  {line}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
