"""Pin the models in catalog/models.json to what the Ollama registry serves (docs/catalog.md).

    python scripts/catalog/pin_models.py           # fill in size_bytes, manifest and weights
    python scripts/catalog/pin_models.py --check   # fail if a pin no longer matches the registry

For each model it fetches the registry manifest and records:
- manifest: the SHA-256 of the manifest bytes. Ollama keeps it as an extra layer of the manifest
  it stores, so the app can tell after a pull that it got exactly this manifest;
- weights: the digest of the model layer (the GGUF file), for Ollama servers that do not;
- size_bytes: config plus every layer, what a pull downloads.

Ollama itself checks every blob's SHA-256 while it pulls.
"""
from __future__ import annotations

import hashlib
import json
import sys
import urllib.request
from pathlib import Path

CATALOG = Path(__file__).resolve().parents[2] / "catalog" / "models.json"
ACCEPT = "application/vnd.docker.distribution.manifest.v2+json"


def fetch(ref: str) -> dict:
    name, tag = ref.split(":", 1)
    path = name if "/" in name else f"library/{name}"
    request = urllib.request.Request(f"https://registry.ollama.ai/v2/{path}/manifests/{tag}",
                                     headers={"Accept": ACCEPT, "User-Agent": "ael-catalog"})
    with urllib.request.urlopen(request, timeout=60) as response:
        body = response.read()
    manifest = json.loads(body)
    weights = [layer["digest"] for layer in manifest["layers"] if layer["mediaType"].endswith(".image.model")]
    if len(weights) != 1:
        raise SystemExit(f"{ref}: expected one model layer, found {len(weights)}")
    size = manifest["config"]["size"] + sum(layer["size"] for layer in manifest["layers"])
    return {"size_bytes": size, "manifest": "sha256:" + hashlib.sha256(body).hexdigest(), "weights": weights[0]}


def main(argv: list[str]) -> int:
    check = "--check" in argv
    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
    changed = []
    for ref, entry in catalog["models"].items():
        pinned = fetch(ref)
        for key, value in pinned.items():
            if entry.get(key) != value:
                changed.append(f"{ref}: {key} {entry.get(key)} -> {value}")
                entry[key] = value
        print(f"{ref:40} {pinned['size_bytes'] / 1e9:6.2f} GB  {pinned['manifest'][:19]}")
    for tier, plans in catalog["tiers"].items():
        for plan in ("recommended", "minimal"):
            for role, ref in plans[plan]["roles"].items():
                if ref not in catalog["models"]:
                    raise SystemExit(f"{tier} {plan} role {role}: {ref} is not in models")
    if check:
        if changed:
            print("\n".join(changed), file=sys.stderr)
            return 1
        return 0
    CATALOG.write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"pinned {len(catalog['models'])} models; {len(changed)} values changed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
