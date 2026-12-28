"""A local test shop for checking AEL's browser by hand (the E2E tests use the same site,
app/tests/e2e/fixtures/shop.ts): / links to /account, which needs a sign-in at /login, and its form
saves a name and an address. Standard library only, so the Python bundled with the app runs it:

    python3 -I scripts/test-shop.py [port]

It listens on 127.0.0.1 only (port 8765 by default) and keeps nothing on disk. Sign in as ada with the
password correct-horse-battery. Ctrl+C stops it.
"""

from __future__ import annotations

import html
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

USER = "ada"
PASSWORD = "correct-horse-battery"
SESSION = "sid-7f3a9c"
saved: dict[str, str] = {}


def page(title: str, body: str) -> bytes:
    return (
        f'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{title}</title></head>'
        f"<body><main>{body}</main></body></html>"
    ).encode()


class Shop(BaseHTTPRequestHandler):
    def _signed_in(self) -> bool:
        return f"sid={SESSION}" in (self.headers.get("Cookie") or "")

    def _send(self, status: int, body: bytes, kind: str = "text/html; charset=utf-8", **headers: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(body)

    def _go(self, to: str, **headers: str) -> None:
        self._send(303, b"", Location=to, **headers)

    def do_GET(self) -> None:  # noqa: N802 (the handler's name)
        url = urlsplit(self.path)
        if url.path == "/robots.txt":
            return self._send(200, b"User-agent: *\nAllow: /\n", "text/plain")
        if url.path == "/":
            return self._send(200, page("Test shop", (
                '<h1>Test shop</h1><nav aria-label="Shop"><a href="/account">Your account</a> '
                '<a href="/login">Sign in</a></nav>'
            )))
        if url.path == "/login":
            return self._send(200, page("Sign in · Test shop", (
                '<h1>Sign in</h1><form method="post" action="/login" aria-label="Sign in">'
                '<label>Username <input name="username" autocomplete="username"></label> '
                '<label>Password <input name="password" type="password" autocomplete="current-password"></label> '
                '<button type="submit">Sign in</button></form>'
            )))
        if url.path == "/account":
            if not self._signed_in():
                return self._go("/login")
            note = '<p role="status">Saved your details.</p>' if "saved" in parse_qs(url.query) else ""
            name = html.escape(saved.get("name", ""))
            address = html.escape(saved.get("address", ""))
            return self._send(200, page("Your account · Test shop", (
                f'<h1>Your account</h1>{note}<form method="post" action="/account" aria-label="Your details">'
                f'<label>Full name <input name="name" value="{name}"></label> '
                f'<label>Address <input name="address" value="{address}"></label> '
                '<button type="submit">Save changes</button></form>'
            )))
        return self._send(404, page("Not found", "<p>Nothing here.</p>"))

    def do_POST(self) -> None:  # noqa: N802
        length = min(int(self.headers.get("Content-Length") or 0), 65536)
        form = {k: v[0] for k, v in parse_qs(self.rfile.read(length).decode("utf-8", "replace")).items()}
        path = urlsplit(self.path).path
        if path == "/login":
            if form.get("username") == USER and form.get("password") == PASSWORD:
                return self._go("/account", Set_Cookie=f"sid={SESSION}; Path=/; HttpOnly; SameSite=Lax")
            return self._go("/login?wrong=1")
        if path == "/account":
            if not self._signed_in():
                return self._go("/login")
            saved.update(name=form.get("name", ""), address=form.get("address", ""))
            print(f"saved: {saved['name']!r}, {saved['address']!r}", flush=True)
            return self._go("/account?saved=1")
        return self._send(404, page("Not found", "<p>Nothing here.</p>"))

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        print(f"{self.command} {urlsplit(self.path).path}{' (signed in)' if self._signed_in() else ''}", flush=True)


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    server = ThreadingHTTPServer(("127.0.0.1", port), Shop)
    print(f"Test shop on http://localhost:{port}/account (sign in as {USER}, password {PASSWORD}). Ctrl+C stops it.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
