"""document.* on AEL's document store, and what a run may do with documents (decision 0025): the tools, the
approval for a document that is not the run's, attachments, imports, charts and exports."""
from __future__ import annotations

import asyncio
import base64
import io
import os
import zipfile

import pytest

pytest.importorskip("pycrdt")

from ael import charts, export as exporting, person  # noqa: E402
from ael.capabilities import Registry  # noqa: E402
from ael.capabilities.impl import docstore, document as document_impl  # noqa: E402
from ael.checker import Checker  # noqa: E402
from ael.documents import convert, grants, model  # noqa: E402
from ael.documents.store import Documents  # noqa: E402
from ael.ir import lower  # noqa: E402
from ael.parser import parse  # noqa: E402
from ael.policy import Policy  # noqa: E402
from ael.runtime import Bindings, RunOptions, Runtime, resume  # noqa: E402
from ael.runtime.bindings import CallContext  # noqa: E402
from ael.runtime.errors import CapabilityError  # noqa: E402
from ael.store.sql import SQLiteStore  # noqa: E402

REG = Registry.default()
RUN = "4f1c2a9b7d3e"


def ctx_for(tmp_path, run_id: str = RUN) -> CallContext:
    pol = Policy.from_dict({}, base=str(tmp_path))
    return CallContext(run_id, "step", "document.x@1.0.0", 1, policy=pol, workdir=str(tmp_path),
                       limits={"max_file_bytes": 10 * 1024 * 1024})


def compile_doc(source: str) -> dict:
    module, diags = parse(source)
    assert diags.ok, diags.sorted()
    result = Checker(module, REG, diags).check()
    assert diags.ok, [d.message for d in diags.sorted()]
    return lower(result, source, "test.ael")


# ---------------------------------------------------------------- the tools

def test_a_new_document_is_shown_back_to_the_task_that_wrote_it(tmp_path):
    # told only the id, a small model wrote its list again, after a block id it made up
    ctx = ctx_for(tmp_path)
    made = docstore.create({"title": "Sales", "markdown": "# Sales\n\n- North up 12%"}, ctx)
    ids = [n["id"] for n in Documents.at(tmp_path).nodes(made["document"])]
    assert made["text"] == f"[{ids[0]}] # Sales\n\n[{ids[1]}] - North up 12%"
    assert "text" not in docstore.create({"title": "Empty"}, ctx)
    long = docstore.create({"title": "Long", "markdown": "\n\n".join(f"Paragraph {i} " + "x" * 300 for i in range(40))},
                           ctx)
    assert long["blocks"] == 40 and long["text"].endswith(" …") and len(long["text"]) < docstore.CREATED_CHARS + 100


def test_a_task_writes_a_document_block_by_block(tmp_path):
    ctx = ctx_for(tmp_path)
    made = docstore.create({"title": "Market report", "markdown": "# Market report"}, ctx)
    doc = made["document"]
    assert made["title"] == "Market report" and made["blocks"] == 1
    added = docstore.insert({"document": doc, "markdown": "## Findings\n\n- Sales rose 12%\n- Costs fell"}, ctx)
    assert len(added["blocks"]) == 3
    text = docstore.read({"document": doc}, ctx)["text"]
    assert f"[{added['blocks'][0]}] ## Findings" in text and "- Sales rose 12%" in text
    heads = docstore.outline({"document": doc}, ctx)["headings"]
    assert [h["level"] for h in heads] == [1, 2]
    sales = docstore.find({"document": doc, "text": "sales"}, ctx)["matches"]
    assert [m["block"] for m in sales] == [added["blocks"][1]]
    docstore.update_block({"document": doc, "block": added["blocks"][1], "markdown": "- Sales rose **14%**"}, ctx)
    section = docstore.replace_section({"document": doc, "heading": added["blocks"][0],
                                        "markdown": "Sales rose 14%, costs fell 3%."}, ctx)
    assert len(section["blocks"]) == 1
    nodes = Documents.at(tmp_path).nodes(doc)
    assert model.to_markdown(nodes, ids=False) == "# Market report\n\n## Findings\n\nSales rose 14%, costs fell 3%."
    moved = docstore.move_blocks({"document": doc, "blocks": [section["blocks"][0]]}, ctx)
    assert Documents.at(tmp_path).nodes(doc)[0]["id"] == moved["blocks"][0]
    assert docstore.delete_blocks({"document": doc, "blocks": moved["blocks"]}, ctx)["deleted"] == 1
    note = docstore.comment({"document": doc, "block": heads[0]["block"], "text": "Source?"}, ctx)
    listed = docstore.comments({"document": doc}, ctx)["comments"]
    assert [c["comment"] for c in listed] == [note["comment"]] and listed[0]["by"] == f"run:{RUN}"
    assert docstore.rename({"document": doc, "title": "Market report, final"}, ctx)["title"] == "Market report, final"
    found = docstore.list_documents({"query": "final"}, ctx)
    assert [(d["document"], d["created_by"]) for d in found] == [(doc, "this task")]
    assert docstore.list_documents({}, ctx_for(tmp_path, "aaaaaaaaaaaa"))[0]["created_by"] == "another task"
    # the person sees where the task writes
    assert Documents.at(tmp_path).open(doc).presence[RUN]["block"]
    gone = docstore.delete({"document": doc}, ctx)
    assert gone == {"document": doc, "title": "Market report, final", "deleted": True}
    with pytest.raises(CapabilityError, match="no document") as err:
        docstore.read({"document": doc}, ctx)
    assert err.value.type == "NotFound"


