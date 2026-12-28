"""AEL's project templates (`templates/<id>/`), and making a new project from one.

The templates are AEL's own files, shipped with the engine: a static website, a Node.js library, a React app
(Vite and TypeScript) and a Python package. A template's `template.json` says what it needs and which commands
test and serve it. In its files, `{{name}}` becomes the project's name, `{{module}}` that name as a Python module
and `{{title}}` its title; a folder named `__name__` takes the module name, `gitignore` becomes `.gitignore`, and
a file's `.tmpl` ending is dropped. A template's Python files end in `.py.tmpl`, so building the bundle does not
compile them as AEL's own modules (their placeholders are not Python).

Creating a project writes into a folder that must not exist yet: nothing already there is changed.
"""
from __future__ import annotations

import json
import os
import re
from importlib import resources
from pathlib import Path

NAME = re.compile(r"^[a-z0-9][a-z0-9._-]{0,62}$")
# No & < > { } " or backslash: the title goes into HTML, JSX, TOML and Python text as it is.
TITLE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 .,_!?()'-]{0,79}$")
RENAMED = {"gitignore": ".gitignore"}
TEMPLATE_SUFFIX = ".tmpl"
TEXT_SUFFIXES = {".json", ".md", ".html", ".css", ".js", ".mjs", ".ts", ".tsx", ".py", ".toml", ".txt", ""}


class TemplateError(ValueError):
    pass


def _root() -> Path:
    return Path(str(resources.files("ael.code").joinpath("templates")))


def templates() -> list[dict]:
    out = []
    for folder in sorted(_root().iterdir()):
        meta = folder / "template.json"
        if folder.is_dir() and meta.is_file():
            data = json.loads(meta.read_text(encoding="utf-8"))
            data["files"] = sorted(_target(rel, "name", "module") for rel in _files(folder))
            out.append(data)
    return out


def template(template_id: str) -> dict:
    for t in templates():
        if t["id"] == template_id:
            return t
    raise TemplateError(f"there is no template {template_id!r}; the templates are: "
                        + ", ".join(t["id"] for t in templates()))


def _files(folder: Path) -> list[str]:
    out = []
    for dirpath, dirnames, filenames in os.walk(folder):
        dirnames[:] = sorted(d for d in dirnames if d != "__pycache__")
        for name in sorted(filenames):
            rel = os.path.relpath(os.path.join(dirpath, name), folder).replace(os.sep, "/")
            if rel != "template.json":
                out.append(rel)
    return out


def _target(rel: str, name: str, module: str) -> str:
    parts = [RENAMED.get(p, module if p == "__name__" else p) for p in rel.split("/")]
    parts[-1] = parts[-1].removesuffix(TEMPLATE_SUFFIX)
    return "/".join(parts)


def check_names(name: str, title: str | None) -> tuple[str, str, str]:
    """(name, module, title), or TemplateError."""
    if not isinstance(name, str) or not NAME.match(name):
        raise TemplateError("the project's name must be lower-case letters, digits, '.', '_' or '-' "
                            "(at most 63), such as my-site")
    title = (title or name.replace("-", " ").replace("_", " ").strip().title() or name).strip()
    if not TITLE.match(title):
        raise TemplateError("the title may hold letters, digits, spaces and . , _ ! ? ( ) ' - (at most 80)")
    module = re.sub(r"[^a-z0-9_]", "_", name)
    if module[0].isdigit():
        module = "_" + module
    return name, module, title


def plan(template_id: str, name: str, title: str | None = None) -> list[tuple[str, bytes]]:
    """The files the new project gets: (relative path, content)."""
    meta = template(template_id)
    name, module, title = check_names(name, title)
    folder = _root() / meta["id"]
    out = []
    for rel in _files(folder):
        data = (folder / rel).read_bytes()
        if Path(rel.removesuffix(TEMPLATE_SUFFIX)).suffix in TEXT_SUFFIXES:
            text = data.decode("utf-8")
            text = text.replace("{{name}}", name).replace("{{module}}", module).replace("{{title}}", title)
            data = text.encode("utf-8")
        out.append((_target(rel, name, module), data))
    return out


def create(parent: str, template_id: str, name: str, title: str | None = None) -> tuple[str, list[str]]:
    """Writes the project into `parent/name`, which must not exist. (its folder, its files)."""
    files = plan(template_id, name, title)
    root = os.path.join(parent, name)
    if os.path.lexists(root):
        raise TemplateError(f"{name} already exists in that folder; pick another name")
    os.makedirs(parent, exist_ok=True)
    os.mkdir(root)
    for rel, data in files:
        path = os.path.join(root, *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "xb") as fh:
            fh.write(data)
    return root, [rel for rel, _ in files]
