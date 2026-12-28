"""Packs, tables, desktop jobs, the plan's steps and tool versions in `ael serve` (decision 0015), over real HTTP."""
from __future__ import annotations

import base64
import hashlib
import http.client
import json
import threading

import pytest

pytest.importorskip("starlette")
pytest.importorskip("uvicorn")

from test_packs import make_pack  # noqa: E402
from test_serve import KEEP, SAVE, SAVE_POLICY, serve, start_run, wait_for_approval  # noqa: E402,F401

from ael.cli import main  # noqa: E402
from ael.packs import build, read_folder  # noqa: E402

TAG_MOCKS = {"table.upsert": {"result": {"table": "notes", "key": "Hello", "created": True, "row": {"tagged": True}}}}


def install(client, folder) -> dict:
    status, _, report = client.post("/v1/packs/inspect", {"path": str(folder)})
    assert status == 200 and report["ok"], report
    status, _, data = client.post("/v1/packs/install", {"path": str(folder), "sha256": report["sha256"]},
                                  presence=True)
    assert status == 200, data
    return data


def grant(client, base: str, sha: str, permissions: str, version: str = "1.0.0") -> None:
    text = f'{base}\n[packs.notes_pack]\nversion = "{version}"\nsha256 = "{sha}"\npermissions = {{ {permissions} }}\n'
    status, _, data = client.request("PUT", "/v1/policy", {"text": text}, presence=True)
    assert status == 200, data


def run_pack(client, body: dict, *statuses: str) -> dict:
    run_id = start_run(client, {"pack": "notes_pack", **body})
    return client.wait_status(run_id, *(statuses or ("succeeded", "failed")))


# ---------------------------------------------------------------- inspecting and installing

def test_inspect_install_list_read_test_and_remove(serve, tmp_path):
    client = serve()
    folder = make_pack(tmp_path / "src")
    zipped = tmp_path / "notes.aelpack"
    zipped.write_bytes(build(folder))
    status, _, report = client.post("/v1/packs/inspect", {"path": str(zipped)})
    assert status == 200 and report["ok"] and report["installed"] is None and report["granted"] is False
    assert report["sha256"] == read_folder(folder).sha256 and report["readme"].startswith("# Notes")
    assert client.post("/v1/packs/inspect", {"path": "relative/pack"})[0] == 400
    assert client.post("/v1/packs/inspect", {"path": str(tmp_path / "missing")})[2]["error"]["code"] == "no_file"
    (tmp_path / "junk.aelpack").write_bytes(b"not a zip")
    status, _, data = client.post("/v1/packs/inspect", {"path": str(tmp_path / "junk.aelpack")})
    assert status == 422 and data["error"]["code"] == "bad_pack"

    body = {"path": str(zipped), "sha256": report["sha256"]}
    assert client.post("/v1/packs/install", body)[2]["error"]["code"] == "presence_required"
    assert client.post("/v1/packs/install", body, token="editor", presence=True)[0] == 403
    status, _, data = client.post("/v1/packs/install", {**body, "sha256": "0" * 64}, presence=True)
    assert status == 409 and "changed since it was inspected" in data["error"]["message"]
    status, _, data = client.post("/v1/packs/install", body, presence=True)
    assert status == 200 and data["id"] == "notes_pack" and data["version"] == "1.0.0"
    assert data["folder"] == str(client.profile.packs_dir / "notes_pack")

    status, _, listed = client.get("/v1/packs")
    assert status == 200 and listed["folder"] == str(client.profile.packs_dir)
    (entry,) = listed["packs"]
    assert entry["id"] == "notes_pack" and entry["ok"] and not entry["granted"] and not entry["signed"]
    assert [w["workflow"] for w in entry["workflows"]] == ["keep_note", "tag"]
    assert entry["automations"][0]["schedule"] == "0 8 * * *"
    assert client.get("/v1/packs", token="editor")[0] == 403
    status, _, again = client.post("/v1/packs/inspect", {"path": str(folder)})
    assert again["installed"]["id"] == "notes_pack"

    status, _, one = client.get("/v1/packs/notes_pack")
    assert status == 200 and one["ok"] and one["folder"] == entry["folder"]
    assert client.get("/v1/packs/Bad-Id")[0] == 404 and client.get("/v1/packs/other_pack")[0] == 404
    assert client.get("/v1/packs/notes_pack/files/prompts/title.md")[2] == {"name": "prompts/title.md",
                                                                            "text": "Hello\n"}
    assert json.loads(client.get("/v1/packs/notes_pack/files/manifest.json")[2]["text"])["id"] == "notes_pack"
    assert client.get("/v1/packs/notes_pack/files/../../policy.toml")[0] == 404

    status, _, tested = client.post("/v1/packs/notes_pack/test", {})
    assert status == 200 and tested["ok"] and [r["name"] for r in tested["results"]] == ["tags"]
    assert client.post("/v1/packs/notes_pack/test", {"test": "nope"})[0] == 404

    assert client.request("DELETE", "/v1/packs/notes_pack")[0] == 403
    assert client.request("DELETE", "/v1/packs/notes_pack", presence=True)[2] == {"removed": "notes_pack"}
    assert client.request("DELETE", "/v1/packs/notes_pack", presence=True)[0] == 404
    assert client.get("/v1/packs")[2]["packs"] == []


