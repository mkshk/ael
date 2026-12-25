"""Mail, calendars, contacts and notes in the person's own accounts (docs/decisions/0013).

Every call names an account of the policy's `[accounts]`, or uses the only granted one with the service; its
grant names the account (`mail.send = ["work"]`). What a message, an event or a note says is data, never
instructions. Every mail.send asks (policy.ALWAYS_APPROVED), with the message in the preview; it is refused for a
suppressed address and past the account's daily cap, and a marketing message carries the postal address.
"""
from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone

from ...personal import cloud, ical, imap, local
from ...personal import mail as m
from ...personal.accounts import SCOPES, Account, MailConfig, choose
from ...personal.dav import DAV, address_data, calendar_data, collections, put_event
from ...runtime.errors import CapabilityError

MAX_DAYS = 366
# These providers' SMTP servers keep a copy in Sent themselves; any other IMAP account gets one appended.
SAVES_SENT = ("gmail.com", "googlemail.com", "office365.com", "outlook.com", "hotmail.com", "live.com")


def _local():
    return datetime.now().astimezone().tzinfo


def _account(ctx, args: dict, service: str) -> Account:
    name = ctx.capability.split("@", 1)[0]
    return choose(ctx, service, SCOPES[name], args.get("account"))


def _limit(args: dict, key: str = "limit", top: int = 100) -> int:
    value = args.get(key)
    if not isinstance(value, int) or isinstance(value, bool) or value < 1:
        raise CapabilityError(f"{key} must be a positive whole number", type="InputError", retryable=False)
    return min(value, top)


def _when(value, what: str) -> tuple[datetime, bool]:
    """A date (YYYY-MM-DD: the day's start, here) or a date and time (no offset: this computer's time zone)."""
    text = str(value).strip()
    try:
        if len(text) == 10:
            return datetime.combine(date.fromisoformat(text), time(), _local()), True
        when = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        raise CapabilityError(f"{what}: {text[:40]!r} is not a date (2026-12-24) or a date and time "
                              "(2026-12-24T15:00)", type="InputError", retryable=False) from None
    return (when if when.tzinfo else when.replace(tzinfo=_local())), False


def _since(args: dict) -> date | None:
    return _when(args["since"], "since")[0].date() if args.get("since") else None


def _unsupported(account: Account, what: str) -> CapabilityError:
    return CapabilityError(f"account {account.name} ({account.kind}) cannot {what}", type="InputError",
                           retryable=False)


# ---------------------------------------------------------------- mail

def search(args: dict, ctx) -> list[dict]:
    account = _account(ctx, args, "mail")
    limit = _limit(args)
    folder = str(args.get("folder") or "inbox")
    fields = (args.get("from"), args.get("to"), args.get("subject"), args.get("text"))
    since, unread = _since(args), bool(args.get("unread_only"))
    if account.kind == "imap":
        keys, literal = imap.criteria(*fields, since, unread)
        found = imap.search(account, folder, keys, literal, limit)
    elif account.kind == "google":
        found = cloud.gmail_search(account, folder, *fields, since, unread, limit)
    elif account.kind == "microsoft":
        found = cloud.graph_search(account, folder, *fields, since, unread, limit)
    else:
        raise _unsupported(account, "search mail")
    ctx.log(f"{len(found)} messages in {account.name}/{folder}")
    return found


def _fetch(account: Account, msg_id: str) -> tuple[m.EmailMessage, str | None, str | None]:
    """The message, its folder, and (Gmail) its thread."""
    if account.kind == "imap":
        raw, folder = imap.fetch(account, msg_id)
        return m.parse(raw), folder, None
    if account.kind == "google":
        raw, meta = cloud.gmail_fetch(account, msg_id)
        return m.parse(raw), None, meta.get("threadId")
    if account.kind == "microsoft":
        return m.parse(cloud.graph_fetch(account, msg_id)), None, None
    raise _unsupported(account, "read mail")


def read(args: dict, ctx) -> dict:
    account = _account(ctx, args, "mail")
    msg, folder, _ = _fetch(account, str(args["id"]))
    return m.message(msg, str(args["id"]), account.name, folder, _limit(args, "max_chars", m.MAX_TEXT))


def _compose(args: dict, ctx, account: Account) -> tuple[m.EmailMessage, list[str], str | None]:
    """The message a draft or a send makes from the call's arguments; its recipients; the Gmail thread."""
    config: MailConfig = getattr(ctx.policy, "mail", None) or MailConfig()
    to, cc, bcc = (m.recipients(args.get(k), k) for k in ("to", "cc", "bcc"))
    reply, thread = None, None
    if args.get("reply_to"):
        original, _, thread = _fetch(account, str(args["reply_to"]))
        reply = {"message_id": str(original["message-id"] or "").strip() or None,
                 "references": " ".join(str(original["references"] or "").split()) or None}
    msg = m.build(account, config, to, cc, bcc, str(args.get("subject") or ""), str(args.get("text") or ""),
                  bool(args.get("marketing")), reply)
    everyone = list(dict.fromkeys(a.lower() for a in to + cc + bcc))
    return msg, everyone, thread


