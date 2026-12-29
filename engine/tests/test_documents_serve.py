"""`/v1/documents` in `ael serve` (decision 0025): the Documents screen's list, import, export, history and undo,
and the live stream the editor follows while a task writes."""
from __future__ import annotations

import base64
import http.client
import json
import io
import threading
import time
import zipfile

import pytest

pytest.importorskip("pycrdt")
pytest.importorskip("starlette")

from pycrdt import Doc  # noqa: E402

from ael.documents import edit, ydoc  # noqa: E402
from ael.documents.store import Documents  # noqa: E402

from test_serve import client, serve, start_run  # noqa: E402,F401  (fixtures)


def read_events(c, doc_id: str, until, timeout: float = 20) -> list[dict]:
    """Follow the live stream until until(events) is true."""
    conn = http.client.HTTPConnection("127.0.0.1", c.port, timeout=timeout)
    conn.request("GET", f"/v1/documents/{doc_id}/live", headers={"Authorization": f"Bearer {c.tokens.app}"})
    resp = conn.getresponse()
    assert resp.status == 200, resp.read()
    out, fields = [], {}
    try:
        while True:
            line = resp.readline().decode("utf-8")
            assert line, "the stream closed"
            line = line.rstrip("\r\n")
            if line.startswith(":"):
                continue
            if line:
                key, _, value = line.partition(": ")
                fields[key] = value
                continue
            if fields:
                out.append({"event": fields.get("event"), **json.loads(fields["data"])})
                fields = {}
                if until(out):
                    return out
    finally:
        conn.close()


def test_the_documents_screen_lists_creates_renames_and_deletes(client):  # noqa: F811
    status, _, data = client.post("/v1/documents", {"title": "Plan", "markdown": "# Plan\n\nShip it."})
    assert status == 201, data
    doc = data["document"]["id"]
    assert data["document"]["created_by"] == "you"
    status, _, data = client.get("/v1/documents?query=pla")
    assert status == 200 and [d["id"] for d in data["documents"]] == [doc]
    status, _, data = client.get(f"/v1/documents/{doc}")
    assert data["markdown"] == "# Plan\n\nShip it." and data["blocks"] == 2
    status, _, data = client.request("PATCH", f"/v1/documents/{doc}", {"title": "Plan B"})
    assert status == 200 and data["document"]["title"] == "Plan B"
    # the editor's token cannot reach documents, and a delete needs the person
    assert client.get("/v1/documents", token="editor")[0] == 403
    assert client.request("DELETE", f"/v1/documents/{doc}")[0] == 403
    status, _, data = client.request("DELETE", f"/v1/documents/{doc}", presence=True)
    assert status == 200 and client.get(f"/v1/documents/{doc}")[0] == 404
    assert client.get("/v1/documents/nope")[0] == 404


def test_import_and_export(client, tmp_path):  # noqa: F811
    src = tmp_path / "notes.html"
    src.write_text("<h1>Notes</h1><p>One <b>bold</b> line.</p><ul><li>a</li></ul>")
    status, _, data = client.post("/v1/documents/import", {"path": str(src)})
    assert status == 201, data
    doc = data["document"]["id"]
    assert data["document"]["title"] == "Notes"
    status, _, data = client.post(f"/v1/documents/{doc}/export", {"format": "docx"})
    assert status == 200, data
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(data["data"]))) as z:
        assert "bold" in z.read("word/document.xml").decode()
    status, _, data = client.post(f"/v1/documents/{doc}/export", {"format": "md"})
    assert base64.b64decode(data["data"]).decode() == "# Notes\n\nOne **bold** line.\n\n- a"
    status, _, data = client.post(f"/v1/documents/{doc}/export", {"format": "pdf"})
    assert status == 409 and data["error"]["code"] == "DesktopUnavailable"  # no app follows this server
    assert client.post("/v1/documents/import", {"path": "relative.md"})[0] == 400
    assert client.post("/v1/documents/import", {"path": str(tmp_path / "missing.md")})[0] == 404