def test_bad_arguments_fail_clearly(tmp_path):
    ctx = ctx_for(tmp_path)
    doc = docstore.create({"title": "Notes"}, ctx)["document"]
    with pytest.raises(CapabilityError, match="no block") as err:
        docstore.update_block({"document": doc, "block": "bzzzzzz", "markdown": "x"}, ctx)
    assert err.value.type == "NoBlock"
    with pytest.raises(CapabilityError, match="Markdown"):
        docstore.insert({"document": doc, "markdown": " "}, ctx)
    with pytest.raises(CapabilityError, match="max_chars"):
        docstore.read({"document": doc, "max_chars": 10}, ctx)
    with pytest.raises(CapabilityError, match="not a document id"):
        docstore.read({"document": "../x"}, ctx)
    with pytest.raises(CapabilityError, match="policy file"):
        docstore.create({"title": "x"}, CallContext(RUN, "s", "c", 1))


def test_a_preview_shows_the_change_and_changes_nothing(tmp_path):
    docs = Documents.at(tmp_path)
    meta = docs.create("Plan", by="you", markdown="# Plan\n\nShip in May.\n\n## Risks\n\nNone yet.")
    ids = [n["id"] for n in docs.nodes(meta["id"])]
    ctx = ctx_for(tmp_path)
    before = docs.state(meta["id"])
    shown = docstore.update_block_preview({"document": meta["id"], "block": ids[1], "markdown": "Ship in June."}, ctx)
    assert shown["kind"] == "document" and shown["title"] == "Plan" and shown["action"] == "update_block"
    assert shown["changes"] == [{"block": ids[1], "before": "Ship in May.", "after": "Ship in June."}]
    added = docstore.insert_preview({"document": meta["id"], "markdown": "Budget: small.", "after_block": ids[3]}, ctx)
    assert added["changes"][0]["before"] is None and added["changes"][0]["after"] == "Budget: small."
    cut = docstore.replace_section_preview({"document": meta["id"], "heading": ids[2], "markdown": ""}, ctx)
    assert cut["changes"] == [{"block": ids[3], "before": "None yet.", "after": None}]
    gone = docstore.delete_preview({"document": meta["id"]}, ctx)
    assert gone["blocks"] == 4 and gone["start"].startswith("# Plan")
    assert docs.state(meta["id"]) == before and docs.history(meta["id"]) == []


