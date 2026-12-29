"""Spreadsheets (decision 0025): sheet.read, sheet.sheets and sheet.write, for Excel workbooks (.xlsx) and CSV
files, with the standard library.

Reading keeps a cell's type: numbers stay numbers, TRUE and FALSE are booleans, and a number in a date format is
an ISO date (2026-03-01, or 2026-03-01T09:30:00 with a time). A formula gives the value Excel saved with it; AEL
never calculates. Rows come as maps keyed by the header row (or by column letters, with header: false).

Writing makes a plain workbook: a bold header row that stays in view, an autofilter, column widths that fit, and
ISO dates as real dates. Text is always text: a cell that starts with = is never written as a formula, so a value
read from a web page or a model cannot run in Excel. In a CSV file such a cell gets a leading apostrophe
(protect_formulas, on by default), as Excel and other spreadsheet programs otherwise treat it as a formula.
"""
from __future__ import annotations

import csv
import io
import json
import math
import os
import re
import zipfile
from datetime import date, datetime, timedelta
from xml.sax.saxutils import escape

from ...runtime.errors import CapabilityError
from .document import R, S, _Package

MAX_ROWS = 100_000  # rows read or written by one call
MAX_COLUMNS = 1_000
MAX_CSV_BYTES = 64 * 1024 * 1024
MAX_CELL = 32_767  # Excel's longest text in a cell
MAX_SHEETS = 50
CSV_FORMATS = {"csv": ",", "tsv": "\t"}
XLSX_FORMATS = {"xlsx", "xlsm"}
# Built-in number formats that show a date or a time (ECMA-376, part 1, 18.8.30).
DATE_FORMATS = set(range(14, 23)) | set(range(27, 37)) | {45, 46, 47} | set(range(50, 59))
CELL_REF = re.compile(r"^([A-Z]{1,3})([0-9]{1,7})$")
ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
ISO_DATETIME = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$")
NUMBER = re.compile(r"^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$")
BAD_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")
SHEET_NAME_BAD = re.compile(r"[\[\]:*?/\\]")


def _bad(message: str, kind: str = "InputError") -> CapabilityError:
    return CapabilityError(message, type=kind, retryable=False)


def _format(shown: str) -> str:
    ext = os.path.splitext(str(shown))[1].lower().lstrip(".")
    if ext in XLSX_FORMATS or ext in CSV_FORMATS:
        return ext
    if ext == "xls":
        raise _bad(f"{shown} is an old Excel file (.xls), which AEL does not read: save it as .xlsx in Excel first")
    raise _bad(f"{shown}: a spreadsheet is .xlsx, .csv or .tsv")


def _limit(args: dict, key: str = "limit", default: int = 10_000) -> int:
    value = args.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_ROWS:
        raise _bad(f"{key} must be 1 to {MAX_ROWS}")
    return value


# ---------------------------------------------------------------- cell references

def column_letters(index: int) -> str:
    """0 -> A, 25 -> Z, 26 -> AA."""
    out = ""
    index += 1
    while index:
        index, rest = divmod(index - 1, 26)
        out = chr(65 + rest) + out
    return out


def column_index(letters: str) -> int:
    n = 0
    for ch in letters:
        n = n * 26 + (ord(ch) - 64)
    return n - 1


def _ref(ref: str) -> tuple[int, int] | None:
    """A cell reference such as B7 -> (row 6, column 1), counted from 0."""
    m = CELL_REF.match(ref.upper().replace("$", ""))
    return (int(m.group(2)) - 1, column_index(m.group(1))) if m else None


