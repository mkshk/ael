"""What kind of project a folder is, and the commands that test, format, install and serve it.

Read from the project's own files, never by running anything: `package.json` (and which lock file sits next to
it: npm, pnpm, yarn or bun), `pyproject.toml`, `requirements.txt`, `setup.py`, `go.mod`, `Cargo.toml`. The
commands found are only proposals: each still runs under D9 (approved, or allowed by one of the person's rules).
"""
from __future__ import annotations

import json
import os
import re
import tomllib
from dataclasses import dataclass, field

MANIFESTS = ("package.json", "pyproject.toml", "requirements.txt", "setup.py", "go.mod", "Cargo.toml")
SCRIPT_NAME = re.compile(r"^[A-Za-z0-9_.:-]{1,60}$")
PACKAGE_NAME = re.compile(r"^(@[a-z0-9][a-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,_-]+\])?"
                          r"([@=<>!~^]{0,2}[A-Za-z0-9.*+_-]+)?$")


@dataclass
class Project:
    root: str
    kinds: list[str] = field(default_factory=list)  # node, python, go, rust
    manager: str | None = None  # npm, pnpm, yarn, bun, uv, pip, go, cargo
    scripts: dict[str, str] = field(default_factory=dict)
    test: str | None = None
    format: str | None = None
    lint: str | None = None
    dev: str | None = None
    install: str | None = None
    manifest: str | None = None

    def to_dict(self) -> dict:
        return {"root": self.root, "kinds": self.kinds, "package_manager": self.manager, "scripts": self.scripts,
                "test_command": self.test, "format_command": self.format, "lint_command": self.lint,
                "dev_command": self.dev, "install_command": self.install, "manifest": self.manifest}


def find_root(path: str, stop: str) -> str:
    """The nearest folder from `path` up to `stop` that holds a project manifest; `stop` if none does."""
    here = path if os.path.isdir(path) else os.path.dirname(path)
    stop = os.path.realpath(stop)
    while True:
        if any(os.path.isfile(os.path.join(here, m)) for m in MANIFESTS):
            return here
        if os.path.realpath(here) == stop or os.path.dirname(here) == here:
            return stop
        here = os.path.dirname(here)