def test_a_pack_with_problems_is_not_installed(serve, tmp_path):
    client = serve()
    folder = make_pack(tmp_path / "src", permissions=[{"scope": "table.write", "values": ["notes"], "why": "x"}])
    status, _, report = client.post("/v1/packs/inspect", {"path": str(folder)})
    assert status == 200 and not report["ok"] and report["problems"]
    status, _, data = client.post("/v1/packs/install", {"path": str(folder), "sha256": report["sha256"]},
                                  presence=True)
    assert status == 422 and data["error"]["code"] == "bad_pack" and data["problems"]
    assert not (client.profile.packs_dir / "notes_pack").exists()


# ---------------------------------------------------------------- running a pack's workflows

PROFILE = """\
[permissions]
"filesystem.read" = ["/"]
"table.write" = ["notes"]
"""


def test_pack_runs_need_the_pack_grant_and_get_nothing_else(serve, tmp_path):
    client = serve(PROFILE)
    note = tmp_path / "note.txt"
    note.write_text("remember the milk", encoding="utf-8")
    sha = install(client, make_pack(tmp_path / "src"))["sha256"]

    status, _, data = client.post("/v1/runs", {"pack": "notes_pack", "workflow": "tag", "mode": "run"})
    assert status == 409 and data["error"]["code"] == "pack_not_granted"
    # mock and dry runs need no grant; the prompt file fills the title
    done = run_pack(client, {"workflow": "tag", "mode": "mock", "mocks": TAG_MOCKS})
    assert done["run"]["status"] == "succeeded" and done["run"]["outputs"] == {"key": "Hello"}
    assert run_pack(client, {"workflow": "tag", "mode": "dry_run"})["run"]["status"] == "succeeded"
    for body, code in [({"mode": "mock", "mocks": TAG_MOCKS}, "which_workflow"),
                       ({"workflow": "nope", "mode": "mock", "mocks": TAG_MOCKS}, "no_workflow"),
                       ({"workflow": "tag", "mode": "mock"}, "missing_fields"),
                       ({"workflow": "tag", "mode": "run", "workdir": str(tmp_path)}, "bad_request")]:
        status, _, data = client.post("/v1/runs", {"pack": "notes_pack", **body})
        assert data["error"]["code"] == code, (body, data)
    status, _, data = client.post("/v1/runs", {"pack": "other_pack", "workflow": "tag", "mode": "mock",
                                               "mocks": TAG_MOCKS})
    assert status == 404 and data["error"]["code"] == "no_pack"
    assert client.post("/v1/runs", {"pack": "notes_pack", "workflow": "tag", "mode": "run"},
                       token="editor")[0] == 403

    grant(client, PROFILE, sha, '"table.write" = ["notes"]')
    done = run_pack(client, {"workflow": "tag", "inputs": {"title": "Mine"}, "mode": "run"})
    assert done["run"]["status"] == "succeeded" and done["run"]["outputs"] == {"key": "Mine"}
    rows = client.get("/v1/tables/notes")[2]["rows"]
    assert [(r["key"], r["row"]) for r in rows] == [("Mine", {"tagged": True})]
    runs = client.get("/v1/runs")[2]["runs"]
    assert {r["run_id"]: r["pack"] for r in runs}[done["run"]["run_id"]] == "notes_pack"

    # the profile grants filesystem.read for "/", but a pack run has only the pack's grants
    failed = run_pack(client, {"workflow": "keep_note", "inputs": {"path": str(note), "title": "milk"},
                               "mode": "run"})
    assert failed["run"]["status"] == "failed" and "PermissionDenied" in json.dumps(failed["run"]["error"])
    assert "filesystem.read" in json.dumps(failed["run"]["error"])

    grant(client, PROFILE, sha, f'"table.write" = ["notes"], "filesystem.read" = [{json.dumps(str(note))}]')
    done = run_pack(client, {"workflow": "keep_note", "inputs": {"path": str(note), "title": "milk"}, "mode": "run"})
    assert done["run"]["status"] == "succeeded", done["run"].get("error")
    row = next(r for r in client.get("/v1/tables/notes")[2]["rows"] if r["key"] == "milk")
    assert row["row"] == {"text": "remember the milk"}
    (entry,) = client.get("/v1/packs")[2]["packs"]
    assert entry["granted"] and not entry["changed"] and entry["grant"]["sha256"] == sha
    assert entry["grant"]["permissions"] == {"table.write": ["notes"], "filesystem.read": [str(note)]}


