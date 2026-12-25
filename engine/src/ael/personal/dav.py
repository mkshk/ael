"""CalDAV (RFC 4791) and CardDAV (RFC 6352) with the standard library (decision 0013).

The account's `url` is a calendar or address book, or a server or home URL to discover them from
(current-user-principal, then calendar-home-set or addressbook-home-set). Basic authentication goes over
TLS, and only to the account's own host: a redirect elsewhere is refused.
"""
from __future__ import annotations

import base64
import http.client
import ssl
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Iterable
from urllib.parse import urljoin, urlsplit
from xml.sax.saxutils import escape as xml_escape

from ..runtime.errors import CapabilityError
from .accounts import Account

TIMEOUT_S = 30
MAX_BYTES = 16 * 1024 * 1024
NS = {"d": "DAV:", "c": "urn:ietf:params:xml:ns:caldav", "a": "urn:ietf:params:xml:ns:carddav"}


class DAV:
    def __init__(self, account: Account):
        self.account = account
        self.base = urlsplit(account.get("url"))
        token = base64.b64encode(f"{account.get('username')}:{account.secret()}".encode()).decode()
        self.auth = f"Basic {token}"

    def request(self, method: str, url: str, body: str | None = None, headers: dict | None = None,
                redirects: int = 3) -> tuple[int, dict, bytes]:
        parts = urlsplit(url)
        if (parts.scheme, parts.hostname, parts.port) != (self.base.scheme, self.base.hostname, self.base.port):
            raise CapabilityError(f"account {self.account.name}: the server sent AEL to {parts.scheme}://{parts.netloc}, "
                                  "another host; AEL sends the password only to the account's own host",
                                  type="AccountUnavailable", retryable=False)
        cls = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
        kwargs = {"context": ssl.create_default_context()} if parts.scheme == "https" else {}
        conn = cls(parts.hostname, parts.port, timeout=TIMEOUT_S, **kwargs)
        path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
        send = {"Authorization": self.auth, "User-Agent": "AEL", **(headers or {})}
        data = body.encode("utf-8") if body is not None else None
        if data is not None:
            send.setdefault("Content-Type", "application/xml; charset=utf-8")
        try:
            conn.request(method, path, body=data, headers=send)
            resp = conn.getresponse()
            raw = resp.read(MAX_BYTES + 1)
            got = {k.lower(): v for k, v in resp.getheaders()}
        except ssl.SSLError as exc:
            raise CapabilityError(f"account {self.account.name}: TLS failed ({str(exc)[:160]})",
                                  type="AccountUnavailable", retryable=False) from None
        except OSError as exc:
            raise CapabilityError(f"account {self.account.name}: {type(exc).__name__}: {str(exc)[:160]}",
                                  type="AccountUnavailable", retryable=True) from None
        finally:
            conn.close()
        if len(raw) > MAX_BYTES:
            raise CapabilityError(f"account {self.account.name}: the server's answer is over {MAX_BYTES} bytes",
                                  type="AccountUnavailable", retryable=False)
        if resp.status in (301, 302, 307, 308) and redirects and got.get("location"):
            return self.request(method, urljoin(url, got["location"]), body, headers, redirects - 1)
        if resp.status == 401:
            raise CapabilityError(f"account {self.account.name}: the server refused the sign-in; check the user name "
                                  "and the app password", type="AccountRefused", retryable=False)
        return resp.status, got, raw

    def xml(self, method: str, url: str, body: str, depth: str) -> ET.Element:
        status, _, raw = self.request(method, url, body, {"Depth": depth})
        if status != 207:
            raise CapabilityError(f"account {self.account.name}: {method} {urlsplit(url).path} answered {status}",
                                  type="AccountUnavailable", retryable=status >= 500)
        if b"<!DOCTYPE" in raw[:2048].upper():
            raise CapabilityError("the server's XML declares a DOCTYPE, which AEL does not read",
                                  type="AccountUnavailable", retryable=False)
        try:
            return ET.fromstring(raw)
        except ET.ParseError as exc:
            raise CapabilityError(f"the server's answer is not XML ({exc})", type="AccountUnavailable",
                                  retryable=False) from None