def parse_range(text: str | None) -> tuple[int, int, int, int] | None:
    """A1:D20 -> (first row, first column, last row, last column), from 0; B:D and 2:9 work too."""
    if not text:
        return None
    raw = text.strip().upper().replace("$", "")
    if "!" in raw:
        raise _bad("range: name the sheet with sheet, and give the cells alone, such as A1:D20")
    first, _, last = raw.partition(":")
    last = last or first

    def corner(part: str, end: bool) -> tuple[int, int]:
        if CELL_REF.match(part):
            return _ref(part)  # type: ignore[return-value]
        if re.fullmatch(r"[A-Z]{1,3}", part):
            return (MAX_ROWS * 10 if end else 0), column_index(part)
        if re.fullmatch(r"[0-9]{1,7}", part) and int(part) >= 1:
            return int(part) - 1, (MAX_COLUMNS - 1 if end else 0)
        raise _bad(f"range {text!r}: give cells such as A1:D20, columns such as B:D, or rows such as 2:50")

    r0, c0 = corner(first, False)
    r1, c1 = corner(last, True)
    if r1 < r0 or c1 < c0:
        raise _bad(f"range {text!r} ends before it starts")
    return r0, c0, r1, c1


# ---------------------------------------------------------------- reading a workbook

def _date_styles(pkg: _Package) -> set[int]:
    """The indexes of cell styles (cellXfs) whose number format shows a date or a time."""
    root = pkg.xml("xl/styles.xml")
    if root is None:
        return set()
    custom = {}
    for fmt in root.iter(S + "numFmt"):
        try:
            custom[int(fmt.get("numFmtId", "-1"))] = fmt.get("formatCode", "")
        except ValueError:
            continue
    xfs = root.find(S + "cellXfs")
    out = set()
    for i, xf in enumerate(xfs if xfs is not None else []):
        try:
            fid = int(xf.get("numFmtId", "0"))
        except ValueError:
            continue
        if fid in DATE_FORMATS or (fid in custom and _is_date_code(custom[fid])):
            out.add(i)
    return out


def _is_date_code(code: str) -> bool:
    """A custom format such as dd/mm/yyyy or h:mm shows a date or time; 0.00, "kg" 0 or [Red]0 does not."""
    plain = re.sub(r'"[^"]*"|\\.|\[[^\]]*\]', "", code.split(";")[0]).lower()
    return bool(re.search(r"[dmyhs]", plain)) and not re.search(r"[0#?]", plain)


def _serial_date(value: float, base_1904: bool):
    if not math.isfinite(value) or not -1 < value < 2_958_466:  # Excel's last day: 9999-12-31
        return value
    start = datetime(1904, 1, 1) if base_1904 else datetime(1899, 12, 30)
    moment = start + timedelta(days=value)
    moment = moment.replace(microsecond=0) + timedelta(seconds=round(moment.microsecond / 1e6))
    if value < 1 and not base_1904:
        return moment.strftime("%H:%M:%S")
    if moment.hour == moment.minute == moment.second == 0:
        return moment.date().isoformat()
    return moment.isoformat(timespec="seconds")


def _number(text: str):
    try:
        f = float(text)
    except ValueError:
        return text
    if not math.isfinite(f):
        return text
    return int(f) if f.is_integer() and abs(f) < 1e15 else f