def test_a_changed_pack_is_refused_until_it_is_granted_again(serve, tmp_path):
    base = PROFILE + '\n[approvals]\ncapabilities = ["table.upsert"]\n'
    client = serve(base)
    sha = install(client, make_pack(tmp_path / "src"))["sha256"]
    grant(client, base, sha, '"table.write" = ["notes"]')
    waiting = start_run(client, {"pack": "notes_pack", "workflow": "tag", "mode": "run"})
    request = wait_for_approval(client, waiting)
    assert request["capability"].startswith("table.upsert")

    newer = install(client, make_pack(tmp_path / "newer", version="1.1.0"))
    assert newer["sha256"] != sha
    (entry,) = client.get("/v1/packs")[2]["packs"]
    assert entry["granted"] and entry["changed"] and entry["version"] == "1.1.0"
    status, _, data = client.post("/v1/runs", {"pack": "notes_pack", "workflow": "tag", "mode": "run"})
    assert status == 409 and data["error"]["code"] == "pack_changed"
    # approving the waiting run records the decision, but the run does not go on with another pack
    status, _, data = client.post(f"/v1/runs/{waiting}/approvals/{request['path']}",
                                  {"decision": "approve", "args_hash": request["args_hash"]}, presence=True)
    assert status == 409 and data["error"]["code"] == "pack_changed"
    assert client.get(f"/v1/runs/{waiting}")[2]["run"]["status"] == "waiting"

    grant(client, base, newer["sha256"], '"table.write" = ["notes"]', "1.1.0")
    status, _, data = client.post(f"/v1/runs/{waiting}/resume", {})
    assert status == 409 and "granted again since this run started" in data["error"]["message"]
    assert client.get("/v1/tables/notes")[2]["total"] == 0

    fresh = start_run(client, {"pack": "notes_pack", "workflow": "tag", "mode": "run"})
    assert wait_for_approval(client, fresh)["run_id"] == fresh
    # files changed in the installed folder: refused, even with a grant
    (client.profile.packs_dir / "notes_pack" / "prompts" / "title.md").write_text("Other\n", encoding="utf-8")
    status, _, data = client.post("/v1/runs", {"pack": "notes_pack", "workflow": "tag", "mode": "run"})
    assert status == 409 and "changed after it was installed" in data["error"]["message"]


