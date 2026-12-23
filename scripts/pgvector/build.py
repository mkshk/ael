#!/usr/bin/env python3
"""Builds pgvector for one desktop target against the pinned PostgreSQL archive.

    python scripts/pgvector/build.py --target linux-x64 [--out app/build/pgvector]

The app's setup adds the result to the PostgreSQL it installs (docs/decisions/0006). Versions,
URLs and checksums come from catalog/runtimes.json:

- PostgreSQL: the theseus-rs archive for the target, checked against its SHA-256. Its pg_config
  and PGXS (or, on Windows, its headers and postgres.lib) are what pgvector builds against.
- pgvector: a shallow clone of the release tag, checked against the pinned commit.

The output folder holds PGVECTOR.json (what it was built for), lib/ (vector.so, .dylib or
.dll), extension/ (vector.control and the SQL scripts) and LICENSE; an archive of it is written
next to it. Built without -march=native (OPTFLAGS=""), so it runs on any CPU of the target.

Targets: linux-x64 (on Linux), win-x64 (on Windows, with Visual Studio's C++ tools),
mac-x64 (on an Intel Mac) and mac-arm64 (cross-compiled on an Intel Mac: an Intel Mac cannot
run the arm64 pg_config, so a stand-in answers with the arm64 tree's paths).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CATALOG = ROOT / "catalog" / "runtimes.json"
TARGETS = ("linux-x64", "win-x64", "mac-x64", "mac-arm64")


def log(message: str) -> None:
    print(f"pgvector: {message}", flush=True)


def fail(message: str) -> None:
    print(f"pgvector: error: {message}", file=sys.stderr, flush=True)
    sys.exit(1)


def run(args: list[str], **kwargs) -> subprocess.CompletedProcess:
    log("$ " + " ".join(str(a) for a in args))
    return subprocess.run([str(a) for a in args], check=True, **kwargs)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fetch(spec: dict, cache: Path) -> Path:
    """The archive in `cache`, downloaded once and checked against the catalog's SHA-256."""
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / spec["asset"]
    if path.exists() and sha256(path) == spec["sha256"]:
        return path
    log(f"downloading {spec['url']}")
    part = path.with_suffix(path.suffix + ".part")
    request = urllib.request.Request(spec["url"], headers={"User-Agent": "ael-pgvector-build"})
    with urllib.request.urlopen(request, timeout=120) as response, part.open("wb") as out:
        shutil.copyfileobj(response, out, 1 << 20)
    actual = sha256(part)
    if actual != spec["sha256"]:
        part.unlink()
        fail(f"{spec['asset']} has SHA-256 {actual}, the catalog pins {spec['sha256']}")
    part.replace(path)
    return path


def unpack(archive: Path, dest: Path, root: str) -> Path:
    if not (dest / root).exists():
        dest.mkdir(parents=True, exist_ok=True)
        with tarfile.open(archive) as tar:
            tar.extractall(dest, filter="data")
    tree = dest / root
    if not (tree / "bin").is_dir():
        fail(f"{archive.name} has no {root}/bin")
    return tree


