"""IMAP and SMTP with an app password: the standard library's imaplib and smtplib, over TLS (decision 0013).

Ids are `<folder>/<uidvalidity>/<uid>` (the folder percent-encoded), so a message read later is the same one
or none: a folder whose UIDVALIDITY changed fails the read instead of opening another message.
"""
from __future__ import annotations

import imaplib
import re
import select as selecting
import smtplib
import ssl
import threading
import time
from contextlib import contextmanager
from datetime import date
from email.message import EmailMessage
from typing import Iterator
from urllib.parse import quote, unquote

from ..runtime.errors import CapabilityError
from . import mail as m
from .accounts import Account, is_loopback

TIMEOUT_S = 30
# The name AEL gives in SMTP's EHLO: an address literal (RFC 5321, 4.1.4), as smtplib falls back to. Not the
# computer's name: that would tell every mail server what the computer is called, and looking it up
# (socket.getfqdn) can block for a minute on macOS.
EHLO_NAME = "[127.0.0.1]"
MAX_FETCH_BYTES = 512 * 1024  # a search reads whole messages up to this size, for the snippet
SPECIAL = {"drafts": ("\\Drafts", ("Drafts", "[Gmail]/Drafts", "INBOX.Drafts", "Draft")),
           "sent": ("\\Sent", ("Sent", "[Gmail]/Sent Mail", "INBOX.Sent", "Sent Items", "Sent Messages")),
           # mail.move's folders by role (RFC 6154), else the usual names
           "archive": ("\\Archive", ("Archive", "Archives", "INBOX.Archive", "[Gmail]/All Mail")),
           "spam": ("\\Junk", ("Junk", "Spam", "INBOX.Junk", "INBOX.Spam", "Junk E-mail", "Junk Email", "[Gmail]/Spam")),
           "trash": ("\\Trash", ("Trash", "Deleted Items", "Deleted Messages", "INBOX.Trash", "[Gmail]/Trash"))}
LIST_LINE = re.compile(rb'^\((?P<flags>[^)]*)\) (?:"[^"]*"|NIL) (?P<name>.+)$')


def _context() -> ssl.SSLContext:
    return ssl.create_default_context()


def _failed(what: str, account: Account, exc: Exception) -> CapabilityError:
    text = str(exc).lower()
    if isinstance(exc, imaplib.IMAP4.error) and any(w in text for w in ("authenticationfailed", "authentication",
                                                                         "login", "credentials", "password")):
        return CapabilityError(f"account {account.name}: the server refused the sign-in ({str(exc)[:160]}); check "
                               "the app password", type="AccountRefused", retryable=False)
    if isinstance(exc, ssl.SSLError):
        return CapabilityError(f"account {account.name}: TLS failed ({str(exc)[:160]})", type="AccountUnavailable",
                               retryable=False)
    return CapabilityError(f"account {account.name}: {what} failed ({type(exc).__name__}: {str(exc)[:160]})",
                           type="AccountUnavailable", retryable=True)


@contextmanager
def connect(account: Account) -> Iterator[imaplib.IMAP4]:
    host, port = account.get("imap_host"), account.get("imap_port", 993)
    try:
        if port == 993:
            conn: imaplib.IMAP4 = imaplib.IMAP4_SSL(host, port, ssl_context=_context(), timeout=TIMEOUT_S)
        else:
            conn = imaplib.IMAP4(host, port, timeout=TIMEOUT_S)
            if "STARTTLS" in conn.capabilities:
                conn.starttls(ssl_context=_context())
            elif not is_loopback(host):
                conn.shutdown()
                raise CapabilityError(f"account {account.name}: {host}:{port} offers no STARTTLS, and AEL does not "
                                      "send a password unencrypted", type="AccountUnavailable", retryable=False)
        conn.login(account.get("username"), account.secret())
    except CapabilityError:
        raise
    except (OSError, imaplib.IMAP4.error) as exc:
        raise _failed("connecting", account, exc) from None
    try:
        yield conn
    finally:
        try:
            conn.logout()
        except (OSError, imaplib.IMAP4.error):
            pass