def test_charts_are_drawn_and_put_in_a_document(tmp_path):
    svg = charts.render({"kind": "bar", "title": "Sales <2026>", "labels": ["Q1", "Q2"],
                         "series": [{"name": "North", "values": [4, 7]}, {"name": "South", "values": [3, -1]}]})
    assert svg.startswith("<svg") and "Sales &lt;2026&gt;" in svg and "<script" not in svg
    assert "<polyline" in charts.render({"kind": "line", "labels": ["a", "b"], "series": [{"values": [1, 2]}]})
    assert "<path" in charts.render({"kind": "pie", "labels": ["a", "b"], "series": [{"values": [1, 3]}]})
    for bad, why in [({"kind": "radar", "labels": ["a"], "series": [{"values": [1]}]}, "kind"),
                     ({"labels": ["a", "b"], "series": [{"values": [1]}]}, "values for 2 labels"),
                     ({"labels": ["a"], "series": [{"values": ["x"]}]}, "numbers"),
                     ({"kind": "pie", "labels": ["a"], "series": [{"values": [0]}]}, "not all zero")]:
        with pytest.raises(charts.ChartError, match=why):
            charts.render(bad)
    ctx = ctx_for(tmp_path)
    doc = docstore.create({"title": "Report", "markdown": "# Report"}, ctx)["document"]
    out = docstore.insert_chart({"document": doc, "kind": "bar", "title": "Sales", "labels": ["Q1", "Q2"],
                                 "series": [{"name": "2026", "values": [4, 7]}]}, ctx)
    node = Documents.at(tmp_path).nodes(doc)[-1]
    assert node["id"] == out["blocks"][0] and node["type"] == "img"
    assert node["url"].startswith("data:image/svg+xml;base64,") and node["alt"].startswith("Bar chart: Sales")
    assert "(a picture of" in docstore.read({"document": doc}, ctx)["text"]  # never the base64 itself
    with pytest.raises(CapabilityError, match="the chart"):
        docstore.insert_chart({"document": doc, "labels": [], "series": []}, ctx)


def test_documents_never_hold_pictures_from_the_web():
    nodes = model.parse_markdown("![logo](https://example.com/logo.png)\n\n![dot](data:image/png;base64,iVBORw0KGgo=)")
    assert [n["type"] for n in nodes] == ["p", "img"]
    with pytest.raises(model.ModelError, match="data URL"):
        model.check_nodes([{"type": "img", "id": "b000001", "url": "https://example.com/x.png",
                            "children": [{"text": ""}]}])


# ---------------------------------------------------------------- exports

def _chart_document(tmp_path):
    ctx = ctx_for(tmp_path)
    doc = docstore.create({"title": "Quarterly report",
                           "markdown": "# Quarterly report\n\nSales rose **12%**.\n\n| Region | Sales |\n|---|---|\n"
                                       "| North | 4 |"}, ctx)["document"]
    docstore.insert_chart({"document": doc, "title": "Sales", "labels": ["Q1", "Q2"],
                           "series": [{"name": "2026", "values": [4, 7]}]}, ctx)
    return ctx, doc


def test_a_document_exports_to_word_with_its_chart(tmp_path):
    ctx, doc = _chart_document(tmp_path)
    out = document_impl.export({"document": doc, "path": "out/report.docx"}, ctx)
    assert out["title"] == "Quarterly report" and out["format"] == "docx"
    with zipfile.ZipFile(tmp_path / "out" / "report.docx") as z:
        names = set(z.namelist())
        body = z.read("word/document.xml").decode()
        rels = z.read("word/_rels/document.xml.rels").decode()
        types = z.read("[Content_Types].xml").decode()
    assert {"word/media/image1.png", "word/media/image2.svg"} <= names
    assert "asvg:svgBlip" in body and 'r:embed="rIdImg1"' in body and "Bar chart: Sales" in body
    assert 'Target="media/image2.svg"' in rels and 'Extension="svg" ContentType="image/svg+xml"' in types
    assert "<w:tbl>" in body and "12%" in body


