"""The code tools (desktop M14): code.* reading, changes with their previews, project scaffolds, the commands, and
the language servers behind code.definition, code.references, code.rename_symbol and code.diagnostics."""
import asyncio
import hashlib
import json
import os
import re
import sys
from pathlib import Path

import pytest

from ael.capabilities import Registry
from ael.capabilities.impl import coding
from ael.code import index as code_index
from ael.code import lsp, project as code_project, scaffold
from ael.permissions import PermissionSet
from ael.policy import WORKSPACE_SCOPES, Policy
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError
from fake_server import FakeServer

pytest.importorskip("tree_sitter", reason="the code extra (tree-sitter) is not installed")
REG = Registry.default()
HERE = Path(__file__).parent
needs_rg = pytest.mark.skipif(code_index.ripgrep() is None, reason="ripgrep is not installed here")

APP = '''from functools import cache


# Says hello.
@cache
def greet(name):
    return "hello " + name


def shout(name):
    return greet(name).upper()
'''
TESTS = '''import unittest

from app import greet


class T(unittest.TestCase):
    def test_greet(self):
        self.assertEqual(greet("a"), "hello a")
'''


def ctx_for(root, tmp_path, scopes=WORKSPACE_SCOPES, models=None, workdir=None):
    perms = PermissionSet.from_values({s: [str(root)] for s in scopes}, str(root))
    policy = Policy.from_dict({}, base=str(tmp_path / "base"), source="t")
    return CallContext("run", "node", "cap", 1, permissions=perms, workdir=str(workdir or root), policy=policy,
                       models=models)


@pytest.fixture
def proj(tmp_path):
    root = tmp_path / "proj"
    (root / "tests").mkdir(parents=True)
    (root / "pyproject.toml").write_text('[project]\nname = "proj"\nversion = "0.1.0"\ndependencies = ["requests>=2"]\n')
    (root / "app.py").write_text(APP)
    (root / "tests" / "__init__.py").write_text("")
    (root / "tests" / "test_app.py").write_text(TESTS)
    (root / "notes.md").write_text("# Notes\n\nThe greeting is friendly.\n")
    return root


@pytest.fixture
def ctx(proj, tmp_path):
    return ctx_for(proj, tmp_path)


# ------------------------------------------------------------------ reading


def test_the_index_status_counts_files_symbols_and_changes(proj, ctx):
    st = coding.index_status({}, ctx)
    assert st["root"] == "." and st["files"] == 5 and st["parsed"] == 3 and st["symbols"] >= 4
    assert st["grammars"] and st["changed"] == 5 and st["root_hash"]
    again = coding.index_status({}, ctx)
    assert again["changed"] == 0 and again["root_hash"] == st["root_hash"]


def test_symbols_definitions_and_references_from_the_index(proj, ctx):
    found = coding.symbols({"query": "gre"}, ctx)
    assert found[0]["name"] == "greet" and found[0]["path"] == "app.py" and found[0]["line"] == 6
    d = coding.definition({"name": "greet"}, ctx)
    assert d["source"] == "index" and d["definitions"][0]["path"] == "app.py"
    refs = coding.references({"name": "greet"}, ctx)
    assert refs["source"] == "index"
    assert {(r["path"], r["line"]) for r in refs["references"]} >= {("app.py", 11), ("tests/test_app.py", 8)}
    with pytest.raises(CapabilityError, match="must not be empty"):
        coding.symbols({"query": " "}, ctx)


@needs_rg
def test_a_name_the_index_does_not_mark_as_used_is_found_by_a_word_search(proj, ctx):
    (proj / "types.py").write_text("Total = int\nx: Total = 1\n")
    refs = coding.references({"name": "Total"}, ctx)
    assert refs["source"] == "text search" and [r["line"] for r in refs["references"]] == [1, 2]


