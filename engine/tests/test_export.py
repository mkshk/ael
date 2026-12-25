"""document.export (ael.export), and the desktop app's jobs: PDF printing and notify.send (ael.desktop)."""
from __future__ import annotations

import asyncio
import base64
import io
import json
import threading
import time
import xml.dom.minidom
import zipfile

import pytest

from ael import desktop, export
from ael.capabilities.impl import desktop as desktop_impl
from ael.capabilities.impl import document as document_impl
from ael.policy import Policy
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError

GUIDE = """\
# Answer email faster

*Five habits* that cut **repeat questions**. See [our site](https://example.com/a?b=1&c=2) or \
[this](javascript:alert(1)).

## Steps

1. Count your questions
2. Write answers once
   - keep them short
   - date them
3. Fix the cause

- [ ] Morning: refunds first
- [x] Tag repeats

> Quote with `code`.

```
saved_reply = "Thanks!"
```

| Habit | Time |
| --- | ---: |
| Count | 10 min |
| Reuse | 5 min |

---

Last line with <script>alert(1)</script> text.
"""


def test_markdown_parses_into_blocks():
    blocks = export.parse(GUIDE)
    kinds = [b.kind for b in blocks]
    assert kinds[:3] == ["heading", "paragraph", "heading"]
    items = [b for b in blocks if b.kind == "item"]
    assert [(b.level, b.ordered, export.plain(b.runs)) for b in items[:5]] == [
        (0, True, "Count your questions"), (0, True, "Write answers once"), (1, False, "keep them short"),
        (1, False, "date them"), (0, True, "Fix the cause")]
    checks = [b.check for b in items if b.check is not None]
    assert checks == [False, True]
    assert {"quote", "code", "table", "rule"} <= set(kinds)
    assert export.title_of(blocks, None) == "Answer email faster" and export.title_of(blocks, " Mine ") == "Mine"
    runs = export.parse("**bold** and *it* and `x` and [a](mailto:me@example.org)")[0].runs
    assert [(r.text.strip(), r.bold, r.italic, r.code, r.link) for r in runs if r.text.strip()] == [
        ("bold", True, False, False, None), ("and", False, False, False, None), ("it", False, True, False, None),
        ("and", False, False, False, None), ("x", False, False, True, None), ("and", False, False, False, None),
        ("a", False, False, False, "mailto:me@example.org")]


def test_html_is_one_safe_page():
    page = export.to_html(export.parse(GUIDE), "Answer email faster")
    assert page.startswith("<!DOCTYPE html>") and "<title>Answer email faster</title>" in page
    assert "Content-Security-Policy" in page and "default-src 'none'" in page
    assert '<a href="https://example.com/a?b=1&amp;c=2">our site</a>' in page
    assert "javascript:" not in page and "<script>" not in page and "&lt;script&gt;" in page
    assert page.count("<ol>") == 1 and page.count("<ul>") >= 1 and "<table>" in page and "<blockquote>" in page
    assert '<li class="check">☐ Morning: refunds first' in page and '<li class="check">☑ Tag repeats' in page


def test_docx_is_a_valid_word_package():
    data = export.to_docx(export.parse(GUIDE), "Answer email faster")
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = z.namelist()
        assert names[0] == "[Content_Types].xml"
        for name in ("word/document.xml", "word/styles.xml", "word/numbering.xml", "docProps/core.xml",
                     "word/_rels/document.xml.rels", "_rels/.rels"):
            assert name in names, name
        for name in names:
            if name.endswith((".xml", ".rels")):
                xml.dom.minidom.parseString(z.read(name))  # every part is well-formed XML
        body = z.read("word/document.xml").decode("utf-8")
        rels = z.read("word/_rels/document.xml.rels").decode("utf-8")
        assert "Count your questions" in body and "Heading1" in body and "<w:tbl>" in body
        assert 'Target="https://example.com/a?b=1&amp;c=2"' in rels and "javascript" not in rels
        assert "Answer email faster" in z.read("docProps/core.xml").decode("utf-8")
        assert all(i.date_time == (1980, 1, 1, 0, 0, 0) for i in z.infolist())


@pytest.mark.parametrize("path, given, expected", [
    ("out/a.docx", None, "docx"), ("out/a.HTML", None, "html"), ("a.htm", None, "html"), ("a.md", None, "md"),
    ("a.pdf", None, "pdf"), ("a.txt", "md", "md"), ("a", "docx", "docx")])
def test_format_comes_from_the_name_unless_given(path, given, expected):
    assert export.format_of(path, given) == expected


@pytest.mark.parametrize("path, given", [("a.txt", None), ("a.docx", "rtf")])
def test_unknown_formats_are_refused(path, given):
    with pytest.raises(ValueError):
        export.format_of(path, given)


def ctx(tmp_path, write=True) -> CallContext:
    pol = Policy.from_dict({"permissions": {"filesystem.write": [str(tmp_path)] if write else []}}, base=str(tmp_path))
    return CallContext("run-1", "save", "document.export@1.0.0", 0, permissions=pol.permissions,
                       workdir=str(tmp_path), policy=pol)


def args(**kw):
    return {"text": "# Hello\n\nWorld.", "path": "out/hello.html", "format": None, "title": None, "page_size": None,
            "overwrite": False, **kw}


