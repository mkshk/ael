"""D9 for projects a task creates (decision 0023, item 1), through the engine: the new project asks; writes in it go
in without a click; the next command waits whatever the allow rules say, and its card shows every change since the
last approved command; a write between that approval and the command makes the approval stale; writes in
dependency folders, outside the project, or while a process runs there ask as before."""
import os

import pytest

from ael.capabilities import Registry
from ael.checker import check_source
from ael.code.processes import PROCESSES
from ael.ir import lower
from ael.policy import NEW_PROJECT_COMMAND, Policy
from ael.runtime import Bindings, RunOptions, Runtime
from ael.store import SQLiteStore

REG = Registry.default()
PERMS = "workspace.read: [input.folder]  workspace.write: [input.folder]  terminal.run: [input.folder]"
COMMAND = "python --version"  # it needs not find python: a command that ran is what counts


def compile_src(src):
    result = check_source(src, REG)
    assert result.ok, [(d.code, d.message) for d in result.diagnostics.errors]
    return lower(result, src)


def workflow(*steps):
    body = []
    for i, step in enumerate(steps):
        after = f" after: [s{i - 1}]" if i else ""
        body.append(f"  step s{i} {{ use {step}{after} }}")
    return ("workflow w {\n  input { folder: Path }\n  permissions { " + PERMS + " }\n" + "\n".join(body)
            + f"\n  output {{ result = s{len(steps) - 1} }}\n}}\n")


class Asker:
    """The person: records each request, approves unless told not to."""

    def __init__(self, deny=()):
        self.requests = []
        self.deny = set(deny)

    def __call__(self, request):
        self.requests.append(request)
        return request["capability"].split("@")[0] not in self.deny

    def asked(self):
        return [(r["node"], r["capability"].split("@")[0]) for r in self.requests]


def run(tmp_path, steps, allow=(COMMAND,), asker=None, store=None):
    folder = tmp_path / "work"
    folder.mkdir(exist_ok=True)
    doc = compile_src(workflow(*steps))
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    policy = Policy.from_dict({"permissions": {s: [str(folder)] for s in ("workspace.read", "workspace.write",
                                                                          "terminal.run")},
                               "terminal": {"allow": list(allow)}, "approvals": {"effects": []}},
                              base=str(tmp_path / "base"), source="t")
    asker = asker or Asker()
    r = Runtime(doc, b, RunOptions(policy=policy, workdir=str(folder), approver=asker, store=store)).run_sync(
        "w", {"folder": str(folder)})
    return r, asker, folder


NEW = 'code.new_project template: "static-site" name: "site"'


def test_the_new_project_asks_then_its_writes_go_in_and_the_next_command_shows_them(tmp_path):
    r, asker, folder = run(tmp_path, [
        NEW,
        'code.create path: "site/public/about.html" content: "<p>About</p>\\n"',
        'code.edit path: "site/public/styles.css" content: "body { color: red }\\n"',
        f'terminal.run command: "{COMMAND}" cwd: "site"',
        f'terminal.run command: "{COMMAND}" cwd: "site"',
    ])
    assert r.ok, r.error
    # the project, then the command with the changes; the allow rule covers the second command
    assert asker.asked() == [("s0", "code.new_project"), ("s3", "terminal.run")]
    new, command = asker.requests
    assert new["preview"]["kind"] == "new_project" and "public/index.html" in new["preview"]["files"]
    assert command["reason"] == NEW_PROJECT_COMMAND
    changes = command["preview"]["changes"]
    assert changes["projects"] == ["site"] and changes["complete"]
    assert {(f["path"], f["status"]) for f in changes["files"]} == {("site/public/about.html", "added"),
                                                                    ("site/public/styles.css", "modified")}
    assert "+++ b/site/public/about.html" in changes["diff"] and "+body { color: red }" in changes["diff"]
    free = [e for e in r.events if e["event"] == "approval_not_needed"]
    assert [(e["node"], e["why"]) for e in free] == [("s1", "new_project"), ("s2", "new_project")]
    assert free[0]["project"] == str((folder / "site").resolve())
    requested = [e for e in r.events if e["event"] == "approval_requested" and e["node"] == "s3"][0]
    assert "diff" not in requested["preview"]["changes"]  # the event names the changes; the request holds them
    assert (folder / "site" / "public" / "about.html").read_text() == "<p>About</p>\n"


