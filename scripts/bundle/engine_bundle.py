#!/usr/bin/env python3
"""Build and smoke-test the relocatable AEL engine bundle (M1c packaging spike).

The bundle is one folder: a python-build-standalone CPython 3.12, with the engine (`ael` with the extras in pins.json)
and its locked dependencies installed into the interpreter's own site-packages, plus launchers. Nothing in it
records where it was built, so it can be moved anywhere. See docs/engine-bundle.md.

    python scripts/bundle/engine_bundle.py build --target linux-x64        # -> dist/ael-engine-<v>-<target>.tar.gz
    python scripts/bundle/engine_bundle.py smoke dist/ael-engine-*.tar.gz  # extract, move, run the checks
    python scripts/bundle/engine_bundle.py smoke ARCHIVE --serve-test      # also the ael serve acceptance test
    python scripts/bundle/engine_bundle.py lock                            # regenerate requirements.txt

`build` needs Python 3.12 (it precompiles the bundle's bytecode) and uv on PATH; it can build any target on
any OS. `smoke` runs the bundle, so it must run on the target platform; `--serve-test` also needs the engine's
test dependencies in the Python that runs this script. Standard library only.
"""
from __future__ import annotations

import argparse
import compileall
import email.parser
import hashlib
import json
import os
import py_compile
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
PINS = json.loads((HERE / "pins.json").read_text(encoding="utf-8"))
REQUIREMENTS = HERE / "requirements.txt"
USER_AGENT = "ael-bundle-script"
ENTRY = {"posix": ["python/bin/python3", "-I", "-B", "-m", "ael"],
         "windows": ["python/python.exe", "-I", "-B", "-m", "ael"]}

# What the engine never uses, removed to save space. Globs relative to python/, matched case-sensitively
# (on Windows, `lib/thread*` would otherwise match Lib/threading.py); missing entries are fine.
TRIM = {
    "posix": {  # Linux and macOS layout: bin/, lib/python3.12/
        "pip (users never install into the app's runtime)": ["lib/python3.12/site-packages/pip",
                                                             "lib/python3.12/site-packages/pip-*"],
        "Tk and IDLE": ["lib/python3.12/tkinter", "lib/python3.12/idlelib", "lib/python3.12/turtledemo",
                        "lib/python3.12/turtle.py", "lib/python3.12/lib-dynload/_tkinter*",
                        "lib/tcl9*", "lib/tk9*", "lib/itcl*", "lib/thread[0-9]*", "lib/libtcl*", "lib/libtk*"],
        "lib2to3 (deprecated)": ["lib/python3.12/lib2to3"],
        "headers and static libraries (only for building extensions)": [
            "include", "lib/pkgconfig", "lib/python3.12/config-3.12-*"],
        "scripts with build-time shebangs": ["bin/2to3*", "bin/idle3*", "bin/pip*", "bin/pydoc3*", "bin/python3*-config"],
        "terminfo and man pages (REPL only)": ["share"],
    },
    "windows": {  # python.exe, DLLs/, Lib/
        "pip (users never install into the app's runtime)": ["Lib/site-packages/pip", "Lib/site-packages/pip-*"],
        "Tk and IDLE": ["Lib/tkinter", "Lib/idlelib", "Lib/turtledemo", "Lib/turtle.py", "DLLs/_tkinter.pyd",
                        "DLLs/tcl[0-9]*.dll", "DLLs/tk[0-9]*.dll", "tcl"],
        "lib2to3 (deprecated)": ["Lib/lib2to3"],
        "headers and static libraries (only for building extensions)": ["include", "libs"],
        "scripts": ["Scripts"],
    },
    "linux": {
        # The interpreter is statically linked; nothing loads libpython (checked by the smoke test).
        "shared libpython (unused: bin/python3.12 is static)": ["lib/libpython3*.so*"],
        # Linux `_dbm` links Berkeley DB 6.0.19 (Sleepycat licence); AEL never uses dbm.
        "_dbm (Berkeley DB, Sleepycat licence)": ["lib/python3.12/lib-dynload/_dbm*"],
    },
    "mac": {
        # bin/python3.12 links only libSystem; extensions resolve symbols from the executable (checked by smoke)
        "shared libpython (unused: bin/python3.12 is static)": ["lib/libpython3*.dylib", "lib/libpython3*.tbd.in"],
    },
}
# Must still be there after trimming (relative to the standard library folder): a guard for every target,
# including mac-arm64, which CI builds but cannot run.
REQUIRED_STDLIB = ["threading.py", "ssl.py", "sqlite3", "asyncio", "json", "encodings", "zoneinfo", "venv",
                   "ensurepip", "site-packages/ael", "site-packages/psycopg", "site-packages/uvicorn"]


