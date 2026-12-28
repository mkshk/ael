"""The coding eval (ael.codeeval): its tasks, the agent's workflow, and that nothing it runs runs on this computer."""
import shutil
import subprocess

import pytest

from ael import codeeval
from ael.capabilities import Registry
from ael.checker import check_source
from ael.policy import WORKSPACE_SCOPES

REG = Registry.default()


def test_the_tasks_load_and_each_has_failing_tests_it_restores():
    tasks = codeeval.load_tasks()
    assert len(tasks) == 10 and {t["category"] for t in tasks} == {"fix", "feature"}
    for t in tasks:
        assert "{dir}" in t["objective"] and t["tests"]
        assert all(rel in t["fixture"] for rel in t["tests"]), t["id"]
        assert "pyproject.toml" in t["fixture"] and "tests/__init__.py" in t["fixture"]


def test_a_task_set_must_have_unique_ids(tmp_path):
    path = tmp_path / "set.json"
    path.write_text('{"tasks": [{"id": "a", "objective": "x", "tests": ["t"]}, {"id": "a", "objective": "y", '
                    '"tests": ["t"]}]}')
    with pytest.raises(ValueError, match="unique id"):
        codeeval.load_tasks(str(path))


def test_the_agent_s_workflow_compiles_with_the_code_tools_on_the_task_folder_only():
    task = codeeval.load_tasks()[0]
    src = codeeval.agent_source({**task, "objective": task["objective"].replace("{dir}", "/work/x")})
    checked = check_source(src, REG)
    assert checked.ok, [(d.code, d.message) for d in checked.diagnostics.errors]
    for scope in WORKSPACE_SCOPES:
        assert f"{scope}: [input.dir]" in src
    tools = next(line for line in src.splitlines() if line.strip().startswith("tools:"))
    assert "code.test" in tools and "terminal.run" not in tools and "budget { turns: 16 }" in src


def test_without_the_container_runtime_or_its_image_the_eval_stops_before_running_anything(monkeypatch):
    monkeypatch.setattr(shutil, "which", lambda name: None)
    with pytest.raises(codeeval.EvalUnavailable, match="container"):
        codeeval.check_runtime("docker", "python:3.12-slim")


def test_a_missing_image_is_never_pulled(monkeypatch):
    calls = []
    monkeypatch.setattr(shutil, "which", lambda name: "/usr/bin/" + name)

    def fake_run(argv, **kw):
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 1, b"", b"No such image")

    monkeypatch.setattr(subprocess, "run", fake_run)
    with pytest.raises(codeeval.EvalUnavailable, match="never pulls"):
        codeeval.check_runtime("docker", "python:3.12-slim")
    assert calls == [["docker", "image", "inspect", "python:3.12-slim"]]


def test_grading_puts_the_tests_back_and_runs_them_without_network_or_pulls(tmp_path, monkeypatch):
    task = codeeval.load_tasks()[0]
    folder = tmp_path / task["id"]
    for rel, text in task["fixture"].items():
        (folder / rel).parent.mkdir(parents=True, exist_ok=True)
        (folder / rel).write_text(text)
    rel = task["tests"][0]
    (folder / rel).write_text("# the agent emptied the tests\n")
    seen = []

    def fake_run(argv, **kw):
        seen.append(argv)
        return subprocess.CompletedProcess(argv, 0, b"OK\n", b"")

    monkeypatch.setattr(subprocess, "run", fake_run)
    passed, out = codeeval.grade(task, folder, "docker", "python:3.12-slim")
    assert passed and "OK" in out
    assert (folder / rel).read_text() == task["fixture"][rel]
    argv = seen[0]
    for flag in (["--pull", "never"], ["--network", "none"], ["--volume", f"{folder}:/workspace"]):
        i = argv.index(flag[0])
        assert argv[i:i + 2] == flag
    assert argv[-3:] == ["sh", "-c", "python -m unittest"]


@pytest.mark.skipif(shutil.which("docker") is None, reason="docker is not installed here")
def test_the_eval_s_approver_refuses_commands_on_this_computer(tmp_path, monkeypatch):
    """The eval approves diffs and container commands; a command whose card says `host` is refused."""
    import ael.codeeval as ce

    captured = {}
    real = ce.Runtime

    class Spy(real):
        def __init__(self, doc, bindings, opts):
            captured["approver"] = opts.approver
            raise RuntimeError("stop here")

    monkeypatch.setattr(ce, "Runtime", Spy)
    task = codeeval.load_tasks()[0]
    from ael.policy import Policy

    policy = Policy.from_dict({"models": {"url": "http://127.0.0.1:9", "roles": {"agent": "m:1"}}}, base="/",
                              source="t")
    r = ce.run_task(task, REG, policy, tmp_path, finder=None, runtime="docker", image="python:3.12-slim")
    assert "stop here" in (r.error or "")
    approve = captured["approver"]
    assert approve({"preview": {"kind": "diff", "diff": "+x"}})
    assert approve({"preview": {"kind": "command", "command": "python -m unittest", "where": "container python"}})
    assert not approve({"preview": {"kind": "command", "command": "python -m unittest", "where": "host"}})