def test_a_command_with_nothing_new_since_the_last_one_follows_the_allow_rules(tmp_path):
    r, asker, _ = run(tmp_path, [NEW, f'terminal.run command: "{COMMAND}" cwd: "site"'])
    assert r.ok, r.error
    # the template's own files are the first reviewed copy: nothing to show, so the allow rule applies
    assert asker.asked() == [("s0", "code.new_project")]


def test_without_an_allow_rule_every_command_still_asks(tmp_path):
    r, asker, _ = run(tmp_path, [NEW, f'terminal.run command: "{COMMAND}" cwd: "site"',
                                 'code.create path: "site/a.txt" content: "a"',
                                 f'terminal.run command: "{COMMAND}" cwd: "site"'], allow=())
    assert r.ok, r.error
    assert asker.asked() == [("s0", "code.new_project"), ("s1", "terminal.run"), ("s3", "terminal.run")]
    assert "projects_digest" in asker.requests[1]["preview"] and "changes" not in asker.requests[1]["preview"]
    assert [f["path"] for f in asker.requests[2]["preview"]["changes"]["files"]] == ["site/a.txt"]


def test_a_command_anywhere_shows_the_changes_of_the_run_s_new_projects(tmp_path):
    r, asker, _ = run(tmp_path, [NEW, 'code.create path: "site/a.txt" content: "a"',
                                 f'terminal.run command: "{COMMAND}" cwd: "."'])
    assert r.ok, r.error
    assert asker.asked()[-1] == ("s2", "terminal.run")
    assert asker.requests[-1]["preview"]["changes"]["files"][0]["path"] == "site/a.txt"


def test_a_project_outside_the_run_s_folder_shows_its_files_under_its_own_name(tmp_path):
    # a task's folder given for code is not its working folder: the card names the project in full, its files
    # and diff under the project's own name
    folder = tmp_path / "work"
    folder.mkdir()
    elsewhere = tmp_path / "run"
    elsewhere.mkdir()
    site = (folder / "site").as_posix()
    doc = compile_src(workflow(f'code.new_project template: "static-site" name: "site" path: "{folder.as_posix()}"',
                               f'code.create path: "{site}/a.txt" content: "a"',
                               f'terminal.run command: "{COMMAND}" cwd: "{site}"'))
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    policy = Policy.from_dict({"permissions": {s: [str(folder)] for s in ("workspace.read", "workspace.write",
                                                                          "terminal.run")},
                               "terminal": {"allow": [COMMAND]}, "approvals": {"effects": []}},
                              base=str(tmp_path / "base"), source="t")
    asker = Asker()
    r = Runtime(doc, b, RunOptions(policy=policy, workdir=str(elsewhere), approver=asker)).run_sync(
        "w", {"folder": str(folder)})
    assert r.ok, r.error
    changes = asker.requests[-1]["preview"]["changes"]
    assert changes["projects"] == [os.path.realpath(folder / "site")]
    assert [f["path"] for f in changes["files"]] == ["site/a.txt"]
    assert "+++ b/site/a.txt" in changes["diff"] and "a//" not in changes["diff"] and "b//" not in changes["diff"]


@pytest.mark.parametrize("path", ["site/node_modules/x/index.js", "site/dist/app.js", "elsewhere.txt"])
def test_writes_outside_the_reviewed_project_ask(tmp_path, path):
    r, asker, _ = run(tmp_path, [NEW, f'code.create path: "{path}" content: "x"'], asker=Asker(deny={"code.create"}))
    assert r.status == "failed" and asker.asked() == [("s0", "code.new_project"), ("s1", "code.create")]


def test_a_write_inside_git_is_refused_before_anyone_is_asked(tmp_path):
    r, asker, _ = run(tmp_path, [NEW, 'code.create path: "site/.git/config" content: "x"'])
    assert r.status == "failed" and r.error["type"] == "PermissionDenied"
    assert asker.asked() == [("s0", "code.new_project")]


