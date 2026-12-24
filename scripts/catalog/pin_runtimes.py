"""Pin catalog/runtimes.json to the release assets it names (docs/catalog.md).

    python scripts/catalog/pin_runtimes.py           # fill in url, size_bytes and sha256
    python scripts/catalog/pin_runtimes.py --check   # fail if a pin no longer matches

For GitHub releases, each SHA-256 comes from GitHub's own digest of the uploaded asset, and is
cross-checked against the project's checksums (Ollama's sha256sum.txt; a .sha256 file next to each
PostgreSQL and uv archive; python-build-standalone's SHA256SUMS). Both must agree, or the script
stops. Node.js is not on GitHub Releases: its SHA-256 comes from the release's SHASUMS256.txt on
nodejs.org, and must equal the pin of the editor's own Node.js (editor/workspace/node.json), which
is the same release. CPython must equal the engine bundle's pin (scripts/bundle/pins.json).
"""
from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CATALOG = ROOT / "catalog" / "runtimes.json"
EDITOR_NODE = ROOT / "editor" / "workspace" / "node.json"
ENGINE_PINS = ROOT / "scripts" / "bundle" / "pins.json"


def get(url: str, accept: str = "application/json") -> bytes:
    headers = {"User-Agent": "ael-catalog", "Accept": accept}
    token = os.environ.get("GITHUB_TOKEN")
    if token and url.startswith("https://api.github.com/"):
        headers["Authorization"] = f"Bearer {token}"
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as response:
        return response.read()


def head_size(url: str) -> int:
    request = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "ael-catalog"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return int(response.headers["Content-Length"])


def release(repo: str, tag: str) -> dict[str, dict]:
    data = json.loads(get(f"https://api.github.com/repos/{repo}/releases/tags/{tag}"))
    return {asset["name"]: asset for asset in data["assets"]}


def sha_of(asset: dict) -> str:
    digest = asset.get("digest") or ""
    if not digest.startswith("sha256:"):
        raise SystemExit(f"{asset['name']}: GitHub gives no SHA-256 digest")
    return digest.removeprefix("sha256:")


def main(argv: list[str]) -> int:
    check = "--check" in argv
    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
    changed: list[str] = []

    def pin(entry: dict, asset: dict, expected: str) -> None:
        sha = sha_of(asset)
        if sha != expected:
            raise SystemExit(f"{asset['name']}: GitHub's digest {sha} differs from the project's checksum {expected}")
        values = {"url": asset["browser_download_url"], "size_bytes": asset["size"], "sha256": sha}
        for key, value in values.items():
            if entry.get(key) != value:
                changed.append(f"{asset['name']}: {key} -> {value}")
                entry[key] = value
        print(f"{asset['name']:58} {asset['size'] / 1e6:8.1f} MB  {sha[:16]}")

    ollama = catalog["ollama"]
    assets = release(ollama["repo"], ollama["tag"])
    sums = {}
    for line in get(assets[ollama["checksums"]]["browser_download_url"], "*/*").decode().splitlines():
        sha, _, name = line.strip().partition("  ")
        sums[name.lstrip("*./")] = sha
    for target in ollama["targets"].values():
        pin(target, assets[target["asset"]], sums[target["asset"]])

    postgres = catalog["postgres"]
    assets = release(postgres["repo"], postgres["tag"])
    for target in postgres["targets"].values():
        sidecar = get(assets[target["asset"] + ".sha256"]["browser_download_url"], "*/*").decode().split()[0]
        pin(target, assets[target["asset"]], sidecar)

    workspace = catalog["workspace"]

    node = workspace["node"]
    sums = {}
    for line in get(node["checksums"], "*/*").decode().splitlines():
        sha, _, name = line.strip().partition("  ")
        sums[name] = sha
    editor_node = json.loads(EDITOR_NODE.read_text(encoding="utf-8"))
    if editor_node["version"] != node["version"]:
        raise SystemExit(f"editor/workspace/node.json pins Node.js {editor_node['version']}, the catalog {node['version']}")
    for target_name, target in node["targets"].items():
        url = f"https://nodejs.org/dist/v{node['version']}/{target['asset']}"
        sha = sums[target["asset"]]
        if editor_node["archives"][target_name]["sha256"] != sha:
            raise SystemExit(f"{target['asset']}: editor/workspace/node.json has another SHA-256")
        size = head_size(url)
        for key, value in {"url": url, "size_bytes": size, "sha256": sha}.items():
            if target.get(key) != value:
                changed.append(f"{target['asset']}: {key} -> {value}")
                target[key] = value
        print(f"{target['asset']:58} {size / 1e6:8.1f} MB  {sha[:16]}")

    uv = workspace["uv"]
    assets = release(uv["repo"], uv["tag"])
    for target in uv["targets"].values():
        sidecar = get(assets[target["asset"] + ".sha256"]["browser_download_url"], "*/*").decode().split()[0]
        pin(target, assets[target["asset"]], sidecar)

    python = workspace["python"]
    engine = json.loads(ENGINE_PINS.read_text(encoding="utf-8"))
    if (engine["python"]["version"], engine["python"]["release"]) != (python["version"], python["tag"]):
        raise SystemExit("the catalog's CPython differs from the engine bundle's (scripts/bundle/pins.json)")
    assets = release(python["repo"], python["tag"])
    sums = {}
    for line in get(assets["SHA256SUMS"]["browser_download_url"], "*/*").decode().splitlines():
        sha, _, name = line.strip().partition("  ")
        sums[name] = sha
    for target_name, target in python["targets"].items():
        if engine["targets"][target_name]["sha256"] != sums[target["asset"]]:
            raise SystemExit(f"{target['asset']}: the engine bundle pins another SHA-256")
        pin(target, assets[target["asset"]], sums[target["asset"]])

    if check:
        if changed:
            print("\n".join(changed), file=sys.stderr)
            return 1
        return 0
    CATALOG.write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{len(changed)} values changed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
