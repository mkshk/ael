"""AEL's document store (decision 0025): the node model, the Yjs layout, the store, block edits and undo."""
from __future__ import annotations

import json
import threading

import pytest

pytest.importorskip("pycrdt")

from pycrdt import Doc, XmlFragment  # noqa: E402

from ael.documents import edit, model, ydoc  # noqa: E402
from ael.documents.store import DocumentError, Documents  # noqa: E402

RUN = "run:4f1c2a9b7d3e"
OTHER = "run:0123456789ab"


@pytest.fixture
def docs(tmp_path):
    return Documents(tmp_path / "documents.sqlite3")


REPORT = """# Quarterly report

Sales rose **12%** this quarter, see [the figures](https://example.com/q3).

- North
  - North-east
- South

1. First
2. Second

- [x] Done
- [ ] Not yet

> A quote

```python
print("hi")
```

---

| Region | Sales |
|---|---|
| North | 10 |
"""


def test_markdown_becomes_plates_nodes_with_ids_and_back():
    nodes = model.parse_markdown(REPORT)
    types = [(n["type"], n.get("listStyleType"), n.get("indent")) for n in nodes]
    assert types[:3] == [("h1", None, None), ("p", None, None), ("p", "disc", 1)]
    assert ("p", "disc", 2) in types and ("p", "decimal", 1) in types and ("p", "todo", 1) in types
    assert [n["type"] for n in nodes][-4:] == ["blockquote", "code_block", "hr", "table"]
    assert all(model.BLOCK_ID.fullmatch(n["id"]) for n in nodes) and len({n["id"] for n in nodes}) == len(nodes)
    para = nodes[1]["children"]
    assert {"text": "12%", "bold": True} in para and para[-2]["type"] == "a"
    assert next(n for n in nodes if n.get("checked") is True)
    text = model.to_markdown(nodes)
    assert text.startswith(f"[{nodes[0]['id']}] # Quarterly report")
    assert f"[{nodes[1]['id']}] Sales rose **12%** this quarter, see [the figures](https://example.com/q3)." in text
    assert "  - North-east" in text and "- [x] Done" in text and "| North | 10 |" in text
    again = model.parse_markdown(model.to_markdown(nodes, ids=False))
    assert [n["type"] for n in again] == [n["type"] for n in nodes]


def test_ids_the_agent_copies_are_dropped_and_images_kept_only_when_safe():
    nodes = model.parse_markdown("[b3k9x2q] # Title\n\n![chart](data:image/svg+xml;base64,PHN2Zz4=)\n\n![x](javascript:alert(1))")
    assert nodes[0]["type"] == "h1" and model.plain_text(nodes[0]) == "Title" and nodes[0]["id"] != "b3k9x2q"
    assert nodes[1] == {**nodes[1], "type": "img", "url": "data:image/svg+xml;base64,PHN2Zz4=", "alt": "chart"}
    assert nodes[2]["type"] == "p"  # not an image: shown as text
    with pytest.raises(model.ModelError):
        model.parse_markdown("   \n\n")
    with pytest.raises(model.ModelError):
        model.check_nodes([{"type": "script", "id": "b000000", "children": []}])


def test_the_layout_is_the_one_the_editor_binds_to():
    doc = ydoc.new_doc()
    ydoc.ensure_layout(doc)
    nodes = model.parse_markdown("# A\n\nB **c**\n\n- d")
    with doc.transaction():
        ydoc.insert_nodes(doc, 0, nodes)
    other = Doc()
    other.apply_update(doc.get_update())
    shared = other.get("doc", type=XmlFragment).children[0]
    assert [n for n in ydoc.dump(shared)] == ydoc.read_nodes(doc) == [
        {**n, "children": n["children"]} for n in nodes]
    assert [dict(x.attributes)["type"] for _, x, _ in ydoc.blocks(doc)] == ["h1", "p", "p"]