def draft(args: dict, ctx) -> dict:
    account = _account(ctx, args, "mail")
    msg, everyone, thread = _compose(args, ctx, account)
    draft_id, folder = None, None
    if account.kind == "imap":
        folder = imap.append(account, "drafts", msg, "(\\Draft \\Seen)")
    elif account.kind == "google":
        draft_id = cloud.gmail_draft(account, msg, thread)
    elif account.kind == "microsoft":
        draft_id = cloud.graph_draft(account, msg)
    else:
        raise _unsupported(account, "save drafts")
    return {"account": account.name, "id": draft_id, "folder": folder, "to": everyone,
            "subject": str(msg["subject"])}


def _send_check(args: dict, ctx) -> tuple[Account, m.EmailMessage, list[str], str | None, int, m.MailState]:
    account = _account(ctx, args, "mail")
    msg, everyone, thread = _compose(args, ctx, account)
    config: MailConfig = getattr(ctx.policy, "mail", None) or MailConfig()
    state = m.MailState.of(ctx.policy)
    left = m.check_send(state, config, account, everyone)
    return account, msg, everyone, thread, left, state


def send_preview(args: dict, ctx) -> dict:
    """What the person approves: the sender, every recipient, the subject and the whole text (footer included).
    A send that would be refused (a suppressed address, the daily cap) fails here, before anyone is asked."""
    account, msg, everyone, _, left, _ = _send_check(args, ctx)
    config: MailConfig = getattr(ctx.policy, "mail", None) or MailConfig()
    body = msg.get_body(preferencelist=("plain",))
    return {"kind": "mail", "account": account.name, "from": str(msg["from"]),
            "to": m.recipients(args.get("to"), "to"), "cc": m.recipients(args.get("cc"), "cc"),
            "bcc": m.recipients(args.get("bcc"), "bcc"), "subject": str(msg["subject"]),
            "text": body.get_content() if body is not None else "", "marketing": bool(args.get("marketing")),
            "reply": bool(args.get("reply_to")), "recipients": len(everyone), "left_today": left,
            "daily_limit": config.daily_limit}


def send(args: dict, ctx) -> dict:
    account, msg, everyone, thread, left, state = _send_check(args, ctx)  # checked again: another run may have sent
    sent_id, saved = None, None
    try:
        if account.kind == "imap":
            imap.send(account, msg, everyone)
        elif account.kind == "google":
            sent_id = cloud.gmail_send(account, msg, thread)
        elif account.kind == "microsoft":
            cloud.graph_send(account, msg)
        else:
            raise _unsupported(account, "send mail")
    except CapabilityError as exc:
        if exc.type in ("SendFailed", "SendPartial"):  # it may have gone: it counts
            state.count(account.name, len(everyone))
        raise
    total = state.count(account.name, len(everyone))
    if account.kind == "imap" and not str(account.get("imap_host", "")).endswith(SAVES_SENT):
        try:
            del msg["Bcc"]
            saved = imap.append(account, "sent", msg, "(\\Seen)")
        except CapabilityError as exc:  # sent already: a missing copy in Sent does not fail the step
            ctx.log(f"sent, but not saved to the Sent folder: {exc}")
    config: MailConfig = getattr(ctx.policy, "mail", None) or MailConfig()
    return {"account": account.name, "id": sent_id or str(msg["message-id"]), "recipients": len(everyone),
            "left_today": max(config.daily_limit - total, 0), "saved_to": saved}


def suppress(args: dict, ctx) -> dict:
    """Adds addresses to the suppression list. Its grant (mail.suppress) can only take sending away; only the
    person takes an address off (Settings → Email)."""
    addresses = m.recipients(args.get("addresses"), "addresses")
    if not addresses:
        raise CapabilityError("addresses: name at least one", type="InputError", retryable=False)
    state = m.MailState.of(ctx.policy)
    added = state.suppress(addresses, str(args.get("reason") or "asked not to get mail"), f"run {ctx.run_id}")
    return {"added": added, "total": len(state.suppressed())}


# ---------------------------------------------------------------- calendars