class Workbook:
    """An .xlsx file's sheets, read with limits (ael.capabilities.impl.document._Package)."""

    def __init__(self, path: str, shown: str):
        self.pkg = _Package(path, shown)
        try:
            book = self.pkg.xml("xl/workbook.xml")
            if book is None:
                raise self.pkg.bad("no xl/workbook.xml: not an Excel workbook")
            pr = book.find(S + "workbookPr")
            self.base_1904 = pr is not None and pr.get("date1904") in ("1", "true")
            rels = self.pkg.xml("xl/_rels/workbook.xml.rels")
            targets = {}
            for rel in rels if rels is not None else []:
                target = rel.get("Target", "")
                targets[rel.get("Id")] = target.lstrip("/") if target.startswith("/") else "xl/" + target
            self.sheets = [{"name": s.get("name") or f"Sheet{i}", "part": targets.get(s.get(R + "id")),
                            "hidden": s.get("state") in ("hidden", "veryHidden")}
                           for i, s in enumerate(book.iter(S + "sheet"), 1)]
            shared_root = self.pkg.xml("xl/sharedStrings.xml")
            self.shared = ["".join(t.text or "" for t in si.iter(S + "t")) for si in shared_root.iter(S + "si")] \
                if shared_root is not None else []
            self.dates = _date_styles(self.pkg)
        except BaseException:
            self.pkg.close()
            raise

    def close(self) -> None:
        self.pkg.close()

    def find(self, sheet) -> dict:
        if not self.sheets:
            raise self.pkg.bad("the workbook has no sheets")
        if sheet is None or sheet == "":
            return self.sheets[0]
        for s in self.sheets:
            if s["name"] == sheet:
                return s
        for s in self.sheets:
            if s["name"].casefold() == str(sheet).casefold():
                return s
        if str(sheet).isdigit() and 1 <= int(sheet) <= len(self.sheets):  # the second sheet: "2"
            return self.sheets[int(sheet) - 1]
        names = ", ".join(repr(s["name"]) for s in self.sheets[:20])
        raise _bad(f"{self.pkg.shown} has no sheet {sheet!r}; its sheets are {names}", "NotFound")

    def cells(self, sheet: dict):
        """(row, column, value) for each cell with a value, row by row, from 0."""
        root = self.pkg.xml(sheet["part"]) if sheet["part"] else None
        if root is None:
            return
        data = root.find(S + "sheetData")
        next_row = 0
        for row in data if data is not None else []:
            if row.tag != S + "row":
                continue
            try:
                r = int(row.get("r")) - 1 if row.get("r") else next_row
            except ValueError:
                r = next_row
            next_row = r + 1
            next_col = 0
            for c in row.iter(S + "c"):
                at = _ref(c.get("r", "")) if c.get("r") else None
                col = at[1] if at else next_col
                next_col = col + 1
                value = self._value(c)
                if value is not None and value != "":
                    yield r, col, value

    def _value(self, c):
        kind, v = c.get("t"), c.find(S + "v")
        if kind == "inlineStr":
            return "".join(t.text or "" for t in c.iter(S + "t"))
        if v is None or v.text is None:
            return None
        text = v.text
        if kind == "s":
            i = int(text) if text.isdigit() else -1
            return self.shared[i] if 0 <= i < len(self.shared) else ""
        if kind == "b":
            return text.strip() in ("1", "true")
        if kind in ("str", "e"):
            return text
        if kind == "d":
            return text
        value = _number(text)
        if isinstance(value, str):
            return value
        try:
            style = int(c.get("s", "0"))
        except ValueError:
            style = 0
        if style in self.dates:
            return _serial_date(float(value), self.base_1904)
        return value

    def size(self, sheet: dict) -> tuple[int, int]:
        """Rows and columns that hold values."""
        rows = cols = 0
        for r, col, _ in self.cells(sheet):
            rows, cols = max(rows, r + 1), max(cols, col + 1)
        return rows, cols


def _header(values: list, width: int) -> list[str]:
    names, seen = [], set()
    for i in range(width):
        raw = values[i] if i < len(values) else None
        base = (str(raw).strip() if raw not in (None, "") else "") or column_letters(i)
        name, n = base, 2
        while name in seen:
            name, n = f"{base}_{n}", n + 1
        seen.add(name)
        names.append(name)
    return names


def _grid(cells, bounds, limit: int, header: bool):
    """The cells in bounds as rows of values (columns from the range's first), the width, and the rows seen."""
    r0, c0, r1, c1 = bounds if bounds else (0, 0, MAX_ROWS * 10, MAX_COLUMNS - 1)
    rows: dict[int, dict[int, object]] = {}
    width = 0
    total = 0
    last_row = None
    wanted = limit + (1 if header else 0)
    for r, col, value in cells:
        if r > r1:
            break
        if r < r0 or not c0 <= col <= c1 or col - c0 >= MAX_COLUMNS:
            continue
        if r != last_row:
            last_row = r
            total += 1
        if len(rows) >= wanted and r not in rows:
            continue
        rows.setdefault(r, {})[col - c0] = value
        width = max(width, col - c0 + 1)
    ordered = [rows[r] for r in sorted(rows)]
    return [[row.get(i) for i in range(width)] for row in ordered], width, total


