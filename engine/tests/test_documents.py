"""document.extract_text for Word, PowerPoint and Excel files (Office Open XML), with its limits."""
import zipfile

import pytest

from ael.capabilities.impl import document
from ael.capabilities.impl.document import extract_text
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError

W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'


def office(path, parts):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, text in parts.items():
            z.writestr(name, text)
    return str(path)


def ctx(tmp_path, **limits):
    return CallContext("r", "n", "document.extract_text@1.0.0", 1, workdir=str(tmp_path),
                       limits={"max_file_bytes": 10 * 1024 * 1024, **limits})


def para(text):
    return f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>"


def test_docx_paragraphs_tabs_and_tables(tmp_path):
    body = (para("Quarterly report") +
            "<w:p><w:r><w:t>Revenue</w:t><w:tab/><w:t>grew</w:t><w:br/><w:t>again.</w:t></w:r></w:p>"
            "<w:tbl><w:tr><w:tc>" + para("Region") + "</w:tc><w:tc>" + para("Total") + "</w:tc></w:tr>"
            "<w:tr><w:tc>" + para("North") + "</w:tc><w:tc>" + para("42") + "</w:tc></w:tr></w:tbl>")
    path = office(tmp_path / "r.docx", {"word/document.xml": f"<w:document {W}><w:body>{body}</w:body></w:document>"})
    out = extract_text({"path": path}, ctx(tmp_path))
    assert out["format"] == "docx" and out["pages"] == 1
    assert out["content"] == "Quarterly report\nRevenue\tgrew\nagain.\nRegion\tTotal\nNorth\t42"


def test_pptx_slides_in_order(tmp_path):
    def slide(*texts):
        ps = "".join(f"<a:p><a:r><a:t>{t}</a:t></a:r></a:p>" for t in texts)
        return f"<p:sld {A} {P}><p:cSld><p:spTree><p:sp><p:txBody>{ps}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>"

    parts = {"ppt/presentation.xml": f"<p:presentation {P}/>",
             "ppt/slides/slide2.xml": slide("Second"), "ppt/slides/slide10.xml": slide("Tenth"),
             "ppt/slides/slide1.xml": slide("Title", "Subtitle")}
    out = extract_text({"path": office(tmp_path / "d.pptx", parts)}, ctx(tmp_path))
    assert out["pages"] == 3
    assert out["content"] == "Slide 1\nTitle\nSubtitle\n\nSlide 2\nSecond\n\nSlide 3\nTenth"
    out = extract_text({"path": str(tmp_path / "d.pptx"), "max_pages": 1}, ctx(tmp_path))
    assert out["content"] == "Slide 1\nTitle\nSubtitle" and out["pages"] == 3


def test_xlsx_sheets_shared_strings_and_types(tmp_path):
    parts = {
        "xl/workbook.xml": f'<workbook {S} {R}><sheets><sheet name="Leads" sheetId="1" r:id="rId1"/>'
                           f'<sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
                                      'relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/>'
                                      '<Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
        "xl/sharedStrings.xml": f"<sst {S}><si><t>Name</t></si><si><t>Ada</t></si><si><r><t>Grace </t></r>"
                                "<r><t>H.</t></r></si></sst>",
        "xl/worksheets/sheet1.xml": f'<worksheet {S}><sheetData>'
                                    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>Score'
                                    '</t></is></c></row>'
                                    '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="b"><v>1</v></c>'
                                    '<c r="C2"><v>9.5</v></c></row>'
                                    '<row r="3"><c r="A3" t="s"><v>2</v></c></row></sheetData></worksheet>',
        "xl/worksheets/sheet2.xml": f'<worksheet {S}><sheetData><row r="1"><c r="A1" t="str"><v>a\tb</v></c>'
                                    '</row></sheetData></worksheet>',
    }
    out = extract_text({"path": office(tmp_path / "b.xlsx", parts)}, ctx(tmp_path))
    assert out["pages"] == 2
    assert out["content"] == "# Leads\nName\t\tScore\nAda\tTRUE\t9.5\nGrace H.\n\n# Notes\na b"


def test_office_files_that_are_not_what_they_say(tmp_path):
    (tmp_path / "x.docx").write_bytes(b"not a zip")
    with pytest.raises(CapabilityError) as e:
        extract_text({"path": str(tmp_path / "x.docx")}, ctx(tmp_path))
    assert e.value.type == "InvalidDocument"
    path = office(tmp_path / "y.docx", {"other.xml": "<a/>"})
    with pytest.raises(CapabilityError, match="not a Word document"):
        extract_text({"path": path}, ctx(tmp_path))
    path = office(tmp_path / "z.docx", {"word/document.xml": "<w:document"})
    with pytest.raises(CapabilityError, match="not valid XML"):
        extract_text({"path": path}, ctx(tmp_path))


def test_a_dtd_is_refused(tmp_path):
    bomb = ('<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;">]>'
            f"<w:document {W}><w:body>{para('&b;')}</w:body></w:document>")
    path = office(tmp_path / "e.docx", {"word/document.xml": bomb})
    with pytest.raises(CapabilityError, match="DTD"):
        extract_text({"path": path}, ctx(tmp_path))


def test_a_zip_bomb_stops_at_the_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(document, "OFFICE_PART", 1024 * 1024)
    huge = f"<w:document {W}><w:body>" + para("x" * (3 * 1024 * 1024)) + "</w:body></w:document>"
    path = office(tmp_path / "bomb.docx", {"word/document.xml": huge})
    assert (tmp_path / "bomb.docx").stat().st_size < 64 * 1024  # it compresses to almost nothing
    with pytest.raises(CapabilityError, match="expands too far"):
        extract_text({"path": path}, ctx(tmp_path))