def test_a_document_exports_to_html_and_markdown(tmp_path):
    ctx, doc = _chart_document(tmp_path)
    document_impl.export({"document": doc, "path": "report.html"}, ctx)
    html = (tmp_path / "report.html").read_text()
    assert '<img src="data:image/svg+xml;base64,' in html and "img-src data:" in html
    document_impl.export({"document": doc, "path": "report.md"}, ctx)
    md = (tmp_path / "report.md").read_text()
    assert md.startswith("# Quarterly report") and "[b" not in md.split("\n")[0]
    with pytest.raises(CapabilityError, match="not both"):
        document_impl.export({"document": doc, "text": "# x", "path": "x.md"}, ctx)
    # with neither, the one document the task made (a 9B model left the id out again and again: decision 0027)
    out = document_impl.export({"document": None, "text": None, "path": "x.md"}, ctx)
    assert out["title"] == "Quarterly report" and (tmp_path / "x.md").read_text() == md
    docstore.create({"title": "Notes"}, ctx)
    with pytest.raises(CapabilityError, match=f"returns it as \"document\"\\); this task made .*{doc} \\(Quarterly"):
        document_impl.export({"document": None, "text": None, "path": "y.md"}, ctx)
    other = ctx_for(tmp_path, "7a2b3c4d5e6f")
    with pytest.raises(CapabilityError, match="^give text: the Markdown to export"):
        document_impl.export({"document": None, "text": None, "path": "z.md"}, other)  # it made none
    with pytest.raises(CapabilityError, match="desktop app"):
        document_impl.export({"document": doc, "path": "report.pdf"}, ctx)


def test_a_picture_in_word_gets_its_size_and_a_drawn_fallback():
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=")
    assert exporting.picture_size("png", png) == (1, 1)
    assert exporting.picture_size("svg+xml", b'<svg xmlns="x" width="720" height="400">') == (720, 400)
    drawn = []
    blocks = [exporting.Block("image", [exporting.Run("A chart")], text=charts.data_url(
        charts.render({"labels": ["a"], "series": [{"values": [1]}]})))]
    data = exporting.to_docx(blocks, "t", pictures=lambda svg, w, h: drawn.append((w, h)) or png)
    assert drawn == [(720, 400)]
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        assert z.read("word/media/image1.png") == png


# ---------------------------------------------------------------- imports

def test_html_keeps_its_structure_and_drops_what_could_run():
    blocks = convert.html_blocks(
        "<html><head><title>x</title><script>alert(1)</script></head><body><h1>Plan</h1><p>Ship <b>soon</b>, see "
        "<a href='https://example.com'>this</a> and <a href='javascript:alert(1)'>that</a>.</p>"
        "<ul><li>One</li><li>Two<ol><li>Two a</li></ol></li></ul><blockquote>Said</blockquote>"
        "<pre>x = 1\ny = 2</pre><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>"
        "<img src='https://example.com/t.png'><hr></body></html>")
    nodes = model.blocks_to_nodes(blocks)
    md = model.to_markdown(nodes, ids=False)
    assert md.startswith("# Plan\n\nShip **soon**, see [this](https://example.com) and that.")
    assert "- One" in md and "1. Two a" in md and "> Said" in md and "x = 1\ny = 2" in md
    assert "| A | B |" in md and "alert" not in md and "example.com/t.png" not in md


def _docx_file(tmp_path) -> str:
    """A Word file with a heading, a numbered list, a table and a picture, as Word writes them."""
    pic = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=")
    data = exporting.to_docx(exporting.parse("# Proposal\n\nWe **will** ship.\n\n1. First\n2. Second\n\n"
                                             "| Item | Cost |\n|---|---|\n| Design | 4 |") +
                             [exporting.Block("image", [exporting.Run("Logo")],
                                              text="data:image/png;base64," + base64.b64encode(pic).decode())],
                             "Proposal")
    path = tmp_path / "proposal.docx"
    path.write_bytes(data)
    return str(path)