def _records(grid: list[list], width: int, header: bool, limit: int) -> tuple[list[str], list[dict]]:
    if header and grid:
        names, body = _header(grid[0], width), grid[1:]
    else:
        names, body = [column_letters(i) for i in range(width)], grid
    return names, [dict(zip(names, row)) for row in body[:limit]]


def _csv_text(path: str, shown: str) -> str:
    try:
        size = os.path.getsize(path)
    except OSError as exc:
        raise _bad(f"cannot read {shown}: {exc.strerror or exc}", "NotFound" if isinstance(exc, FileNotFoundError)
                   else "ReadError") from None
    if size > MAX_CSV_BYTES:
        raise _bad(f"{shown} is {size} bytes; AEL reads CSV files of up to {MAX_CSV_BYTES} bytes")
    with open(path, "rb") as fh:
        data = fh.read()
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")


def _typed(text: str):
    """A CSV cell as AEL reads it with types: whole and decimal numbers (not 007 or 1e5 written as text)."""
    s = text.strip()
    if NUMBER.match(s) and "e" not in s.lower():
        if re.fullmatch(r"-?(0|[1-9]\d*)", s):
            return int(s) if len(s) < 16 else s  # a long id stays text: a float would lose its digits
        return float(s)
    if s.upper() in ("TRUE", "FALSE"):
        return s.upper() == "TRUE"
    return s


def _csv_cells(text: str, delimiter: str, types: bool):
    reader = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter)
    try:
        for r, row in enumerate(reader):
            for c, cell in enumerate(row):
                if cell.strip():
                    yield r, c, _typed(cell) if types else cell.strip()
    except csv.Error as exc:
        raise _bad(f"invalid CSV: {exc}", "InvalidCSV") from None


def read(args: dict, ctx) -> dict:
    """sheet.read: the rows of a sheet (or a CSV file) as maps keyed by the header."""
    shown = args["path"]
    fmt = _format(shown)
    path = ctx.resolve(shown)
    limit = _limit(args)
    header = args.get("header", True) is not False
    bounds = parse_range(args.get("range"))
    if fmt in CSV_FORMATS:
        delimiter = args.get("delimiter") or CSV_FORMATS[fmt]
        if delimiter in ("\\t", "tab"):
            delimiter = "\t"
        if len(delimiter) != 1 or delimiter in "\r\n\"":
            raise _bad("delimiter must be one character, such as , ; or a tab")
        cells = _csv_cells(_csv_text(path, shown), delimiter, args.get("types", True) is not False)
        grid, width, total = _grid(cells, bounds, limit, header)
        name = os.path.splitext(os.path.basename(str(shown)))[0]
    else:
        if not os.path.isfile(path):
            raise _bad(f"{shown} does not exist", "NotFound")
        book = Workbook(path, str(shown))
        try:
            sheet = book.find(args.get("sheet"))
            grid, width, total = _grid(book.cells(sheet), bounds, limit, header)
            name = sheet["name"]
        finally:
            book.close()
    columns, rows = _records(grid, width, header, limit)
    body_total = max(0, total - (1 if header and grid else 0))
    truncated = body_total > len(rows)
    if truncated:
        ctx.log(f"read the first {len(rows)} of {body_total} rows", sheet=name)
    return {"path": shown, "sheet": name, "columns": columns, "rows": rows, "total_rows": body_total,
            "truncated": truncated}


