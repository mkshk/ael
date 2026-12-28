"""The code index (ael.code.index), its languages (ael.code.langs) and the repo map (ael.code.repomap)."""
import os
import shutil
import time

import pytest

from ael.code import index as code_index
from ael.code import langs, repomap
from ael.code.index import CodeIndex

ts = pytest.importorskip("tree_sitter", reason="the code extra (tree-sitter) is not installed")

PY_LIB = '''"""A library."""
LIMIT = 10


class Cart:
    def __init__(self):
        self.items = []

    def total(self):
        return sum_prices(self.items)


def sum_prices(items):
    return sum(i.price for i in items)
'''
PY_APP = '''from lib import Cart, sum_prices


def main():
    cart = Cart()
    print(cart.total(), sum_prices([]))
'''
TS = '''export interface Item { price: number }
export type Id = string
export function add(a: number, b: number): number { return a + b }
export class Basket {
  total(items: Item[]): number { return items.reduce((s, i) => add(s, i.price), 0) }
}
const greet = (name: string) => `hi ${name}`
'''


def write(root, files):
    for rel, text in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(text, bytes):
            p.write_bytes(text)
        else:
            p.write_text(text, encoding="utf-8")


@pytest.fixture
def project(tmp_path):
    root = tmp_path / "proj"
    write(root, {"lib.py": PY_LIB, "app.py": PY_APP, "web/basket.ts": TS, "README.md": "# Proj\n\nHello.\n",
                 "node_modules/dep/index.js": "function hidden() {}\n", "dist/out.js": "function built() {}\n",
                 ".gitignore": "secret.txt\nlogs/\n", "secret.txt": "x", "logs/a.log": "y",
                 "img.bin": b"\x89PNG\0\0\0binary"})
    return root


def idx_for(tmp_path, root):
    return CodeIndex.at(tmp_path / "base", str(root))


# ------------------------------------------------------------------ languages


def test_languages_by_extension():
    assert langs.language_of("a/b.py") == "python" and langs.language_of("x.TSX") == "tsx"
    assert langs.language_of("x.mjs") == "javascript" and langs.language_of("x.md") == "markdown"
    assert langs.language_of("Makefile") is None


@pytest.mark.parametrize("name", sorted(langs.GRAMMARS))
def test_every_grammar_loads_with_its_tags_query(name):
    g = langs.grammar(name)
    assert g is not None and g.query.pattern_count > 0


@pytest.mark.parametrize("ext,source,want", [
    ("py", "def f():\n    pass\nclass C:\n    def m(self): pass\n", {("f", "function"), ("C", "class"), ("m", "function")}),
    ("ts", TS, {("Item", "interface"), ("Id", "type"), ("add", "function"), ("Basket", "class"), ("total", "method"),
                ("greet", "function")}),
    ("go", "package m\nfunc Run() {}\ntype T struct{}\nfunc (t T) Do() {}\n", {("Run", "function"), ("T", "type"), ("Do", "method")}),
    ("rs", "fn run() {}\nstruct S;\nimpl S { fn go(&self) {} }\n", {("run", "function"), ("S", "class"), ("go", "method")}),
    ("sh", "deploy() {\n  echo hi\n}\ndeploy\n", {("deploy", "function")}),
])
def test_definitions_per_language(ext, source, want):
    defs, refs = code_index.symbols(langs.grammar(langs.language_of(f"x.{ext}")), source.encode())
    got = {(d["name"], d["kind"]) for d in defs}
    assert want <= got, got


def test_member_uses_are_marked():
    _, refs = code_index.symbols(langs.grammar("python"), b"x.append(1)\nrun()\n")
    kinds = {r["name"]: r["kind"] for r in refs}
    assert kinds["append"] == "member" and kinds["run"] == "call"


# ------------------------------------------------------------------ the index


def test_update_lists_parses_and_skips(tmp_path, project):
    idx = idx_for(tmp_path, project)
    got = idx.update()
    files = {f["path"] for f in idx.files()}
    assert {"lib.py", "app.py", "web/basket.ts", "README.md", ".gitignore", "img.bin"} <= files
    assert not any(p.startswith(("node_modules/", "dist/", "logs/")) for p in files) and "secret.txt" not in files
    assert got["added"] == len(files) and got["parsed"] == 3 and got["root_hash"]
    st = idx.status()
    assert st["parsed"] == 3 and st["symbols"] > 5 and st["languages"]["python"] == 2


def test_update_without_ripgrep_reads_the_gitignore(tmp_path, project, monkeypatch):
    monkeypatch.setattr(code_index, "ripgrep", lambda: None)
    idx = idx_for(tmp_path, project)
    idx.update()
    files = {f["path"] for f in idx.files()}
    assert "secret.txt" not in files and not any(p.startswith(("logs/", "node_modules/")) for p in files)
    assert "lib.py" in files