def _quote(folder: str) -> str:
    return '"' + folder.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _ok(typ: str, data, what: str) -> list:
    if typ != "OK":
        detail = (data[0].decode("utf-8", "replace") if data and isinstance(data[0], bytes) else str(data))[:200]
        raise CapabilityError(f"IMAP {what}: {detail}", type="AccountUnavailable", retryable=False)
    return data


def select(conn: imaplib.IMAP4, folder: str, readonly: bool = True) -> int:
    """Opens a folder; returns its UIDVALIDITY."""
    typ, data = conn.select(_quote(folder), readonly=readonly)
    if typ != "OK":
        raise CapabilityError(f"no folder {folder!r} in this mailbox", type="InputError", retryable=False)
    typ, data = conn.response("UIDVALIDITY")
    try:
        return int(data[0]) if data and data[0] else 0
    except (TypeError, ValueError):
        return 0


def folders(conn: imaplib.IMAP4) -> list[tuple[str, str]]:
    """(name, flags) of every folder."""
    typ, data = conn.list()
    out = []
    for line in data or []:
        if not isinstance(line, bytes):
            continue
        match = LIST_LINE.match(line)
        if not match:
            continue
        name = match["name"].decode("utf-8", "replace").strip()
        if name.startswith('"') and name.endswith('"'):
            name = name[1:-1].replace('\\"', '"').replace("\\\\", "\\")
        out.append((name, match["flags"].decode("ascii", "replace")))
    return out


def special(conn: imaplib.IMAP4, account: Account, which: str) -> str | None:
    """The account's drafts or sent folder: the policy's, else the one marked \\Drafts or \\Sent (RFC 6154), else a
    usual name."""
    if account.get(which):
        return account.get(which)
    flag, names = SPECIAL[which]
    found = folders(conn)
    for name, flags in found:
        if flag.lower() in flags.lower().split():
            return name
    present = {n for n, _ in found}
    return next((n for n in names if n in present), None)


def next_uid(conn: imaplib.IMAP4, folder: str) -> int:
    """The folder's UIDNEXT: messages that arrive from now on have this UID or a higher one."""
    typ, data = conn.status(_quote(folder), "(UIDNEXT)")
    found = re.search(rb"UIDNEXT (\d+)", b" ".join(d for d in data or [] if isinstance(d, bytes)))
    if typ == "OK" and found:
        return int(found.group(1))
    typ, data = conn.uid("SEARCH", "ALL")
    uids = [int(u) for u in (_ok(typ, data, "SEARCH")[0] or b"").split()]
    return max(uids, default=0) + 1


def newer(conn: imaplib.IMAP4, after: int) -> list[int]:
    """UIDs above `after` in the selected folder, oldest first."""
    typ, data = conn.uid("SEARCH", f"UID {after + 1}:*")
    uids = [int(u) for u in (_ok(typ, data, "SEARCH")[0] or b"").split()]
    return sorted(u for u in uids if u > after)  # "n:*" also matches the last message when n is past it