def sheets(args: dict, ctx) -> list[dict]:
    """sheet.sheets: a workbook's sheets, with how many rows and columns hold values."""
    shown = args["path"]
    fmt = _format(shown)
    path = ctx.resolve(shown)
    if fmt in CSV_FORMATS:
        rows = cols = 0
        for r, c, _ in _csv_cells(_csv_text(path, shown), CSV_FORMATS[fmt], False):
            rows, cols = max(rows, r + 1), max(cols, c + 1)
        return [{"name": os.path.splitext(os.path.basename(str(shown)))[0], "rows": rows, "columns": cols,
                 "hidden": False}]
    if not os.path.isfile(path):
        raise _bad(f"{shown} does not exist", "NotFound")
    book = Workbook(path, str(shown))
    try:
        out = []
        for s in book.sheets[:MAX_SHEETS]:
            rows, cols = book.size(s)
            out.append({"name": s["name"], "rows": rows, "columns": cols, "hidden": s["hidden"]})
        return out
    finally:
        book.close()


# ---------------------------------------------------------------- writing

def _cell_text(value) -> str:
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, default=str)
    return str(value)


def _columns(rows: list, given) -> list[str]:
    if given:
        if not isinstance(given, list) or not all(isinstance(c, str) and c for c in given):
            raise _bad("columns: a list of column names")
        return list(dict.fromkeys(given))
    names: dict[str, None] = {}
    for row in rows:
        for k in row:
            names.setdefault(str(k), None)
    return list(names)


def _check_rows(rows, where: str) -> list[dict]:
    if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
        raise _bad(f"{where}: a list of rows, each a map from column to value")
    if len(rows) > MAX_ROWS:
        raise _bad(f"{where}: at most {MAX_ROWS} rows")
    return rows


def _sheet_name(raw, i: int, used: set[str]) -> str:
    name = re.sub(r"\s+", " ", SHEET_NAME_BAD.sub(" ", str(raw or f"Sheet{i}"))).strip().strip("'")[:31] or f"Sheet{i}"
    base, n = name, 2
    while name.casefold() in used:
        suffix = f" ({n})"
        name, n = base[:31 - len(suffix)] + suffix, n + 1
    used.add(name.casefold())
    return name


def _excel_value(value, dates: bool):
    """(kind, text, style) for a cell: n (number), b (boolean), s (inline text) or d (a date, as a serial)."""
    if isinstance(value, bool):
        return "b", "1" if value else "0", 0
    if isinstance(value, int):
        return "n", str(value), 0
    if isinstance(value, float):
        return ("n", repr(value), 0) if math.isfinite(value) else ("s", str(value), 0)
    text = _cell_text(value)
    if dates and len(text) <= 26 and (ISO_DATE.match(text) or ISO_DATETIME.match(text)):
        try:
            if ISO_DATE.match(text):
                serial = (date.fromisoformat(text) - date(1899, 12, 30)).days
                if serial > 60:
                    return "n", str(serial), 2
            else:
                moment = datetime.fromisoformat(text.replace(" ", "T"))
                delta = moment - datetime(1899, 12, 30)
                serial = delta.days + delta.seconds / 86400
                if serial > 60:
                    return "n", repr(round(serial, 8)), 3
        except ValueError:
            pass
    return "s", text, 0


def _width(text: str) -> float:
    longest = max((len(line) for line in text.split("\n")), default=0)
    return min(60.0, max(8.0, longest * 1.1 + 2))