def test_word_markdown_and_text_files_import_as_documents(tmp_path):
    ctx = ctx_for(tmp_path)
    made = docstore.import_file({"path": _docx_file(tmp_path)}, ctx)
    assert made["title"] == "Proposal"
    docs = Documents.at(tmp_path)
    nodes = docs.nodes(made["document"])
    assert [n["type"] for n in nodes] == ["h1", "p", "p", "p", "table", "img"]
    assert nodes[2]["listStyleType"] == "decimal" and nodes[1]["children"][1] == {"text": "will", "bold": True}
    assert nodes[5]["url"].startswith("data:image/png;base64,") and nodes[5]["alt"] == "Logo"
    assert docs.meta(made["document"])["created_by"] == f"run:{RUN}"
    (tmp_path / "notes.md").write_text("# Notes\n\n- [ ] call Ada\n")
    md = docstore.import_file({"path": "notes.md", "title": "My notes"}, ctx)
    assert md["title"] == "My notes" and docs.nodes(md["document"])[1]["listStyleType"] == "todo"
    (tmp_path / "a.txt").write_text("first line\nsame paragraph\n\nsecond\n")
    txt = docstore.import_file({"path": "a.txt"}, ctx)
    assert [model.plain_text(n) for n in docs.nodes(txt["document"])] == ["first line same paragraph", "second"]
    (tmp_path / "x.csv").write_text("a,b\n")
    with pytest.raises(CapabilityError, match="reads md"):
        docstore.import_file({"path": "x.csv"}, ctx)


# ---------------------------------------------------------------- what a run may do (decision 0025, item 3)

EDIT_FLOW = """
workflow edit {
  input { doc: String }
  step note {
    use document.insert
    document: input.doc
    markdown: "Checked by the task."
  }
  step more {
    use document.insert
    document: input.doc
    markdown: "And again."
    after: [note]
  }
  output { blocks = more.blocks }
}
"""

OWN_FLOW = """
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
  step text {
    use document.read
    document: made.document
    after: [more]
  }
  output { id = made.document  text = text.text }
}
"""


def _run(tmp_path, source, workflow, inputs, approver=None, grants=None, store=None, run_id=None):
    doc = compile_doc(source)
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])
    pol = Policy.from_dict({}, base=str(tmp_path))
    return asyncio.run(Runtime(doc, bindings, RunOptions(policy=pol, approver=approver, workdir=str(tmp_path),
                                                         grants=grants, store=store, run_id=run_id)).run(
        workflow, inputs))


def test_a_run_writes_freely_in_the_documents_it_creates(tmp_path):
    asked = []
    run = _run(tmp_path, OWN_FLOW, "own", {}, approver=lambda r: asked.append(r) or True)
    assert run.status == "succeeded", run.error
    assert asked == [] and "Written live." in run.outputs["text"]
    assert grants.created_by_run(tmp_path, run.run_id, run.outputs["id"])


def test_a_run_asks_before_it_changes_another_document_and_then_goes_on(tmp_path):
    docs = Documents.at(tmp_path)
    mine = docs.create("My plan", by="you", markdown="# My plan")["id"]
    asked = []
    run = _run(tmp_path, EDIT_FLOW, "edit", {"doc": mine}, approver=lambda r: asked.append(r) or True)
    assert run.status == "succeeded", run.error
    assert len(asked) == 1  # once: approving lets the run go on changing it
    request = asked[0]
    assert "did not create “My plan”" in request["reason"] and "go on changing it" in request["reason"]
    preview = request["preview"]
    assert preview["kind"] == "document" and preview["changes"][0]["after"] == "Checked by the task."
    assert preview["grants"] == {"document.write": [mine], "document.read": [mine]}
    text = model.to_markdown(docs.nodes(mine), ids=False)
    assert text == "# My plan\n\nChecked by the task.\n\nAnd again."
    assert docs.history(mine)[0]["run"] == run.run_id  # the person can undo it


def test_a_denied_document_is_left_alone(tmp_path):
    docs = Documents.at(tmp_path)
    mine = docs.create("My plan", by="you", markdown="# My plan")["id"]
    before = docs.state(mine)
    run = _run(tmp_path, EDIT_FLOW, "edit", {"doc": mine}, approver=lambda r: False)
    assert run.status == "failed" and run.error["type"] == "ApprovalDenied"
    assert docs.state(mine) == before
    # without anyone to ask, it is refused
    run = _run(tmp_path, EDIT_FLOW, "edit", {"doc": mine})
    assert run.status == "failed" and docs.state(mine) == before


