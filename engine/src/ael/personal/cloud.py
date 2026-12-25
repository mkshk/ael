"""Google (Gmail, Calendar, People) and Microsoft Graph accounts, through the access tokens the app gives
(ael.personal.tokens, decision 0013). Messages go both ways as MIME, so the same builder and reader serve them
as IMAP's: Gmail's `raw`, Graph's `$value`, and Graph's MIME drafts and sendMail.
"""
from __future__ import annotations

import base64
from datetime import date, datetime, timezone
from email.message import EmailMessage
from urllib.parse import quote

from ..runtime.errors import CapabilityError
from . import mail as m
from .accounts import Account
from .tokens import call

GMAIL_FOLDERS = {"inbox": "inbox", "sent": "sent", "drafts": "drafts", "spam": "spam", "trash": "trash",
                 "starred": "starred", "important": "important"}
GRAPH_FOLDERS = {"inbox": "inbox", "sent": "sentitems", "drafts": "drafts", "spam": "junkemail", "trash": "deleteditems",
                 "archive": "archive"}


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _unb64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _phrase(value: str) -> str:
    value = value.replace('"', " ").strip()
    return f'"{value}"' if " " in value else value


# ---------------------------------------------------------------- Gmail

def gmail_search(account: Account, folder: str, sender, to, subject, text, since: date | None, unread_only: bool,
                 limit: int) -> list[dict]:
    q = [f"in:{GMAIL_FOLDERS.get(folder.lower(), _phrase(folder))}"] if folder else []
    q += [f"from:{_phrase(sender)}"] if sender else []
    q += [f"to:{_phrase(to)}"] if to else []
    q += [f"subject:{_phrase(subject)}"] if subject else []
    q += [text.replace('"', " ")] if text else []
    q += [f"after:{since.strftime('%Y/%m/%d')}"] if since else []
    q += ["is:unread"] if unread_only else []
    found = call(account, "gmail", "GET", "/users/me/messages", {"q": " ".join(q), "maxResults": limit})
    out = []
    for item in (found.get("messages") or [])[:limit]:
        meta = call(account, "gmail", "GET", f"/users/me/messages/{quote(item['id'], safe='')}",
                    {"format": "metadata", "metadataHeaders": ["From", "To", "Subject", "Date"]})
        headers = {h.get("name", "").lower(): h.get("value", "") for h in (meta.get("payload") or {}).get("headers", [])}
        msg = EmailMessage()
        for k in ("from", "to", "subject", "date"):
            if headers.get(k):
                try:
                    msg[k] = headers[k]
                except (ValueError, TypeError):
                    pass
        row = m.summary(msg, item["id"], account.name, folder, "UNREAD" in (meta.get("labelIds") or []), 0)
        row["snippet"] = " ".join(str(meta.get("snippet", "")).split())[:240]
        row["attachments"] = any(p.get("filename") for p in (meta.get("payload") or {}).get("parts", []) or [])
        out.append(row)
    return out


def gmail_fetch(account: Account, msg_id: str) -> tuple[bytes, dict]:
    got = call(account, "gmail", "GET", f"/users/me/messages/{quote(str(msg_id), safe='')}", {"format": "raw"})
    return _unb64url(got.get("raw", "")), got


def gmail_draft(account: Account, msg: EmailMessage, thread: str | None) -> str:
    body: dict = {"message": {"raw": _b64url(msg.as_bytes())}}
    if thread:
        body["message"]["threadId"] = thread
    return str(call(account, "gmail", "POST", "/users/me/drafts", body=body).get("id", ""))


def gmail_send(account: Account, msg: EmailMessage, thread: str | None) -> str:
    body: dict = {"raw": _b64url(msg.as_bytes())}  # Gmail sends to the Bcc header's addresses and drops the header
    if thread:
        body["threadId"] = thread
    return str(call(account, "gmail", "POST", "/users/me/messages/send", body=body).get("id", ""))


GMAIL_SYSTEM = {"inbox": "INBOX", "spam": "SPAM", "trash": "TRASH", "starred": "STARRED", "important": "IMPORTANT",
                "unread": "UNREAD"}
GMAIL_HIDDEN = {"INBOX", "UNREAD", "SENT", "DRAFT", "SPAM", "TRASH", "STARRED", "IMPORTANT", "CHAT"}