def _read_json(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _read_toml(path: str) -> dict:
    try:
        with open(path, "rb") as fh:
            return tomllib.load(fh)
    except (OSError, tomllib.TOMLDecodeError):
        return {}


def detect(root: str) -> Project:
    p = Project(root)
    pkg = os.path.join(root, "package.json")
    if os.path.isfile(pkg):
        p.kinds.append("node")
        p.manifest = "package.json"
        data = _read_json(pkg)
        scripts = data.get("scripts") if isinstance(data.get("scripts"), dict) else {}
        p.scripts = {k: str(v)[:300] for k, v in scripts.items() if isinstance(k, str) and SCRIPT_NAME.match(k)}
        p.manager = ("pnpm" if os.path.isfile(os.path.join(root, "pnpm-lock.yaml")) else
                     "yarn" if os.path.isfile(os.path.join(root, "yarn.lock")) else
                     "bun" if os.path.isfile(os.path.join(root, "bun.lockb")) or os.path.isfile(os.path.join(root, "bun.lock")) else
                     "npm")
        run = {"npm": "npm run", "pnpm": "pnpm run", "yarn": "yarn run", "bun": "bun run"}[p.manager]
        if "test" in p.scripts and "no test specified" not in p.scripts["test"]:
            p.test = f"{p.manager} test"
        for name, attr in (("format", "format"), ("fmt", "format"), ("lint", "lint"), ("dev", "dev"),
                           ("start", "dev"), ("serve", "dev")):
            if name in p.scripts and getattr(p, attr) is None:
                setattr(p, attr, f"{run} {name}" if name != "start" else f"{p.manager} start")
        p.install = f"{p.manager} install"
    py = os.path.join(root, "pyproject.toml")
    if os.path.isfile(py) or os.path.isfile(os.path.join(root, "requirements.txt")) or \
            os.path.isfile(os.path.join(root, "setup.py")):
        p.kinds.append("python")
        p.manifest = p.manifest or ("pyproject.toml" if os.path.isfile(py) else "requirements.txt"
                                    if os.path.isfile(os.path.join(root, "requirements.txt")) else "setup.py")
        data = _read_toml(py) if os.path.isfile(py) else {}
        uses_uv = os.path.isfile(os.path.join(root, "uv.lock")) or "uv" in (data.get("tool") or {})
        tests_pytest = "pytest" in (data.get("tool") or {}) or os.path.isfile(os.path.join(root, "pytest.ini")) or \
            os.path.isfile(os.path.join(root, "conftest.py")) or "pytest" in json.dumps(data)
        if p.test is None:
            p.test = ("uv run pytest" if uses_uv else "python -m pytest") if tests_pytest else "python -m unittest"
        ruff = "ruff" in (data.get("tool") or {})
        if p.format is None and (ruff or "black" in (data.get("tool") or {})):
            p.format = ("uv run " if uses_uv else "") + ("ruff format ." if ruff else "black .")
        if p.lint is None and ruff:
            p.lint = ("uv run " if uses_uv else "") + "ruff check ."
        if p.install is None:
            p.manager = p.manager or ("uv" if uses_uv else "pip")
            p.install = "uv sync" if uses_uv else ("python -m pip install -r requirements.txt"
                                                   if os.path.isfile(os.path.join(root, "requirements.txt"))
                                                   else "python -m pip install -e .")
    if os.path.isfile(os.path.join(root, "go.mod")):
        p.kinds.append("go")
        p.manifest = p.manifest or "go.mod"
        p.manager = p.manager or "go"
        p.test, p.format = p.test or "go test ./...", p.format or "gofmt -w ."
        p.install = p.install or "go mod download"
    if os.path.isfile(os.path.join(root, "Cargo.toml")):
        p.kinds.append("rust")
        p.manifest = p.manifest or "Cargo.toml"
        p.manager = p.manager or "cargo"
        p.test, p.format = p.test or "cargo test", p.format or "cargo fmt"
        p.dev = p.dev or "cargo run"
        p.install = p.install or "cargo fetch"
    return p


def install_command(project: Project, packages: list[str], dev: bool) -> str | None:
    """The command that adds `packages` to the project (or installs what it lists, when none are given)."""
    if not packages:
        return project.install
    for name in packages:
        if not isinstance(name, str) or not PACKAGE_NAME.match(name):
            raise ValueError(f"{name!r} is not a package name (letters, digits, . _ - and a version)")
    names = " ".join(packages)
    m = project.manager
    if m in ("npm", "pnpm", "yarn", "bun"):
        verb = "install" if m == "npm" else "add"
        flag = (" --save-dev" if m == "npm" else " -D") if dev else ""
        return f"{m} {verb}{flag} {names}"
    if m == "uv":
        return f"uv add{' --dev' if dev else ''} {names}"
    if m == "pip":
        return f"python -m pip install {names}"
    if m == "go":
        return f"go get {names}"
    if m == "cargo":
        return f"cargo add{' --dev' if dev else ''} {names}"
    return None


def packages(project: Project) -> list[dict]:
    """The dependencies the project's manifests list."""
    out: list[dict] = []
    root = project.root
    if "node" in project.kinds:
        data = _read_json(os.path.join(root, "package.json"))
        for section, kind in (("dependencies", "runtime"), ("devDependencies", "dev"),
                              ("peerDependencies", "peer"), ("optionalDependencies", "optional")):
            for name, version in (data.get(section) or {}).items():
                out.append({"name": name, "version": str(version), "kind": kind, "manager": project.manager or "npm",
                            "file": "package.json"})
    if "python" in project.kinds:
        data = _read_toml(os.path.join(root, "pyproject.toml"))
        proj = data.get("project") or {}
        for spec in proj.get("dependencies") or []:
            out.append(_py(spec, "runtime", "pyproject.toml"))
        for group, specs in (proj.get("optional-dependencies") or {}).items():
            for spec in specs or []:
                out.append(_py(spec, f"extra {group}", "pyproject.toml"))
        for group, specs in (data.get("dependency-groups") or {}).items():
            for spec in specs or []:
                if isinstance(spec, str):
                    out.append(_py(spec, "dev" if group == "dev" else f"group {group}", "pyproject.toml"))
        req = os.path.join(root, "requirements.txt")
        if os.path.isfile(req):
            with open(req, encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    line = line.split("#", 1)[0].strip()
                    if line and not line.startswith("-"):
                        out.append(_py(line, "runtime", "requirements.txt"))
    if "go" in project.kinds:
        try:
            with open(os.path.join(root, "go.mod"), encoding="utf-8") as fh:
                text = fh.read()
        except OSError:
            text = ""
        for m in re.finditer(r"^\s*(?:require\s+)?([\w.\-/]+\.[\w.\-/]+)\s+(v[\w.\-+]+)", text, re.M):
            out.append({"name": m.group(1), "version": m.group(2), "kind": "runtime", "manager": "go", "file": "go.mod"})
    if "rust" in project.kinds:
        data = _read_toml(os.path.join(root, "Cargo.toml"))
        for section, kind in (("dependencies", "runtime"), ("dev-dependencies", "dev"), ("build-dependencies", "build")):
            for name, spec in (data.get(section) or {}).items():
                version = spec if isinstance(spec, str) else (spec or {}).get("version", "")
                out.append({"name": name, "version": str(version), "kind": kind, "manager": "cargo", "file": "Cargo.toml"})
    return out


def _py(spec: str, kind: str, file: str) -> dict:
    m = re.match(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*(.*)$", spec)
    name, version = (m.group(1) + (m.group(2) or ""), m.group(3).strip()) if m else (spec.strip(), "")
    return {"name": name, "version": version, "kind": kind, "manager": "python", "file": file}