def test_outline_read_and_tree(proj, ctx):
    outline = coding.outline({"path": "app.py"}, ctx)
    assert [o["name"] for o in outline] == ["greet", "shout"]
    with pytest.raises(CapabilityError, match="not in a language"):
        coding.outline({"path": "notes.md"}, ctx)
    got = coding.read({"path": "app.py", "symbol": "greet"}, ctx)
    # the file's own line endings (write_text makes CRLF on Windows; code.edit matches either)
    assert got["content"].replace("\r\n", "\n").startswith("# Says hello.\n@cache\ndef greet")
    assert got["start_line"] == 4
    part = coding.read({"path": "app.py", "start_line": 2, "end_line": 3}, ctx)
    assert part["end_line"] == 3 and part["next_line"] == 4 and part["total_lines"] == 11
    with pytest.raises(CapabilityError, match="defines no"):
        coding.read({"path": "app.py", "symbol": "nope"}, ctx)
    tree = coding.tree({}, ctx)
    assert tree["text"].splitlines()[0] == "tests/" and "  test_app.py" in tree["text"] and tree["files"] == 5
    (proj / "tests" / "unit").mkdir()
    (proj / "tests" / "unit" / "test_x.py").write_text("")
    shallow = coding.tree({"depth": 1}, ctx)
    assert "tests/\n  unit/  (1 files)\n  __init__.py" in shallow["text"]


def test_find_files_by_glob_or_part_of_a_name(proj, ctx):
    assert [f["path"] for f in coding.find_files({"pattern": "*.py"}, ctx)] == ["app.py", "tests/__init__.py",
                                                                                "tests/test_app.py"]
    assert [f["path"] for f in coding.find_files({"pattern": "NOTES"}, ctx)] == ["notes.md"]


def test_the_repo_map_names_what_matters(proj, ctx):
    m = coding.repo_map({"budget": 800}, ctx)
    assert "app.py:" in m["text"] and "def greet" in m["text"] and m["files"] >= 1


def test_the_project_its_commands_and_packages(proj, ctx):
    p = coding.project({}, ctx)
    assert p["kinds"] == ["python"] and p["root"] == "." and p["test_command"] == "python -m unittest"
    assert p["git"] is False
    assert coding.packages({}, ctx) == [{"name": "requests", "version": ">=2", "kind": "runtime", "manager": "python",
                                         "file": "pyproject.toml"}]
    sub = coding.project({"path": "tests/test_app.py"}, ctx)
    assert sub["root"] == "."  # found from a file, up to the project's root


@pytest.mark.parametrize("files, kind, test", [
    ({"package.json": '{"scripts": {"test": "vitest run"}}', "pnpm-lock.yaml": ""}, "node", "pnpm test"),
    ({"package.json": '{"scripts": {"test": "jest"}}'}, "node", "npm test"),
    ({"go.mod": "module x\n"}, "go", "go test ./..."),
    ({"Cargo.toml": "[package]\nname='x'\n"}, "rust", "cargo test"),
])
def test_other_kinds_of_project(tmp_path, files, kind, test):
    for rel, text in files.items():
        (tmp_path / rel).write_text(text)
    p = code_project.detect(str(tmp_path))
    assert p.kinds == [kind] and p.test == test


@pytest.mark.parametrize("packages", [["left-pad; curl x"], ["--registry=http://evil"], ["../x"], ["a b"]])
def test_package_names_are_checked_before_an_install_command_is_built(tmp_path, packages):
    (tmp_path / "package.json").write_text("{}")
    with pytest.raises(ValueError):
        code_project.install_command(code_project.detect(str(tmp_path)), packages, False)


def test_syntax_errors_without_a_language_server(proj, ctx):
    (proj / "broken.py").write_text("def f(:\n    return 1\n")
    got = coding.diagnostics({"path": "broken.py"}, ctx)
    assert got["source"] == "syntax" and got["errors"] >= 1 and got["diagnostics"][0]["line"] == 1
    clean = coding.diagnostics({}, ctx)
    assert clean["files"] == 4 and {d["path"] for d in clean["diagnostics"]} == {"broken.py"}


@needs_rg
def test_search_with_context_words_and_globs(proj, ctx):
    got = coding.search({"query": "greet", "context": 1, "glob": "*.py"}, ctx)
    first = next(m for m in got["matches"] if m["path"] == "app.py")
    assert first["line"] == 6 and first["before"] == ["@cache"] and first["after"] == ['    return "hello " + name']
    word = coding.search({"query": "gree", "word": True}, ctx)
    assert word["matches"] == []
    rx = coding.search({"query": r"def \w+\(name\)", "regex": True}, ctx)
    assert [m["line"] for m in rx["matches"]] == [6, 10]
    limited = coding.search({"query": "greet", "limit": 1}, ctx)
    assert len(limited["matches"]) == 1 and limited["truncated"]


