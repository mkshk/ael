"""`feed.read`: an RSS 2.0, RSS 1.0 (RDF) or Atom feed, fetched like `web.fetch` (grants, robots.txt, pacing,
LinkedIn refused) and parsed with the standard library.

ElementTree does not fetch external entities, and the expat Python ships (2.4.1 or later) limits entity
expansion, so a feed cannot make the parser read files or blow up. Summaries lose their HTML.
"""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime
from typing import Callable

from . import web
from .runtime.errors import CapabilityError

ATOM = "{http://www.w3.org/2005/Atom}"
RDF = "{http://www.w3.org/1999/02/22-rdf-syntax-ns#}"
RSS1 = "{http://purl.org/rss/1.0/}"
DC = "{http://purl.org/dc/elements/1.1/}"
CONTENT = "{http://purl.org/rss/1.0/modules/content/}"
MAX_ITEMS = 100
SUMMARY_CHARS = 2000
SPACES = re.compile(r"\s+")


def _text(el: ET.Element | None) -> str:
    if el is None:
        return ""
    return SPACES.sub(" ", "".join(el.itertext())).strip()


def _plain(html: str) -> str:
    if "<" not in html:
        return SPACES.sub(" ", html).strip()
    text, _ = web.html_text(html)
    return SPACES.sub(" ", text).strip()


def _cut(text: str) -> str:
    return text if len(text) <= SUMMARY_CHARS else text[:SUMMARY_CHARS - 1] + "…"


def _date(value: str) -> str | None:
    value = value.strip()
    if not value:
        return None
    if re.match(r"\d{4}-\d{2}-\d{2}", value):
        return value  # Atom and Dublin Core dates are ISO 8601 already
    try:
        return parsedate_to_datetime(value).isoformat()
    except (TypeError, ValueError, IndexError):
        return value


def _atom_link(entry: ET.Element) -> str:
    links = entry.findall(f"{ATOM}link")
    for link in links:
        if link.get("rel", "alternate") == "alternate" and link.get("href"):
            return link.get("href", "")
    return links[0].get("href", "") if links else ""


def parse(text: str, limit: int = 20) -> dict:
    """{title, link, items: [{title, link, id, published, summary}]} from feed XML."""
    try:
        root = ET.fromstring(text.lstrip("\ufeff"))  # text: the encoding was decoded already
    except ET.ParseError as exc:
        raise CapabilityError(f"not a feed: the XML does not parse ({exc})", type="NotAFeed", retryable=False) from None
    items: list[dict] = []
    if root.tag == f"{ATOM}feed":
        title, link = _text(root.find(f"{ATOM}title")), _atom_link(root)
        for entry in root.findall(f"{ATOM}entry")[:limit]:
            summary = entry.find(f"{ATOM}summary")
            if summary is None:
                summary = entry.find(f"{ATOM}content")
            items.append({"title": _text(entry.find(f"{ATOM}title")), "link": _atom_link(entry),
                          "id": _text(entry.find(f"{ATOM}id")) or None,
                          "published": _date(_text(entry.find(f"{ATOM}published")) or _text(entry.find(f"{ATOM}updated"))),
                          "summary": _cut(_plain(_text(summary)))})
        return {"title": title, "link": link, "items": items}
    if root.tag == "rss":
        channel = root.find("channel")
        if channel is None:
            raise CapabilityError("not a feed: an RSS document without a channel", type="NotAFeed", retryable=False)
        entries, ns = channel.findall("item"), ""
        title, link = _text(channel.find("title")), _text(channel.find("link"))
    elif root.tag == f"{RDF}RDF":
        channel = root.find(f"{RSS1}channel")
        entries, ns = root.findall(f"{RSS1}item"), RSS1
        title = _text(channel.find(f"{RSS1}title")) if channel is not None else ""
        link = _text(channel.find(f"{RSS1}link")) if channel is not None else ""
    else:
        raise CapabilityError(f"not a feed: the document is <{root.tag.split('}')[-1]}>, not RSS or Atom",
                              type="NotAFeed", retryable=False)
    for item in entries[:limit]:
        body = item.find(f"{ns}description")
        if body is None or not _text(body):
            body = item.find(f"{CONTENT}encoded")
        published = _text(item.find("pubDate")) or _text(item.find(f"{DC}date"))
        items.append({"title": _text(item.find(f"{ns}title")), "link": _text(item.find(f"{ns}link")),
                      "id": _text(item.find("guid")) or None, "published": _date(published),
                      "summary": _cut(_plain(_text(body)))})
    return {"title": title, "link": link, "items": items}


def read(url: str, limit: int | None, config: web.WebConfig, allowed: Callable[[str], bool],
         log: Callable[..., None] = lambda *a, **k: None) -> dict:
    count = 20 if limit is None else limit
    if not isinstance(count, int) or isinstance(count, bool) or not 1 <= count <= MAX_ITEMS:
        raise CapabilityError(f"limit must be 1 to {MAX_ITEMS}", type="InputError", retryable=False)
    page = web.fetch(url, config, allowed, log=log)
    if page["content_type"] in ("text/html", "application/xhtml+xml"):
        raise CapabilityError(f"{page['final_url']} is a web page, not a feed; look for its RSS or Atom link",
                              type="NotAFeed", retryable=False)
    feed = parse(page["text"], count)
    return {"url": url, "final_url": page["final_url"], **feed}