def _gmail_labels(account: Account) -> dict[str, tuple[str, str]]:
    """The account's labels: lower-case name to (id, name)."""
    got = call(account, "gmail", "GET", "/users/me/labels")
    return {str(lb.get("name", "")).lower(): (str(lb.get("id", "")), str(lb.get("name", "")))
            for lb in got.get("labels") or []}


def _gmail_label_id(account: Account, labels: dict[str, tuple[str, str]], name: str, create: bool) -> str | None:
    key = name.strip().lower()
    if key in GMAIL_SYSTEM:
        return GMAIL_SYSTEM[key]
    if key in labels:
        return labels[key][0]
    if not create:
        return None
    made = call(account, "gmail", "POST", "/users/me/labels",
                body={"name": name.strip(), "labelListVisibility": "labelShow", "messageListVisibility": "show"})
    labels[key] = (str(made.get("id", "")), name.strip())
    return labels[key][0]


def gmail_label(account: Account, msg_id: str, add: list[str], remove: list[str]) -> list[str]:
    labels = _gmail_labels(account)
    adding = [i for i in (_gmail_label_id(account, labels, n, True) for n in add) if i]
    removing = [i for i in (_gmail_label_id(account, labels, n, False) for n in remove) if i]
    got = call(account, "gmail", "POST", f"/users/me/messages/{quote(str(msg_id), safe='')}/modify",
               body={"addLabelIds": adding, "removeLabelIds": removing})
    names = {ident: name for ident, name in labels.values()}
    return [names.get(i, i) for i in got.get("labelIds") or []
            if i not in GMAIL_HIDDEN and not i.startswith("CATEGORY_")]


def gmail_move(account: Account, msg_id: str, folder: str) -> str:
    """Gmail has labels, not folders: moving adds the folder's label and takes the message out of the inbox
    (archive: only out of the inbox)."""
    key = folder.strip().lower()
    labels = _gmail_labels(account)
    if key == "archive":
        add, remove = [], ["INBOX"]
    elif key == "inbox":
        add, remove = ["INBOX"], ["SPAM", "TRASH"]
    else:
        target = _gmail_label_id(account, labels, folder, True)
        add, remove = [target], ["INBOX"]
    call(account, "gmail", "POST", f"/users/me/messages/{quote(str(msg_id), safe='')}/modify",
         body={"addLabelIds": add, "removeLabelIds": [r for r in remove if r not in add]})
    return str(msg_id)


def _gtime(value: dict, local) -> tuple[datetime, bool]:
    if value.get("date"):
        return datetime.fromisoformat(value["date"]).replace(tzinfo=local), True
    return datetime.fromisoformat(str(value.get("dateTime", "")).replace("Z", "+00:00")), False


def google_events(account: Account, start: datetime, end: datetime, query: str | None, limit: int, local) -> list[dict]:
    params = {"timeMin": start.astimezone(timezone.utc).isoformat(), "timeMax": end.astimezone(timezone.utc).isoformat(),
              "singleEvents": "true", "orderBy": "startTime", "maxResults": limit}
    if query:
        params["q"] = query
    got = call(account, "calendar", "GET", "/calendars/primary/events", params)
    out = []
    for e in got.get("items") or []:
        try:
            s, all_day = _gtime(e.get("start") or {}, local)
            f, _ = _gtime(e.get("end") or {}, local)
        except ValueError:
            continue
        out.append({"uid": e.get("iCalUID") or e.get("id"), "calendar": "primary", "title": e.get("summary") or "(no title)",
                    "start": s.date().isoformat() if all_day else s.isoformat(timespec="minutes"),
                    "end": f.date().isoformat() if all_day else f.isoformat(timespec="minutes"), "all_day": all_day,
                    "location": e.get("location"), "description": (e.get("description") or "")[:4000] or None,
                    "recurring": bool(e.get("recurringEventId"))})
    return out


def google_create(account: Account, title: str, start: datetime, end: datetime, all_day: bool, location, description
                  ) -> dict:
    def t(d: datetime) -> dict:
        return {"date": d.date().isoformat()} if all_day else {"dateTime": d.astimezone(timezone.utc).isoformat()}

    body = {"summary": title, "start": t(start), "end": t(end)}
    if location:
        body["location"] = location
    if description:
        body["description"] = description
    got = call(account, "calendar", "POST", "/calendars/primary/events", body=body)
    return {"uid": got.get("iCalUID") or got.get("id"), "link": got.get("htmlLink")}