def idle(conn: imaplib.IMAP4, stop: threading.Event, seconds: float) -> bool | None:
    """Wait in IDLE (RFC 2177) for at most `seconds`: True when the server says the folder changed, False when
    the time ran out or `stop` was set, None when the server refuses IDLE. The caller re-issues it: servers drop
    an IDLE after 30 minutes."""
    sock = conn.sock
    tag = conn._new_tag()
    conn.send(tag + b" IDLE\r\n")
    sent = time.monotonic()
    buffer, started, changed = b"", False, False
    deadline = time.monotonic() + seconds

    def lines():
        """Each line the server sends, or None after half a second without one."""
        nonlocal buffer
        while True:
            while b"\r\n" in buffer:
                line, buffer = buffer.split(b"\r\n", 1)
                yield line
            if not (getattr(sock, "pending", lambda: 0)() or selecting.select([sock], [], [], 0.5)[0]):
                yield None
                continue
            chunk = sock.recv(65536)
            if not chunk:
                raise OSError("the server closed the connection")
            buffer += chunk

    reader = lines()
    while True:
        line = next(reader)
        if line is None:
            if started and (stop.is_set() or time.monotonic() >= deadline):
                break
            if not started and time.monotonic() >= sent + 30:
                raise OSError("the server did not start IDLE")
            continue
        if line.startswith(b"+"):
            started = True
        elif line.startswith(tag + b" "):
            return None  # NO or BAD before the continuation: no IDLE here
        elif re.match(rb"^\* \d+ (EXISTS|RECENT)", line):
            changed = True
            if started:
                break
    conn.send(b"DONE\r\n")
    give_up = time.monotonic() + 30
    while True:
        line = next(reader)
        if line is None:
            if time.monotonic() > give_up:
                raise OSError("the server did not end IDLE")
            continue
        if re.match(rb"^\* \d+ (EXISTS|RECENT)", line):
            changed = True
        if line.startswith(tag + b" "):
            return changed


def make_id(folder: str, validity: int, uid: int) -> str:
    return f"{quote(folder, safe='')}/{validity}/{uid}"


def split_id(msg_id: str) -> tuple[str, int, int]:
    try:
        folder, validity, uid = str(msg_id).rsplit("/", 2)
        return unquote(folder), int(validity), int(uid)
    except ValueError:
        raise CapabilityError(f"{str(msg_id)[:80]!r} is not a message id from mail.search", type="InputError",
                              retryable=False) from None


def _ascii(text: str) -> bool:
    return all(ord(c) < 128 for c in text)


def criteria(sender: str | None, to: str | None, subject: str | None, text: str | None, since: date | None,
             unread_only: bool) -> tuple[list[str], str | None]:
    """IMAP SEARCH keys, and the one non-ASCII text that has to go as a UTF-8 literal (imaplib sends one)."""
    keys: list[str] = []
    literal: tuple[str, str] | None = None
    for key, value in (("FROM", sender), ("TO", to), ("SUBJECT", subject), ("TEXT", text)):
        if not value:
            continue
        if _ascii(value):
            keys += [key, '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"']
        elif literal is None:
            literal = (key, value)
        else:
            raise CapabilityError("IMAP search: only one of from, to, subject and text may have non-ASCII letters",
                                  type="InputError", retryable=False)
    if since:
        keys += ["SINCE", since.strftime("%d-%b-%Y")]
    if unread_only:
        keys.append("UNSEEN")
    if literal is not None:  # imaplib sends its literal last, so the key that takes it goes last
        keys.append(literal[0])
        return keys, literal[1]
    return keys or ["ALL"], None


def resolve(conn: imaplib.IMAP4, account: Account, folder: str) -> str:
    """A folder the workflow names: inbox, sent and drafts by role; any other name as it is on the server."""
    low = folder.strip().lower()
    if low in ("", "inbox"):
        return "INBOX"
    if low in SPECIAL:
        found = special(conn, account, low)
        if found is None:
            raise CapabilityError(f"account {account.name}: no {low} folder found; name one with {low} = \"...\" in "
                                  "its [accounts] table", type="InputError", retryable=False)
        return found
    return folder