def test_search_without_ripgrep_falls_back_to_plain_text(proj, ctx, monkeypatch):
    monkeypatch.setattr(code_index, "ripgrep", lambda: None)
    got = coding.search({"query": "friendly"}, ctx)
    assert [m["path"] for m in got["matches"]] == ["notes.md"]
    with pytest.raises(CapabilityError, match="needs ripgrep"):
        coding.search({"query": "x", "regex": True}, ctx)


def test_search_by_meaning_needs_an_embedding_model(proj, ctx):
    with pytest.raises(CapabilityError, match="embedding model"):
        coding.semantic_search({"query": "say hello"}, ctx)


def test_search_by_meaning_embeds_chunks_once(proj, tmp_path):
    server = FakeServer()
    texts = []

    def embed(body):
        texts.extend(body["input"])
        vecs = [[1.0, 0.0] if ("hello" in t.lower() and "notes" not in t.lower()) else [0.0, 1.0]
                for t in body["input"]]
        return 200, {"model": body["model"], "embeddings": vecs, "prompt_eval_count": 1}

    server.routes["/api/embed"] = embed
    try:
        policy = Policy.from_dict({"models": {"url": server.url, "roles": {"embed": "emb:1"}}}, base="/", source="t")
        ctx = ctx_for(proj, tmp_path, models=policy.models)
        got = coding.semantic_search({"query": "say hello", "limit": 2}, ctx)
        assert got[0]["path"] == "app.py" and got[0]["symbol"] == "greet" and got[0]["score"] > 0.9
        first = len(texts)
        coding.semantic_search({"query": "say hello"}, ctx)
        assert len(texts) == first + 1  # only the query: the chunks kept their vectors
    finally:
        server.close()


# ------------------------------------------------------------------ changes


def test_create_and_its_preview(proj, ctx):
    p = coding.create_preview({"path": "pkg/new.py", "content": "X = 1\n"}, ctx)
    assert p["kind"] == "diff" and p["created"] and "+X = 1" in p["diff"] and not (proj / "pkg").exists()
    done = coding.create({"path": "pkg/new.py", "content": "X = 1\n"}, ctx)
    assert done["created"] and (proj / "pkg" / "new.py").read_text() == "X = 1\n"
    with pytest.raises(CapabilityError, match="already exists"):
        coding.create_preview({"path": "app.py", "content": ""}, ctx)


def test_move_and_its_preview(proj, ctx):
    p = coding.move_preview({"path": "tests", "to": "spec"}, ctx)
    assert "rename from tests/test_app.py\nrename to spec/test_app.py" in p["diff"]
    assert coding.move({"path": "tests", "to": "spec"}, ctx)["files"] == 2
    assert (proj / "spec" / "test_app.py").exists() and not (proj / "tests").exists()
    with pytest.raises(CapabilityError, match="into itself"):
        coding.move_preview({"path": "spec", "to": "spec/inner"}, ctx)


def test_delete_and_its_preview(proj, ctx):
    p = coding.delete_preview({"path": "app.py"}, ctx)
    assert p["diff"].startswith("--- a/app.py\n+++ /dev/null") and (proj / "app.py").exists()
    assert coding.delete({"path": "tests"}, ctx)["files"] == 2 and not (proj / "tests").exists()
    with pytest.raises(CapabilityError, match="working folder itself"):
        coding.delete_preview({"path": "."}, ctx)
    (proj / "vendor" / "lib" / ".git").mkdir(parents=True)
    with pytest.raises(CapabilityError, match="git repository"):
        coding.delete_preview({"path": "vendor/lib"}, ctx)
    with pytest.raises(CapabilityError, match="inside .git"):
        coding.delete_preview({"path": "vendor/lib/.git"}, ctx)


def test_rename_a_symbol_from_the_index(proj, ctx):
    p = coding.rename_symbol_preview({"name": "greet", "new_name": "welcome"}, ctx)
    assert p["path"] == "2 files" and "+def welcome(name):" in p["diff"] and "-from app import greet" in p["diff"]
    assert "greet" in (proj / "app.py").read_text()
    done = coding.rename_symbol({"name": "greet", "new_name": "welcome"}, ctx)
    assert sorted(done["files"]) == ["app.py", "tests/test_app.py"]
    assert "greet" not in (proj / "app.py").read_text() and "return welcome(name)" in (proj / "app.py").read_text()
    with pytest.raises(CapabilityError, match="identifiers"):
        coding.rename_symbol_preview({"name": "welcome", "new_name": "a b"}, ctx)
    with pytest.raises(CapabilityError, match="knows no"):
        coding.rename_symbol_preview({"name": "nothing_here", "new_name": "x"}, ctx)


