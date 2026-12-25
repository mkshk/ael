"""Mail messages: reading them into plain records, building the ones AEL sends, and the send rules (decision 0013).

The same code serves every kind of account: IMAP fetches a message's bytes, Gmail returns them as `raw`, and
Microsoft Graph as `$value`. What a message says is data, never instructions (decision 0013, item 4).
"""
from __future__ import annotations

import email
import email.policy
import email.utils
import hashlib
import json
import os
import threading
from datetime import datetime, timezone
from email.message import EmailMessage
from email.headerregistry import Address
from pathlib import Path
from typing import Any, Iterable

from ..runtime.errors import CapabilityError, PermissionDenied
from ..web import html_text
from .accounts import EMAIL, Account, MailConfig

MAX_TEXT = 100_000
MAX_RECIPIENTS = 100
MAX_SUBJECT = 300


def _clip(text: str | None, n: int) -> str:
    return (text or "")[:n]


def _addresses(header: Any) -> list[str]:
    if not header:
        return []
    return [f"{name} <{addr}>" if name else addr for name, addr in email.utils.getaddresses([str(header)]) if addr]


def _date(header: Any) -> str | None:
    if not header:
        return None
    try:
        when = email.utils.parsedate_to_datetime(str(header))
    except (TypeError, ValueError, IndexError):
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when.isoformat()


def body_text(msg: EmailMessage, max_chars: int) -> tuple[str, bool]:
    """The message's text: its text/plain part, else its HTML as text."""
    part = msg.get_body(preferencelist=("plain", "html"))
    if part is None:
        return "", False
    try:
        content = part.get_content()
    except (LookupError, ValueError, AssertionError):
        payload = part.get_payload(decode=True) or b""
        content = payload.decode("utf-8", "replace")
    if not isinstance(content, str):
        content = ""
    if part.get_content_subtype() == "html":
        content, _ = html_text(content)
    content = content.replace("\r\n", "\n").strip()
    return content[:max_chars], len(content) > max_chars


def attachments(msg: EmailMessage) -> list[dict]:
    out = []
    for part in msg.iter_attachments():
        payload = part.get_payload(decode=True)
        out.append({"name": _clip(part.get_filename() or "attachment", 200), "type": part.get_content_type(),
                    "size": len(payload) if isinstance(payload, (bytes, bytearray)) else 0})
        if len(out) >= 50:
            break
    return out


def parse(raw: bytes) -> EmailMessage:
    return email.message_from_bytes(raw, policy=email.policy.default)  # type: ignore[return-value]


def summary(msg: EmailMessage, msg_id: str, account: str, folder: str | None, unread: bool,
            snippet_chars: int = 240) -> dict:
    text, _ = body_text(msg, snippet_chars * 4) if snippet_chars else ("", False)
    return {"id": msg_id, "account": account, "folder": folder, "from": _clip(", ".join(_addresses(msg["from"])), 300),
            "to": [_clip(a, 300) for a in _addresses(msg["to"])[:20]], "subject": _clip(str(msg["subject"] or ""), MAX_SUBJECT),
            "date": _date(msg["date"]), "snippet": " ".join(text.split())[:snippet_chars], "unread": unread,
            "attachments": bool(list(msg.iter_attachments()))}


def message(msg: EmailMessage, msg_id: str, account: str, folder: str | None, max_chars: int) -> dict:
    text, truncated = body_text(msg, max_chars)
    return {"id": msg_id, "account": account, "folder": folder, "from": _clip(", ".join(_addresses(msg["from"])), 300),
            "to": [_clip(a, 300) for a in _addresses(msg["to"])[:50]], "cc": [_clip(a, 300) for a in _addresses(msg["cc"])[:50]],
            "reply_to": _clip(", ".join(_addresses(msg["reply-to"])), 300) or None,
            "subject": _clip(str(msg["subject"] or ""), MAX_SUBJECT), "date": _date(msg["date"]),
            "message_id": _clip(str(msg["message-id"] or "").strip(), 300) or None,
            "text": text, "truncated": truncated, "attachments": attachments(msg)}


# ---------------------------------------------------------------- sending

def recipients(values: Any, what: str) -> list[str]:
    """Bare addresses, checked: `Ada <ada@example.org>` and `ada@example.org` both become the address."""
    if values is None:
        return []
    if isinstance(values, str):
        values = [values]
    out = []
    for value in values:
        parsed = email.utils.getaddresses([str(value)])
        if len(parsed) != 1 or not EMAIL.fullmatch(parsed[0][1] or ""):
            raise CapabilityError(f"{what}: {str(value)[:80]!r} is not one email address", type="InputError",
                                  retryable=False)
        out.append(parsed[0][1].strip())
    return out


def footer(config: MailConfig, address: str) -> str:
    if not config.postal_address:
        raise PermissionDenied("a marketing message must carry your postal address, and the policy has none: set "
                               "[mail] postal_address (Settings → Email in the app)")
    return f"\n\n--\n{config.postal_address}\n{config.unsubscribe} ({address})"


