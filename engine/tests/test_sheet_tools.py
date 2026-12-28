"""sheet.read, sheet.sheets and sheet.write (decision 0025): Excel workbooks and CSV files, with the standard
library; and a workflow that groups rows, writes them to a workbook under its permissions, and reads them back."""
from __future__ import annotations

import asyncio
import io
import zipfile
from xml.etree import ElementTree

import pytest

from ael.capabilities import Registry
from ael.capabilities.impl import sheet
from ael.checker import Checker
from ael.ir import lower
from ael.parser import parse
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError

REG = Registry.default()
S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
ROWS = [
    {"Region": "North", "Sales": 112, "Share": 0.35, "Day": "2026-03-01", "At": "2026-03-01T09:30:00", "Ok": True,
     "Note": '=HYPERLINK("http://x.example")'},
    {"Region": "South", "Sales": 108.5, "Share": None, "Day": "2026-03-02", "Ok": False, "Note": "a\x01b <&>"},
]


def ctx(tmp_path) -> CallContext:
    c = CallContext("run", "step", "sheet.x@1.0.0", 1, policy=Policy.from_dict({}, base=str(tmp_path)),
                    workdir=str(tmp_path))
    return c


def parts(data: bytes) -> dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        return {n: z.read(n) for n in z.namelist()}


def test_a_workbook_round_trips_with_its_types(tmp_path):
    c = ctx(tmp_path)
    out = sheet.write({"path": "out/r.xlsx", "rows": ROWS, "sheet": "Sales: Q1/Q2"}, c)
    assert out == {"path": "out/r.xlsx", "format": "xlsx", "sheets": 1, "rows": 2, "bytes": out["bytes"]}
    got = sheet.read({"path": "out/r.xlsx"}, c)
    assert got["sheet"] == "Sales Q1 Q2"  # Excel's rules: no : / in a sheet's name
    assert got["columns"] == list(ROWS[0]) and got["total_rows"] == 2 and not got["truncated"]
    first, second = got["rows"]
    assert first == ROWS[0]  # numbers, dates, a date and time, booleans; the formula stays text
    assert second == {**ROWS[1], "At": None, "Note": "ab <&>"}  # control characters cannot be in XML
    assert sheet.sheets({"path": "out/r.xlsx"}, c) == [{"name": "Sales Q1 Q2", "rows": 3, "columns": 7,
                                                       "hidden": False}]


def test_text_is_never_written_as_a_formula_and_the_workbook_is_plain(tmp_path):
    c = ctx(tmp_path)
    sheet.write({"path": "r.xlsx", "rows": ROWS}, c)
    files = parts((tmp_path / "r.xlsx").read_bytes())
    assert set(files) == {"[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels",
                          "xl/styles.xml", "xl/worksheets/sheet1.xml"}
    for name, data in files.items():
        ElementTree.fromstring(data)  # well-formed XML
    ws = ElementTree.fromstring(files["xl/worksheets/sheet1.xml"])
    assert not list(ws.iter(S + "f"))  # no formulas at all
    note = next(cell for cell in ws.iter(S + "c") if cell.get("r") == "G2")
    assert note.get("t") == "inlineStr"
    assert ws.find(f"{S}sheetViews/{S}sheetView/{S}pane").get("state") == "frozen"
    assert ws.find(S + "autoFilter").get("ref") == "A1:G3"
    day = next(cell for cell in ws.iter(S + "c") if cell.get("r") == "D2")
    assert day.get("s") == "2" and day.find(S + "v").text == "46082"  # 2026-03-01 as an Excel date
    # the same rows give the same bytes: writing again is no change, and a different workbook needs overwrite
    before = (tmp_path / "r.xlsx").read_bytes()
    sheet.write({"path": "r.xlsx", "rows": ROWS}, c)
    assert (tmp_path / "r.xlsx").read_bytes() == before
    with pytest.raises(CapabilityError, match="already exists"):
        sheet.write({"path": "r.xlsx", "rows": ROWS[:1]}, c)
    sheet.write({"path": "r.xlsx", "rows": ROWS[:1], "overwrite": True}, c)
    assert sheet.read({"path": "r.xlsx"}, c)["total_rows"] == 1


def test_a_csv_file_protects_formulas_and_reads_back_typed(tmp_path):
    c = ctx(tmp_path)
    sheet.write({"path": "r.csv", "rows": ROWS, "columns": ["Region", "Sales", "Ok", "Note"]}, c)
    raw = (tmp_path / "r.csv").read_bytes()
    assert raw.startswith(b"\xef\xbb\xbfRegion,Sales,Ok,Note\r\n")  # UTF-8 as Excel opens it
    assert "'=HYPERLINK" in raw.decode("utf-8-sig")
    rows = sheet.read({"path": "r.csv"}, c)["rows"]
    assert rows[0] == {"Region": "North", "Sales": 112, "Ok": True, "Note": '\'=HYPERLINK("http://x.example")'}
    assert rows[1]["Sales"] == 108.5
    assert sheet.read({"path": "r.csv", "types": False}, c)["rows"][0]["Sales"] == "112"
    (tmp_path / "ids.csv").write_text("id,code\n007,-5\n12345678901234567,=1+1\n")
    rows = sheet.read({"path": "ids.csv"}, c)["rows"]
    assert rows == [{"id": "007", "code": -5}, {"id": "12345678901234567", "code": "=1+1"}]  # ids stay text
    from ael.capabilities.impl.sheet import csv_text
    assert csv_text(["a"], [{"a": "-5"}, {"a": "-x"}, {"a": "@SUM(1)"}]) == "a\r\n-5\r\n'-x\r\n'@SUM(1)\r\n"