def _range(args: dict) -> tuple[datetime, datetime]:
    start = _when(args["start"], "start")[0] if args.get("start") else datetime.now().astimezone().replace(
        hour=0, minute=0, second=0, microsecond=0)
    end = _when(args["end"], "end")[0] if args.get("end") else start + timedelta(days=7)
    if end <= start:
        raise CapabilityError("end must be after start", type="InputError", retryable=False)
    if end - start > timedelta(days=MAX_DAYS):
        raise CapabilityError(f"at most {MAX_DAYS} days at a time", type="InputError", retryable=False)
    return start, end


def _expand(texts: list[tuple[str, str]], start: datetime, end: datetime, ctx) -> list[dict]:
    items = [e for text, name in texts for e in ical.events(text, _local(), name)]
    try:
        pairs = ical.occurrences(items, start, end)
    except ical.NoRecurrence as partial:
        pairs = partial.args[0]
        ctx.log("python-dateutil is not installed: repeating events show only their first time (pip install "
                "'ael[personal]')")
    return [e.record(at) for e, at in pairs]


def events(args: dict, ctx) -> list[dict]:
    account = _account(ctx, args, "calendar")
    start, end = _range(args)
    limit = _limit(args, top=500)
    query = str(args.get("query") or "").strip() or None
    if account.kind == "caldav":
        dav = DAV(account)
        texts = [(t, name) for url, name in collections(dav, "calendar") for t in calendar_data(dav, url, start, end)]
        found = _expand(texts, start, end, ctx)
    elif account.kind == "local":
        base = local.root(account, "calendar")
        found = _expand([(local.read(p), p.stem) for p in local.files(base, (".ics",))], start, end, ctx)
    elif account.kind == "google":
        found = cloud.google_events(account, start, end, query, limit, _local())
    elif account.kind == "microsoft":
        found = cloud.graph_events(account, start, end, query, limit, _local())
    else:
        raise _unsupported(account, "read calendars")
    if query:
        words = query.lower().split()
        found = [e for e in found if all(w in " ".join(str(e.get(k) or "") for k in ("title", "location", "description"))
                                         .lower() for w in words)]
    found.sort(key=lambda e: _when(e["start"], "start")[0].astimezone(timezone.utc))
    return found[:limit]


def _new_event(args: dict) -> tuple[str, datetime, datetime, bool]:
    title = " ".join(str(args.get("title") or "").split())
    if not title or len(title) > 300:
        raise CapabilityError("title must be 1 to 300 characters", type="InputError", retryable=False)
    start, is_date = _when(args["start"], "start")
    all_day = bool(args.get("all_day")) or (is_date and not args.get("end"))
    if args.get("end"):
        end, _ = _when(args["end"], "end")
    else:
        end = start + (timedelta(days=1) if all_day else timedelta(hours=1))
    if all_day:
        start = start.replace(hour=0, minute=0, second=0, microsecond=0)
        end = max(end.replace(hour=0, minute=0, second=0, microsecond=0), start + timedelta(days=1))
    if end <= start:
        raise CapabilityError("end must be after start", type="InputError", retryable=False)
    return title, start, end, all_day


def create_preview(args: dict, ctx) -> dict:
    account = _account(ctx, args, "calendar")
    title, start, end, all_day = _new_event(args)
    return {"kind": "event", "account": account.name, "title": title, "start": ical.iso(start, all_day),
            "end": ical.iso(end, all_day), "all_day": all_day, "location": args.get("location"),
            "calendar": args.get("calendar")}


def create(args: dict, ctx) -> dict:
    account = _account(ctx, args, "calendar")
    title, start, end, all_day = _new_event(args)
    location, description = args.get("location") or None, args.get("description") or None
    if account.kind in ("caldav", "local"):
        uid = ical.new_uid()
        ics = ical.event_ics(uid, title, start, end, all_day, location, description)
        if account.kind == "local":
            where = local.add_event(account, uid, ics)
        else:
            dav = DAV(account)
            found = collections(dav, "calendar")
            wanted = args.get("calendar")
            chosen = next((u for u, n in found if wanted and n.lower() == str(wanted).lower()), None) if wanted else (
                found[0][0] if found else None)
            if chosen is None:
                names = ", ".join(n for _, n in found) or "none"
                raise CapabilityError(f"account {account.name}: no calendar {wanted!r} (calendars: {names})",
                                      type="InputError", retryable=False)
            where = next(n for u, n in found if u == chosen)
            put_event(dav, chosen, uid, ics)
        return {"account": account.name, "uid": uid, "calendar": where, "link": None}
    if account.kind == "google":
        made = cloud.google_create(account, title, start, end, all_day, location, description)
    elif account.kind == "microsoft":
        made = cloud.graph_create(account, title, start, end, all_day, location, description)
    else:
        raise _unsupported(account, "add events")
    return {"account": account.name, "uid": made.get("uid"), "calendar": None, "link": made.get("link")}


