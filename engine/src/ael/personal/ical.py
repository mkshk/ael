"""iCalendar (RFC 5545) and vCard (RFC 6350, and 3.0) with the standard library; repeating events through
python-dateutil, the `personal` extra (decision 0013, item 9).

Only what AEL reads and writes: events (VEVENT) and contacts. Text is unescaped, lines unfolded, times made
time-zone aware (a TZID the OS does not know, such as a Windows zone name, is read as local time).
"""
from __future__ import annotations

import quopri
import re
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone, tzinfo
from typing import Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

MAX_OCCURRENCES = 500
DURATION = re.compile(r"^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$")


@dataclass
class Line:
    name: str
    params: dict[str, str]
    value: str


def unfold(text: str) -> list[str]:
    out: list[str] = []
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if raw[:1] in (" ", "\t") and out:
            out[-1] += raw[1:]
        elif raw:
            out.append(raw)
    return out


def parse_line(raw: str) -> Line | None:
    """`NAME;PARAM=a,"b";X=y:value`; the name is upper-cased, a `group.` prefix dropped."""
    i, quoted = 0, False
    while i < len(raw):
        c = raw[i]
        if c == '"':
            quoted = not quoted
        elif c == ":" and not quoted:
            break
        i += 1
    if i >= len(raw):
        return None
    head, value = raw[:i], raw[i + 1:]
    parts, buf, quoted = [], "", False
    for c in head:
        if c == '"':
            quoted = not quoted
            buf += c
        elif c == ";" and not quoted:
            parts.append(buf)
            buf = ""
        else:
            buf += c
    parts.append(buf)
    name = parts[0].rpartition(".")[2].upper()
    params = {}
    for p in parts[1:]:
        key, _, val = p.partition("=")
        params[key.upper()] = val.strip('"') if val else key.upper()  # vCard 2.1: `TEL;HOME:...`
    return Line(name, params, value)


def unescape(value: str) -> str:
    out, i = [], 0
    while i < len(value):
        c = value[i]
        if c == "\\" and i + 1 < len(value):
            n = value[i + 1]
            out.append("\n" if n in "nN" else n)
            i += 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\r\n", "\n").replace("\n", "\\n")


def fold(line: str) -> str:
    """Lines of at most 75 octets, continued with a space (RFC 5545, 3.1)."""
    out, cur = [], b""
    for ch in line:
        b = ch.encode("utf-8")
        if len(cur) + len(b) > (75 if not out else 74):
            out.append(cur.decode("utf-8"))
            cur = b""
        cur += b
    out.append(cur.decode("utf-8"))
    return "\r\n ".join(out)


def components(lines: Iterable[str], kind: str) -> list[list[Line]]:
    """The top-level components named `kind` (VEVENT, VCARD), each a list of its own lines (nested ones dropped)."""
    out, cur, depth = [], None, 0
    for raw in lines:
        line = parse_line(raw)
        if line is None:
            continue
        if line.name == "BEGIN":
            if cur is None and line.value.upper() == kind:
                cur, depth = [], 0
            elif cur is not None:
                depth += 1
            continue
        if line.name == "END":
            if cur is not None:
                if depth == 0 and line.value.upper() == kind:
                    out.append(cur)
                    cur = None
                else:
                    depth -= 1
            continue
        if cur is not None and depth == 0:
            cur.append(line)
    return out


# ---------------------------------------------------------------- time

def zone(name: str | None, local: tzinfo) -> tzinfo:
    if not name:
        return local
    try:
        return ZoneInfo(name.strip().strip("/"))
    except (ZoneInfoNotFoundError, ValueError, OSError):
        return local


def when(line: Line, local: tzinfo) -> tuple[datetime, bool]:
    """A DTSTART-like value: (an aware datetime, whether it is a whole day)."""
    value = line.value.strip()
    if line.params.get("VALUE") == "DATE" or re.fullmatch(r"\d{8}", value):
        d = datetime.strptime(value[:8], "%Y%m%d")
        return d.replace(tzinfo=local), True
    utc = value.endswith("Z")
    try:
        d = datetime.strptime(value.rstrip("Z")[:15], "%Y%m%dT%H%M%S")
    except ValueError:
        d = datetime.strptime(value.rstrip("Z")[:13], "%Y%m%dT%H%M")
    return d.replace(tzinfo=timezone.utc if utc else zone(line.params.get("TZID"), local)), False