def search(account: Account, folder: str, keys: list[str], literal: str | None, limit: int) -> list[dict]:
    with connect(account) as conn:
        folder = resolve(conn, account, folder)
        validity = select(conn, folder)
        try:
            if literal is not None:
                conn.literal = literal.encode("utf-8")
                typ, data = conn.uid("SEARCH", "CHARSET", "UTF-8", *keys)
            else:
                typ, data = conn.uid("SEARCH", *keys)
        except imaplib.IMAP4.error as exc:
            raise _failed("searching", account, exc) from None
        uids = [int(u) for u in (_ok(typ, data, "SEARCH")[0] or b"").split()]
        uids = sorted(uids, reverse=True)[:limit]
        out = []
        for uid in uids:
            typ, data = conn.uid("FETCH", str(uid), "(FLAGS RFC822.SIZE)")
            meta = b" ".join(p if isinstance(p, bytes) else b" ".join(p) for p in (data or []) if p)
            size = re.search(rb"RFC822\.SIZE (\d+)", meta)
            unread = b"\\Seen" not in meta
            part = "BODY.PEEK[]" if size and int(size.group(1)) <= MAX_FETCH_BYTES else "BODY.PEEK[HEADER]"
            typ, data = conn.uid("FETCH", str(uid), f"({part})")
            raw = next((p[1] for p in data or [] if isinstance(p, tuple) and len(p) > 1), None)
            if raw is None:
                continue
            msg = m.parse(raw)
            out.append(m.summary(msg, make_id(folder, validity, uid), account.name, folder, unread,
                                 240 if part == "BODY.PEEK[]" else 0))
        return out


def fetch(account: Account, msg_id: str) -> tuple[bytes, str]:
    folder, validity, uid = split_id(msg_id)
    with connect(account) as conn:
        now = select(conn, folder)
        if validity and now and validity != now:
            raise CapabilityError(f"folder {folder!r} was rebuilt on the server since that search: search again",
                                  type="InputError", retryable=False)
        typ, data = conn.uid("FETCH", str(uid), "(BODY.PEEK[])")
        raw = next((p[1] for p in data or [] if isinstance(p, tuple) and len(p) > 1), None)
        if raw is None:
            raise CapabilityError(f"no message {msg_id} (deleted or moved?)", type="InputError", retryable=False)
        return raw, folder


def append(account: Account, which: str, msg: EmailMessage, flags: str) -> str | None:
    """Saves a message into the drafts or sent folder; returns the folder, or None when there is none."""
    with connect(account) as conn:
        folder = special(conn, account, which)
        if folder is None:
            if which == "drafts":
                raise CapabilityError(f"account {account.name}: no drafts folder found; name one with drafts = "
                                      "\"...\" in its [accounts] table", type="AccountUnavailable", retryable=False)
            return None
        typ, data = conn.append(_quote(folder), flags, None, msg.as_bytes())
        _ok(typ, data, "APPEND")
        return folder


def send(account: Account, msg: EmailMessage, recipients: list[str]) -> None:
    host, port = account.get("smtp_host"), account.get("smtp_port", 465)
    if not host:
        raise CapabilityError(f"account {account.name} has no smtp_host, so it cannot send", type="AccountNotReady",
                              retryable=False)
    try:
        if port == 465:
            server: smtplib.SMTP = smtplib.SMTP_SSL(host, port, local_hostname=EHLO_NAME, timeout=TIMEOUT_S,
                                                    context=_context())
        else:
            server = smtplib.SMTP(host, port, local_hostname=EHLO_NAME, timeout=TIMEOUT_S)
            server.ehlo()
            if server.has_extn("starttls"):
                server.starttls(context=_context())
                server.ehlo()
            elif not is_loopback(host):
                server.quit()
                raise CapabilityError(f"account {account.name}: {host}:{port} offers no STARTTLS, and AEL does not "
                                      "send a password unencrypted", type="AccountUnavailable", retryable=False)
        with server:
            server.login(account.get("username"), account.secret())
            refused = server.send_message(msg, from_addr=account.address, to_addrs=recipients)
    except CapabilityError:
        raise
    except smtplib.SMTPAuthenticationError as exc:
        raise CapabilityError(f"account {account.name}: the mail server refused the sign-in ({exc.smtp_code}); check "
                              "the app password", type="AccountRefused", retryable=False) from None
    except smtplib.SMTPRecipientsRefused as exc:
        raise CapabilityError(f"the mail server refused every recipient: {', '.join(list(exc.recipients)[:5])}",
                              type="SendRefused", retryable=False) from None
    except (OSError, smtplib.SMTPException) as exc:
        # whether the message left is unknown: never retried, so it is never sent twice
        raise CapabilityError(f"account {account.name}: sending failed ({type(exc).__name__}: {str(exc)[:160]}); it "
                              "may or may not have been sent", type="SendFailed", retryable=False) from None
    if refused:
        raise CapabilityError(f"sent, but the server refused {', '.join(list(refused)[:5])}", type="SendPartial",
                              retryable=False)