def google_contacts(account: Account, query: str, limit: int) -> list[dict]:
    got = call(account, "people", "GET", "/people:searchContacts",
               {"query": query, "pageSize": min(limit, 30), "readMask": "names,emailAddresses,phoneNumbers,organizations"})
    out = []
    for r in got.get("results") or []:
        p = r.get("person") or {}
        org = (p.get("organizations") or [{}])[0]
        out.append({"uid": p.get("resourceName"), "name": ((p.get("names") or [{}])[0]).get("displayName"),
                    "emails": [e.get("value") for e in p.get("emailAddresses") or [] if e.get("value")][:10],
                    "phones": [e.get("value") for e in p.get("phoneNumbers") or [] if e.get("value")][:10],
                    "org": org.get("name"), "title": org.get("title"), "note": None, "book": "google"})
    return out


# ---------------------------------------------------------------- Microsoft Graph

def _folder(folder: str) -> str:
    return GRAPH_FOLDERS.get(folder.lower(), quote(folder, safe=""))


def graph_search(account: Account, folder: str, sender, to, subject, text, since: date | None, unread_only: bool,
                 limit: int) -> list[dict]:
    select = "id,subject,from,toRecipients,receivedDateTime,bodyPreview,isRead,hasAttachments"
    params: dict = {"$top": min(limit * (3 if (since or unread_only) else 1), 100), "$select": select}
    terms = []
    for key, value in (("from", sender), ("to", to), ("subject", subject)):
        if value:
            terms.append(f'{key}:{value.replace(chr(34), " ")}')
    if text:
        terms.append(text.replace('"', " "))
    if terms:  # $search takes no $orderby or $filter: filtered here instead
        params["$search"] = '"' + " ".join(terms) + '"'
    else:
        params["$orderby"] = "receivedDateTime desc"
        filters = []
        if unread_only:
            filters.append("isRead eq false")
        if since:
            filters.append(f"receivedDateTime ge {since.isoformat()}T00:00:00Z")
        if filters:
            params["$filter"] = " and ".join(filters)
    got = call(account, "graph", "GET", f"/me/mailFolders/{_folder(folder or 'inbox')}/messages", params)
    out = []
    for item in got.get("value") or []:
        when = item.get("receivedDateTime")
        if unread_only and item.get("isRead"):
            continue
        if since and when and when[:10] < since.isoformat():
            continue
        sender_addr = ((item.get("from") or {}).get("emailAddress") or {})
        out.append({"id": item.get("id"), "account": account.name, "folder": folder,
                    "from": (f"{sender_addr.get('name')} <{sender_addr.get('address')}>" if sender_addr.get("name")
                             else sender_addr.get("address") or ""),
                    "to": [((r.get("emailAddress") or {}).get("address") or "") for r in item.get("toRecipients") or []][:20],
                    "subject": (item.get("subject") or "")[:300], "date": when,
                    "snippet": " ".join(str(item.get("bodyPreview", "")).split())[:240], "unread": not item.get("isRead"),
                    "attachments": bool(item.get("hasAttachments"))})
        if len(out) >= limit:
            break
    return out


def graph_fetch(account: Account, msg_id: str) -> bytes:
    return call(account, "graph", "GET", f"/me/messages/{quote(str(msg_id), safe='')}/$value", accept_raw=True)


def graph_draft(account: Account, msg: EmailMessage) -> str:
    got = call(account, "graph", "POST", "/me/messages", raw=base64.b64encode(msg.as_bytes()), content_type="text/plain")
    return str(got.get("id", ""))


def graph_send(account: Account, msg: EmailMessage) -> None:
    call(account, "graph", "POST", "/me/sendMail", raw=base64.b64encode(msg.as_bytes()), content_type="text/plain")