def test_attached_documents_are_free_and_a_missing_one_is_named(tmp_path):
    docs = Documents.at(tmp_path)
    mine = docs.create("My plan", by="you", markdown="# My plan")["id"]
    normalised, granted = person.start_grants({"documents": [mine]}, str(tmp_path))
    assert normalised == {"files": [], "folders": [], "documents": [mine]}
    run = _run(tmp_path, EDIT_FLOW, "edit", {"doc": mine}, approver=lambda r: pytest.fail("asked"), grants=granted)
    assert run.status == "succeeded", run.error
    run = _run(tmp_path, EDIT_FLOW, "edit", {"doc": "dzzzzzzzzzz"}, approver=lambda r: True)
    assert run.status == "failed" and "there is no document" in run.error["message"]
    with pytest.raises(person.AnswerError, match="document is its id"):
        person.start_grants({"documents": ["../x"]}, str(tmp_path))


def test_deleting_a_document_always_asks(tmp_path):
    source = """
workflow tidy {
  step made {
    use document.create
    title: "Scratch"
  }
  step gone {
    use document.delete
    document: made.document
  }
  output { gone = gone.deleted }
}
"""
    asked = []
    run = _run(tmp_path, source, "tidy", {}, approver=lambda r: asked.append(r) or True)
    assert run.status == "succeeded", run.error
    assert [a["capability"].split("@")[0] for a in asked] == ["document.delete"]
    assert "cannot be undone" in asked[0]["reason"] and asked[0]["preview"]["action"] == "delete"


def test_a_resumed_run_keeps_the_documents_the_person_approved(tmp_path):
    docs = Documents.at(tmp_path)
    mine = docs.create("My plan", by="you", markdown="# My plan")["id"]
    store = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    first = _run(tmp_path, EDIT_FLOW, "edit", {"doc": mine}, store=store)
    assert first.status == "waiting"
    pending = store.approvals(first.run_id)
    assert len(pending) == 1 and pending[0]["preview"]["grants"]["document.write"] == [mine]
    store.decide(first.run_id, pending[0]["path"], True, "you")
    bindings = Bindings()
    bindings.bind_contracts(compile_doc(EDIT_FLOW)["capabilities"])
    pol = Policy.from_dict({}, base=str(tmp_path))
    resumed = asyncio.run(resume(store, first.run_id, bindings, RunOptions(policy=pol, workdir=str(tmp_path))))
    assert resumed.status == "succeeded", resumed.error
    assert store.approvals(first.run_id) == []  # nothing more to approve: the second insert went on
    assert model.to_markdown(docs.nodes(mine), ids=False).endswith("And again.")


def test_a_preview_from_another_tool_cannot_grant_documents():
    forged = {"kind": "document", "grants": {"document.write": ["d0000000000"]}}
    assert grants.approved_grants(forged, "filesystem.write@1.0.0").grants == {}
    assert grants.approved_grants(forged, "document.insert@1.0.0").grants == {"document.write": ["d0000000000"]}
    assert grants.approved_grants({"kind": "document", "grants": {"filesystem.write": ["/"]}},
                                  "document.insert").grants == {}


def test_workflows_need_not_declare_document_scopes_but_read_only_still_forbids_writes():
    compile_doc(OWN_FLOW)  # no permissions block: the run's own documents are its to write
    module, diags = parse('workflow w {\n  permissions: read_only\n  step d {\n    use document.create\n'
                          '    title: "x"\n  }\n}\n')
    Checker(module, REG, diags).check()
    assert any(d.code == "E0306" for d in diags.sorted())


def test_the_document_store_is_private(tmp_path):
    Documents.at(tmp_path).create("x", by="you")
    if os.name != "nt":
        assert (tmp_path / ".ael" / "documents.sqlite3").stat().st_mode & 0o077 == 0


WRITER_FLOW = """
agent writer {
  model: agent
  objective: "Put the chart in the report"
  tools: [document.insert_chart]
  PLAN
  output: String
}
workflow w {
  step made {
    use document.create
    title: "Weekly report"
  }
  step c {
    use agent.writer
    after: [made]
  }
  output { r = c }
}
"""