def say(message: str) -> None:
    print(f"[bundle] {message}", flush=True)


def fail(message: str) -> None:
    print(f"[bundle] error: {message}", file=sys.stderr, flush=True)
    raise SystemExit(1)


def engine_version() -> str:
    text = (ROOT / "engine" / "src" / "ael" / "__init__.py").read_text(encoding="utf-8")
    match = re.search(r'^__version__ = "([^"]+)"', text, re.M)
    if not match:
        fail("cannot read the engine version")
    return match.group(1)


def family(target: str) -> str:
    return "windows" if target.startswith("win-") else "posix"


def tree_size(path: Path) -> int:
    if path.is_symlink() or path.is_file():
        return path.lstat().st_size
    return sum(p.lstat().st_size for p in path.rglob("*") if p.is_symlink() or p.is_file())


def mb(n: int) -> str:
    return f"{n / 1e6:.1f} MB"


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    say("$ " + " ".join(cmd))
    return subprocess.run(cmd, check=True, **kw)


# ------------------------------------------------------------------------------------------------ build


def fetch_python(target: str, cache: Path) -> Path:
    py, pin = PINS["python"], PINS["targets"][target]
    asset = f"cpython-{py['version']}+{py['release']}-{pin['triple']}-{py['flavour']}.tar.gz"
    path = cache / asset
    if not path.exists():
        cache.mkdir(parents=True, exist_ok=True)
        url = py["url"].format(release=py["release"], asset=urllib.parse.quote(asset))
        say(f"downloading {url}")
        tmp = path.with_suffix(".part")
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
            shutil.copyfileobj(resp, out)
        tmp.replace(path)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != pin["sha256"]:
        path.unlink()
        fail(f"{asset}: sha256 {digest} does not match the pinned {pin['sha256']}")
    say(f"{asset}: sha256 verified")
    return path


def trim(python: Path, target: str) -> dict[str, int]:
    removed: dict[str, int] = {}
    groups = {**TRIM[family(target)], **TRIM.get(target.split("-")[0], {})}  # + linux-* or mac-* extras
    for label, patterns in groups.items():
        total = 0
        for pattern in patterns:
            for path in python.glob(pattern, case_sensitive=True):
                total += tree_size(path)
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)
                else:
                    path.unlink()
        if total:
            removed[label] = total
    return removed


def site_packages(python: Path, target: str) -> Path:
    return python / ("Lib/site-packages" if family(target) == "windows" else "lib/python3.12/site-packages")


def stdlib(python: Path, target: str) -> Path:
    return python / ("Lib" if family(target) == "windows" else "lib/python3.12")


def uv() -> str:
    exe = shutil.which("uv")
    if exe is None:
        fail("uv is not on PATH (source scripts/dev-env.sh, or pip install uv==" + PINS["uv"] + ")")
    version = subprocess.run([exe, "--version"], capture_output=True, text=True).stdout.split()
    if len(version) < 2 or version[1] != PINS["uv"]:
        say(f"warning: uv {' '.join(version[1:2])} is not the pinned {PINS['uv']}")
    return exe