def test_the_store_keeps_documents_and_their_updates(docs, tmp_path):
    meta = docs.create("  Quarterly   report ", RUN, markdown=REPORT)
    assert meta["title"] == "Quarterly report" and meta["created_by"] == RUN and meta["id"].startswith("d")
    edit.insert(docs, meta["id"], "you", "A paragraph by the person.")
    again = Documents(tmp_path / "documents.sqlite3")  # a fresh process reads the updates back
    nodes = again.nodes(meta["id"])
    assert model.plain_text(nodes[-1]) == "A paragraph by the person." and len(nodes) == len(model.parse_markdown(REPORT)) + 1
    assert [d["id"] for d in docs.list()] == [meta["id"]] and docs.list("quarter")[0]["id"] == meta["id"]
    assert docs.list("nothing") == []
    docs.rename(meta["id"], "Q3")
    assert docs.meta(meta["id"])["title"] == "Q3"
    docs.delete(meta["id"])
    with pytest.raises(DocumentError) as err:
        docs.meta(meta["id"])
    assert err.value.code == "not_found"
    with pytest.raises(DocumentError):
        docs.create("x", "run:nope")


def test_block_edits_by_id(docs):
    d = docs.create("Report", RUN, markdown="# Report\n\nIntro.\n\n## Sales\n\nOld text.\n\nMore old.\n\n## Costs\n\nC.")
    ids = [n["id"] for n in docs.nodes(d["id"])]
    read = edit.read(docs, d["id"])
    assert read["text"].splitlines()[0] == f"[{ids[0]}] # Report" and read["blocks"] == 7
    assert edit.outline(docs, d["id"])["headings"] == [{"block": ids[0], "level": 1, "text": "Report"},
                                                     {"block": ids[2], "level": 2, "text": "Sales"},
                                                     {"block": ids[5], "level": 2, "text": "Costs"}]
    assert edit.find(docs, d["id"], "old")["matches"][0]["block"] == ids[3]
    new = edit.replace_section(docs, d["id"], RUN, ids[2], "Sales rose **12%**.\n\n- North")["blocks"]
    texts = [model.plain_text(n) for n in docs.nodes(d["id"])]
    assert texts == ["Report", "Intro.", "Sales", "Sales rose 12%.", "North", "Costs", "C."]
    edit.update_block(docs, d["id"], RUN, ids[1], "Intro, rewritten.\n\nA second paragraph.")
    edit.insert(docs, d["id"], RUN, "Closing.", after=ids[6])
    edit.insert(docs, d["id"], RUN, "Summary first.", before=ids[0])
    edit.move_blocks(docs, d["id"], RUN, [new[1]], after=ids[5])
    edit.delete_blocks(docs, d["id"], RUN, [ids[6]])
    texts = [model.plain_text(n) for n in docs.nodes(d["id"])]
    assert texts == ["Summary first.", "Report", "Intro, rewritten.", "A second paragraph.", "Sales", "Sales rose 12%.",
                     "Costs", "North", "Closing."]
    assert docs.nodes(d["id"])[2]["id"] == ids[1]  # an updated block keeps its id
    with pytest.raises(DocumentError) as err:
        edit.update_block(docs, d["id"], RUN, "bzzzzzz", "x")
    last = docs.nodes(d["id"])[-1]["id"]
    assert err.value.code == "no_block" and "nearest" not in str(err.value)
    assert f"the last block is {last}, and insert or insert_chart with no block adds at the end" in str(err.value)
    # an id with a letter dropped (a 9B model did it twice, reading the document between): the nearest is named
    with pytest.raises(DocumentError) as err:
        edit.insert(docs, d["id"], RUN, "More.", after=last[:-1])
    assert str(err.value).startswith(f"no block {last[:-1]} in the document: the nearest id is {last} (Closing.)")
    with pytest.raises(DocumentError):
        edit.replace_section(docs, d["id"], RUN, ids[1], "x")  # not a heading


