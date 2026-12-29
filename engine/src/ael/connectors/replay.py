"""Recorded exchanges with a connector's service: a transport that plays them back, one that records, and the
scrubbing that keeps personal data out of a recording.

A recording is one JSON file per service (the repository keeps them in engine/tests/connectors/recordings):

    {"service": "stripe", "account": {"settings": {...}},       # the non-secret fields it was made with
     "calls": [{"op": "get_balance", "args": {}, "source": "spec-example",
                "request": {"method": "GET", "url": "https://api.stripe.com/v1/balance", "body": null},
                "response": {"status": 200, "content_type": "application/json", "body": {...}}}]}

No secret is in a recording: the replay fills secret fields with placeholders, and a request's headers are not kept
(the test checks that the auth header was sent). Each call says where its answer came from:

  - "sandbox": the service's own answer, from a test account (engine/connectors/record.py), scrubbed;
  - "spec-example": the example in the service's own API description;
  - "spec-schema": built from the response schema there, where it has no example;
  - "docs": written from the service's API reference.

Only "sandbox" answers are the service's; the others check that AEL builds the request the operation describes and
reads the answer the service documents.
"""
from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import parse_qsl, urlsplit

SOURCES = ("sandbox", "spec-example", "spec-schema", "docs")
TEST_TOKEN = "test-access-token-0000"  # what the replay's sign-ins and token endpoints hand out


class ReplayMismatch(AssertionError):
    """A request the recording does not hold."""


def body_of(data: bytes | None, content_type: str = "") -> Any:
    """A request body as a recording keeps it: JSON as a value, a form as a list of pairs, bytes as text."""
    if data is None:
        return None
    text = data.decode("utf-8", errors="replace")
    if "json" in content_type:
        try:
            return json.loads(text)
        except ValueError:
            return text
    if "x-www-form-urlencoded" in content_type:
        return [list(p) for p in parse_qsl(text, keep_blank_values=True)]
    return text


def _same_url(a: str, b: str) -> bool:
    """Equal addresses, the query's parameters in any order."""
    x, y = urlsplit(a), urlsplit(b)
    return (x.scheme, x.netloc, x.path) == (y.scheme, y.netloc, y.path) and \
        sorted(parse_qsl(x.query, keep_blank_values=True)) == sorted(parse_qsl(y.query, keep_blank_values=True))