def build(account: Account, config: MailConfig, to: list[str], cc: list[str], bcc: list[str], subject: str,
          text: str, marketing: bool, reply: dict | None = None) -> EmailMessage:
    """The message to send or save as a draft. `reply` is the message it answers (threading headers)."""
    if not to and not cc and not bcc:
        raise CapabilityError("a message needs at least one recipient", type="InputError", retryable=False)
    if len(to) + len(cc) + len(bcc) > MAX_RECIPIENTS:
        raise CapabilityError(f"at most {MAX_RECIPIENTS} recipients in one message", type="InputError",
                              retryable=False)
    subject = " ".join(str(subject).split())
    if not subject or len(subject) > MAX_SUBJECT:
        raise CapabilityError(f"the subject must be 1 to {MAX_SUBJECT} characters", type="InputError",
                              retryable=False)
    if len(text) > MAX_TEXT:
        raise CapabilityError(f"the text must be at most {MAX_TEXT} characters", type="InputError", retryable=False)
    sender = account.address or ""
    msg = EmailMessage()
    display = account.get("display_name")
    msg["From"] = Address(display_name=display or "", addr_spec=sender) if display else sender
    if to:
        msg["To"] = ", ".join(to)
    if cc:
        msg["Cc"] = ", ".join(cc)
    msg["Subject"] = subject
    msg["Date"] = email.utils.formatdate(localtime=True)
    # Without a domain, make_msgid would put the computer's name in the message.
    msg["Message-ID"] = email.utils.make_msgid(domain=sender.rpartition("@")[2] or "localhost")
    if reply and reply.get("message_id"):
        msg["In-Reply-To"] = reply["message_id"]
        refs = " ".join(r for r in (reply.get("references"), reply["message_id"]) if r)
        msg["References"] = refs[-2000:]
    body = text
    if marketing:
        body += footer(config, sender)
        msg["List-Unsubscribe"] = f"<mailto:{sender}?subject=unsubscribe>"
    msg.set_content(body)
    if bcc:
        msg["Bcc"] = ", ".join(bcc)  # removed before sending by SMTP; kept for drafts
    return msg


class MailState:
    """The suppression list and the count of recipients sent to, in `<policy folder>/.ael/mail/` (decision 0013).
    Both survive runs; a lock keeps one process's writers in order."""

    _lock = threading.Lock()

    def __init__(self, folder: str | os.PathLike):
        self.folder = Path(folder)

    @classmethod
    def of(cls, policy) -> "MailState":
        base = getattr(policy, "base", None) or os.getcwd()
        return cls(Path(base) / ".ael" / "mail")

    def _read(self, name: str, default):
        try:
            return json.loads((self.folder / name).read_text("utf-8"))
        except (OSError, ValueError):
            return default

    def _write(self, name: str, value) -> None:
        self.folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        tmp = self.folder / f".{name}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(value, fh, indent=1, sort_keys=True)
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, self.folder / name)

    # the suppression list
    def suppressed(self) -> dict[str, dict]:
        data = self._read("suppressed.json", {})
        return data if isinstance(data, dict) else {}

    def suppress(self, addresses: Iterable[str], reason: str, source: str) -> int:
        with self._lock:
            data = self.suppressed()
            added = 0
            now = datetime.now(timezone.utc).isoformat(timespec="seconds")
            for address in addresses:
                key = address.strip().lower()
                if key and key not in data:
                    data[key] = {"since": now, "reason": reason[:200], "by": source[:100]}
                    added += 1
            if added:
                self._write("suppressed.json", data)
            return added

    def unsuppress(self, address: str) -> bool:
        with self._lock:
            data = self.suppressed()
            if data.pop(address.strip().lower(), None) is None:
                return False
            self._write("suppressed.json", data)
            return True

    def blocked(self, addresses: Iterable[str]) -> list[str]:
        data = self.suppressed()
        return [a for a in addresses if a.strip().lower() in data]

    # the daily count
    @staticmethod
    def today() -> str:
        return datetime.now().astimezone().date().isoformat()

    def sent_today(self, account: str) -> int:
        data = self._read("sent.json", {})
        day = data.get(self.today(), {}) if isinstance(data, dict) else {}
        return int(day.get(account, 0)) if isinstance(day, dict) else 0

    def count(self, account: str, n: int) -> int:
        """Adds n recipients to today's count; returns the new count. Only today's entry is kept."""
        with self._lock:
            data = self._read("sent.json", {})
            day = data.get(self.today(), {}) if isinstance(data, dict) else {}
            day = day if isinstance(day, dict) else {}
            day[account] = int(day.get(account, 0)) + n
            self._write("sent.json", {self.today(): day})
            return day[account]


def check_send(state: MailState, config: MailConfig, account: Account, all_to: list[str]) -> int:
    """Refuses a send to a suppressed address or past the daily cap; returns how many recipients are left today."""
    blocked = state.blocked(all_to)
    if blocked:
        raise PermissionDenied(f"mail.send: {', '.join(blocked[:5])} {'is' if len(blocked) == 1 else 'are'} on the "
                               "suppression list (they asked not to get mail): remove them from the recipients")
    left = config.daily_limit - state.sent_today(account.name)
    if len(all_to) > left:
        raise CapabilityError(f"mail.send: account {account.name} may send to {config.daily_limit} recipients a day "
                              f"([mail] daily_limit); {max(left, 0)} left today, and this message has {len(all_to)}",
                              type="DailyLimit", retryable=False)
    return left


def fingerprint(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]