def test_undoing_a_run_puts_back_what_it_changed_and_keeps_the_persons_edits(docs):
    d = docs.create("Notes", "you", markdown="# Notes\n\nKeep this.\n\nChange this.\n\nDelete this.")
    ids = [n["id"] for n in docs.nodes(d["id"])]
    edit.update_block(docs, d["id"], RUN, ids[2], "Changed by the task.")
    edit.delete_blocks(docs, d["id"], RUN, [ids[3]])
    edit.insert(docs, d["id"], RUN, "Added by the task.", after=ids[2])
    edit.insert(docs, d["id"], "you", "Typed by the person.", after=ids[1])
    edit.update_block(docs, d["id"], OTHER, ids[1], "Another run's change.")
    assert [h["run"] for h in docs.history(d["id"])][0] in (RUN[4:], OTHER[4:])
    counts = docs.undo_run(d["id"], RUN[4:])
    assert counts == {"removed": 1, "restored": 1, "reinserted": 1}
    texts = [model.plain_text(n) for n in docs.nodes(d["id"])]
    assert texts == ["Notes", "Another run's change.", "Typed by the person.", "Change this.", "Delete this."]
    assert [h["run"] for h in docs.history(d["id"])] == [OTHER[4:]]
    with pytest.raises(DocumentError):
        docs.undo_run(d["id"], RUN[4:])


def test_the_first_text_takes_the_place_of_a_new_documents_empty_paragraph(docs):
    d = docs.create("Report", "you")
    empty = docs.nodes(d["id"])
    edit.insert(docs, d["id"], RUN, "# Report\n\nSales grew.")
    assert model.to_markdown(docs.nodes(d["id"]), ids=False) == "# Report\n\nSales grew."
    docs.undo_run(d["id"], RUN[4:])
    assert docs.nodes(d["id"]) == empty
    # a paragraph with text in it stays
    edit.insert(docs, d["id"], "you", "Typed first.", before=empty[0]["id"])
    edit.insert(docs, d["id"], RUN, "Added.")
    assert [model.plain_text(n) for n in docs.nodes(d["id"])] == ["Typed first.", "", "Added."]


def test_a_run_may_not_write_its_own_text_again(docs):
    # seen with a 9B model: it wrote the list into a new document, then inserted the same list twice more
    d = docs.create("Report", RUN, markdown="# Report\n\n- North up 12%\n- South up 8%\n- West up 5%")
    items = [n["id"] for n in docs.nodes(d["id"])][1:]
    with pytest.raises(DocumentError) as raised:
        edit.insert(docs, d["id"], RUN, "- North up 12%\n- South up 8%\n- West up 5%", after=items[-1])
    assert raised.value.code == "repeated" and ", ".join(items) in str(raised.value)
    with pytest.raises(DocumentError):  # the same text with other spacing
        edit.insert(docs, d["id"], RUN, "-   North up 12%\n-   South up 8%")
    # part of it with something new, a short block again, or the same text by another run or the person: kept
    edit.insert(docs, d["id"], RUN, "- North up 12%\n- East up 2%")
    edit.insert(docs, d["id"], RUN, "# Report")
    edit.insert(docs, d["id"], "run:aaaaaaaaaaaa", "- South up 8%\n- West up 5%")
    p = docs.create("Notes", "you", markdown="The person's own paragraph, long enough to count.")
    edit.insert(docs, p["id"], RUN, "The person's own paragraph, long enough to count.")
    assert len(docs.nodes(p["id"])) == 2
    assert model.to_markdown(docs.nodes(d["id"]), ids=False).count("West up 5%") == 2


def test_comments_on_blocks(docs):
    d = docs.create("Notes", "you", markdown="One.")
    block = docs.nodes(d["id"])[0]["id"]
    c = edit.comment(docs, d["id"], RUN, block, "Is this right?")["comment"]
    listed = edit.comments(docs, d["id"])["comments"]
    assert listed[0]["comment"] == c and listed[0]["block"] == block and listed[0]["by"] == RUN
    with pytest.raises(DocumentError):
        edit.comment(docs, d["id"], RUN, "bzzzzzz", "x")