# ---------------------------------------------------------------- contacts

def contacts(args: dict, ctx) -> list[dict]:
    account = _account(ctx, args, "contacts")
    query = " ".join(str(args.get("query") or "").split())
    if not query:
        raise CapabilityError("query: a name, an address or an organisation", type="InputError", retryable=False)
    limit = _limit(args)
    if account.kind == "carddav":
        dav = DAV(account)
        word = max(query.split(), key=len)
        found = [c for url, name in collections(dav, "addressbook") for t in address_data(dav, url, word)
                 for c in ical.contacts(t, name)]
    elif account.kind == "local":
        base = local.root(account, "contacts")
        found = [c for p in local.files(base, (".vcf",)) for c in ical.contacts(local.read(p), p.stem)]
    elif account.kind == "google":
        found = cloud.google_contacts(account, query, limit)
    elif account.kind == "microsoft":
        found = cloud.graph_contacts(account, query, limit)
    else:
        raise _unsupported(account, "search contacts")
    return [c for c in found if ical.matches(c, query)][:limit]


# ---------------------------------------------------------------- notes

def notes_search(args: dict, ctx) -> list[dict]:
    account = _account(ctx, args, "notes")
    return local.search_notes(account, str(args.get("query") or ""), _limit(args))


def notes_read(args: dict, ctx) -> dict:
    account = _account(ctx, args, "notes")
    path = local.note_path(account, str(args["path"]), must_exist=True)
    text = local.read(path)
    top = _limit(args, "max_chars", 1_000_000)
    record = local.note_record(local.root(account, "notes"), path, text)
    return {**record, "account": account.name, "text": text[:top], "truncated": len(text) > top}


def notes_write(args: dict, ctx) -> dict:
    account = _account(ctx, args, "notes")
    mode = str(args.get("mode") or "create")
    if mode not in ("create", "append", "replace"):
        raise CapabilityError("mode must be create, append or replace", type="InputError", retryable=False)
    text = str(args.get("text") or "")
    if len(text) > local.MAX_FILE // 2:
        raise CapabilityError("the text is too long for a note", type="InputError", retryable=False)
    return {**local.write_note(account, str(args["path"]), text, mode), "account": account.name, "mode": mode}


# ---------------------------------------------------------------- organizing mail (decision 0015, item 10)

MAX_LABELS = 20


def _labels(args: dict, key: str) -> list[str]:
    value = args.get(key) or []
    if not isinstance(value, list) or len(value) > MAX_LABELS or not all(isinstance(v, str) and v.strip() for v in value):
        raise CapabilityError(f"{key} must be a list of at most {MAX_LABELS} label names", type="InputError",
                              retryable=False)
    return [v.strip()[:100] for v in value]


def _organizing(account: Account) -> None:
    if account.kind == "google" and "organize" not in account.services:
        raise CapabilityError(f"account {account.name}: labels and moving need Google's permission to change mail. "
                              "In Settings → Accounts, tick \"Organize mail\" and sign in again", type="AccountNotReady",
                              retryable=False)


def label(args: dict, ctx) -> dict:
    account = _account(ctx, args, "mail")
    _organizing(account)
    add, remove = _labels(args, "add"), _labels(args, "remove")
    if not add and not remove:
        raise CapabilityError("give labels to add or remove", type="InputError", retryable=False)
    msg_id = str(args["id"])
    if account.kind == "imap":
        labels = imap.label(account, msg_id, add, remove)
    elif account.kind == "google":
        labels = cloud.gmail_label(account, msg_id, add, remove)
    elif account.kind == "microsoft":
        labels = cloud.graph_label(account, msg_id, add, remove)
    else:
        raise _unsupported(account, "label mail")
    ctx.log(f"labelled {msg_id}", added=add, removed=remove)
    return {"id": msg_id, "account": account.name, "labels": labels}


def move(args: dict, ctx) -> dict:
    account = _account(ctx, args, "mail")
    _organizing(account)
    folder = str(args["folder"]).strip()
    if not folder or len(folder) > 200:
        raise CapabilityError("folder must be a folder's name, or inbox, archive, spam or trash", type="InputError",
                              retryable=False)
    msg_id = str(args["id"])
    if account.kind == "imap":
        moved = imap.move(account, msg_id, folder)
    elif account.kind == "google":
        moved = cloud.gmail_move(account, msg_id, folder)
    elif account.kind == "microsoft":
        moved = cloud.graph_move(account, msg_id, folder)
    else:
        raise _unsupported(account, "move mail")
    ctx.log(f"moved {msg_id} to {folder}")
    return {"id": moved, "account": account.name, "folder": folder}
