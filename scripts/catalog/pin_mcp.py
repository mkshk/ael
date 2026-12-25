"""Pin the local MCP servers in catalog/mcp.json, and check the whole list (docs/catalog.md, decision 0014).

    python scripts/catalog/pin_mcp.py           # resolve each local server's package tree (needs npm)
    python scripts/catalog/pin_mcp.py --check   # fail if a pin no longer matches the npm registry, or a
                                                # remote server no longer answers as the list says (CI)

A local server is an npm package. Pinning resolves its whole tree once, with
`npm install --package-lock-only --ignore-scripts`, and records each package's path, version, tarball
URL and integrity in `lock`, with the total unpacked size. The app installs exactly that tree: it
downloads each tarball from registry.npmjs.org, checks it against the integrity, and unpacks it. It
resolves nothing and runs no install script, so a package that needs one (or a native build) cannot be
in the list.

The check asks the registry for each pinned version: its integrity must match, and it must not have
an install script. For each remote server it sends one unauthenticated request: a server that signs in
must answer 401 with protected resource metadata whose authorization server supports PKCE with S256
and lets AEL register (a client ID metadata document or dynamic registration); a server without
sign-in must answer `initialize`.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote, urlsplit

ROOT = Path(__file__).resolve().parents[2]
CATALOG = ROOT / "catalog" / "mcp.json"
REGISTRY = "https://registry.npmjs.org/"
UA = {"User-Agent": "ael-catalog"}


def get_json(url: str, headers: dict | None = None) -> dict:
    request = urllib.request.Request(url, headers={**UA, "Accept": "application/json", **(headers or {})})
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.loads(response.read())


def registry_version(name: str, version: str) -> dict:
    return get_json(f"{REGISTRY}{quote(name, safe='@')}/{version}")


def resolve(entry: dict) -> tuple[list[dict], int]:
    """The package tree of one local server, as npm resolves it today."""
    npm = shutil.which("npm")
    if not npm:
        raise SystemExit("pinning needs npm (source scripts/dev-env.sh)")
    with tempfile.TemporaryDirectory() as tmp:
        (Path(tmp) / "package.json").write_text('{"name": "pin", "private": true}\n')
        env = {**os.environ, "npm_config_cache": str(ROOT / ".cache" / "npm")}
        subprocess.run([npm, "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund",
                        f"{entry['package']}@{entry['version']}"], cwd=tmp, env=env, check=True,
                       stdout=subprocess.DEVNULL)
        packages = json.loads((Path(tmp) / "package-lock.json").read_text())["packages"]
    lock, size = [], 0
    for path, info in sorted(packages.items()):
        if not path:
            continue
        if info.get("hasInstallScript"):
            raise SystemExit(f"{entry['id']}: {path} has an install script; it cannot be in the list")
        if not str(info.get("resolved", "")).startswith(REGISTRY):
            raise SystemExit(f"{entry['id']}: {path} does not come from {REGISTRY}")
        name = path.rsplit("node_modules/", 1)[1]
        meta = registry_version(name, info["version"])
        size += int(meta.get("dist", {}).get("unpackedSize") or 0)
        lock.append({"path": path, "version": info["version"], "resolved": info["resolved"],
                     "integrity": info["integrity"]})
    return lock, size


def check_lock(entry: dict) -> list[str]:
    problems = []
    for item in entry.get("lock", []):
        name = item["path"].rsplit("node_modules/", 1)[1]
        meta = registry_version(name, item["version"])
        dist = meta.get("dist", {})
        if dist.get("integrity") != item["integrity"] or dist.get("tarball") != item["resolved"]:
            problems.append(f"{entry['id']}: {name}@{item['version']} no longer matches the registry")
        if meta.get("hasInstallScript") or any(k in (meta.get("scripts") or {})
                                                for k in ("preinstall", "install", "postinstall")):
            problems.append(f"{entry['id']}: {name}@{item['version']} has an install script")
    top = f"node_modules/{entry['package']}"
    if not any(i["path"] == top and i["version"] == entry["version"] for i in entry.get("lock", [])):
        problems.append(f"{entry['id']}: lock does not hold {entry['package']}@{entry['version']}")
    return problems


def check_remote(entry: dict) -> list[str]:
    url = entry["url"]
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "ael-catalog", "version": "1"}}})
    request = urllib.request.Request(url, data=body.encode(), method="POST", headers={
        **UA, "Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            status, challenge = response.status, ""
    except urllib.error.HTTPError as exc:
        status, challenge = exc.code, exc.headers.get("WWW-Authenticate", "")
    except OSError as exc:
        return [f"{entry['id']}: {url} cannot be reached ({exc})"]
    if entry["auth"] == "none":
        return [] if status == 200 else [f"{entry['id']}: {url} answered {status} to initialize"]
    if status != 401:
        return [f"{entry['id']}: {url} answered {status} without a sign-in, not 401"]
    if entry["auth"] == "key":
        return []
    metadata = None
    for part in challenge.split(","):
        key, _, value = part.strip().partition("=")
        if key.lower().endswith("resource_metadata"):
            metadata = value.strip().strip('"')
    parts = urlsplit(url)
    candidates = [metadata] if metadata else [
        f"{parts.scheme}://{parts.netloc}/.well-known/oauth-protected-resource{parts.path.rstrip('/')}",
        f"{parts.scheme}://{parts.netloc}/.well-known/oauth-protected-resource"]
    prm = None
    for candidate in candidates:
        try:
            prm = get_json(candidate)
            break
        except (OSError, ValueError):
            continue
    if not prm or not prm.get("authorization_servers"):
        return [f"{entry['id']}: no protected resource metadata"]
    issuer = prm["authorization_servers"][0]
    ip = urlsplit(issuer)
    path = ip.path.rstrip("/")
    for candidate in (f"{ip.scheme}://{ip.netloc}/.well-known/oauth-authorization-server{path}",
                      f"{ip.scheme}://{ip.netloc}/.well-known/openid-configuration{path}",
                      f"{issuer.rstrip('/')}/.well-known/openid-configuration"):
        try:
            meta = get_json(candidate)
        except (OSError, ValueError):
            continue
        problems = []
        if meta.get("issuer") != issuer:
            problems.append(f"{entry['id']}: the authorization server's issuer is not {issuer}")
        if "S256" not in (meta.get("code_challenge_methods_supported") or []):
            problems.append(f"{entry['id']}: the authorization server does not offer PKCE with S256")
        if not meta.get("client_id_metadata_document_supported") and not meta.get("registration_endpoint"):
            problems.append(f"{entry['id']}: AEL cannot register with the authorization server")
        return problems
    return [f"{entry['id']}: no authorization server metadata for {issuer}"]


def main(argv: list[str]) -> int:
    check = "--check" in argv
    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
    ids = [e["id"] for e in catalog["servers"]]
    if len(ids) != len(set(ids)):
        raise SystemExit("server ids must be unique")
    problems: list[str] = []
    for entry in catalog["servers"]:
        if entry["kind"] == "local":
            if check:
                problems += check_lock(entry)
            else:
                entry["lock"], entry["size_bytes"] = resolve(entry)
            print(f"{entry['id']:22} local  {entry['package']}@{entry['version']}  {len(entry.get('lock', []))} "
                  f"packages, {entry.get('size_bytes', 0) / 1e6:.1f} MB")
        else:
            if check:
                problems += check_remote(entry)
            print(f"{entry['id']:22} remote {entry['url']}  ({entry['auth']})")
    if check:
        if problems:
            print("\n".join(problems), file=sys.stderr)
            return 1
        print("the list matches the registry and the servers")
        return 0
    CATALOG.write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