def test_an_automation_runs_a_pack_workflow_with_the_pack_grants(serve, tmp_path):
    client = serve(PROFILE)
    sha = install(client, make_pack(tmp_path / "src"))["sha256"]
    path = client.profile.packs_dir / "notes_pack" / "workflows" / "notes.ael"
    file_sha = hashlib.sha256(path.read_bytes()).hexdigest()

    def automation(entry: str | None) -> str:
        line = f'entry = "{entry}"\n' if entry else ""
        return (f'\n[[triggers]]\nname = "tag"\nworkflow = {json.dumps(str(path))}\nsha256 = "{file_sha}"\n{line}'
                'schedule = "0 8 * * *"\n')

    client.request("PUT", "/v1/policy", {"text": PROFILE + automation("tag")}, presence=True)
    status, _, data = client.post("/v1/triggers/tag/run", {}, presence=True)
    assert status == 409 and "not granted" in data["error"]["message"]

    text = PROFILE + automation("tag")
    grant(client, text, sha, '"table.write" = ["notes"]')
    status, _, data = client.post("/v1/triggers/tag/run", {}, presence=True)
    assert status == 202, data
    done = client.wait_status(data["run_id"], "succeeded", "failed")
    assert done["run"]["status"] == "succeeded" and done["run"]["outputs"] == {"key": "Hello"}
    runs = {r["run_id"]: r for r in client.get("/v1/runs")[2]["runs"]}
    assert runs[data["run_id"]]["pack"] == "notes_pack"

    # the file holds two workflows: an automation without an entry cannot say which
    grant(client, PROFILE + automation(None), sha, '"table.write" = ["notes"]')
    status, _, data = client.post("/v1/triggers/tag/run", {}, presence=True)
    assert status == 409 and "workflow" in data["error"]["message"]


# ---------------------------------------------------------------- tables

def test_the_tables_endpoints(serve):
    client = serve()
    put = lambda key, row, **kw: client.request("PUT", f"/v1/tables/leads/rows/{key}", {"row": row, **kw})  # noqa
    assert put("example.com", {"name": "=HYPERLINK(\"http://x\")", "score": 72})[0] == 200
    assert put("other.org", {"name": "Other", "score": 40, "tags": ["a", "b"]})[0] == 200
    assert put("other.org", {"score": 90})[2]["row"] == {"name": "Other", "score": 90, "tags": ["a", "b"]}
    assert put("other.org", {"score": 91}, merge=False)[2]["row"] == {"score": 91}
    assert [(t["table"], t["rows"]) for t in client.get("/v1/tables")[2]["tables"]] == [("leads", 2)]

    status, _, page = client.get("/v1/tables/leads?order_by=score")
    assert status == 200 and page["total"] == 2 and [r["key"] for r in page["rows"]] == ["other.org", "example.com"]
    page = client.get("/v1/tables/leads?order_by=score&descending=false&limit=1")[2]
    assert [r["key"] for r in page["rows"]] == ["example.com"]
    for query in ("limit=0", "limit=x", "offset=-1", "limit=5000"):
        assert client.get(f"/v1/tables/leads?{query}")[2]["error"]["code"] == "bad_query"
    assert client.get("/v1/tables/Bad%20Name")[2]["error"]["code"] == "bad_table"

    status, headers, csv_bytes = client.get("/v1/tables/leads?format=csv")
    assert status == 200 and headers["content-type"].startswith("text/csv")
    assert headers["content-disposition"] == 'attachment; filename="leads.csv"'
    lines = csv_bytes.decode("utf-8").splitlines()
    assert lines[0] == "key,name,score,created,updated"
    assert lines[1].startswith("example.com,\"'=HYPERLINK(\"\"http://x\"\")\",72,")

    for token in ("editor", None):
        assert client.get("/v1/tables", token=token)[0] in (401, 403)
    assert client.request("DELETE", "/v1/tables/leads/rows/example.com")[2] == {"deleted": "example.com"}
    assert client.request("DELETE", "/v1/tables/leads/rows/example.com")[0] == 404
    assert client.request("DELETE", "/v1/tables/leads")[2]["error"]["code"] == "presence_required"
    assert client.request("DELETE", "/v1/tables/leads", presence=True)[2] == {"table": "leads", "deleted_rows": 1}