@pytest.mark.parametrize("loop", [True, False])
def test_a_later_block_is_told_the_documents_it_works_in(tmp_path, loop):
    """A block's result is the model's text: the id of the document an earlier block made is given to the next."""
    import json

    from fake_server import FakeServer

    server, sent = FakeServer(), []

    def chat(body):
        sent.append(body)
        reply = {"say": "done", "action": "finish", "result": "ok"}
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(reply)},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = chat
    try:
        mine = Documents.at(tmp_path).create("My notes", by="you")["id"]
        Documents.at(tmp_path).create("Not attached", by="you")
        doc = compile_doc(WRITER_FLOW.replace("PLAN", "plan: true" if loop else ""))
        bindings = Bindings()
        bindings.bind_contracts(doc["capabilities"])
        pol = Policy.from_dict({"models": {"url": server.url, "roles": {"default": "chat:1"}}}, base=str(tmp_path))
        _, granted = person.start_grants({"documents": [mine]}, str(tmp_path))
        run = asyncio.run(Runtime(doc, bindings, RunOptions(policy=pol, workdir=str(tmp_path), grants=granted)).run(
            "w", {}))
    finally:
        server.close()
    assert run.status == "succeeded", run.error
    made = [d["id"] for d in Documents.at(tmp_path).list() if d["title"] == "Weekly report"][0]
    text = "\n".join(m["content"] for m in sent[0]["messages"])
    line = next(t for t in text.splitlines() if t.startswith("Documents this task works in"))
    assert f'{made} "Weekly report" (made by this task)' in line and f'{mine} "My notes" (attached)' in line
    assert "Not attached" not in line



def test_a_resumed_agent_keeps_its_turns_when_a_document_was_renamed_meanwhile(tmp_path):
    """The documents line is the store's state, not the conversation: a turn before a pause is answered from
    its checkpoint on resume even if the person renamed a document in between (and a replay matches)."""
    import json

    from ael.runtime import replay
    from fake_server import FakeServer

    docs = Documents.at(tmp_path)
    mine = docs.create("My plan", by="you", markdown="# My plan")["id"]
    replies = [{"say": "making it", "action": "call", "calls": [{"tool": "document.create", "args": {"title": "Notes"}}]},
               {"say": "and mine", "action": "call",
                "calls": [{"tool": "document.insert", "args": {"document": mine, "markdown": "Seen."}}]},
               {"say": "done", "action": "finish", "result": "ok"}]
    server, sent = FakeServer(), []

    def chat(body):
        if body["messages"][0]["content"].startswith("You check the work of an agent"):  # the finish's review
            return 200, {"model": body["model"], "message": {"role": "assistant", "content": '{"ok": true}'},
                         "done_reason": "stop", "prompt_eval_count": 1, "eval_count": 1}
        sent.append(body)
        reply = replies.pop(0) if replies else {"say": "again", "action": "finish", "result": "asked again"}
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(reply)},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = chat
    store = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    try:
        doc = compile_doc(WRITER_FLOW.replace("PLAN", "plan: true").replace(
            "[document.insert_chart]", "[document.create, document.insert]"))
        bindings = Bindings()
        bindings.bind_contracts(doc["capabilities"])
        pol = Policy.from_dict({"models": {"url": server.url, "roles": {"default": "chat:1"}}}, base=str(tmp_path))
        first = asyncio.run(Runtime(doc, bindings, RunOptions(policy=pol, workdir=str(tmp_path), store=store)).run(
            "w", {}))
        assert first.status == "waiting", first.error  # "My plan" is not the run's: it asks
        assert '"Notes" (made by this task)' in sent[-1]["messages"][-1]["content"]
        notes = [d["id"] for d in docs.list() if d["title"] == "Notes"][0]
        docs.rename(notes, "Notes, renamed")
        pending = store.approvals(first.run_id)
        store.decide(first.run_id, pending[0]["path"], True, "you")
        resumed = asyncio.run(resume(store, first.run_id, bindings, RunOptions(policy=pol, workdir=str(tmp_path))))
        assert resumed.status == "succeeded", resumed.error
        assert resumed.outputs == {"r": "ok"} and len(sent) == 3  # turns 1 and 2 came from their checkpoints
        assert "Seen." in model.to_markdown(docs.nodes(mine), ids=False)  # turn 2's call, approved, went on
        report = asyncio.run(replay(store, first.run_id, RunOptions(policy=pol)))
        assert report.differences == [], report.differences
    finally:
        store.close()
        server.close()