def _responses(root: ET.Element, base: str) -> Iterable[tuple[str, ET.Element]]:
    for resp in root.findall("d:response", NS):
        href = resp.findtext("d:href", default="", namespaces=NS).strip()
        for propstat in resp.findall("d:propstat", NS):
            if "200" in propstat.findtext("d:status", default="", namespaces=NS):
                prop = propstat.find("d:prop", NS)
                if prop is not None:
                    yield urljoin(base, href), prop


def _href(prop: ET.Element, path: str, base: str) -> str | None:
    node = prop.find(path, NS)
    href = node.findtext("d:href", default="", namespaces=NS).strip() if node is not None else ""
    return urljoin(base, href) if href else None


def collections(dav: DAV, kind: str) -> list[tuple[str, str]]:
    """(url, display name) of the account's calendars (kind "calendar") or address books ("addressbook")."""
    url = dav.account.get("url")
    tag, home = ("c:calendar", "c:calendar-home-set") if kind == "calendar" else ("a:addressbook", "a:addressbook-home-set")
    ns_home = "c" if kind == "calendar" else "a"
    body = (f'<d:propfind xmlns:d="DAV:" xmlns:c="{NS["c"]}" xmlns:a="{NS["a"]}"><d:prop><d:resourcetype/><d:displayname/>'
            f'<d:current-user-principal/><{ns_home}:{home.split(":")[1]}/></d:prop></d:propfind>')
    root = dav.xml("PROPFIND", url, body, "0")
    homes = []
    for href, prop in _responses(root, url):
        rtype = prop.find("d:resourcetype", NS)
        if rtype is not None and rtype.find(tag, NS) is not None:
            return [(href, prop.findtext("d:displayname", default="", namespaces=NS) or kind)]
        found = _href(prop, home, url)
        if found:
            homes.append(found)
        principal = _href(prop, "d:current-user-principal", url)
        if principal and not found:
            for _, pprop in _responses(dav.xml("PROPFIND", principal, body, "0"), principal):
                h = _href(pprop, home, principal)
                if h:
                    homes.append(h)
    out: list[tuple[str, str]] = []
    for h in homes or [url]:
        for href, prop in _responses(dav.xml("PROPFIND", h, body, "1"), h):
            rtype = prop.find("d:resourcetype", NS)
            if rtype is not None and rtype.find(tag, NS) is not None:
                out.append((href, prop.findtext("d:displayname", default="", namespaces=NS) or href.rstrip("/").rsplit("/", 1)[-1]))
    return out


def _stamp(d: datetime) -> str:
    return d.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def calendar_data(dav: DAV, collection: str, start: datetime, end: datetime) -> list[str]:
    body = (f'<c:calendar-query xmlns:d="DAV:" xmlns:c="{NS["c"]}"><d:prop><d:getetag/><c:calendar-data/></d:prop>'
            '<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">'
            f'<c:time-range start="{_stamp(start)}" end="{_stamp(end)}"/></c:comp-filter></c:comp-filter></c:filter>'
            '</c:calendar-query>')
    root = dav.xml("REPORT", collection, body, "1")
    return [prop.findtext("c:calendar-data", default="", namespaces=NS) for _, prop in _responses(root, collection)
            if prop.findtext("c:calendar-data", default="", namespaces=NS)]


def put_event(dav: DAV, collection: str, uid: str, ics: str) -> str:
    url = urljoin(collection if collection.endswith("/") else collection + "/", f"{uid}.ics")
    status, _, raw = dav.request("PUT", url, ics, {"Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*"})
    if status not in (200, 201, 204):
        raise CapabilityError(f"account {dav.account.name}: saving the event answered {status}",
                              type="AccountUnavailable", retryable=False)
    return url


def address_data(dav: DAV, book: str, word: str) -> list[str]:
    match = xml_escape(word)
    filters = "".join(f'<a:prop-filter name="{p}"><a:text-match collation="i;unicode-casemap" match-type="contains">'
                      f"{match}</a:text-match></a:prop-filter>" for p in ("FN", "EMAIL", "ORG"))
    body = (f'<a:addressbook-query xmlns:d="DAV:" xmlns:a="{NS["a"]}"><d:prop><d:getetag/><a:address-data/></d:prop>'
            f'<a:filter test="anyof">{filters}</a:filter></a:addressbook-query>')
    root = dav.xml("REPORT", book, body, "1")
    return [prop.findtext("a:address-data", default="", namespaces=NS) for _, prop in _responses(root, book)
            if prop.findtext("a:address-data", default="", namespaces=NS)]