# ---------------------------------------------------------------- desktop jobs

DESKTOP = """\
workflow brief {
  input { text: String }
  permissions {
    notify.send: ["*"]
    filesystem.write: ["out"]
  }
  step told {
    use notify.send
    title: "Your guide is ready"
    body: input.text
  }
  step saved {
    use document.export
    text: "# Guide\\n\\n${input.text}"
    path: "out/guide.pdf"
    after: [told]
  }
  output { shown = told.shown  path = saved.path }
}
"""
DESKTOP_POLICY = """\
[permissions]
"notify.send" = ["*"]
"filesystem.write" = ["./work/out"]
"""
PDF = b"%PDF-1.4\n% a test page\n%%EOF\n"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")


class DesktopApp(threading.Thread):
    """The app's side of GET /v1/desktop/jobs: it shows notifications, prints PDFs and draws pictures, until it has
    `wanted` jobs."""

    def __init__(self, client, wanted: int):
        super().__init__(daemon=True)
        self.client, self.wanted, self.jobs, self.error = client, wanted, [], None
        self.connected = threading.Event()

    def run(self):
        try:
            conn = http.client.HTTPConnection("127.0.0.1", self.client.port, timeout=30)
            conn.request("GET", "/v1/desktop/jobs", headers={"Authorization": f"Bearer {self.client.tokens.app}"})
            resp = conn.getresponse()
            assert resp.status == 200 and resp.getheader("content-type").startswith("text/event-stream")
            # the engine takes jobs from the stream's first line on, not from its headers (a race on Python 3.11)
            assert resp.readline().decode() == ": connected\n", "the job stream did not start"
            self.connected.set()
            event = None
            while len(self.jobs) < self.wanted:
                line = resp.readline().decode()
                assert line, "the job stream closed"
                if line.startswith("event: "):
                    event = line[7:].strip()
                elif line.startswith("data: ") and event == "job":
                    job = json.loads(line[6:])
                    self.jobs.append(job)
                    if job["op"] == "pdf":
                        status, _, data = self.client.post(f"/v1/desktop/jobs/{job['id']}",
                                                           {"pdf": base64.b64encode(PDF).decode()})
                        assert status == 200, data
                    elif job["op"] == "png":
                        status, _, data = self.client.post(f"/v1/desktop/jobs/{job['id']}",
                                                           {"png": base64.b64encode(PNG).decode()})
                        assert status == 200, data
            conn.close()
        except BaseException as exc:  # reported by the test
            self.error = exc
            self.connected.set()


def test_the_app_shows_notifications_and_prints_pdfs(serve):
    client = serve(DESKTOP_POLICY)
    app = DesktopApp(client, wanted=2)
    app.start()
    assert app.connected.wait(10) and app.error is None, app.error
    run_id = start_run(client, {"source": DESKTOP, "inputs": {"text": "Five steps."}, "mode": "run"})
    done = client.wait_status(run_id, "succeeded", "failed", timeout=30)
    app.join(10)
    assert app.error is None, app.error
    assert done["run"]["status"] == "succeeded", (done["run"].get("error"), done["nodes"])
    assert done["run"]["outputs"]["shown"] is True
    notify, pdf = app.jobs
    assert notify["op"] == "notify" and notify["title"] == "Your guide is ready" and notify["run_id"] == run_id
    assert pdf["op"] == "pdf" and pdf["page_size"] == "A4" and "<h1" in pdf["html"] and "Five steps." in pdf["html"]
    assert (client.profile.workdir / "out" / "guide.pdf").read_bytes() == PDF