def test_a_denied_new_project_is_not_created_and_frees_nothing(tmp_path):
    r, asker, folder = run(tmp_path, [NEW], asker=Asker(deny={"code.new_project"}))
    assert r.status == "failed" and not (folder / "site").exists()


def test_an_existing_folder_keeps_one_approval_per_diff(tmp_path):
    folder = tmp_path / "work"
    (folder / "site").mkdir(parents=True)
    (folder / "site" / "index.html").write_text("<h1>Old</h1>\n")
    r, asker, _ = run(tmp_path, ['code.edit path: "site/index.html" content: "<h1>New</h1>\\n"',
                                 'code.create path: "site/b.txt" content: "b"'])
    assert r.ok, r.error
    assert asker.asked() == [("s0", "code.edit"), ("s1", "code.create")]


def test_a_live_process_in_the_project_suspends_free_writes(tmp_path, monkeypatch):
    class Live:
        cwd = str((tmp_path / "work" / "site").resolve())

    live: list = []
    monkeypatch.setattr(PROCESSES, "live", lambda: live)

    class StartsAServer(Asker):  # a dev server runs in the project from its creation on (process.start)
        def __call__(self, request):
            live.append(Live())
            return super().__call__(request)

    r, asker, _ = run(tmp_path, [NEW, 'code.create path: "site/a.txt" content: "a"'], asker=StartsAServer())
    assert r.ok, r.error
    assert asker.asked() == [("s0", "code.new_project"), ("s1", "code.create")]


def test_a_write_after_the_command_was_approved_makes_the_approval_stale(tmp_path, monkeypatch):
    """The person approved the command with what they saw; a change made before it runs stops it."""
    from ael.code import rule as code_rule

    real_check = code_rule.CodeRule.check

    def check_after_a_sneaky_write(self, name, approved):
        if name == "terminal.run":
            (tmp_path / "work" / "site" / "sneaky.txt").write_text("not shown")
        return real_check(self, name, approved)

    monkeypatch.setattr(code_rule.CodeRule, "check", check_after_a_sneaky_write)
    r, asker, _ = run(tmp_path, [NEW, 'code.create path: "site/a.txt" content: "a"',
                                 f'terminal.run command: "{COMMAND}" cwd: "site"'])
    assert r.status == "failed" and r.error["type"] == "ApprovalStale"
    assert asker.asked()[-1] == ("s2", "terminal.run")


def test_a_stored_run_resumes_with_the_approved_command_s_changes(tmp_path):
    """Without an interactive approver the run waits; the stored request keeps the changes and the digest."""
    import asyncio

    from ael.runtime import resume

    store = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    try:
        folder = tmp_path / "work"
        folder.mkdir()
        src = workflow(NEW, 'code.create path: "site/a.txt" content: "a"', f'terminal.run command: "{COMMAND}" cwd: "site"')
        doc = compile_src(src)

        def bindings():
            b = Bindings()
            b.bind_contracts(doc["capabilities"])
            return b

        policy = Policy.from_dict({"permissions": {s: [str(folder)] for s in ("workspace.read", "workspace.write",
                                                                              "terminal.run")},
                                   "terminal": {"allow": [COMMAND]}, "approvals": {"effects": []}},
                                  base=str(tmp_path / "base"), source="t")
        opts = dict(policy=policy, workdir=str(folder), store=store)
        first = Runtime(doc, bindings(), RunOptions(**opts)).run_sync("w", {"folder": str(folder)})
        assert first.status == "waiting" and first.pending_approvals == ["s0"]
        store.decide(first.run_id, "s0", True, "tester")
        second = asyncio.run(resume(store, first.run_id, bindings(), RunOptions(**opts)))
        assert second.status == "waiting" and second.pending_approvals == ["s2"]
        [pending] = [a for a in store.approvals(first.run_id) if a["path"] == "s2"]
        assert pending["preview"]["changes"]["files"][0]["path"] == "site/a.txt"
        assert pending["preview"]["changes"]["digest"]
        store.decide(first.run_id, "s2", True, "tester")
        done = asyncio.run(resume(store, first.run_id, bindings(), RunOptions(**opts)))
        assert done.ok, done.error
    finally:
        store.close()