def test_document_export_writes_and_refuses_to_replace(tmp_path):
    c = ctx(tmp_path)
    out = document_impl.export(args(), c)
    assert out == {"path": "out/hello.html", "format": "html", "bytes": (tmp_path / "out/hello.html").stat().st_size,
                   "title": "Hello"}
    assert document_impl.export(args(), c)["bytes"] == out["bytes"]  # the same text again: nothing to do
    with pytest.raises(CapabilityError, match="already exists") as e:
        document_impl.export(args(text="# Other"), c)
    assert e.value.type == "Exists"
    assert document_impl.export(args(text="# Other", overwrite=True), c)["title"] == "Other"
    word = document_impl.export(args(path="out/hello.docx", title="Greeting"), c)
    assert word["format"] == "docx" and zipfile.is_zipfile(tmp_path / "out/hello.docx")
    md = document_impl.export(args(path="notes.txt", format="md"), c)
    assert (tmp_path / "notes.txt").read_text(encoding="utf-8") == "# Hello\n\nWorld." and md["format"] == "md"
    with pytest.raises(CapabilityError, match="directory"):
        document_impl.export(args(path="out", format="html"), c)
    with pytest.raises(CapabilityError) as e:
        document_impl.export(args(path="a.rtf"), c)
    assert e.value.type == "InputError"


def test_pdf_needs_the_desktop_app(tmp_path):
    desktop.install(None)
    with pytest.raises(CapabilityError, match="desktop app") as e:
        document_impl.export(args(path="out/a.pdf"), ctx(tmp_path))
    assert e.value.type == "DesktopUnavailable"


# ---------------------------------------------------------------- the app's side

class FakeDesktopApp:
    """Plays the desktop app on the job stream: `answer(job)` returns the answer, or None for none."""

    def __init__(self, hub, answer):
        self.hub, self.answer, self.jobs = hub, answer, []
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        self.task = asyncio.run_coroutine_threadsafe(self.follow(), self.loop)
        deadline = time.monotonic() + 5
        while not hub.attached:
            assert time.monotonic() < deadline, "the fake app did not connect"
            time.sleep(0.01)

    async def follow(self):
        async for chunk in self.hub.follow():
            if chunk.startswith("event: job"):
                job = json.loads(chunk.split("data: ", 1)[1])
                self.jobs.append(job)
                reply = self.answer(job)
                if reply is not None:
                    self.hub.complete(job["id"], reply)

    def stop(self):
        self.loop.call_soon_threadsafe(self.task.cancel)
        deadline = time.monotonic() + 5
        while self.hub.attached:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        self.loop.call_soon_threadsafe(self.loop.stop)


@pytest.fixture
def app_desktop():
    hubs = []

    def start(answer):
        hub = desktop.AppDesktop()
        desktop.install(hub)
        app = FakeDesktopApp(hub, answer)
        hubs.append((hub, app))
        return hub, app

    yield start
    for hub, app in hubs:
        app.stop()
        desktop.install(None, hub)


def test_pdf_is_printed_by_the_app(tmp_path, app_desktop):
    pdf = b"%PDF-1.7\n%fake\n"
    _, app = app_desktop(lambda job: {"pdf": base64.b64encode(pdf).decode()})
    out = document_impl.export(args(path="out/a.pdf", page_size="Letter"), ctx(tmp_path))
    assert out["format"] == "pdf" and (tmp_path / "out/a.pdf").read_bytes() == pdf
    [job] = app.jobs
    assert job["op"] == "pdf" and job["page_size"] == "Letter" and job["html"].startswith("<!DOCTYPE html>")
    with pytest.raises(CapabilityError, match="page_size"):
        document_impl.export(args(path="out/b.pdf", page_size="B5"), ctx(tmp_path))


@pytest.mark.parametrize("answer, message", [
    ({"pdf": base64.b64encode(b"<html>not a pdf").decode()}, "not a PDF"),
    ({"pdf": "!!!"}, "not base64"),
    ({"error": {"code": "load_failed", "message": "the page did not load"}}, "could not print"),
])
def test_bad_answers_from_the_app_fail_the_step(tmp_path, app_desktop, answer, message):
    app_desktop(lambda job: answer)
    with pytest.raises(CapabilityError, match=message) as e:
        document_impl.export(args(path="out/a.pdf"), ctx(tmp_path))
    assert e.value.type == "PrintFailed"
    assert not (tmp_path / "out/a.pdf").exists()


def test_notifications_go_to_the_app_and_say_when_nobody_is_there(app_desktop):
    c = CallContext("run-7", "told", "notify.send@1.0.0", 0)
    desktop.install(None)
    assert desktop_impl.notify({"title": "Done", "body": "All filed"}, c) == {"shown": False}
    hub, app = app_desktop(lambda job: None)
    assert desktop_impl.notify({"title": "T" * 200, "body": "All filed"}, c) == {"shown": True}
    deadline = time.monotonic() + 5
    while not app.jobs:
        assert time.monotonic() < deadline
        time.sleep(0.01)
    [job] = app.jobs
    assert job["op"] == "notify" and job["run_id"] == "run-7" and len(job["title"]) == 120 and job["body"] == "All filed"
    with pytest.raises(CapabilityError, match="title"):
        desktop_impl.notify({"title": "  "}, c)
    assert not hub.jobs  # a notification is not waited for