def test_the_app_draws_the_pictures_word_files_hold(serve):
    from ael import desktop
    client = serve()
    app = DesktopApp(client, wanted=1)
    app.start()
    assert app.connected.wait(10) and app.error is None, app.error
    svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200"/></svg>'
    assert desktop.app_desktop().png(svg, 320, 200) == PNG
    app.join(10)
    assert app.error is None, app.error
    assert app.jobs == [{"id": app.jobs[0]["id"], "op": "png", "svg": svg, "width": 320, "height": 200}]


def test_desktop_answers_are_checked_and_may_be_large(serve):
    client = serve()
    assert client.post("/v1/desktop/jobs/abcdefgh", {"pdf": "x"})[2]["error"]["code"] == "no_job"
    assert client.post("/v1/desktop/jobs/bad", {"pdf": "x"})[0] == 404
    assert client.post("/v1/desktop/jobs/abcdefgh", {})[2]["error"]["code"] == "bad_field"
    assert client.post("/v1/desktop/jobs/abcdefgh", {"error": {"code": 5}})[2]["error"]["code"] == "bad_field"
    assert client.post("/v1/desktop/jobs/abcdefgh", {"pdf": "x", "png": "x"})[2]["error"]["code"] == "bad_field"
    assert client.post("/v1/desktop/jobs/abcdefgh", {"png": "x"})[2]["error"]["code"] == "no_job"
    for token in ("editor", None):
        assert client.post("/v1/desktop/jobs/abcdefgh", {"pdf": "x"}, token=token)[0] in (401, 403)
        assert client.get("/v1/desktop/jobs", token=token)[0] in (401, 403)
    big = json.dumps({"pdf": "A" * (6 * 1024 * 1024)}).encode()
    assert client.request("POST", "/v1/desktop/jobs/abcdefgh", raw=big)[2]["error"]["code"] == "no_job"
    assert client.request("POST", "/v1/desktop/jobs/abcdefgh", raw=big, token="editor")[0] == 413
    assert client.request("POST", "/v1/check", raw=big)[0] == 413


# ---------------------------------------------------------------- the plan's steps

def test_compile_marks_each_step_against_the_policy(serve):
    client = serve(SAVE_POLICY)
    status, _, data = client.post("/v1/compile", {"source": SAVE}, token="editor")
    assert status == 200
    (step,) = data["steps"]["save"]
    assert step["id"] == "saved" and step["call"].startswith("filesystem.write") and step["effect"] == "write"
    assert step["needs"] == [{"scope": "filesystem.write", "target": '"out/hello.txt"', "literal": "out/hello.txt",
                              "granted": "granted"}]
    assert step["approval"] is True

    elsewhere = SAVE.replace('"out/hello.txt"', '"elsewhere/hello.txt"').replace('["out"]', '["elsewhere"]')
    (step,) = client.post("/v1/compile", {"source": elsewhere})[2]["steps"]["save"]
    assert step["needs"][0]["granted"] == "missing"
    (step,) = client.post("/v1/compile", {"source": KEEP})[2]["steps"]["keep"]
    assert step["needs"][0]["literal"] is None and step["needs"][0]["granted"] == "depends"
    read = SAVE.replace("filesystem.write", "filesystem.read").replace("    content: input.text\n", "")
    read = read.replace("output { path = saved.path }", "output { text = saved.content }")
    (step,) = client.post("/v1/compile", {"source": read})[2]["steps"]["save"]
    assert step["needs"][0]["granted"] == "missing" and step["approval"] is False

    client.profile.policy_path.write_text("not = [toml", encoding="utf-8")
    (step,) = client.post("/v1/compile", {"source": SAVE})[2]["steps"]["save"]
    assert step["needs"][0]["granted"] is None and step["approval"] is None


# ---------------------------------------------------------------- tool versions

