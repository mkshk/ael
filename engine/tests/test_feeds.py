"""feed.read (ael.feeds), and LinkedIn refused to every web tool whatever the grants (decision 0015, item 11)."""
from __future__ import annotations

import pytest

from ael import browser, feeds, httpapi, web
from ael.runtime.errors import CapabilityError, PermissionDenied
from test_web import CONFIG, Site  # noqa: F401  (the local site helper)

RSS = """<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Shop Support Weekly</title>
    <link>https://blog.example/</link>
    <item>
      <title>Returns are the new support queue</title>
      <link>https://blog.example/returns</link>
      <guid>r1</guid>
      <pubDate>Thu, 24 Dec 2026 09:00:00 +0000</pubDate>
      <description>&lt;p&gt;Why &lt;b&gt;returns&lt;/b&gt; drive half of support email.&lt;/p&gt;</description>
    </item>
    <item>
      <title>Saved replies</title>
      <link>https://blog.example/saved</link>
      <description></description>
      <content:encoded><![CDATA[<p>Keep them <em>current</em>.</p>]]></content:encoded>
    </item>
  </channel>
</rss>"""

ATOM = """<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Engineering notes</title>
  <link rel="self" href="https://notes.example/feed.atom"/>
  <link rel="alternate" href="https://notes.example/"/>
  <entry>
    <title type="html">Tables &amp;amp; packs</title>
    <link rel="alternate" href="https://notes.example/tables"/>
    <id>tag:notes.example,2026:1</id>
    <updated>2026-12-20T10:00:00Z</updated>
    <content type="html">&lt;p&gt;A CRM in SQLite.&lt;/p&gt;</content>
  </entry>
</feed>"""

RDF = """<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/"
         xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel rdf:about="https://old.example/"><title>Old style</title><link>https://old.example/</link></channel>
  <item rdf:about="https://old.example/1"><title>One</title><link>https://old.example/1</link>
    <dc:date>2026-12-01</dc:date><description>First.</description></item>
</rdf:RDF>"""


def test_rss_atom_and_rdf_parse_to_one_shape():
    rss = feeds.parse(RSS)
    assert rss["title"] == "Shop Support Weekly" and rss["link"] == "https://blog.example/"
    first, second = rss["items"]
    assert first == {"title": "Returns are the new support queue", "link": "https://blog.example/returns", "id": "r1",
                     "published": "2026-12-24T09:00:00+00:00", "summary": "Why returns drive half of support email."}
    assert second["summary"] == "Keep them current." and second["published"] is None and second["id"] is None
    atom = feeds.parse(ATOM)
    assert atom["link"] == "https://notes.example/" and atom["items"][0]["link"] == "https://notes.example/tables"
    assert atom["items"][0]["published"] == "2026-12-20T10:00:00Z" and atom["items"][0]["summary"] == "A CRM in SQLite."
    rdf = feeds.parse(RDF)
    assert rdf["title"] == "Old style" and rdf["items"][0]["published"] == "2026-12-01"
    assert len(feeds.parse(RSS, limit=1)["items"]) == 1


@pytest.mark.parametrize("text, message", [
    ("<html><body>hi</body></html>", "not RSS or Atom"),
    ("not xml at all", "does not parse"),
    ("<rss version='2.0'></rss>", "without a channel"),
])
def test_what_is_not_a_feed_says_so(text, message):
    with pytest.raises(CapabilityError, match=message) as e:
        feeds.parse(text)
    assert e.value.type == "NotAFeed"


def test_entities_are_not_expanded_from_files(tmp_path):
    secret = tmp_path / "secret.txt"
    secret.write_text("TOP SECRET", encoding="utf-8")
    evil = (f'<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x SYSTEM "file://{secret}">]>'
            '<rss version="2.0"><channel><title>&x;</title></channel></rss>')
    try:
        out = feeds.parse(evil)
    except CapabilityError:
        return  # refusing the document is fine too
    assert "TOP SECRET" not in str(out)


def test_reading_a_feed_follows_the_web_fetch_rules():
    site = Site()
    try:
        site.page("/feed.xml", RSS, content_type="application/rss+xml")
        site.page("/blog", "<html><body><p>A blog</p></body></html>")
        allowed = lambda url: url.startswith(site.url)  # noqa: E731
        got = feeds.read(f"{site.url}/feed.xml", 1, CONFIG, allowed)
        assert got["final_url"] == f"{site.url}/feed.xml" and len(got["items"]) == 1
        with pytest.raises(CapabilityError, match="a web page, not a feed"):
            feeds.read(f"{site.url}/blog", None, CONFIG, allowed)
        with pytest.raises(PermissionDenied):
            feeds.read(f"{site.url}/feed.xml", None, CONFIG, lambda url: False)
        with pytest.raises(CapabilityError, match="limit"):
            feeds.read(f"{site.url}/feed.xml", 0, CONFIG, allowed)
    finally:
        site.close()


# ---------------------------------------------------------------- LinkedIn is refused

@pytest.mark.parametrize("url", ["https://www.linkedin.com/in/someone", "https://linkedin.com/",
                                 "https://LNKD.IN/abc", "https://media.licdn.com/x.png", "http://de.linkedin.com."])
def test_linkedin_hosts_are_denied(url):
    assert web.denied(url) is not None
    with pytest.raises(PermissionDenied, match="LinkedIn"):
        web.refuse_denied(url)


@pytest.mark.parametrize("url", ["https://notlinkedin.com/", "https://linkedin.com.example/", "https://example.org/"])
def test_other_hosts_are_not(url):
    assert web.denied(url) is None


def test_web_fetch_refuses_linkedin_even_with_a_grant_for_everything():
    with pytest.raises(PermissionDenied, match="LinkedIn"):
        web.fetch("https://www.linkedin.com/feed/", CONFIG, lambda url: True)


def test_a_redirect_to_linkedin_is_refused_before_it_is_followed():
    site = Site()
    try:
        site.page("/go", "", status=302, Location="https://www.linkedin.com/in/someone")
        with pytest.raises(PermissionDenied, match="LinkedIn"):
            web.fetch(f"{site.url}/go", CONFIG, lambda url: True)
        with pytest.raises(PermissionDenied, match="LinkedIn"):
            httpapi.call({"url": f"{site.url}/go", "method": "GET"}, CONFIG, {}, lambda url: True)
        with pytest.raises(PermissionDenied, match="LinkedIn"):
            feeds.read(f"{site.url}/go", None, CONFIG, lambda url: True)
    finally:
        site.close()


def test_the_browser_gate_refuses_linkedin_requests():
    gate = browser.Gate(CONFIG, lambda url: True, web.Robots(), web.Pacer())
    assert "LinkedIn" in gate.reason("https://www.linkedin.com/in/someone", "GET", True)
    assert "LinkedIn" in gate.reason("https://static.licdn.com/sc/h/app.js", "GET", False)