def test_several_sheets_a_range_and_no_header(tmp_path):
    c = ctx(tmp_path)
    sheet.write({"path": "book.xlsx", "sheets": [
        {"name": "Q1", "rows": [{"a": 1, "b": 2}, {"a": 3, "b": 4}]},
        {"name": "q1", "rows": [{"x": "y"}]},  # names are unique without regard to case
        {"name": "Empty", "rows": []}]}, c)
    assert [s["name"] for s in sheet.sheets({"path": "book.xlsx"}, c)] == ["Q1", "q1 (2)", "Empty"]
    assert sheet.read({"path": "book.xlsx", "sheet": "2"}, c)["rows"] == [{"x": "y"}]
    assert sheet.read({"path": "book.xlsx", "sheet": "Q1", "range": "B1:B3"}, c)["rows"] == [{"b": 2}, {"b": 4}]
    got = sheet.read({"path": "book.xlsx", "header": False, "limit": 2}, c)
    assert got["columns"] == ["A", "B"] and got["rows"] == [{"A": "a", "B": "b"}, {"A": 1, "B": 2}]
    assert got["truncated"] and got["total_rows"] == 3
    assert sheet.read({"path": "book.xlsx", "sheet": "Empty"}, c)["rows"] == []
    with pytest.raises(CapabilityError, match="no sheet 'Nope'.*'Q1'"):
        sheet.read({"path": "book.xlsx", "sheet": "Nope"}, c)


def test_what_is_refused(tmp_path):
    c = ctx(tmp_path)
    (tmp_path / "old.xls").write_bytes(b"\xd0\xcf\x11\xe0")
    with pytest.raises(CapabilityError, match="old Excel file"):
        sheet.read({"path": "old.xls"}, c)
    with pytest.raises(CapabilityError, match="xlsx, .csv or .tsv"):
        sheet.write({"path": "r.docx", "rows": []}, c)
    with pytest.raises(CapabilityError, match="not both"):
        sheet.write({"path": "r.xlsx", "rows": [], "sheets": []}, c)
    with pytest.raises(CapabilityError, match="one sheet"):
        sheet.write({"path": "r.csv", "sheets": [{"rows": []}, {"rows": []}]}, c)
    with pytest.raises(CapabilityError, match="without macros"):
        sheet.write({"path": "r.xlsm", "rows": []}, c)
    with pytest.raises(CapabilityError, match="range"):
        sheet.read({"path": "x.csv", "range": "Sheet1!A1"}, c)
    with pytest.raises(CapabilityError, match="does not exist"):
        sheet.read({"path": "missing.xlsx"}, c)
    (tmp_path / "bad.xlsx").write_bytes(b"not a zip")
    with pytest.raises(CapabilityError, match="not a readable Office file"):
        sheet.read({"path": "bad.xlsx"}, c)


def test_ranges_and_column_letters():
    assert [sheet.column_letters(i) for i in (0, 25, 26, 701, 702)] == ["A", "Z", "AA", "ZZ", "AAA"]
    assert sheet.parse_range("A1:D20") == (0, 0, 19, 3)
    assert sheet.parse_range("$b$2") == (1, 1, 1, 1)
    assert sheet.parse_range("B:D")[1::2] == (1, 3)
    assert sheet.parse_range("2:9")[::2] == (1, 8)
    with pytest.raises(CapabilityError, match="ends before"):
        sheet.parse_range("D5:A1")


REPORT = """
workflow totals {
  permissions {
    filesystem.write: ["out/totals.xlsx"]
    filesystem.read: ["out/totals.xlsx"]
  }

  step grouped {
    use data.group
    rows: [{region: "North", sales: 5}, {region: "South", sales: 3}, {region: "North", sales: "7"}]
    by: ["region"]
    aggregates: [{column: "sales", op: "sum", as: "total"}]
  }

  step saved {
    use sheet.write
    path: "out/totals.xlsx"
    rows: grouped
    sheet: "Totals"
  }

  step back {
    use sheet.read
    path: saved.path
  }

  output {
    rows = back.rows
  }
}
"""


def test_a_workflow_totals_rows_writes_a_workbook_and_reads_it_back(tmp_path):
    module, diags = parse(REPORT)
    assert diags.ok, diags.sorted()
    result = Checker(module, REG, diags).check()
    assert diags.ok, [d.message for d in diags.sorted()]
    doc = lower(result, REPORT, "test.ael")
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])
    pol = Policy.from_dict({"permissions": {"filesystem.read": ["./out"], "filesystem.write": ["./out"]}},
                           base=str(tmp_path))
    run = asyncio.run(Runtime(doc, bindings, RunOptions(policy=pol, workdir=str(tmp_path))).run("totals", {}))
    assert run.status == "succeeded", run.error
    assert run.outputs["rows"] == [{"region": "North", "total": 12}, {"region": "South", "total": 3}]
    # without the policy's grant the workflow does not start
    run = asyncio.run(Runtime(doc, bindings, RunOptions(policy=Policy.from_dict({}, base=str(tmp_path)),
                                                        workdir=str(tmp_path))).run("totals", {}))
    assert run.status == "failed" and run.error["type"] == "PermissionDenied"