KEYWORD = re.compile(r"[^A-Za-z0-9_\-.$]")


def keyword(label: str) -> str:
    """An IMAP keyword (RFC 3501 flag-keyword, an atom) for a label: "Needs reply" becomes Needs_reply."""
    word = KEYWORD.sub("_", label.strip())[:64].strip("_")
    if not word or word.startswith("\\"):
        raise CapabilityError(f"{label!r} cannot be a mail label", type="InputError", retryable=False)
    return word


def _open_for_change(conn: imaplib.IMAP4, msg_id: str) -> tuple[str, int, int]:
    folder, validity, uid = split_id(msg_id)
    now = select(conn, folder, readonly=False)
    if validity and now and validity != now:
        raise CapabilityError(f"folder {folder!r} was rebuilt on the server since that search: search again",
                              type="InputError", retryable=False)
    return folder, now or validity, uid


def label(account: Account, msg_id: str, add: list[str], remove: list[str]) -> list[str]:
    """Adds and removes keywords on one message; returns its keywords now (system flags left out)."""
    with connect(account) as conn:
        _, _, uid = _open_for_change(conn, msg_id)
        for words, op in ((add, "+FLAGS"), (remove, "-FLAGS")):
            if words:
                typ, data = conn.uid("STORE", str(uid), op, "(" + " ".join(keyword(w) for w in words) + ")")
                _ok(typ, data, "STORE")
        typ, data = conn.uid("FETCH", str(uid), "(FLAGS)")
        meta = b" ".join(p if isinstance(p, bytes) else b" ".join(p) for p in (data or []) if p)
        found = re.search(rb"FLAGS \(([^)]*)\)", meta)
        if found is None:
            raise CapabilityError(f"no message {msg_id} (deleted or moved?)", type="InputError", retryable=False)
        return [f for f in found.group(1).decode("utf-8", "replace").split() if not f.startswith("\\")]


def move(account: Account, msg_id: str, folder: str) -> str | None:
    """Moves one message to `folder` (inbox, sent, drafts or a folder's name); returns its new id when the server
    says it (RFC 4315 COPYUID), else None. With neither MOVE (RFC 6851) nor UIDPLUS the original is only marked
    deleted, never expunged: expunging would also remove other messages marked deleted."""
    with connect(account) as conn:
        target = resolve(conn, account, folder)
        source, _, uid = _open_for_change(conn, msg_id)
        if target == source:
            return msg_id
        caps = {c.upper() if isinstance(c, str) else c.decode().upper() for c in conn.capabilities}
        try:
            if "MOVE" in caps:
                typ, data = conn.uid("MOVE", str(uid), _quote(target))
            else:
                typ, data = conn.uid("COPY", str(uid), _quote(target))
                _ok(typ, data, "COPY")
                conn.uid("STORE", str(uid), "+FLAGS", "(\\Deleted)")
                if "UIDPLUS" in caps:
                    conn.uid("EXPUNGE", str(uid))
        except imaplib.IMAP4.error as exc:
            raise _failed("moving", account, exc) from None
        _ok(typ, data, "MOVE")
        response = b" ".join(d for d in (conn.untagged_responses.get("COPYUID") or []) if isinstance(d, bytes))
        copied = re.search(rb"(\d+) \S+ (\d+)", response) or re.search(rb"COPYUID (\d+) \S+ (\d+)",
                                                                        b" ".join(x for x in data if isinstance(x, bytes)))
        if copied:
            return make_id(target, int(copied.group(1)), int(copied.group(2)))
        return None