def _sheet_xml(columns: list[str], rows: list[dict], dates: bool, ctx, name: str) -> str:
    widths = [_width(c) for c in columns]
    out_rows = []
    cut = 0

    def cell(ref: str, value, header: bool = False) -> str:
        nonlocal cut
        kind, text, style = ("s", _cell_text(value), 1) if header else _excel_value(value, dates)
        styled = f' s="{style}"' if style else ""
        if kind == "s":  # inline text: never a formula
            text = BAD_XML.sub("", text)
            if len(text) > MAX_CELL:
                text, cut = text[:MAX_CELL], cut + 1
            return f'<c r="{ref}" t="inlineStr"{styled}><is><t xml:space="preserve">{escape(text)}</t></is></c>'
        typed = ' t="b"' if kind == "b" else ""
        return f'<c r="{ref}"{typed}{styled}><v>{text}</v></c>'

    letters = [column_letters(i) for i in range(len(columns))]
    out_rows.append('<row r="1">' + "".join(cell(f"{letters[i]}1", c, True) for i, c in enumerate(columns))
                    + "</row>")
    for n, row in enumerate(rows, 2):
        cells = []
        for i, col in enumerate(columns):
            value = row.get(col)
            if value is None or value == "":
                continue
            cells.append(cell(f"{letters[i]}{n}", value))
            if len(widths) > i and widths[i] < 60:
                widths[i] = max(widths[i], _width(_cell_text(value)) if not isinstance(value, (int, float)) else
                                min(20.0, len(str(value)) + 2.0))
        out_rows.append(f'<row r="{n}">' + "".join(cells) + "</row>")
    if cut:
        ctx.log(f"sheet {name}: {cut} cells longer than {MAX_CELL} characters were cut to fit Excel")
    last = f"{letters[-1]}{len(rows) + 1}" if columns else "A1"
    cols = "".join(f'<col min="{i + 1}" max="{i + 1}" width="{w:.1f}" customWidth="1"/>' for i, w in enumerate(widths))
    view = ('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" '
            'state="frozen"/></sheetView></sheetViews>') if columns else ""
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            f'<dimension ref="A1:{last}"/>{view}<sheetFormatPr defaultRowHeight="15"/>'
            + (f"<cols>{cols}</cols>" if cols else "") + "<sheetData>" + "".join(out_rows) + "</sheetData>"
            + (f'<autoFilter ref="A1:{last}"/>' if columns and rows else "") + "</worksheet>")


STYLES = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
          '<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/></numFmts>'
          '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font>'
          '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>'
          '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/>'
          '</fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
          '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
          '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
          '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
          '<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
          '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
          '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>')


def xlsx_bytes(sheets_data: list[tuple[str, list[str], list[dict]]], dates: bool, ctx) -> bytes:
    """A workbook of (name, columns, rows) sheets. The same input gives the same bytes."""
    n = len(sheets_data)
    content_types = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
                     '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                     '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                     '<Default Extension="xml" ContentType="application/xml"/>'
                     '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.'
                     'spreadsheetml.sheet.main+xml"/>'
                     '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.'
                     'spreadsheetml.styles+xml"/>'
                     + "".join(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/'
                               'vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in range(1, n + 1))
                     + "</Types>")
    root_rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
                 '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                 '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
                 'officeDocument" Target="xl/workbook.xml"/></Relationships>')
    book = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<bookViews><workbookView/></bookViews><sheets>'
            + "".join(f'<sheet name="{escape(name, {chr(34): "&quot;"})}" sheetId="{i}" r:id="rId{i}"/>'
                      for i, (name, _, _) in enumerate(sheets_data, 1))
            + "</sheets></workbook>")
    book_rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
                 '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                 + "".join(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                           f'relationships/worksheet" Target="worksheets/sheet{i}.xml"/>' for i in range(1, n + 1))
                 + f'<Relationship Id="rId{n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                 'relationships/styles" Target="styles.xml"/></Relationships>')
    parts = [("[Content_Types].xml", content_types), ("_rels/.rels", root_rels), ("xl/workbook.xml", book),
             ("xl/_rels/workbook.xml.rels", book_rels), ("xl/styles.xml", STYLES)]
    for i, (name, columns, rows) in enumerate(sheets_data, 1):
        parts.append((f"xl/worksheets/sheet{i}.xml", _sheet_xml(columns, rows, dates, ctx, name)))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name, text in parts:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, text.encode("utf-8"))
    return out.getvalue()


