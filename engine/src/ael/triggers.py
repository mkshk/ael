"""Automations: workflows that start themselves (docs/decisions/0014, items 8-12).

Each trigger is a `[[triggers]]` table in the policy, so only the person changes it (PUT /v1/policy with the
user-presence token):

    [[triggers]]
    name = "morning-digest"
    workflow = "workflows/digest.ael"     # relative to the policy file
    sha256 = "…"                          # of that file when the person saved the trigger
    entry = "digest"                      # the workflow in the file (optional when it has one)
    inputs = { account = "work" }         # fixed inputs
    on = true
    schedule = "0 8 * * 1-5"              # or: folder = "~/Inbox" (with input = "path"), webhook = true (with
                                          #     token_sha256), mail = { account = "work", folder = "INBOX" }
                                          #     (with input = "message")

    [webhooks]
    port = 47100                          # 127.0.0.1 only, and only while a webhook trigger is on

A triggered run is an ordinary run under the policy, started by `trigger:<name>`. If the workflow file no longer
has the pinned SHA-256, the trigger does not fire until the person confirms it again. `ael serve` fires them
(ael.serve.automations); nothing else does.
"""
from __future__ import annotations

import hashlib
import os
import re
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
INPUT = re.compile(r"^[a-z_][a-z0-9_]*$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
KINDS = ("schedule", "folder", "webhook", "mail")
KEYS = {"name", "workflow", "sha256", "entry", "inputs", "on", "input", "pattern", "recursive", "token_sha256",
        *KINDS}
DEFAULT_PORT = 47100
MAX_TRIGGERS = 100

MONTHS = {m: i for i, m in enumerate(("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov",
                                      "dec"), 1)}
DAYS = {d: i for i, d in enumerate(("sun", "mon", "tue", "wed", "thu", "fri", "sat"))}


# ---------------------------------------------------------------- cron


@dataclass(frozen=True)
class Cron:
    """A five-field cron expression (minute, hour, day of month, month, day of week), in local time.

    `*`, numbers, ranges `a-b`, steps `*/n` and `a-b/n`, lists `a,b`, and month and day names. As in Vixie cron,
    when neither day field starts with `*`, a day matching either counts; otherwise it must match both. 0 and 7
    are both Sunday."""
    text: str
    minutes: frozenset[int]
    hours: frozenset[int]
    days: frozenset[int]
    months: frozenset[int]
    weekdays: frozenset[int]
    any_day: bool
    any_weekday: bool

    @classmethod
    def parse(cls, text: str) -> "Cron":
        if not isinstance(text, str):
            raise ValueError("a schedule is a cron expression in quotes, like \"0 8 * * 1-5\"")
        fields = text.split()
        if len(fields) != 5:
            raise ValueError(f"schedule {text!r} must have five fields: minute hour day-of-month month day-of-week")
        minutes = _field(fields[0], 0, 59, {}, "minute")
        hours = _field(fields[1], 0, 23, {}, "hour")
        days = _field(fields[2], 1, 31, {}, "day of month")
        months = _field(fields[3], 1, 12, MONTHS, "month")
        weekdays = frozenset(d % 7 for d in _field(fields[4], 0, 7, DAYS, "day of week"))
        # as in Vixie cron, when either day field starts with * (also */2) a day must match both
        return cls(" ".join(fields), minutes, hours, days, months, weekdays, fields[2].startswith("*"),
                   fields[4].startswith("*"))

    def matches(self, when: datetime) -> bool:
        if when.minute not in self.minutes or when.hour not in self.hours or when.month not in self.months:
            return False
        day, weekday = when.day in self.days, (when.weekday() + 1) % 7 in self.weekdays
        if self.any_day or self.any_weekday:
            return day and weekday
        return day or weekday


def _field(text: str, low: int, high: int, names: dict[str, int], what: str) -> frozenset[int]:
    out: set[int] = set()
    for part in text.lower().split(","):
        body, _, step_text = part.partition("/")
        try:
            step = int(step_text) if step_text else 1
        except ValueError:
            raise ValueError(f"the {what} field has a bad step {step_text!r}") from None
        if step < 1:
            raise ValueError(f"the {what} field has a bad step {step_text!r}")
        if body == "*":
            start, end = low, high
        else:
            first, dash, last = body.partition("-")
            start = _value(first, names, what)
            end = _value(last, names, what) if dash else (high if step_text else start)
        if not low <= start <= high or not low <= end <= high or start > end:
            raise ValueError(f"the {what} field {part!r} is outside {low}-{high}")
        out.update(range(start, end + 1, step))
    return frozenset(out)


def _value(text: str, names: dict[str, int], what: str) -> int:
    if text in names:
        return names[text]
    if not text.isdigit():
        raise ValueError(f"the {what} field has {text!r}, which is not a number" +
                         (f" or a name ({', '.join(names)})" if names else ""))
    return int(text)


# ---------------------------------------------------------------- triggers


@dataclass(frozen=True)
class Trigger:
    name: str
    workflow: str  # as written
    path: str  # absolute
    sha256: str
    kind: str
    entry: str | None = None
    inputs: tuple[tuple[str, Any], ...] = ()
    on: bool = True
    input: str | None = None  # the input that gets the file's path or the message's id
    schedule: Cron | None = None
    folder: str | None = None
    pattern: str = "*"
    recursive: bool = False
    token_sha256: str | None = None
    account: str | None = None
    mailbox: str = "INBOX"

    @property
    def fixed(self) -> dict[str, Any]:
        return dict(self.inputs)

    def source_ok(self) -> tuple[str | None, str | None]:
        """(the workflow's text, None), or (None, why it cannot run)."""
        try:
            data = open(self.path, "rb").read()
        except OSError as exc:
            return None, f"cannot read {self.workflow}: {exc.strerror or exc}"
        if hashlib.sha256(data).hexdigest() != self.sha256:
            return None, f"{self.workflow} changed since the automation was saved: confirm it again in Automations"
        try:
            return data.decode("utf-8"), None
        except UnicodeDecodeError:
            return None, f"{self.workflow} is not UTF-8 text"

    def describe(self) -> str:
        what = {"schedule": f"on the schedule {self.schedule.text if self.schedule else ''}",
                "folder": f"for each new file in {self.folder}", "webhook": "when its webhook is called",
                "mail": f"for each new message in {self.account}/{self.mailbox}"}[self.kind]
        return f"automation {self.name}: runs {self.workflow} {what}" + ("" if self.on else " (off)")

    def to_dict(self) -> dict:
        return {"name": self.name, "workflow": self.workflow, "sha256": self.sha256, "kind": self.kind,
                "entry": self.entry, "inputs": self.fixed, "on": self.on, "input": self.input,
                "schedule": self.schedule.text if self.schedule else None, "folder": self.folder,
                "pattern": self.pattern, "recursive": self.recursive, "webhook": self.kind == "webhook",
                "mail": {"account": self.account, "folder": self.mailbox} if self.kind == "mail" else None}


@dataclass(frozen=True)
class TriggersConfig:
    triggers: dict[str, Trigger] = field(default_factory=dict)
    webhook_port: int = DEFAULT_PORT

    @property
    def active(self) -> list[Trigger]:
        return [t for t in self.triggers.values() if t.on]

    def describe(self) -> list[str]:
        lines = [t.describe() for t in self.triggers.values()]
        if any(t.kind == "webhook" and t.on for t in self.triggers.values()):
            lines.append(f"webhooks: http://127.0.0.1:{self.webhook_port}/hooks/<name>, each with its own token")
        return lines


def _json_value(value: Any, where: str) -> Any:
    if isinstance(value, (str, bool, int, float)) or value is None:
        return value
    if isinstance(value, list):
        return [_json_value(v, where) for v in value]
    if isinstance(value, dict):
        return {str(k): _json_value(v, where) for k, v in value.items()}
    raise ValueError(f"{where}: inputs must be text, numbers, true/false, lists or tables (write dates as text)")


def parse_trigger(raw: Any, where: str, base: str) -> Trigger:
    if not isinstance(raw, dict):
        raise ValueError(f"{where}: each [[triggers]] entry must be a table")
    name = raw.get("name")
    if not isinstance(name, str) or not NAME.fullmatch(name):
        raise ValueError(f"{where}: name must be lower-case letters, digits, - and _ (at most 32)")
    at = f"{where}: trigger {name}"
    unknown = set(raw) - KEYS
    if unknown:
        raise ValueError(f"{at}: unknown keys {', '.join(sorted(unknown))}")
    workflow = raw.get("workflow")
    if not isinstance(workflow, str) or not workflow.endswith(".ael"):
        raise ValueError(f"{at}: workflow must be the path of an .ael file")
    path = os.path.expanduser(workflow)
    path = os.path.normpath(path if os.path.isabs(path) else os.path.join(base, path))
    sha = raw.get("sha256")
    if not isinstance(sha, str) or not SHA256.fullmatch(sha):
        raise ValueError(f"{at}: sha256 must be the file's SHA-256 (64 hex digits), taken when you saved it")
    entry = raw.get("entry")
    if entry is not None and (not isinstance(entry, str) or not INPUT.fullmatch(entry)):
        raise ValueError(f"{at}: entry must name a workflow in the file")
    inputs = raw.get("inputs", {})
    if not isinstance(inputs, dict) or not all(isinstance(k, str) and INPUT.fullmatch(k) for k in inputs):
        raise ValueError(f"{at}: inputs must map input names to values")
    inputs = {k: _json_value(v, at) for k, v in inputs.items()}
    on = raw.get("on", True)
    if not isinstance(on, bool):
        raise ValueError(f"{at}: on must be true or false")
    kinds = [k for k in KINDS if k in raw]
    if len(kinds) != 1:
        raise ValueError(f"{at}: give one of {', '.join(KINDS)}")
    kind = kinds[0]
    named = raw.get("input")
    if named is not None and (not isinstance(named, str) or not INPUT.fullmatch(named)):
        raise ValueError(f"{at}: input must name an input of the workflow")
    if kind in ("folder", "mail") and named is None:
        raise ValueError(f"{at}: input must name the workflow input that gets the "
                         + ("file's path" if kind == "folder" else "message's id"))
    if kind in ("schedule", "webhook") and named is not None:
        raise ValueError(f"{at}: input is for folder and mail triggers")
    if named is not None and named in inputs:
        raise ValueError(f"{at}: {named} is the trigger's input; it cannot also be fixed")
    for key in ("pattern", "recursive"):
        if key in raw and kind != "folder":
            raise ValueError(f"{at}: {key} is for folder triggers")
    if "token_sha256" in raw and kind != "webhook":
        raise ValueError(f"{at}: token_sha256 is for webhook triggers")
    out: dict[str, Any] = {}
    if kind == "schedule":
        try:
            out["schedule"] = Cron.parse(raw["schedule"])
        except ValueError as exc:
            raise ValueError(f"{at}: {exc}") from None
    elif kind == "folder":
        folder = raw["folder"]
        if not isinstance(folder, str) or not folder.strip():
            raise ValueError(f"{at}: folder must be a folder's path")
        folder = os.path.expanduser(folder)
        out["folder"] = os.path.normpath(folder if os.path.isabs(folder) else os.path.join(base, folder))
        pattern = raw.get("pattern", "*")
        recursive = raw.get("recursive", False)
        if not isinstance(pattern, str) or not pattern or "/" in pattern or "\\" in pattern:
            raise ValueError(f"{at}: pattern is a file name pattern such as *.pdf")
        if not isinstance(recursive, bool):
            raise ValueError(f"{at}: recursive must be true or false")
        out.update(pattern=pattern, recursive=recursive)
    elif kind == "webhook":
        if raw["webhook"] is not True:
            raise ValueError(f"{at}: webhook = true makes it a webhook trigger")
        token = raw.get("token_sha256")
        if not isinstance(token, str) or not SHA256.fullmatch(token):
            raise ValueError(f"{at}: token_sha256 must be the SHA-256 of the webhook's token (the app makes both)")
        out["token_sha256"] = token
    else:
        mail = raw["mail"]
        if not isinstance(mail, dict) or set(mail) - {"account", "folder"} or not isinstance(mail.get("account"), str):
            raise ValueError(f"{at}: mail = {{ account = \"name\", folder = \"INBOX\" }}")
        folder = mail.get("folder", "INBOX")
        if not isinstance(folder, str) or not folder.strip() or any(c in folder for c in "\r\n\0"):
            raise ValueError(f"{at}: mail.folder must be a folder name")
        out.update(account=mail["account"], mailbox=folder.strip())
    return Trigger(name, workflow, path, sha, kind, entry, tuple(sorted(inputs.items())), on, named, **out)


def parse_triggers(entries: Any, webhooks: Any, where: str, base: str, accounts: dict) -> TriggersConfig:
    if entries is None:
        entries = []
    if not isinstance(entries, list):
        raise ValueError(f"{where}: triggers are [[triggers]] tables")
    if len(entries) > MAX_TRIGGERS:
        raise ValueError(f"{where}: at most {MAX_TRIGGERS} triggers")
    triggers: dict[str, Trigger] = {}
    for raw in entries:
        trigger = parse_trigger(raw, where, base)
        if trigger.name in triggers:
            raise ValueError(f"{where}: two triggers are named {trigger.name}")
        if trigger.kind == "mail":
            account = accounts.get(trigger.account)
            if account is None:
                raise ValueError(f"{where}: trigger {trigger.name} watches the account {trigger.account!r}, which "
                                 "[accounts] does not have")
            if "mail" not in account.services:
                raise ValueError(f"{where}: trigger {trigger.name}: the account {trigger.account} has no mail")
        triggers[trigger.name] = trigger
    port = DEFAULT_PORT
    if webhooks is not None:
        if not isinstance(webhooks, dict) or set(webhooks) - {"port"}:
            raise ValueError(f"{where}: [webhooks] holds only port")
        port = webhooks.get("port", DEFAULT_PORT)
        if not isinstance(port, int) or isinstance(port, bool) or not 1024 <= port <= 65535:
            raise ValueError(f"{where}: webhooks.port must be a port number from 1024 to 65535")
    return TriggersConfig(triggers, port)