def duration(value: str) -> timedelta | None:
    match = DURATION.match(value.strip())
    if not match:
        return None
    sign, w, d, h, mi, s = match.groups()
    delta = timedelta(weeks=int(w or 0), days=int(d or 0), hours=int(h or 0), minutes=int(mi or 0),
                      seconds=int(s or 0))
    return -delta if sign == "-" else delta


def iso(d: datetime, all_day: bool) -> str:
    return d.date().isoformat() if all_day else d.isoformat(timespec="minutes")


# ---------------------------------------------------------------- events

@dataclass
class Event:
    uid: str
    title: str
    start: datetime
    end: datetime
    all_day: bool
    location: str | None = None
    description: str | None = None
    rrule: str | None = None
    exdates: list[datetime] = field(default_factory=list)
    recurrence_id: datetime | None = None
    calendar: str | None = None

    def record(self, start: datetime | None = None) -> dict:
        start = start or self.start
        end = start + (self.end - self.start)
        return {"uid": self.uid, "calendar": self.calendar, "title": self.title, "start": iso(start, self.all_day),
                "end": iso(end, self.all_day), "all_day": self.all_day, "location": self.location,
                "description": (self.description or "")[:4000] or None, "recurring": bool(self.rrule)}


def events(text: str, local: tzinfo, calendar: str | None = None) -> list[Event]:
    out = []
    for comp in components(unfold(text), "VEVENT"):
        props: dict[str, list[Line]] = {}
        for line in comp:
            props.setdefault(line.name, []).append(line)
        if "DTSTART" not in props:
            continue
        try:
            start, all_day = when(props["DTSTART"][0], local)
            if "DTEND" in props:
                end, _ = when(props["DTEND"][0], local)
            elif "DURATION" in props and duration(props["DURATION"][0].value) is not None:
                end = start + duration(props["DURATION"][0].value)  # type: ignore[operator]
            else:
                end = start + (timedelta(days=1) if all_day else timedelta(0))
            exdates = []
            for line in props.get("EXDATE", []):
                for v in line.value.split(","):
                    exdates.append(when(Line("EXDATE", line.params, v), local)[0])
            rid = when(props["RECURRENCE-ID"][0], local)[0] if "RECURRENCE-ID" in props else None
        except ValueError:
            continue

        def text_of(name: str) -> str | None:
            return unescape(props[name][0].value).strip() or None if name in props else None

        out.append(Event(uid=text_of("UID") or f"no-uid-{len(out)}", title=text_of("SUMMARY") or "(no title)",
                         start=start, end=max(end, start), all_day=all_day, location=text_of("LOCATION"),
                         description=text_of("DESCRIPTION"),
                         rrule=props["RRULE"][0].value.strip() if "RRULE" in props else None, exdates=exdates,
                         recurrence_id=rid, calendar=calendar))
    return out


class NoRecurrence(Exception):
    """python-dateutil is not installed, so repeating events cannot be expanded."""