def _protected(text: str) -> str:
    """A CSV cell that a spreadsheet program would run as a formula gets a leading apostrophe (not numbers)."""
    if text and text[0] in "=+-@\t\r" and not NUMBER.match(text.strip()):
        return "'" + text
    return text


def csv_text(columns: list[str], rows: list[dict], delimiter: str = ",", protect: bool = True) -> str:
    out = io.StringIO()
    writer = csv.writer(out, delimiter=delimiter, lineterminator="\r\n")

    def text(value) -> str:
        if value is None:
            return ""
        if isinstance(value, bool):
            return "TRUE" if value else "FALSE"
        if isinstance(value, float) and value.is_integer() and abs(value) < 1e15:
            return str(int(value)) if not math.isnan(value) else ""
        s = _cell_text(value)
        return _protected(s) if protect else s

    writer.writerow([_protected(c) if protect else c for c in columns])
    for row in rows:
        writer.writerow([text(row.get(c)) for c in columns])
    return out.getvalue()


def write(args: dict, ctx) -> dict:
    """sheet.write: rows into an .xlsx workbook (one or more sheets) or a CSV file."""
    from .filesystem import _atomic_write, _prepare_parent, _same_content

    shown = args["path"]
    fmt = _format(shown)
    if fmt == "xlsm":
        raise _bad("AEL writes .xlsx workbooks, without macros: name the file .xlsx")
    given_sheets, rows = args.get("sheets"), args.get("rows")
    if (given_sheets is None) == (rows is None):
        raise _bad("give rows (one sheet), or sheets (each {name, rows, columns}), not both")
    if given_sheets is not None:
        if not isinstance(given_sheets, list) or not 1 <= len(given_sheets) <= MAX_SHEETS:
            raise _bad(f"sheets: 1 to {MAX_SHEETS} sheets")
        raw = given_sheets
    else:
        raw = [{"name": args.get("sheet"), "rows": rows, "columns": args.get("columns")}]
    used: set[str] = set()
    data, total = [], 0
    for i, s in enumerate(raw, 1):
        if not isinstance(s, dict):
            raise _bad("each sheet is {name, rows, columns}")
        body = _check_rows(s.get("rows") if s.get("rows") is not None else [], f"sheet {i}")
        total += len(body)
        if total > MAX_ROWS:
            raise _bad(f"at most {MAX_ROWS} rows in all")
        columns = _columns(body, s.get("columns"))
        if len(columns) > MAX_COLUMNS:
            raise _bad(f"at most {MAX_COLUMNS} columns in a sheet")
        data.append((_sheet_name(s.get("name"), i, used), columns, body))
    if fmt in CSV_FORMATS:
        if len(data) != 1:
            raise _bad("a CSV file holds one sheet: write each to a file of its own, or use .xlsx")
        _, columns, body = data[0]
        text = csv_text(columns, body, CSV_FORMATS[fmt], args.get("protect_formulas", True) is not False)
        payload = ("\ufeff" + text).encode("utf-8")
    else:
        payload = xlsx_bytes(data, args.get("dates", True) is not False, ctx)
    path = ctx.resolve(shown)
    if os.path.isdir(path):
        raise _bad(f"{shown} is a directory; give the file name", "InvalidArgument")
    result = {"path": shown, "format": fmt, "sheets": len(data), "rows": total, "bytes": len(payload)}
    if os.path.exists(path) and not args.get("overwrite", False):
        if _same_content(path, payload):  # the same workbook again: nothing to do
            return result
        raise _bad(f"{shown} already exists; pass overwrite: true to replace it", "Exists")
    _prepare_parent(path, shown, ctx)
    _atomic_write(path, payload)
    ctx.log("wrote a spreadsheet", path=str(shown), format=fmt, sheets=len(data), rows=total)
    return result


__all__ = ["read", "sheets", "write", "xlsx_bytes", "csv_text", "parse_range", "column_letters"]