def test_unchanged_files_are_not_read_again_and_the_root_hash_follows_content(tmp_path, project):
    idx = idx_for(tmp_path, project)
    first = idx.update()
    again = idx.update()
    assert again["added"] == again["changed"] == again["removed"] == again["parsed"] == 0
    assert again["root_hash"] == first["root_hash"]
    web = idx.folder_hash("web")
    (project / "lib.py").write_text(PY_LIB + "\n\ndef extra():\n    return 1\n")
    changed = idx.update()
    assert changed["changed"] == 1 and changed["root_hash"] != first["root_hash"]
    assert idx.folder_hash("web") == web  # a folder with no change keeps its hash
    assert idx.definitions("extra")[0]["path"] == "lib.py"
    (project / "app.py").unlink()
    gone = idx.update()
    assert gone["removed"] == 1 and not idx.references("Cart")


def test_touching_a_file_without_changing_it_does_not_reparse(tmp_path, project):
    idx = idx_for(tmp_path, project)
    idx.update()
    later = time.time() + 5
    os.utime(project / "lib.py", (later, later))
    got = idx.update()
    assert got["changed"] == 0 and got["parsed"] == 0


def test_two_trees_with_the_same_files_have_the_same_root_hash(tmp_path, project):
    copy = tmp_path / "copy"
    shutil.copytree(project, copy)
    assert idx_for(tmp_path, project).update()["root_hash"] == idx_for(tmp_path, copy).update()["root_hash"]


def test_queries(tmp_path, project):
    idx = idx_for(tmp_path, project)
    idx.update()
    assert idx.symbols("cart")[0]["name"] == "Cart"
    assert [d["path"] for d in idx.definitions("sum_prices")] == ["lib.py"]
    refs = {r["path"] for r in idx.references("sum_prices")}
    assert refs == {"lib.py", "app.py"}
    outline = idx.outline("lib.py")
    total = next(o for o in outline if o["name"] == "total")
    assert total["parent"] == "Cart" and total["depth"] == 1
    assert idx.status()["not_parsed"] == []


def test_a_link_that_leads_out_of_the_folder_is_skipped(tmp_path, project):
    outside = tmp_path / "outside.py"
    outside.write_text("def secret():\n    pass\n")
    try:
        (project / "leak.py").symlink_to(outside)
    except OSError:
        pytest.skip("no symbolic links here")
    idx = idx_for(tmp_path, project)
    idx.update()
    assert "leak.py" not in {f["path"] for f in idx.files()} and not idx.definitions("secret")


def test_the_index_file_is_private(tmp_path, project):
    idx = idx_for(tmp_path, project)
    idx.update()
    if os.name != "nt":
        assert oct(os.stat(idx.db).st_mode)[-3:] == "600"


def test_chunks_follow_definitions_and_their_text(tmp_path, project):
    idx = idx_for(tmp_path, project)
    idx.update()
    pending = idx.pending_chunks("m", 100)
    names = {c["name"] for c in pending}
    assert {"Cart", "sum_prices", "main"} <= names and "" in names  # README.md: a text chunk
    idx.store_chunks("m", [(c, b"\0\0\x80?") for c in pending])
    assert idx.pending_chunks("m", 100) == []
    (project / "app.py").write_text(PY_APP + "\n\ndef other():\n    return 2\n")
    idx.update()
    again = idx.pending_chunks("m", 100)
    assert [c["name"] for c in again] == ["other"]  # the unchanged chunks keep their embeddings


# ------------------------------------------------------------------ the repo map


def test_pagerank_sums_to_one_and_favours_what_is_used():
    rank = repomap.pagerank(["a", "b", "c"], {("a", "c"): 1.0, ("b", "c"): 1.0})
    assert abs(sum(rank.values()) - 1) < 1e-6 and rank["c"] > rank["a"]
    personal = repomap.pagerank(["a", "b", "c"], {("a", "c"): 1.0}, {"b": 1.0})
    assert personal["b"] > personal["a"]


def test_the_map_ranks_the_used_library_first_within_the_budget(tmp_path, project):
    idx = idx_for(tmp_path, project)
    idx.update()
    m = repomap.build(idx, budget=400)
    assert m["files"][0]["path"] == "lib.py" and m["characters"] <= 400
    assert "lib.py:" in m["text"] and "class Cart" in m["text"]
    focused = repomap.build(idx, focus=["web/basket.ts"], budget=2000)
    assert focused["files"][0]["path"] == "web/basket.ts"