def occurrences(items: list[Event], start: datetime, end: datetime) -> list[tuple[Event, datetime]]:
    """Every occurrence that overlaps [start, end): single events, each repeat of a series (dateutil), and the
    changed repeats (RECURRENCE-ID) in place of the ones they replace. Raises NoRecurrence when a series needs
    dateutil and it is missing, after collecting what it can."""
    moved = {(e.uid, e.recurrence_id) for e in items if e.recurrence_id is not None}
    out: list[tuple[Event, datetime]] = []
    missing = False
    for e in items:
        length = e.end - e.start
        if not e.rrule or e.recurrence_id is not None:
            if e.start < end and e.start + max(length, timedelta(seconds=1)) > start:
                out.append((e, e.start))
            continue
        try:
            from dateutil.rrule import rrulestr
        except ImportError:
            missing = True
            if e.start < end and e.start + max(length, timedelta(seconds=1)) > start:
                out.append((e, e.start))
            continue
        try:
            rule = rrulestr(e.rrule, dtstart=e.start)
        except (ValueError, TypeError):  # a rule dateutil refuses (UNTIL in local time with a zoned start)
            if e.start < end and e.start + max(length, timedelta(seconds=1)) > start:
                out.append((e, e.start))
            continue
        skip = {x.astimezone(timezone.utc) for x in e.exdates}
        for occ in rule.xafter(e.start - timedelta(days=1), count=None, inc=True):
            if occ >= end or len(out) > MAX_OCCURRENCES:
                break
            if occ + max(length, timedelta(seconds=1)) <= start:
                continue
            if occ.astimezone(timezone.utc) in skip or (e.uid, occ) in moved:
                continue
            out.append((e, occ))
    out.sort(key=lambda pair: pair[1])
    if missing:
        raise NoRecurrence(out)
    return out


def event_ics(uid: str, title: str, start: datetime, end: datetime, all_day: bool, location: str | None,
              description: str | None) -> str:
    def stamp(d: datetime) -> str:
        return d.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")

    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//AEL//personal//EN", "BEGIN:VEVENT", f"UID:{uid}",
             f"DTSTAMP:{stamp(datetime.now(timezone.utc))}"]
    if all_day:
        lines += [f"DTSTART;VALUE=DATE:{start.strftime('%Y%m%d')}", f"DTEND;VALUE=DATE:{end.strftime('%Y%m%d')}"]
    else:
        lines += [f"DTSTART:{stamp(start)}", f"DTEND:{stamp(end)}"]
    lines.append(f"SUMMARY:{escape(title)}")
    if location:
        lines.append(f"LOCATION:{escape(location)}")
    if description:
        lines.append(f"DESCRIPTION:{escape(description)}")
    lines += ["END:VEVENT", "END:VCALENDAR"]
    return "\r\n".join(fold(line) for line in lines) + "\r\n"


def new_uid() -> str:
    return f"{uuid.uuid4()}@ael"


# ---------------------------------------------------------------- contacts

def _vvalue(line: Line) -> str:
    value = line.value
    if line.params.get("ENCODING", "").upper() in ("QUOTED-PRINTABLE", "QP"):
        charset = line.params.get("CHARSET", "utf-8")
        try:
            value = quopri.decodestring(value.encode("latin-1", "replace")).decode(charset, "replace")
        except LookupError:
            value = quopri.decodestring(value.encode("latin-1", "replace")).decode("utf-8", "replace")
    return unescape(value).strip()


def contacts(text: str, book: str | None = None) -> list[dict]:
    out = []
    for comp in components(unfold(text), "VCARD"):
        props: dict[str, list[Line]] = {}
        for line in comp:
            props.setdefault(line.name, []).append(line)
        name = _vvalue(props["FN"][0]) if "FN" in props else ""
        if not name and "N" in props:
            parts = _vvalue(props["N"][0]).split(";")
            name = " ".join(p for p in (parts[1:2] + parts[0:1]) if p).strip()
        org = _vvalue(props["ORG"][0]).replace(";", ", ").strip(", ") if "ORG" in props else None
        out.append({"uid": _vvalue(props["UID"][0]) if "UID" in props else None, "name": name or None,
                    "emails": [_vvalue(x) for x in props.get("EMAIL", []) if _vvalue(x)][:10],
                    "phones": [_vvalue(x) for x in props.get("TEL", []) if _vvalue(x)][:10],
                    "org": org or None, "title": _vvalue(props["TITLE"][0]) if "TITLE" in props else None,
                    "note": (_vvalue(props["NOTE"][0])[:2000] or None) if "NOTE" in props else None, "book": book})
    return out


def matches(contact: dict, query: str) -> bool:
    words = query.lower().split()
    hay = " ".join(str(v) for v in (contact.get("name"), contact.get("org"), contact.get("title"),
                                     *contact.get("emails", []), *contact.get("phones", [])) if v).lower()
    return all(w in hay for w in words)