def test_the_editor_sees_a_task_write_and_its_edits_reach_the_store(client):  # noqa: F811
    status, _, data = client.post("/v1/documents", {"title": "Report", "markdown": "# Report"})
    doc = data["document"]["id"]
    docs = Documents.at(client.profile.root)
    got: list = []
    reader = threading.Thread(target=lambda: got.extend(read_events(
        client, doc, lambda ev: sum(1 for e in ev if e["event"] == "update") >= 1
        and any(e["event"] == "presence" for e in ev))))
    reader.start()
    deadline = time.monotonic() + 10
    while not docs.open(doc).subscribers and time.monotonic() < deadline:
        time.sleep(0.02)
    out = edit.insert(docs, doc, "run:4f1c2a9b7d3e", "Written by a task.")
    docs.set_presence(doc, "4f1c2a9b7d3e", out["blocks"][0], "AEL task")
    reader.join(15)
    assert got and got[0]["event"] == "state" and got[0]["document"]["title"] == "Report"
    # the editor's copy: the state, then the task's update, read the same as the store
    mirror = Doc()
    mirror.apply_update(base64.b64decode(got[0]["state"]))
    for e in got:
        if e["event"] == "update":
            assert e["by"] == "run:4f1c2a9b7d3e"
            mirror.apply_update(base64.b64decode(e["update"]))
    assert ydoc.read_nodes(mirror) == docs.nodes(doc)
    assert next(e for e in got if e["event"] == "presence")["presence"][0]["block"] == out["blocks"][0]
    # the person types: an update from their copy reaches the store
    before = mirror.get_state()
    with mirror.transaction(origin="you"):
        ydoc.insert_nodes(mirror, ydoc.length(mirror), [{"type": "p", "id": "bperson", "children": [{"text": "Mine"}]}])
    update = mirror.get_update(before)
    status, _, data = client.post(f"/v1/documents/{doc}/live", {"update": base64.b64encode(update).decode()})
    assert status == 200, data
    assert docs.nodes(doc)[-1]["children"] == [{"text": "Mine"}]
    assert client.post(f"/v1/documents/{doc}/live", {"update": "not base64!"})[0] == 400
    # history, and the person undoes the task's edit
    status, _, data = client.get(f"/v1/documents/{doc}/history")
    assert [r["run"] for r in data["runs"]] == ["4f1c2a9b7d3e"]
    assert client.post(f"/v1/documents/{doc}/undo", {"run": "4f1c2a9b7d3e"})[0] == 403
    status, _, data = client.post(f"/v1/documents/{doc}/undo", {"run": "4f1c2a9b7d3e"}, presence=True)
    assert status == 200 and data["undone"]["removed"] == 1
    texts = [n["children"][0]["text"] for n in docs.nodes(doc)]
    assert texts == ["Report", "Mine"]


OWN = """
workflow own {
  step made {
    use document.create
    title: "Report"
    markdown: "# Report"
  }
  step more {
    use document.insert
    document: made.document
    markdown: "Written live."
  }
  output { id = made.document }
}
"""


def test_a_task_shows_where_it_writes_until_it_stops(client):  # noqa: F811
    run_id = start_run(client, {"source": OWN, "mode": "run"})
    done = client.wait_status(run_id, "succeeded", "failed", timeout=30)
    assert done["run"]["status"] == "succeeded", (done["run"].get("error"), done["nodes"])
    doc = done["run"]["outputs"]["id"]
    docs = Documents.at(client.profile.root)
    deadline = time.monotonic() + 5
    while docs.open(doc).presence and time.monotonic() < deadline:  # cleared as the run's task ends
        time.sleep(0.02)
    assert docs.open(doc).presence == {}
    assert [n["children"][0]["text"] for n in docs.nodes(doc)] == ["Report", "Written live."]
    # the run card's documents: the ones this run created or changed
    other = client.post("/v1/documents", {"title": "Mine"})[2]["document"]["id"]
    status, _, data = client.get(f"/v1/documents?run={run_id}")
    assert status == 200 and [d["id"] for d in data["documents"]] == [doc]
    assert other in [d["id"] for d in client.get("/v1/documents")[2]["documents"]]
    edit.insert(docs, other, f"run:{run_id}", "Added by the run too.")
    assert {d["id"] for d in client.get(f"/v1/documents?run={run_id}")[2]["documents"]} == {doc, other}
    assert client.get("/v1/documents?run=nope")[0] == 422