def test_the_editor_and_a_task_edit_at_once(docs):
    """The person types in a copy of the document (the editor) while a task edits the store: both merge."""
    d = docs.create("Live", "you", markdown="First.\n\nSecond.")
    editor = Doc()
    editor.apply_update(docs.state(d["id"]))
    seen: list[tuple[bytes, str]] = []
    unsubscribe = docs.subscribe(d["id"], lambda _id, update, by: seen.append((update, by)))
    shared = editor.get("doc", type=XmlFragment).children[0]
    first = ydoc.blocks(editor)[0][1]
    before = editor.get_state()
    first.insert(len(str(first)), " Typed.")
    edit.insert(docs, d["id"], RUN, "By the task.")
    docs.apply_update(d["id"], editor.get_update(before))
    for update, by in seen:
        if by != "you":
            editor.apply_update(update)
    unsubscribe()
    assert [model.plain_text(n) for n in ydoc.read_nodes(editor)] == ["First. Typed.", "Second.", "By the task."]
    assert [model.plain_text(n) for n in docs.nodes(d["id"])] == ["First. Typed.", "Second.", "By the task."]
    assert {by for _, by in seen} == {RUN, "you"} and shared is not None


def test_blocks_the_editor_splits_or_adds_get_ids_of_their_own(docs):
    """Enter in the editor copies a block's id to the new block, and a pasted block may have none: the store gives
    each a new id, and the editor gets the change."""
    d = docs.create("Split", "you", markdown="First.\n\nSecond.")
    editor = Doc()
    editor.apply_update(docs.state(d["id"]))
    first_id = ydoc.blocks(editor)[0][2]["id"]
    seen: list[bytes] = []
    unsubscribe = docs.subscribe(d["id"], lambda _id, update, by: seen.append(update))
    before = editor.get_state()
    with editor.transaction():
        ydoc.insert_nodes(editor, 1, [{"type": "p", "id": first_id, "children": [{"text": "Split off."}]}])
        ydoc.insert_nodes(editor, ydoc.length(editor), [{"type": "p", "children": [{"text": "Pasted."}]}])
    docs.apply_update(d["id"], editor.get_update(before))
    for update in seen:
        editor.apply_update(update)
    unsubscribe()
    ids = [n["id"] for n in docs.nodes(d["id"])]
    assert len(ids) == 4 and len(set(ids)) == 4 and ids[0] == first_id
    assert all(model.BLOCK_ID.fullmatch(i) for i in ids)
    assert [n["id"] for n in ydoc.read_nodes(editor)] == ids


def test_a_run_that_stops_is_no_longer_shown_writing(tmp_path):
    docs = Documents.at(tmp_path)  # the profile's store, as ael serve opens it
    one, two = docs.create("One", "you")["id"], docs.create("Two", "you")["id"]
    seen: list = []
    docs.listeners.append(lambda doc, what: seen.append((doc, what)))
    docs.set_presence(one, "aaaaaaaaaaaa", "b000001", "AEL task")
    docs.set_presence(two, "aaaaaaaaaaaa", "b000002", "AEL task")
    docs.set_presence(two, "bbbbbbbbbbbb", "b000003", "AEL task")
    seen.clear()
    Documents.stopped_writing("aaaaaaaaaaaa")
    assert docs.open(one).presence == {} and list(docs.open(two).presence) == ["bbbbbbbbbbbb"]
    assert sorted(seen) == sorted([(one, "presence"), (two, "presence")])
    seen.clear()
    Documents.stopped_writing("aaaaaaaaaaaa")  # nothing left to clear: no event
    assert seen == []


def test_tools_in_threads_edit_one_document_in_turn(docs):
    d = docs.create("Busy", "you", markdown="Start.")
    errors = []

    def work(i):
        try:
            edit.insert(docs, d["id"], RUN, f"Line {i}.")
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=work, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors and len(docs.nodes(d["id"])) == 9


def test_many_updates_are_merged_when_loaded(docs, tmp_path):
    d = docs.create("Long", "you", markdown="Start.")
    for i in range(210):
        edit.insert(docs, d["id"], "you", f"Line {i}.")
    again = Documents(tmp_path / "documents.sqlite3")
    assert len(again.nodes(d["id"])) == 211
    import sqlite3
    count = sqlite3.connect(tmp_path / "documents.sqlite3").execute("SELECT COUNT(*) FROM updates").fetchone()[0]
    assert count == 1
    assert json.dumps(again.nodes(d["id"]))  # plain JSON