class Replay:
    """A transport (ael.connectors.call.Transport) that answers from recorded calls, in order. Each request must be
    the recorded one: method, address and body. A client-credentials token request is answered with TEST_TOKEN."""

    def __init__(self, calls: list[dict], token_urls: tuple[str, ...] = ()):
        self.calls = list(calls)
        self.token_urls = token_urls
        self.sent: list[dict] = []  # each request as made, its headers included

    def __call__(self, url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        headers = dict(headers or {})
        content_type = next((v for k, v in headers.items() if k.lower() == "content-type"), "")
        if method == "POST" and any(_same_url(url, t) for t in self.token_urls):
            answer = json.dumps({"access_token": TEST_TOKEN, "token_type": "Bearer", "expires_in": 3600}).encode()
            return 200, {"content-type": "application/json"}, answer, False
        self.sent.append({"method": method, "url": url, "headers": headers, "body": body_of(body, content_type)})
        if not self.calls:
            raise ReplayMismatch(f"{method} {url}: no recorded call is left")
        want = self.calls.pop(0)
        request = want["request"]
        if request["method"] != method or not _same_url(request["url"], url):
            raise ReplayMismatch(f"sent {method} {url}, recorded {request['method']} {request['url']}")
        got = body_of(body, content_type)
        if request.get("body") != got:
            raise ReplayMismatch(f"{method} {url}: sent body {got!r}, recorded {request.get('body')!r}")
        response = want["response"]
        payload = response.get("body")
        kind = response.get("content_type", "application/json")
        data = (json.dumps(payload).encode() if "json" in kind and not isinstance(payload, str)
                else str(payload if payload is not None else "").encode())
        return int(response.get("status", 200)), {"content-type": kind}, data, False


class Recorder:
    """A transport that passes each request on to `transport` and keeps the exchange (for engine/connectors/record.py)."""

    def __init__(self, transport, token_urls: tuple[str, ...] = ()):
        self.transport = transport
        self.token_urls = token_urls
        self.calls: list[dict] = []

    def __call__(self, url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        status, answer, data, truncated = self.transport(url, config, max_bytes, headers, method=method, body=body,
                                                         shown=shown)
        if method == "POST" and any(_same_url(url, t) for t in self.token_urls):
            return status, answer, data, truncated  # a token: never kept
        content_type = next((v for k, v in (headers or {}).items() if k.lower() == "content-type"), "")
        kind = answer.get("content-type", "")
        try:
            payload: Any = json.loads(data) if "json" in kind else data.decode("utf-8")
        except (ValueError, UnicodeDecodeError):
            payload = {"bytes": len(data)}
        self.calls.append({"request": {"method": method, "url": url, "body": body_of(body, content_type)},
                           "response": {"status": status, "content_type": kind.split(";")[0].strip(),
                                        "body": payload}})
        return status, answer, data, truncated


# ---------------------------------------------------------------- scrubbing a live recording

EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE = re.compile(r"\+?\d[\d ().-]{7,}\d")
IPV4 = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
UUID = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I)
# keys whose values are a person's: replaced whatever they hold
PERSON_KEYS = frozenset({
    "first_name", "last_name", "full_name", "display_name", "real_name", "given_name",
    "family_name", "firstname", "lastname", "givenname", "familyname", "firstName", "lastName", "fullName",
    "displayName", "realName", "givenName", "familyName", "username", "user_name", "login", "handle", "nickname",
    "global_name", "avatar", "avatar_url", "avatarUrl", "image_url", "picture", "photo", "phone", "phone_number",
    "phoneNumber", "mobile", "address", "address1", "address2", "street", "line1", "line2", "city", "zip",
    "postal_code", "postalCode", "postcode", "ip", "ip_address", "ipAddress", "birthday", "dob", "tax_id",
    "vat_number", "email", "email_address", "emailAddress", "billing_email", "receipt_email",
})
ID_KEY = re.compile(r"^(id|.*_id|.*Id|.*ID|gid|uuid|node_id|nodeId)$")
# an object under one of these keys, or holding one of SELF_KEYS, is a person's: its "name" is theirs too
PERSON_PARENTS = frozenset({"user", "users", "owner", "author", "creator", "created_by", "assignee", "assignees",
                            "member", "members", "sender", "actor", "profile", "viewer", "me", "requester",
                            "reporter", "committer", "contact", "contacts", "customer", "person", "persons",
                            "people", "participants", "collaborators", "watchers", "updated_by", "createdBy",
                            "updatedBy", "lastModifyingUser", "sharingUser", "permissions", "emailAddresses",
                            "to", "from", "cc", "bcc", "reply_to", "recipients", "billing", "shipping"})
SELF_KEYS = frozenset({"email", "login", "username", "emailAddress", "email_address", "first_name", "firstName"})


class Scrubber:
    """Replaces the personal parts of recorded calls: emails, phone numbers, IP addresses and every value under a
    person's key (PERSON_KEYS), and ids, each the same way wherever it appears (in addresses, bodies and answers),
    so a recording stays consistent. `known` maps values to put back as given (the account's own settings)."""

    def __init__(self, known: dict[str, str] | None = None):
        self.map: dict[str, str] = dict(known or {})
        self.counter = 0

    def _new(self, value: str, kind: str) -> str:
        if value in self.map:
            return self.map[value]
        self.counter += 1
        n = self.counter
        if kind == "email":
            out = f"person{n}@example.com"
        elif kind == "uuid":
            out = f"00000000-0000-4000-8000-{n:012d}"
        elif value.isdigit():
            out = str(10 ** (len(value) - 1) + n) if len(value) > 1 else str(n % 10)
        elif kind == "id":
            out = re.sub(r"[A-Za-z0-9]+$", lambda m: f"{'x' * max(0, len(m.group(0)) - len(str(n)))}{n}", value) \
                if re.search(r"[A-Za-z0-9]$", value) else f"id{n}"
        else:
            out = f"{kind}-{n}"
        self.map[value] = out
        return out

    @staticmethod
    def _personal(value: dict, key: str) -> bool:
        return key in PERSON_PARENTS or any(k in SELF_KEYS for k in value)

    def collect(self, value: Any, key: str = "") -> None:
        """Learn the replacements a value needs (ids first, so addresses can be rewritten with them)."""
        if isinstance(value, dict):
            personal = self._personal(value, key)
            for k, v in value.items():
                if personal and k in ("name", "title") and isinstance(v, str) and v:
                    self._new(v, "person")
                self.collect(v, str(k))
        elif isinstance(value, list):
            for v in value:
                self.collect(v, key)
        elif isinstance(value, (str, int)) and not isinstance(value, bool):
            text = str(value)
            if key in PERSON_KEYS and text:
                self._new(text, "email" if EMAIL.fullmatch(text) else "person")
            elif ID_KEY.match(key) and len(text) >= 4:
                self._new(text, "uuid" if UUID.fullmatch(text) else "id")
            for m in EMAIL.finditer(text) if isinstance(value, str) else ():
                self._new(m.group(0), "email")
            for m in UUID.finditer(text) if isinstance(value, str) else ():
                self._new(m.group(0), "uuid")

    def _text(self, text: str) -> str:
        for old in sorted(self.map, key=len, reverse=True):
            if len(old) >= 4 or old in PERSON_KEYS:
                text = text.replace(old, self.map[old])
        text = EMAIL.sub(lambda m: self._new(m.group(0), "email"), text)
        text = IPV4.sub("192.0.2.1", text)
        return PHONE.sub(lambda m: "+1 555 0100" if sum(c.isdigit() for c in m.group(0)) >= 9 and
                         not m.group(0).replace(".", "").replace("-", "").isdigit() else m.group(0), text)

    def apply(self, value: Any, key: str = "") -> Any:
        if isinstance(value, dict):
            personal = self._personal(value, key)
            return {k: (self._new(v, "person") if personal and k in ("name", "title") and isinstance(v, str) and v
                        else self.apply(v, str(k))) for k, v in value.items()}
        if isinstance(value, list):
            return [self.apply(v, key) for v in value]
        if isinstance(value, bool) or value is None or isinstance(value, float):
            return value
        if isinstance(value, int):
            text = str(value)
            return int(self.map[text]) if text in self.map and self.map[text].isdigit() else value
        if key in PERSON_KEYS and value:
            return self._new(value, "email" if EMAIL.fullmatch(value) else "person")
        return self._text(value)

    def scrub(self, calls: list[dict]) -> list[dict]:
        for c in calls:
            self.collect(c.get("args"))
            self.collect(c["response"].get("body"))
            self.collect(c["request"].get("body"))
        return [{**c, "args": self.apply(c.get("args")), "request": self.apply(c["request"]),
                 "response": self.apply(c["response"])} for c in calls]


SECRET_PLACEHOLDER = {"api_key": "test-key-0000-us21"}  # Mailchimp's data centre is taken from its key's end


def secret_placeholders(svc) -> dict[str, str]:
    """Stand-ins for an account's secret fields while a recording is made or played back."""
    return {f.name: SECRET_PLACEHOLDER.get(f.name, f"test-{f.name}-0000") for f in svc.fields if f.secret}


class Playing:
    """While it lasts: the account's secret fields hold placeholders (in the environment, where the app puts the
    real ones), the desktop app's sign-ins are stood in for, and no client-credentials token is cached."""

    def __init__(self, svc, account):
        from .accounts import env_name

        self.env = {env_name(account.name, k): v for k, v in secret_placeholders(svc).items()}
        self.saved: dict[str, str | None] = {}
        self.previous = None

    def __enter__(self) -> "Playing":
        import os

        from ..personal import tokens
        from .call import TOKENS

        for k, v in self.env.items():
            self.saved[k] = os.environ.get(k)
            os.environ[k] = v
        self.previous = tokens.app_accounts()
        tokens.install(_TestSignIns())
        TOKENS.cache.clear()
        return self

    def __exit__(self, *exc) -> bool:
        import os

        from ..personal import tokens
        from .call import TOKENS

        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        tokens.install(self.previous)
        TOKENS.cache.clear()
        return False


class _TestSignIns:
    """Stands in for the desktop app's sign-ins (ael.personal.tokens) while a recording plays back."""

    active = True

    def connector_token(self, account: str, fresh: bool = False) -> str:
        return TEST_TOKEN


__all__ = ["Playing", "Recorder", "Replay", "ReplayMismatch", "SOURCES", "Scrubber", "TEST_TOKEN", "body_of",
           "secret_placeholders"]