def install(python: Path, target: str, work: Path) -> None:
    exe, pin = uv(), PINS["targets"][target]
    site = site_packages(python, target)
    wheels = work / "wheels"
    run([exe, "build", "--wheel", "--quiet", "--out-dir", str(wheels), str(ROOT / "engine")])
    (wheel,) = wheels.glob("ael-*.whl")
    common = ["--target", str(site), "--python-platform", pin["platform"], "--python-version", "3.12",
              "--only-binary", ":all:", "--no-deps", "--quiet"]
    # every dependency is pinned with hashes; --no-deps keeps anything unlisted out
    run([exe, "pip", "install", *common, "--require-hashes", "-r", str(REQUIREMENTS)])
    run([exe, "pip", "install", *common, str(wheel)])
    shutil.rmtree(site / "bin", ignore_errors=True)  # console scripts: their shebangs name the build path
    for f in site.glob("*.dist-info/direct_url.json"):  # the local wheel's build path
        f.unlink()


def compile_bytecode(python: Path, target: str, stage: Path) -> None:
    """Precompile everything with hash-based pycs that are never checked against the source's mtime, so the
    bundle needs no write access (a signed macOS app must not change) and survives copies that reset mtimes."""
    if sys.version_info[:2] != (3, 12):
        fail("build needs Python 3.12, to write bytecode for the bundled 3.12")
    ok = compileall.compile_dir(str(stdlib(python, target)), quiet=1, force=True, workers=0,
                                stripdir=str(stage.parent), invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
    if not ok:
        fail("some modules did not compile (see above)")


LAUNCHER_SH = """#!/bin/sh
# AEL engine launcher: the bundled Python, isolated from PYTHON* variables and user site-packages.
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
here=$(cd "$(dirname "$self")" && pwd)
exec "$here/../python/bin/python3" -I -B -m ael "$@"
"""
LAUNCHER_CMD = '@"%~dp0..\\python\\python.exe" -I -B -m ael %*\r\n'


def launchers(stage: Path, target: str) -> None:
    bin_dir = stage / "bin"
    bin_dir.mkdir()
    if family(target) == "windows":
        (bin_dir / "ael.cmd").write_bytes(LAUNCHER_CMD.encode())
    else:
        sh = bin_dir / "ael"
        sh.write_bytes(LAUNCHER_SH.encode())
        sh.chmod(0o755)


# The licence file names app/scripts/notices.mjs also looks for.
LICENCE_FILE = re.compile(r"^(licen[cs]e|copying|notice|unlicense)(\.(md|txt|markdown|rst))?$|^licen[cs]e[-_.]", re.IGNORECASE)


def licence_files(site: Path, dist_info: Path, declared: list[str]) -> set[str]:
    """A package's licence files, relative to site-packages. Metadata 2.4 puts them in .dist-info/licenses;
    older wheels (python-dateutil, six, sniffio) put them at the top of .dist-info, and License-File does not
    always name all of them (sniffio ships LICENSE.APACHE2 and LICENSE.MIT beside the LICENSE it names)."""
    found = {p for p in dist_info.glob("licenses/**/*") if p.is_file()}
    found |= {p for p in dist_info.iterdir() if p.is_file() and LICENCE_FILE.match(p.name)}
    found |= {dist_info / name for name in declared if (dist_info / name).is_file()}
    return {p.relative_to(site).as_posix() for p in found}


def packages(site: Path) -> list[dict]:
    out = []
    for meta_path in sorted(site.glob("*.dist-info/METADATA")):
        meta = email.parser.Parser().parsestr(meta_path.read_text(encoding="utf-8", errors="replace"), headersonly=True)
        licence = meta.get("License-Expression") or ""
        if not licence:
            classifiers = [c.split(" :: ")[-1] for c in meta.get_all("Classifier") or [] if c.startswith("License ::")]
            raw = (meta.get("License") or "").strip()
            licence = ", ".join(classifiers) or (raw if raw and "\n" not in raw and len(raw) < 60 else "see licence files")
        files = sorted(licence_files(site, meta_path.parent, meta.get_all("License-File") or []))
        source = next((u.split(",", 1)[1].strip() for u in meta.get_all("Project-URL") or []
                       if u.split(",", 1)[0].strip().lower() in ("source", "repository", "code", "source code")),
                      meta.get("Home-page") or "")
        out.append({"name": meta["Name"], "version": meta["Version"], "license": licence, "license_files": files,
                    "source": source})
    return out


def macos_min(python: Path) -> str | None:
    for f in python.glob("lib/python3.12/_sysconfigdata_*.py"):
        match = re.search(r"""['"]MACOSX_DEPLOYMENT_TARGET['"]: ['"]([0-9.]+)['"]""",
                          f.read_text(encoding="utf-8", errors="replace"))
        if match:
            return match.group(1)
    return None


def notices(stage: Path, manifest: dict, target: str) -> None:
    licence = "python/LICENSE.txt" if family(target) == "windows" else "python/lib/python3.12/LICENSE.txt"
    lines = [
        "# Third-party software in this bundle", "",
        "Spike output (M1c): generated from the installed packages' metadata. The complete notices,",
        "with every licence text, are an M9 deliverable (docs/engine-bundle.md).", "",
        f"- **CPython {manifest['python']['version']}** (PSF-2.0): `{licence}`. Built by python-build-standalone",
        f"  {manifest['python']['release']} (<https://github.com/astral-sh/python-build-standalone>), which links",
        "  third-party libraries (for example OpenSSL, SQLite, libffi, zlib, xz, bzip2 and mpdecimal; libedit and",
        "  ncurses on Linux). Their licence texts are not in the install_only archive; the release's full archive",
        "  lists them (PYTHON.json `licenses`).", "",
        "| Package | Version | Licence | Licence files (under site-packages) | Source |", "|---|---|---|---|---|",
    ]
    for p in manifest["packages"]:
        lines.append(f"| {p['name']} | {p['version']} | {p['license']} | {', '.join(p['license_files']) or '-'} | "
                     f"{p['source'] or '-'} |")
    (stage / "THIRD_PARTY_NOTICES.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def scan_for_build_paths(stage: Path) -> None:
    """Fail if any file names the folder it was built in (or the checkout): such a bundle breaks when moved."""
    needles = set()
    for p in (stage, ROOT):
        for text in {str(p), str(p).replace("\\", "/"), str(p).replace("/", "\\")}:
            needles.add(text.encode("utf-8"))
    hits = []
    for path in stage.rglob("*"):
        if path.is_file() and not path.is_symlink():
            data = path.read_bytes()
            if any(n in data for n in needles):
                hits.append(str(path.relative_to(stage)))
    if hits:
        fail("these files contain the build path, so the bundle would not be relocatable:\n  " + "\n  ".join(hits[:20]))
    say("no file names the build path")


def make_archive(stage: Path, archive: Path) -> None:
    def clean(info: tarfile.TarInfo) -> tarfile.TarInfo:
        info.uid = info.gid = 0
        info.uname = info.gname = ""
        return info

    with tarfile.open(archive, "w:gz", compresslevel=9) as tar:
        tar.add(stage, arcname=stage.name, filter=clean)


def git_commit() -> str | None:
    if os.environ.get("GITHUB_SHA"):
        return os.environ["GITHUB_SHA"]
    try:
        return subprocess.run(["git", "-C", str(ROOT), "rev-parse", "HEAD"], capture_output=True, text=True,
                              check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def cmd_build(args: argparse.Namespace) -> None:
    target = args.target
    version = engine_version()
    name = f"ael-engine-{version}-{target}"
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    stage = out / name
    archive = out / f"{name}.tar.gz"
    shutil.rmtree(stage, ignore_errors=True)
    archive.unlink(missing_ok=True)
    started = time.monotonic()

    source = fetch_python(target, Path(args.cache).resolve())
    stage.mkdir()
    with tarfile.open(source) as tar:
        tar.extractall(stage, filter="data")  # untrusted input: no absolute paths, links out or devices
    python = stage / "python"
    sizes = {"python_as_downloaded": tree_size(python)}
    removed = trim(python, target)
    sizes["trimmed"] = sum(removed.values())
    with tempfile.TemporaryDirectory(prefix="ael-bundle-") as work:
        install(python, target, Path(work))
    sizes["site_packages"] = tree_size(site_packages(python, target))
    missing = [m for m in REQUIRED_STDLIB if not (stdlib(python, target) / m).exists()]
    if missing:
        fail(f"trimming or installing lost required modules: {', '.join(missing)}")
    compile_bytecode(python, target, stage)
    launchers(stage, target)

    pin = PINS["targets"][target]
    manifest = {
        "name": "ael-engine", "version": version, "target": target, "commit": git_commit(),
        "python": {"version": PINS["python"]["version"], "release": PINS["python"]["release"],
                   "flavour": PINS["python"]["flavour"], "triple": pin["triple"], "sha256": pin["sha256"]},
        "wheel_platform": pin["platform"], "macos_min": macos_min(python),
        "entry": ENTRY[family(target)],
        "packages": packages(site_packages(python, target)),
    }
    notices(stage, manifest, target)
    manifest["sizes"] = {**sizes, "removed": removed, "extracted": tree_size(stage)}
    (stage / "BUNDLE.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    scan_for_build_paths(stage)
    make_archive(stage, archive)
    manifest["sizes"]["archive"] = archive.stat().st_size
    (out / f"{name}.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    (out / f"{name}.tar.gz.sha256").write_text(f"{digest}  {archive.name}\n", encoding="utf-8")
    report(manifest, archive, time.monotonic() - started)
    if os.environ.get("GITHUB_OUTPUT"):  # for the CI steps that smoke-test and upload it
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as fh:
            fh.write(f"archive={archive}\nname={archive.name}\n")


def report(manifest: dict, archive: Path, seconds: float) -> None:
    s = manifest["sizes"]
    rows = [("archive (tar.gz)", s["archive"]), ("extracted", s["extracted"]),
            ("python as downloaded", s["python_as_downloaded"]), ("removed by trimming", s["trimmed"]),
            ("site-packages (engine + deps)", s["site_packages"])]
    lines = [f"### {archive.name}", "", "| | Size |", "|---|---|"] + [f"| {k} | {mb(v)} |" for k, v in rows]
    lines += ["", "Removed: " + "; ".join(f"{k} {mb(v)}" for k, v in s["removed"].items()), "",
              f"Python {manifest['python']['version']} ({manifest['python']['release']}), wheels for "
              f"`{manifest['wheel_platform']}`" + (f", macOS {manifest['macos_min']}+" if manifest["macos_min"] else "")
              + f"; built in {seconds:.0f}s.", ""]
    text = "\n".join(lines)
    print(text)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write(text + "\n")


# ------------------------------------------------------------------------------------------------ smoke

PROBE = r"""
import json, os, platform, ssl, sys
import bz2, ctypes, decimal, lzma, sqlite3, zlib, zoneinfo
import ael, ael.serve, pypdf, psycopg, starlette, uvicorn, anthropic
import ael.hands.common  # the computer-use helper; its backends need only ctypes, and jeepney on Linux
if sys.platform == "linux":
    import jeepney
    import ael.hands.wayland  # the Wayland backend (decision 0024): jeepney, and GStreamer from the system
import dateutil.rrule  # repeating calendar events (decision 0013)
import pycrdt  # the document store's Yjs documents (decision 0025): a native wheel, so check it round-trips
_doc = pycrdt.Doc(); _doc["doc"] = pycrdt.XmlFragment(); _doc["doc"].children.append(pycrdt.XmlText("ok"))
_copy = pycrdt.Doc(); _copy.apply_update(_doc.get_update())
from ael.capabilities import Registry
stats = ssl.create_default_context().cert_store_stats()
paths = ssl.get_default_verify_paths()
capath = paths.openssl_capath
print(json.dumps({
    "executable": sys.executable, "prefix": sys.prefix, "ael": ael.__file__, "isolated": sys.flags.isolated,
    "dont_write_bytecode": sys.dont_write_bytecode, "version": ael.__version__, "python": platform.python_version(),
    "machine": platform.machine(), "system": platform.system(), "mac_ver": platform.mac_ver()[0],
    "openssl": ssl.OPENSSL_VERSION, "ca_certs": stats.get("x509_ca", 0), "sqlite": sqlite3.sqlite_version,
    "ca_file": paths.openssl_cafile if os.path.isfile(paths.openssl_cafile) else None,
    "ca_dir": capath if os.path.isdir(capath) and os.listdir(capath) else None,
    "psycopg_impl": psycopg.pq.__impl__, "libpq": psycopg.pq.version(), "capabilities": len(Registry.default().all()),
    "zoneinfo": str(zoneinfo.ZoneInfo("Europe/Berlin")),
    "yjs": str(_copy.get("doc", type=pycrdt.XmlFragment)),
}))
"""


def last_line(result: subprocess.CompletedProcess) -> str:
    lines = (result.stdout + result.stderr).strip().splitlines()
    return lines[-1][-300:] if lines else ""


class Smoke:
    def __init__(self) -> None:
        self.failures: list[str] = []

    def check(self, label: str, ok: bool, detail: str = "") -> None:
        print(f"[smoke] {'PASS' if ok else 'FAIL'} {label}" + (f": {detail}" if detail else ""), flush=True)
        if not ok:
            self.failures.append(label)


def snapshot(path: Path) -> set[str]:
    return {str(p.relative_to(path)) for p in path.rglob("*")}


def cmd_smoke(args: argparse.Namespace) -> None:
    archive = Path(args.archive).resolve()
    examples = ROOT / "engine" / "examples"
    smoke = Smoke()
    with tempfile.TemporaryDirectory(prefix="ael-smoke-") as tmp:
        first = Path(tmp) / "extracted"
        with tarfile.open(archive) as tar:
            tar.extractall(first, filter="data")
        (top,) = list(first.iterdir())
        moved = Path(tmp) / "moved here" / "ael engine"  # a different path, with spaces
        moved.parent.mkdir()
        shutil.move(str(top), str(moved))
        shutil.rmtree(first)
        manifest = json.loads((moved / "BUNDLE.json").read_text(encoding="utf-8"))
        windows = manifest["target"].startswith("win-")
        python = moved / ("python/python.exe" if windows else "python/bin/python3")
        launcher = moved / "bin" / ("ael.cmd" if windows else "ael")
        entry = [str(moved / manifest["entry"][0]), *manifest["entry"][1:]]
        before = snapshot(moved)
        say(f"{manifest['target']} bundle of ael {manifest['version']}, moved to {moved}")

        result = subprocess.run([str(launcher), "--version"], capture_output=True, text=True)
        smoke.check("launcher runs `ael --version`", result.returncode == 0 and manifest["version"] in result.stdout,
                    (result.stdout + result.stderr).strip()[-300:])

        env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
        env.update({"PYTHONPATH": str(Path(tmp) / "nowhere"), "PYTHONHOME": str(Path(tmp) / "nowhere")})
        result = subprocess.run([str(python), "-I", "-B", "-c", PROBE], capture_output=True, text=True, env=env)
        probe = json.loads(result.stdout) if result.returncode == 0 else {}
        smoke.check("imports (stdlib, engine, serve, pypdf, psycopg, anthropic, pycrdt, the computer-use helper) work "
                    "from the moved folder, ignoring PYTHON*",
                    bool(probe), result.stderr.strip()[-800:])
        if probe:
            inside = all(Path(probe[k]).resolve().is_relative_to(moved.resolve()) for k in ("executable", "prefix", "ael"))
            smoke.check("interpreter, prefix and engine are inside the moved folder", inside,
                        f"prefix={probe['prefix']} ael={probe['ael']}")
            smoke.check("isolated mode, no bytecode writes", probe["isolated"] == 1 and probe["dont_write_bytecode"])
            smoke.check("psycopg uses its binary libpq", probe["psycopg_impl"] == "binary",
                        f"{probe['psycopg_impl']}, libpq {probe['libpq']}")
            smoke.check("Yjs documents (pycrdt) encode and apply updates", probe["yjs"] == "ok", probe["yjs"])
            smoke.check("built-in capability contracts load", probe["capabilities"] >= 19, str(probe["capabilities"]))
            # loaded certificates (Windows loads its system store), else OpenSSL's default file or directory,
            # whose certificates load lazily; a directory of hashed links is what Debian and Ubuntu provide
            trust = (f"{probe['ca_certs']} certificates loaded" if probe["ca_certs"] else
                     f"CA file {probe['ca_file']}" if probe["ca_file"] else
                     f"CA directory {probe['ca_dir']}" if probe["ca_dir"] else "")
            if trust:
                smoke.check("TLS verification has a trust source", True, f"{trust} ({probe['openssl']})")
            else:
                say(f"note: no CA certificates where OpenSSL looks ({probe['openssl']}); HTTPS would not verify here. "
                    "See docs/engine-bundle.md, 'TLS certificates'.")
            say("platform: " + ", ".join(f"{k}={probe[k]}" for k in ("system", "machine", "mac_ver", "python",
                                                                    "openssl", "sqlite", "libpq")))

        work = Path(tmp) / "work"
        shutil.copytree(examples, work, ignore=shutil.ignore_patterns("out"))
        result = subprocess.run([str(launcher), "check", "summarize_documents.ael"], capture_output=True, text=True,
                                cwd=work)
        smoke.check("`ael check` on an example", result.returncode == 0, last_line(result))
        result = subprocess.run([*entry, "run", "--dry-run", "summarize_documents.ael", "-i", "directory=data/docs"],
                                capture_output=True, text=True, cwd=work)
        smoke.check("`ael run --dry-run` on an example", result.returncode == 0, last_line(result))

        if manifest["target"].startswith("mac-") and shutil.which("codesign"):
            result = subprocess.run(["codesign", "-dv", str(python.resolve())], capture_output=True, text=True)
            signature = next((l for l in result.stderr.splitlines() if l.startswith("Signature=")), "no signature")
            say(f"codesign of the interpreter: {signature} (Developer ID signing is M9)")

        if args.serve_test:
            env = {**os.environ, "AEL_TEST_SERVE_COMMAND": json.dumps(entry)}
            result = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider",
                                     str(ROOT / "engine" / "tests" / "test_serve.py"), "-k", "scripted_client"],
                                    env=env, cwd=str(ROOT / "engine"))
            smoke.check("ael serve acceptance: the scripted client runs the examples, with an approval pause and resume",
                        result.returncode == 0)

        after = snapshot(moved)
        smoke.check("nothing was written inside the bundle", after == before,
                    ", ".join(sorted(after - before)[:10]))
    if smoke.failures:
        fail(f"{len(smoke.failures)} smoke check(s) failed: {'; '.join(smoke.failures)}")
    say("all smoke checks passed")


# ------------------------------------------------------------------------------------------------ lock


def cmd_lock(args: argparse.Namespace) -> None:
    extras = [a for e in PINS["extras"] for a in ("--extra", e)]
    run([uv(), "pip", "compile", str(ROOT / "engine" / "pyproject.toml"), *extras, "--universal",
         "--python-version", "3.12", "--generate-hashes", "--quiet",
         "--custom-compile-command", "python scripts/bundle/engine_bundle.py lock", "-o", str(REQUIREMENTS)],
        cwd=str(ROOT))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    b = sub.add_parser("build", help="build the bundle for a target")
    b.add_argument("--target", required=True, choices=sorted(PINS["targets"]))
    b.add_argument("--out", default=str(ROOT / "dist"))
    b.add_argument("--cache", default=str(ROOT / ".cache" / "engine-bundle"))
    s = sub.add_parser("smoke", help="extract a bundle, move it and run it (on the target platform)")
    s.add_argument("archive")
    s.add_argument("--serve-test", action="store_true", help="also run the ael serve acceptance test against it")
    sub.add_parser("lock", help="regenerate requirements.txt with uv")
    args = parser.parse_args()
    {"build": cmd_build, "smoke": cmd_smoke, "lock": cmd_lock}[args.command](args)


if __name__ == "__main__":
    main()