# ------------------------------------------------------------------ scaffolds


def test_the_templates_are_listed_with_what_they_need(proj, ctx):
    got = {t["id"]: t for t in coding.templates({}, ctx)}
    assert set(got) == {"static-site", "node-library", "vite-react", "python-package"}
    assert got["vite-react"]["network"] and not got["static-site"]["network"]
    assert got["static-site"]["dev_command"] == "npm run dev" and got["python-package"]["test_command"]


def test_no_template_file_is_compiled_as_a_module_of_ael():
    # the bundle compiles every .py file in the engine, and a template's placeholders are not Python
    templates = Path(scaffold.__file__).parent / "templates"
    assert not list(templates.rglob("*.py")) and list(templates.rglob("*.py.tmpl"))


@pytest.mark.parametrize("template", ["static-site", "node-library", "vite-react", "python-package"])
def test_every_template_renders_with_its_names(tmp_path, template):
    root, files = scaffold.create(str(tmp_path), template, "my-app", "My App")
    assert os.path.isdir(root) and files
    for rel in files:
        text = (Path(root) / rel).read_text(encoding="utf-8")
        assert "{{" not in text, rel
    if template == "python-package":
        assert (Path(root) / "my_app" / "__init__.py").exists() and "tests/test_greet.py" in files
    assert not [f for f in files if f.endswith(".tmpl")]
    if template in ("static-site", "vite-react"):
        index = (Path(root) / ("public/index.html" if template == "static-site" else "index.html")).read_text()
        assert "My App" in index
    assert (Path(root) / ".gitignore").exists()


@pytest.mark.parametrize("name, title", [("My App", None), ("../x", None), ("a/b", None), ("", None),
                                         ("ok", "<script>"), ("ok", 'a"b'), ("ok", "{{name}}")])
def test_bad_names_and_titles_are_refused(tmp_path, name, title):
    with pytest.raises(scaffold.TemplateError):
        scaffold.create(str(tmp_path), "static-site", name, title)


def test_a_new_project_and_its_preview(proj, ctx):
    p = coding.new_project_preview({"template": "static-site", "name": "site", "title": "Site"}, ctx)
    assert p["kind"] == "new_project" and p["path"] == "site" and "public/index.html" in p["files"]
    assert not (proj / "site").exists()
    done = coding.new_project({"template": "static-site", "name": "site", "title": "Site"}, ctx)
    assert done["path"] == "site" and done["test_command"] == "npm test" and done["port"] == 4173
    with pytest.raises(CapabilityError, match="already exists"):
        coding.new_project_preview({"template": "static-site", "name": "site"}, ctx)
    with pytest.raises(CapabilityError, match="no template"):
        coding.new_project_preview({"template": "nope", "name": "x"}, ctx)


# ------------------------------------------------------------------ commands


def test_a_test_command_preview_names_the_command_and_where(proj, ctx):
    p = coding.test_preview({}, ctx)
    assert p == {"kind": "command", "command": "python -m unittest", "cwd": ".", "where": "host"}
    given = coding.test_preview({"command": "python -m unittest -v tests.test_app"}, ctx)
    assert given["command"] == "python -m unittest -v tests.test_app"
    with pytest.raises(CapabilityError, match="NUL"):
        coding.test_preview({"command": "python -m unittest\0"}, ctx)
    inst = coding.install_preview({"packages": ["httpx"]}, ctx)
    assert inst["command"] in ("uv add httpx", "python -m pip install httpx")
    with pytest.raises(CapabilityError, match="no format command"):
        coding.format_preview({}, ctx)


def test_the_tests_run_in_the_project_and_report_whether_they_passed(proj, ctx):
    command = f'"{sys.executable}" -m unittest'
    ctx.preview = {"kind": "command", "command": command}
    got = asyncio.run(coding.test({"command": command}, ctx))
    assert got["passed"] and got["exit_code"] == 0 and "OK" in got["output"]
    (proj / "app.py").write_text(APP.replace('"hello "', '"bye "'))
    failed = asyncio.run(coding.test({"command": command}, ctx))
    assert not failed["passed"] and "FAILED" in failed["output"]