def clone(pgvector: dict, dest: Path) -> Path:
    if dest.exists():
        shutil.rmtree(dest)
    run(["git", "-c", "advice.detachedHead=false", "clone", "--quiet", "--depth", "1", "--branch", pgvector["tag"],
         f"https://github.com/{pgvector['repo']}.git", dest])
    head = subprocess.run(["git", "-C", str(dest), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
    if head != pgvector["commit"]:
        fail(f"{pgvector['tag']} is commit {head}, the catalog pins {pgvector['commit']}")
    return dest


def pg_config(binary: Path, *flags: str) -> list[str]:
    out = subprocess.run([str(binary), *flags], check=True, capture_output=True, text=True).stdout
    return [line.strip() for line in out.splitlines()]


def stand_in_pg_config(real: Path, real_tree: Path, tree: Path, work: Path) -> Path:
    """A pg_config for `tree` (which this machine cannot run) from the same version's `real` one."""
    script = work / "pg_config"
    script.write_text(
        "#!/bin/sh\n"
        f'"{real}" "$@" | sed -e "s#{real_tree}#{tree}#g"\n',
        encoding="utf-8",
    )
    script.chmod(0o755)
    return script


def build_unix(target: str, tree: Path, source: Path, stage: Path, work: Path, cache: Path, catalog: dict) -> tuple[Path, Path]:
    config = tree / "bin" / "pg_config"
    make = ["make", "-C", str(source), "OPTFLAGS=", "with_llvm=no"]
    if target.startswith("mac"):
        sdk = subprocess.run(["xcrun", "--show-sdk-path"], check=True, capture_output=True, text=True).stdout.strip()
        make.append(f"PG_SYSROOT={sdk}")
        native = {"mac-arm64": "arm64", "mac-x64": "x86_64"}[target]
        if platform.machine() == native:
            make.append("CC=clang")
        elif target == "mac-arm64":
            # Cross build on an Intel Mac (CI has no Apple Silicon runners): the arm64 pg_config
            # cannot run here, so a stand-in built from the x64 one answers for the arm64 tree.
            x64 = catalog["postgres"]["targets"]["mac-x64"]
            x64_tree = unpack(fetch(x64, cache), work / "pg-x64", x64["root"])
            config = stand_in_pg_config(x64_tree / "bin" / "pg_config", x64_tree, tree, work)
            make += ["PG_CFLAGS=-arch arm64", "PG_LDFLAGS=-arch arm64", "CC=clang -arch arm64"]
        else:
            fail("build mac-x64 on an Intel Mac")
    else:
        make += ["CC=cc"]
    make.append(f"PG_CONFIG={config}")
    run(make)
    run([*make, "install", f"DESTDIR={stage}"])
    lib, share = pg_config(config, "--pkglibdir", "--sharedir")

    def staged(p: str) -> Path:
        return stage / Path(p).relative_to(Path(p).anchor)

    return staged(lib), staged(share) / "extension"


def build_windows(tree: Path, source: Path) -> tuple[Path, Path]:
    vswhere = Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Microsoft Visual Studio" / "Installer" / "vswhere.exe"
    if not vswhere.exists():
        fail("Visual Studio's vswhere.exe is missing: install the C++ build tools")
    vs = subprocess.run([str(vswhere), "-latest", "-products", "*", "-property", "installationPath"],
                        check=True, capture_output=True, text=True).stdout.strip()
    vcvars = Path(vs) / "VC" / "Auxiliary" / "Build" / "vcvars64.bat"
    # Makefile.win installs into PGROOT's lib\ and share\extension\. A batch file, since
    # Python's quoting of a cmd /c command line breaks the quoted paths.
    script = source.parent / "build-pgvector.bat"
    script.write_text("\r\n".join([
        "@echo off",
        f'call "{vcvars}" >nul || exit /b 1',
        f'cd /d "{source}" || exit /b 1',
        f'nmake /NOLOGO /F Makefile.win PGROOT="{tree}" || exit /b 1',
        f'nmake /NOLOGO /F Makefile.win PGROOT="{tree}" install || exit /b 1',
        "",
    ]), encoding="utf-8")
    log(f"$ {script}: " + script.read_text(encoding="utf-8").replace("\r\n", " | "))
    subprocess.run(["cmd", "/d", "/c", str(script)], check=True)
    return tree / "lib", tree / "share" / "extension"


def collect(lib: Path, extension: Path, out: Path, target: str) -> list[str]:
    suffix = {"win-x64": ".dll", "mac-x64": ".dylib", "mac-arm64": ".dylib"}.get(target, ".so")
    library = lib / f"vector{suffix}"
    if not library.exists() and target.startswith("mac"):
        library = lib / "vector.so"  # PostgreSQL before 16 used .so on macOS too
    if not library.exists():
        fail(f"the build made no {library.name} in {lib}")
    (out / "lib").mkdir(parents=True)
    (out / "extension").mkdir(parents=True)
    shutil.copy2(library, out / "lib" / library.name)
    files = [f"lib/{library.name}"]
    for f in sorted(extension.iterdir()):
        if f.name == "vector.control" or (f.name.startswith("vector--") and f.suffix == ".sql"):
            shutil.copy2(f, out / "extension" / f.name)
            files.append(f"extension/{f.name}")
    if "extension/vector.control" not in files:
        fail(f"no vector.control in {extension}")
    return files


def check_arch(library: Path, target: str) -> None:
    if not target.startswith("mac"):
        return
    info = subprocess.run(["lipo", "-archs", str(library)], check=True, capture_output=True, text=True).stdout.split()
    want = "arm64" if target == "mac-arm64" else "x86_64"
    if want not in info:
        fail(f"{library.name} is built for {info}, not {want}")
    log(f"{library.name}: {' '.join(info)}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--target", required=True, choices=TARGETS)
    parser.add_argument("--out", default=str(ROOT / "app" / "build" / "pgvector"))
    parser.add_argument("--work", default=str(ROOT / ".cache" / "pgvector"))
    args = parser.parse_args()

    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
    pg, pgvector = catalog["postgres"], catalog["pgvector"]
    spec = pg["targets"][args.target]
    work = Path(args.work).resolve() / args.target
    cache = Path(args.work).resolve() / "downloads"
    out = Path(args.out).resolve()

    tree = unpack(fetch(spec, cache), work / "pg", spec["root"])
    source = clone(pgvector, work / "pgvector")
    stage = work / "stage"
    if stage.exists():
        shutil.rmtree(stage)
    if args.target == "win-x64":
        lib, extension = build_windows(tree, source)
    else:
        lib, extension = build_unix(args.target, tree, source, stage, work, cache, catalog)

    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    files = collect(lib, extension, out, args.target)
    check_arch(out / files[0], args.target)
    shutil.copy2(source / "LICENSE", out / "LICENSE")
    manifest = {
        "target": args.target,
        "pgvector": pgvector["version"],
        "commit": pgvector["commit"],
        "postgres": pg["version"],
        "postgres_major": pg["major"],
        "postgres_archive_sha256": spec["sha256"],
        "files": {f: sha256(out / f) for f in files},
    }
    (out / "PGVECTOR.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    name = f"pgvector-{pgvector['version']}-pg{pg['major']}-{args.target}.tar.gz"
    archive = out.parent / name
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(out, arcname="pgvector")
    log(f"built {', '.join(files)}; archive {archive}")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as f:
            f.write(f"name={name}\narchive={archive}\n")


if __name__ == "__main__":
    main()
