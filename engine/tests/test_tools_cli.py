"""`ael tools search | describe | index | eval`."""
import json
from pathlib import Path

from ael.cli import main

PACKS = Path(__file__).resolve().parents[2] / "packs"


def run(capsys, *argv):
    code = main(list(argv))
    out, err = capsys.readouterr()
    return code, out, err


def test_search_without_a_policy_leaves_no_file(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    code, out, _ = run(capsys, "tools", "search", "rename", "a", "file", "--limit", "3")
    assert code == 0 and out.splitlines()[0].startswith("filesystem.move") and "by keyword" in out
    assert not (tmp_path / ".ael").exists()
    code, out, _ = run(capsys, "tools", "search", "--keyword-only", "--json", "zip", "the", "reports")
    data = json.loads(out)
    assert code == 0 and data["mode"] == "keyword" and data["results"][0]["name"] == "filesystem.zip"


def test_search_with_a_policy_keeps_the_index_beside_it(tmp_path, monkeypatch, capsys):
    (tmp_path / "ael.toml").write_text("[permissions]\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    assert run(capsys, "tools", "index")[0] == 0
    assert (tmp_path / ".ael" / "tools-index.sqlite3").is_file()
    code, out, _ = run(capsys, "tools", "index", "--json")
    status = json.loads(out)
    assert code == 0 and status["tools"] > 80 and status["model"] is None and status["by_source"]["builtin"] > 80


def test_filters_describe_and_errors(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    code, out, _ = run(capsys, "tools", "search", "--domain", "git")
    assert code == 0 and [line.split()[0] for line in out.splitlines()[:3]] == ["git.commit", "git.diff", "git.status"]
    assert "3 tools, by name" in out
    code, _, err = run(capsys, "tools", "search", "x", "--domain", "nowhere")
    assert code == 1 and "unknown domain nowhere" in err
    code, out, _ = run(capsys, "tools", "describe", "filesystem.unzip")
    assert code == 0 and "use when:" in out and "to: Path" in out
    code, out, _ = run(capsys, "tools", "describe", "filesystem.unzip", "--json")
    assert json.loads(out)["verb"] == "transform"
    code, _, err = run(capsys, "tools", "describe", "nope.tool")
    assert code == 1 and "unknown tool" in err
    code, out, _ = run(capsys, "tools", "search", "qqqzzzxxx")
    assert code == 1 and "no tool matches" in out


def test_eval(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    code, out, _ = run(capsys, "tools", "eval", "--keyword-only", "--json", "--packs", str(PACKS))
    report = json.loads(out)
    assert code == 0 and report["mode"] == "keyword" and report["recall"]["@10"] >= 0.9 and report["tasks"] >= 25
    code, out, _ = run(capsys, "tools", "eval", "--keyword-only")
    assert code == 0 and "recall@1" in out and "held-out tasks" in out