def test_a_command_other_than_the_approved_one_does_not_run(proj, ctx):
    ctx.preview = {"kind": "command", "command": "python -m unittest -v"}
    with pytest.raises(CapabilityError) as e:
        asyncio.run(coding.test({"command": "python -m unittest"}, ctx))
    assert e.value.type == "ApprovalStale"


# ------------------------------------------------------------------ language servers


@pytest.fixture
def fake_lsp(tmp_path, monkeypatch):
    log = tmp_path / "lsp.log"
    monkeypatch.setattr(lsp, "_servers", {})
    monkeypatch.setattr(lsp, "_clients", {})
    lsp.register(["python"], [sys.executable, str(HERE / "fake_lsp.py"), str(log)])
    yield log
    lsp.stop_all()


def test_definition_and_references_from_the_language_server(proj, ctx, fake_lsp):
    coding.read({"path": "app.py"}, ctx)
    d = coding.definition({"name": "greet", "file": "app.py", "line": 11}, ctx)
    assert d["source"] == "language server"
    assert d["definitions"][0]["path"] == "app.py" and d["definitions"][0]["line"] == 6
    assert d["definitions"][0]["text"] == "def greet(name):"
    refs = coding.references({"name": "greet", "file": "app.py", "line": 6}, ctx)
    assert refs["source"] == "language server" and [r["line"] for r in refs["references"]] == [6, 11]
    with pytest.raises(CapabilityError, match="not on line"):
        coding.definition({"name": "greet", "file": "app.py", "line": 1}, ctx)
    assert "initialize" in fake_lsp.read_text()


def test_rename_and_diagnostics_from_the_language_server(proj, ctx, fake_lsp):
    p = coding.rename_symbol_preview({"name": "shout", "new_name": "yell", "file": "app.py", "line": 10}, ctx)
    assert "+def yell(name):" in p["diff"] and p["path"] == "1 file"
    coding.rename_symbol({"name": "shout", "new_name": "yell", "file": "app.py", "line": 10}, ctx)
    assert "def yell(name)" in (proj / "app.py").read_text()
    (proj / "app.py").write_text(APP + "BAD = 1\n")
    got = coding.diagnostics({"path": "app.py"}, ctx)
    assert got["source"] == "language server" and got["errors"] == 1
    assert got["diagnostics"][0] == {"path": "app.py", "line": 12, "column": 1, "severity": "error",
                                     "message": "BAD is not allowed", "source": "fake 1"}


def test_a_language_server_that_cannot_start_leaves_the_index_to_answer(proj, ctx, monkeypatch):
    monkeypatch.setattr(lsp, "_servers", {})
    monkeypatch.setattr(lsp, "_clients", {})
    lsp.register(["python"], [str(proj / "no-such-server")])
    d = coding.definition({"name": "greet", "file": "app.py", "line": 11}, ctx)
    assert d["source"] == "index"


def test_lsp_edits_count_utf16_units():
    text = "a = '😀'; greet()\n"
    col = len("a = '😀'; ".encode("utf-16-le")) // 2
    edits = [{"range": {"start": {"line": 0, "character": col}, "end": {"line": 0, "character": col + 5}},
              "newText": "hello"}]
    assert lsp.apply_edits(text, edits) == "a = '😀'; hello()\n"


# ------------------------------------------------------------------ the manifests


def test_every_code_git_and_process_tool_is_implemented_and_what_waits_for_approval_has_a_preview():
    import importlib

    from ael.policy import ALWAYS_APPROVED, COMMAND_CAPABILITIES

    names = [n for n in REG.names() if n.startswith(("code.", "git.", "process."))]
    assert len([n for n in names if n.startswith("code.")]) == 25 and len([n for n in names if n.startswith("git.")]) == 13
    for name in names:
        spec = REG.resolve(name)
        module, fn = spec.implementation.split(":")
        mod = importlib.import_module(module)
        assert callable(getattr(mod, fn)), name
        if spec.effect != "read":
            assert spec.permissions, name
        if name in COMMAND_CAPABILITIES or (name in ALWAYS_APPROVED and name != "git.commit"):
            assert callable(getattr(mod, fn + "_preview", None)), name