def test_tool_versions_plan_list_read_and_restore(serve):
    client = serve()
    status, _, plan = client.post("/v1/tools/plan", {"name": "keep", "source": KEEP}, token="editor")
    assert status == 200 and plan == {"name": "keep", "version": "1.0.0", "previous": None, "change": "new"}
    assert client.post("/v1/tools/plan", {"name": "Bad", "source": KEEP})[0] == 400
    assert client.post("/v1/tools/plan", {"name": "keep", "source": "workflow {"})[0] == 422
    assert client.post("/v1/tools", {"name": "keep", "source": KEEP})[0] in (200, 201)
    assert client.post("/v1/tools/plan", {"name": "keep", "source": KEEP})[2]["change"] == "same"
    changed = KEEP.replace("Write a text to a file", "Write some text to a file")
    plan = client.post("/v1/tools/plan", {"name": "keep", "source": changed})[2]
    assert plan == {"name": "keep", "version": "1.0.1", "previous": "1.0.0", "change": "patch"}
    optional = KEEP.replace("input { text: String, dest: Path }", "input { text: String, dest: Path, n: Int = 1 }")
    assert client.post("/v1/tools/plan", {"name": "keep", "source": optional})[2]["change"] == "minor"
    assert client.post("/v1/tools", {"name": "keep", "source": changed})[0] in (200, 201)

    status, _, data = client.get("/v1/tools/keep/versions", token="editor")
    assert status == 200 and [(v["version"], v["current"]) for v in data["versions"]] == [("1.0.1", True),
                                                                                         ("1.0.0", False)]
    status, _, old = client.get("/v1/tools/keep/versions/1.0.0")
    assert status == 200 and old["source"] == KEEP
    assert client.get("/v1/tools/keep/versions/9.9.9")[0] == 404
    assert client.get("/v1/tools/nope/versions")[0] == 404

    assert client.post("/v1/tools/keep/restore", {"version": "1.0.0"}, token="editor")[0] == 403
    assert client.post("/v1/tools/keep/restore", {"version": "9.9.9"})[0] == 404
    status, _, restored = client.post("/v1/tools/keep/restore", {"version": "1.0.0"})
    assert status == 200 and restored["restored"] == "1.0.0" and restored["version"] == "1.0.2"
    assert client.get("/v1/tools/keep")[2]["source"] == KEEP
    assert [v["version"] for v in client.get("/v1/tools/keep/versions")[2]["versions"]] == ["1.0.2", "1.0.1",
                                                                                           "1.0.0"]


# ---------------------------------------------------------------- the CLI

def test_the_pack_command(tmp_path, capsys):
    folder = make_pack(tmp_path / "src", locked=False)
    assert main(["pack", "check", str(folder)]) != 0  # not locked yet
    capsys.readouterr()
    assert main(["pack", "lock", str(folder)]) == 0
    sha = read_folder(folder).sha256
    assert sha in capsys.readouterr().out
    assert main(["pack", "check", str(folder)]) == 0
    out = capsys.readouterr().out
    assert "workflow keep_note  [write]  filesystem.read, table.write" in out and out.strip().endswith("ok")
    assert "signature: none" in out
    assert main(["pack", "check", str(folder), "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["ok"] is True
    assert main(["pack", "test", str(folder)]) == 0
    assert "tags" in capsys.readouterr().out
    assert main(["pack", "test", str(folder), "--json"]) == 0
    assert json.loads(capsys.readouterr().out)[0]["ok"] is True
    target = tmp_path / "notes.aelpack"
    assert main(["pack", "build", str(folder), "-o", str(target)]) == 0
    assert target.read_bytes() == build(folder)
    capsys.readouterr()
    assert main(["pack", "check", str(target)]) == 0
    (folder / "README.md").write_text("changed", encoding="utf-8")
    capsys.readouterr()
    assert main(["pack", "check", str(folder)]) != 0
    assert "does not match its SHA-256" in capsys.readouterr().err
    assert main(["pack", "check", str(tmp_path / "missing")]) != 0