def graph_events(account: Account, start: datetime, end: datetime, query: str | None, limit: int, local) -> list[dict]:
    params = {"startDateTime": start.astimezone(timezone.utc).isoformat(), "endDateTime": end.astimezone(timezone.utc).isoformat(),
              "$top": min(limit, 200), "$orderby": "start/dateTime",
              "$select": "id,iCalUId,subject,start,end,location,bodyPreview,isAllDay,seriesMasterId"}
    got = call(account, "graph", "GET", "/me/calendarView", params, headers={"Prefer": 'outlook.timezone="UTC"'})
    out = []
    words = (query or "").lower().split()
    for e in got.get("value") or []:
        title = e.get("subject") or "(no title)"
        if words and not all(w in (title + " " + str(e.get("bodyPreview", ""))).lower() for w in words):
            continue
        try:
            s = datetime.fromisoformat(str((e.get("start") or {}).get("dateTime", ""))[:19]).replace(tzinfo=timezone.utc)
            f = datetime.fromisoformat(str((e.get("end") or {}).get("dateTime", ""))[:19]).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        all_day = bool(e.get("isAllDay"))
        out.append({"uid": e.get("iCalUId") or e.get("id"), "calendar": "calendar", "title": title,
                    "start": s.date().isoformat() if all_day else s.astimezone(local).isoformat(timespec="minutes"),
                    "end": f.date().isoformat() if all_day else f.astimezone(local).isoformat(timespec="minutes"),
                    "all_day": all_day, "location": ((e.get("location") or {}).get("displayName")) or None,
                    "description": (e.get("bodyPreview") or "")[:4000] or None, "recurring": bool(e.get("seriesMasterId"))})
    return out


def graph_create(account: Account, title: str, start: datetime, end: datetime, all_day: bool, location, description
                 ) -> dict:
    def t(d: datetime) -> dict:
        d = d.astimezone(timezone.utc)
        return {"dateTime": (d.replace(hour=0, minute=0, second=0) if all_day else d).strftime("%Y-%m-%dT%H:%M:%S"),
                "timeZone": "UTC"}

    body: dict = {"subject": title, "start": t(start), "end": t(end), "isAllDay": all_day}
    if location:
        body["location"] = {"displayName": location}
    if description:
        body["body"] = {"contentType": "text", "content": description}
    got = call(account, "graph", "POST", "/me/events", body=body)
    return {"uid": got.get("iCalUId") or got.get("id"), "link": got.get("webLink")}


def graph_contacts(account: Account, query: str, limit: int) -> list[dict]:
    got = call(account, "graph", "GET", "/me/contacts", {"$top": 500, "$select":
               "id,displayName,emailAddresses,mobilePhone,businessPhones,homePhones,companyName,jobTitle"})
    out = []
    words = query.lower().split()
    for c in got.get("value") or []:
        record = {"uid": c.get("id"), "name": c.get("displayName"),
                  "emails": [e.get("address") for e in c.get("emailAddresses") or [] if e.get("address")][:10],
                  "phones": [p for p in [c.get("mobilePhone"), *(c.get("businessPhones") or []),
                                         *(c.get("homePhones") or [])] if p][:10],
                  "org": c.get("companyName"), "title": c.get("jobTitle"), "note": None, "book": "contacts"}
        hay = " ".join(str(v) for v in (record["name"], record["org"], *record["emails"]) if v).lower()
        if all(w in hay for w in words):
            out.append(record)
        if len(out) >= limit:
            break
    return out


def unsupported(account: Account, what: str) -> CapabilityError:
    return CapabilityError(f"account {account.name} ({account.kind}) cannot {what}", type="InputError", retryable=False)


def graph_label(account: Account, msg_id: str, add: list[str], remove: list[str]) -> list[str]:
    """Outlook's categories stand in for labels."""
    path = f"/me/messages/{quote(str(msg_id), safe='')}"
    got = call(account, "graph", "GET", path, {"$select": "categories"})
    current = [str(c) for c in got.get("categories") or []]
    lowered = {c.lower() for c in remove}
    wanted = [c for c in current if c.lower() not in lowered]
    for name in add:
        if name.strip() and name.strip().lower() not in {c.lower() for c in wanted}:
            wanted.append(name.strip())
    got = call(account, "graph", "PATCH", path, body={"categories": wanted})
    return [str(c) for c in got.get("categories") or wanted]


def graph_move(account: Account, msg_id: str, folder: str) -> str:
    key = folder.strip().lower()
    if key in GRAPH_FOLDERS:
        target = GRAPH_FOLDERS[key]
    else:
        escaped = folder.replace("'", "''")
        found = call(account, "graph", "GET", "/me/mailFolders", {"$filter": f"displayName eq '{escaped}'", "$top": 2})
        matches = found.get("value") or []
        if not matches:
            raise CapabilityError(f"account {account.name}: no folder {folder!r}", type="InputError", retryable=False)
        target = str(matches[0].get("id", ""))
    got = call(account, "graph", "POST", f"/me/messages/{quote(str(msg_id), safe='')}/move", body={"destinationId": target})
    return str(got.get("id") or msg_id)

