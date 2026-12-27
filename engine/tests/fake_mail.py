"""Fake mail, calendar and contacts servers on loopback for test_personal.py: IMAP4rev1 and SMTP (just the
commands imaplib and smtplib send), CalDAV and CardDAV, and the Google and Microsoft Graph REST paths AEL uses.
Plain connections: AEL allows them only to loopback (decision 0013, item 5)."""
from __future__ import annotations

import base64
import email
import email.policy
import json
import re
import socketserver
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit


class _Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True


def _start(server):
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
    return server


# ---------------------------------------------------------------- IMAP

def mime(sender, to, subject, text, date="Mon, 21 Dec 2026 09:00:00 +0000", msg_id=None, extra=""):
    msg_id = msg_id or f"<{abs(hash((sender, subject))) % 10**8}@example.org>"
    return (f"From: {sender}\r\nTo: {to}\r\nSubject: {subject}\r\nDate: {date}\r\nMessage-ID: {msg_id}\r\n{extra}"
            f"MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{text}\r\n").encode()


class FakeIMAP:
    """One mailbox: INBOX, Drafts (\\Drafts) and Sent (\\Sent), each with a UIDVALIDITY."""

    def __init__(self, user="me@example.org", password="app-pass"):
        self.user, self.password = user, password
        self.folders = {"INBOX": {"validity": 7, "next": 1, "messages": []},
                        "Drafts": {"validity": 8, "next": 1, "messages": []},
                        "Sent": {"validity": 9, "next": 1, "messages": []}}
        self.flags = {"INBOX": "", "Drafts": "\\Drafts", "Sent": "\\Sent"}
        self.extensions: set[str] = set()  # MOVE, UIDPLUS: offered when added
        self.commands: list[str] = []
        self.literals: list[bytes] = []
        self.arrived = threading.Condition()  # notified by add(): wakes IDLE sessions
        self.idle = True  # offer IDLE
        fake = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                fake.session(self.rfile, self.wfile)

        self.server = _start(_Server(("127.0.0.1", 0), Handler))
        self.port = self.server.server_address[1]

    def add_folder(self, name, flag=""):
        self.folders[name] = {"validity": 10 + len(self.folders), "next": 1, "messages": []}
        self.flags[name] = flag

    def add(self, folder, raw, seen=False, keywords=()):
        with self.arrived:
            box = self.folders[folder]
            box["messages"].append({"uid": box["next"], "raw": raw, "seen": seen, "keywords": list(keywords),
                                    "deleted": False})
            box["next"] += 1
            self.arrived.notify_all()
            return box["next"] - 1

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    # the protocol
    def session(self, rfile, wfile):
        def send(line):
            wfile.write(line if isinstance(line, bytes) else line.encode())
            wfile.flush()

        send("* OK fake IMAP ready\r\n")
        selected = None
        while True:
            line = rfile.readline()
            if not line:
                return
            literal = None
            match = re.search(rb"\{(\d+)\}\r\n$", line)
            if match:
                send("+ go ahead\r\n")
                literal = rfile.read(int(match.group(1)))
                rest = rfile.readline()
                line = line[:match.start()] + b"<literal>" + rest
                self.literals.append(literal)
            text = line.decode("utf-8", "replace").rstrip("\r\n")
            tag, _, rest = text.partition(" ")
            command, _, args = rest.partition(" ")
            command = command.upper()
            self.commands.append(f"{command} {args}".strip() if command != "LOGIN" else "LOGIN")
            if command == "CAPABILITY":
                extra = "".join(f" {e}" for e in sorted(self.extensions))
                send(f"* CAPABILITY IMAP4rev1 AUTH=PLAIN{' IDLE' if self.idle else ''}{extra}\r\n" f"{tag} OK done\r\n")
            elif command == "IDLE" and self.idle and selected:
                box = self.folders[selected]
                count = len(box["messages"])
                send("+ idling\r\n")
                done = threading.Event()

                def tell(count=count, box=box, done=done):
                    with self.arrived:
                        while not done.is_set():
                            if len(box["messages"]) != count:
                                count = len(box["messages"])
                                send(f"* {count} EXISTS\r\n")
                            self.arrived.wait(0.1)

                teller = threading.Thread(target=tell, daemon=True)
                teller.start()
                line = rfile.readline()
                done.set()
                teller.join()
                send(f"{tag} OK IDLE terminated\r\n" if line.strip().upper() == b"DONE" else f"{tag} BAD expected DONE\r\n")
            elif command == "STATUS":
                name = re.match(r'"((?:[^"\\]|\\.)*)"', args).group(1)
                if name.upper() == "INBOX":
                    name = "INBOX"
                send(f'* STATUS "{name}" (UIDNEXT {self.folders[name]["next"]})\r\n{tag} OK done\r\n')
            elif command == "LOGIN":
                parts = [p.strip('"') for p in re.findall(r'"(?:[^"\\]|\\.)*"|\S+', args)]
                if parts[:2] == [self.user, self.password]:
                    send(f"{tag} OK logged in\r\n")
                else:
                    send(f"{tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n")
            elif command == "LIST":
                for name, flag in self.flags.items():
                    send(f'* LIST (\\HasNoChildren{" " + flag if flag else ""}) "/" "{name}"\r\n')
                send(f"{tag} OK done\r\n")
            elif command in ("SELECT", "EXAMINE"):
                name = args.strip().strip('"')
                if name.upper() == "INBOX":
                    name = "INBOX"
                if name not in self.folders:
                    send(f"{tag} NO no such folder\r\n")
                    continue
                selected = name
                box = self.folders[name]
                mode = "READ-ONLY" if command == "EXAMINE" else "READ-WRITE"
                send(f"* {len(box['messages'])} EXISTS\r\n* OK [UIDVALIDITY {box['validity']}] ok\r\n"
                     f"{tag} OK [{mode}] done\r\n")
            elif command == "UID":
                sub, _, uargs = args.partition(" ")
                box = self.folders[selected]
                if sub.upper() == "SEARCH":
                    last = box["messages"][-1]["uid"] if box["messages"] else None
                    found = [m["uid"] for m in box["messages"]
                             if self.matches({**m, "last": m["uid"] == last}, uargs, literal)]
                    send(f"* SEARCH {' '.join(map(str, found))}\r\n{tag} OK done\r\n")
                elif sub.upper() == "STORE":
                    uid, op, flags = re.match(r"(\S+) ([+-]FLAGS) \((.*)\)", uargs).groups()
                    msg = next((m for m in box["messages"] if str(m["uid"]) == uid), None)
                    if msg is not None:
                        for flag in flags.split():
                            if flag == "\\Deleted":
                                msg["deleted"] = op.startswith("+")
                            elif op.startswith("+") and flag not in msg["keywords"]:
                                msg["keywords"].append(flag)
                            elif op.startswith("-") and flag in msg["keywords"]:
                                msg["keywords"].remove(flag)
                    send(f"{tag} OK done\r\n")
                elif sub.upper() in ("MOVE", "COPY") and (sub.upper() == "COPY" or "MOVE" in self.extensions):
                    uid, _, target = uargs.partition(" ")
                    target = target.strip().strip('"')
                    msg = next((m for m in box["messages"] if str(m["uid"]) == uid), None)
                    if msg is None or target not in self.folders:
                        send(f"{tag} NO [TRYCREATE] no such folder or message\r\n")
                        continue
                    new_uid = self.add(target, msg["raw"], msg["seen"], msg["keywords"])
                    code = f"COPYUID {self.folders[target]['validity']} {uid} {new_uid}"
                    if sub.upper() == "MOVE":
                        seq = box["messages"].index(msg) + 1
                        box["messages"].remove(msg)
                        send(f"* OK [{code}] moved\r\n* {seq} EXPUNGE\r\n{tag} OK done\r\n")
                    else:
                        send(f"{tag} OK [{code}] done\r\n" if "UIDPLUS" in self.extensions else f"{tag} OK done\r\n")
                elif sub.upper() == "EXPUNGE" and "UIDPLUS" in self.extensions:
                    for m in [m for m in box["messages"] if m["deleted"] and str(m["uid"]) == uargs.strip()]:
                        box["messages"].remove(m)
                    send(f"{tag} OK done\r\n")
                elif sub.upper() == "FETCH":
                    uid, _, what = uargs.partition(" ")
                    msg = next((m for m in box["messages"] if str(m["uid"]) == uid), None)
                    if msg is not None and what.strip() == "(FLAGS)":
                        seq = box["messages"].index(msg) + 1
                        flags = " ".join((["\\Seen"] if msg["seen"] else []) + (["\\Deleted"] if msg["deleted"] else [])
                                         + msg["keywords"])
                        send(f"* {seq} FETCH (UID {uid} FLAGS ({flags}))\r\n")
                    elif msg is not None:
                        seq = box["messages"].index(msg) + 1
                        if "RFC822.SIZE" in what:
                            flags = "\\Seen" if msg["seen"] else ""
                            send(f"* {seq} FETCH (UID {uid} FLAGS ({flags}) RFC822.SIZE {len(msg['raw'])})\r\n")
                        else:
                            part = msg["raw"] if "HEADER" not in what else msg["raw"].split(b"\r\n\r\n")[0] + b"\r\n\r\n"
                            key = "BODY[HEADER]" if "HEADER" in what else "BODY[]"
                            send(f"* {seq} FETCH (UID {uid} {key} {{{len(part)}}}\r\n".encode() + part + b")\r\n")
                    send(f"{tag} OK done\r\n")
                else:
                    send(f"{tag} BAD unknown\r\n")
            elif command == "APPEND":
                name = re.match(r'"((?:[^"\\]|\\.)*)"', args).group(1)
                if name not in self.folders:
                    send(f"{tag} NO [TRYCREATE] no such folder\r\n")
                    continue
                uid = self.add(name, literal or b"", seen="\\Seen" in args)
                send(f"{tag} OK [APPENDUID {self.folders[name]['validity']} {uid}] done\r\n")
            elif command == "LOGOUT":
                send(f"* BYE bye\r\n{tag} OK done\r\n")
                return
            else:
                send(f"{tag} OK done\r\n")

    @staticmethod
    def matches(msg, criteria: str, literal: bytes | None) -> bool:
        parsed = email.message_from_bytes(msg["raw"], policy=email.policy.default)
        tokens = re.findall(r'"(?:[^"\\]|\\.)*"|<literal>|\S+', criteria)
        i = 0
        while i < len(tokens):
            key = tokens[i].upper()
            if key == "CHARSET":
                i += 2
                continue
            if key in ("ALL",):
                i += 1
                continue
            if key == "UID":
                low, _, high = tokens[i + 1].partition(":")
                biggest = msg.get("max", 10 ** 9)
                low_n = int(low) if low != "*" else biggest
                high_n = int(high) if high and high != "*" else (low_n if not high else biggest)
                lo, hi = sorted((low_n, high_n))
                if not lo <= msg["uid"] <= hi and not (high == "*" and msg.get("last")):
                    return False
                i += 2
                continue
            if key == "UNSEEN":
                if msg["seen"]:
                    return False
                i += 1
                continue
            value = tokens[i + 1] if i + 1 < len(tokens) else "<literal>"
            value = literal.decode("utf-8") if value == "<literal>" else value.strip('"')
            if key == "SINCE":
                i += 2
                continue
            hay = {"FROM": str(parsed["from"]), "TO": str(parsed["to"]), "SUBJECT": str(parsed["subject"]),
                   "TEXT": msg["raw"].decode("utf-8", "replace")}.get(key, "")
            if value.lower() not in hay.lower():
                return False
            i += 2
        return True


# ---------------------------------------------------------------- SMTP

class FakeSMTP:
    def __init__(self, user="me@example.org", password="app-pass", refuse=()):
        self.user, self.password, self.refuse = user, password, set(refuse)
        self.sent: list[dict] = []
        self.greetings: list[str] = []  # what each client said in EHLO or HELO
        fake = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                fake.session(self.rfile, self.wfile)

        self.server = _start(_Server(("127.0.0.1", 0), Handler))
        self.port = self.server.server_address[1]

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def session(self, rfile, wfile):
        def send(text):
            wfile.write(text.encode())
            wfile.flush()

        send("220 fake SMTP\r\n")
        sender, rcpts, authed = None, [], False
        while True:
            line = rfile.readline().decode("utf-8", "replace").rstrip("\r\n")
            if not line:
                return
            verb = line.split(" ", 1)[0].upper()
            if verb in ("EHLO", "HELO"):
                self.greetings.append(line.split(" ", 1)[1] if " " in line else "")
                send("250-fake\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n")
            elif verb == "AUTH":
                _, mech, *rest = line.split(" ")
                creds = base64.b64decode(rest[0]).split(b"\0") if rest else []
                if mech.upper() == "PLAIN" and creds[1:] == [self.user.encode(), self.password.encode()]:
                    authed = True
                    send("235 2.7.0 ok\r\n")
                else:
                    send("535 5.7.8 bad credentials\r\n")
            elif verb == "MAIL":
                if not authed:
                    send("530 auth first\r\n")
                    continue
                sender, rcpts = re.search(r"<(.*?)>", line).group(1), []
                send("250 ok\r\n")
            elif verb == "RCPT":
                addr = re.search(r"<(.*?)>", line).group(1)
                if addr in self.refuse:
                    send("550 no such user\r\n")
                else:
                    rcpts.append(addr)
                    send("250 ok\r\n")
            elif verb == "DATA":
                send("354 go\r\n")
                data = b""
                while True:
                    chunk = rfile.readline()
                    if chunk in (b".\r\n", b""):
                        break
                    data += chunk
                self.sent.append({"from": sender, "to": rcpts, "data": data})
                send("250 queued\r\n")
            elif verb == "QUIT":
                send("221 bye\r\n")
                return
            else:
                send("250 ok\r\n")


# ---------------------------------------------------------------- CalDAV and CardDAV

def _multistatus(entries):
    body = ['<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" '
            'xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav">']
    for href, props in entries:
        body.append(f"<d:response><d:href>{href}</d:href><d:propstat><d:prop>{props}</d:prop>"
                    "<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>")
    body.append("</d:multistatus>")
    return "".join(body).encode()


def _cdata(text):
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


class FakeDAV:
    """A principal at /principals/me/, calendars under /cal/ (home, work), an address book at /card/book/."""

    def __init__(self, user="me", password="dav-pass"):
        self.user, self.password = user, password
        self.events = {"/cal/home/": {}, "/cal/work/": {}}
        self.cards = {"/card/book/": {}}
        self.requests: list[tuple[str, str]] = []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _reply(self, status, body=b"", ctype="application/xml; charset=utf-8", headers=None):
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(body)

            def _auth(self):
                want = "Basic " + base64.b64encode(f"{fake.user}:{fake.password}".encode()).decode()
                if self.headers.get("Authorization") != want:
                    # Read the request first: closing with its body unread resets the connection, and on
                    # Windows the reset can discard the 401 before the client reads it.
                    self._body()
                    self._reply(401, b"", headers={"WWW-Authenticate": 'Basic realm="fake"'})
                    return False
                return True

            def _body(self):
                return self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode("utf-8")

            def do_PROPFIND(self):
                fake.requests.append(("PROPFIND", self.path))
                if not self._auth():
                    return
                self._body()
                depth, path = self.headers.get("Depth", "0"), urlsplit(self.path).path
                cal = "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>"
                book = "<d:resourcetype><d:collection/><a:addressbook/></d:resourcetype>"
                if path == "/redirect/":
                    return self._reply(301, headers={"Location": "http://evil.example/cal/"})
                if path in fake.events:
                    return self._reply(207, _multistatus([(path, cal + f"<d:displayname>{path.split('/')[2].title()}</d:displayname>")]))
                if path in fake.cards:
                    return self._reply(207, _multistatus([(path, book + "<d:displayname>Book</d:displayname>")]))
                if path == "/":
                    return self._reply(207, _multistatus([("/", "<d:resourcetype><d:collection/></d:resourcetype>"
                                                           "<d:current-user-principal><d:href>/principals/me/</d:href></d:current-user-principal>")]))
                if path == "/principals/me/":
                    return self._reply(207, _multistatus([(path, "<c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set>"
                                                                 "<a:addressbook-home-set><d:href>/card/</d:href></a:addressbook-home-set>")]))
                if path in ("/cal/", "/card/"):
                    entries = [(path, "<d:resourcetype><d:collection/></d:resourcetype>")]
                    if depth == "1":
                        if path == "/cal/":
                            entries += [(p, cal + f"<d:displayname>{p.split('/')[2].title()}</d:displayname>") for p in fake.events]
                        else:
                            entries += [(p, book + "<d:displayname>Book</d:displayname>") for p in fake.cards]
                    return self._reply(207, _multistatus(entries))
                self._reply(404)

            def do_REPORT(self):
                fake.requests.append(("REPORT", self.path))
                if not self._auth():
                    return
                query = self._body()
                path = urlsplit(self.path).path
                if path in fake.events:
                    entries = [(path + name, f"<d:getetag>\"1\"</d:getetag><c:calendar-data>{_cdata(ics)}</c:calendar-data>")
                               for name, ics in fake.events[path].items()]
                    return self._reply(207, _multistatus(entries))
                if path in fake.cards:
                    word = re.search(r"<a:text-match[^>]*>(.*?)</a:text-match>", query).group(1).lower()
                    entries = [(path + name, f"<d:getetag>\"1\"</d:getetag><a:address-data>{_cdata(v)}</a:address-data>")
                               for name, v in fake.cards[path].items() if word in v.lower()]
                    return self._reply(207, _multistatus(entries))
                self._reply(404)

            def do_PUT(self):
                fake.requests.append(("PUT", self.path))
                if not self._auth():
                    return
                body = self._body()
                folder, _, name = unquote(urlsplit(self.path).path).rpartition("/")
                folder += "/"
                if folder not in fake.events:
                    return self._reply(404)
                if name in fake.events[folder] and self.headers.get("If-None-Match") == "*":
                    return self._reply(412)
                fake.events[folder][name] = body
                self._reply(201)

        self.server = _start(ThreadingHTTPServer(("127.0.0.1", 0), Handler))
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


# ---------------------------------------------------------------- Google and Microsoft Graph

def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


class FakeCloud:
    """Gmail, Google Calendar, People and Microsoft Graph, at their API paths, on one loopback server. Accepts
    only the bearer token in `self.token`."""

    def __init__(self):
        self.token = "tok-good-123456"
        self.requests: list[dict] = []
        self.inbox = [{"id": "m1", "threadId": "t1", "raw": mime("Ada <ada@example.org>", "me@example.org",
                                                                   "Lunch on Friday?", "Shall we meet at noon?",
                                                                   msg_id="<lunch@example.org>")}]
        self.labels = [{"id": "INBOX", "name": "INBOX", "type": "system"}, {"id": "Label_1", "name": "Clients", "type": "user"}]
        self.label_ids = {"m1": ["INBOX", "UNREAD"]}
        self.categories = {"AAMk1": ["Blue category"]}
        self.graph_folders = [{"id": "fold-7", "displayName": "Receipts"}]
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _reply(self, status, body=None, raw=None):
                data = raw if raw is not None else (json.dumps(body).encode() if body is not None else b"")
                self.send_response(status)
                self.send_header("Content-Type", "message/rfc822" if raw is not None else "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _handle(self, method):
                parts = urlsplit(self.path)
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                record = {"method": method, "path": parts.path, "query": parse_qs(parts.query),
                          "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body}
                fake.requests.append(record)
                if self.headers.get("Authorization") != f"Bearer {fake.token}":
                    return self._reply(401, {"error": {"code": 401, "message": "Invalid Credentials"}})
                return fake.route(self, method, parts.path, record)

            def do_GET(self):
                self._handle("GET")

            def do_POST(self):
                self._handle("POST")

            def do_PATCH(self):
                self._handle("PATCH")

        self.server = _start(ThreadingHTTPServer(("127.0.0.1", 0), Handler))
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def route(self, h, method, path, record):
        q = record["query"]
        if path == "/gmail/v1/users/me/labels" and method == "GET":
            return h._reply(200, {"labels": self.labels})
        if path == "/gmail/v1/users/me/labels" and method == "POST":
            made = {"id": f"Label_{len(self.labels) + 1}", "name": json.loads(record["body"])["name"], "type": "user"}
            self.labels.append(made)
            return h._reply(200, made)
        if path.startswith("/gmail/v1/users/me/messages/") and path.endswith("/modify") and method == "POST":
            ident = path.split("/")[-2]
            if ident not in self.label_ids:
                return h._reply(404, {"error": {"code": 404, "message": "Not Found"}})
            change = json.loads(record["body"])
            now = [i for i in self.label_ids[ident] if i not in change.get("removeLabelIds", [])]
            now += [i for i in change.get("addLabelIds", []) if i not in now]
            self.label_ids[ident] = now
            return h._reply(200, {"id": ident, "labelIds": now})
        if path.startswith("/v1.0/me/messages/") and path.count("/") == 4 and method in ("GET", "PATCH") \
                and not path.endswith("/$value"):
            ident = path.rsplit("/", 1)[1]
            if ident not in self.categories:
                return h._reply(404, {"error": {"code": "ErrorItemNotFound", "message": "Not found"}})
            if method == "PATCH":
                self.categories[ident] = json.loads(record["body"])["categories"]
            return h._reply(200, {"id": ident, "categories": self.categories[ident]})
        if path == "/v1.0/me/mailFolders" and method == "GET":
            wanted = re.search(r"displayName eq '(.*)'", (q.get("$filter") or [""])[0])
            name = wanted.group(1).replace("''", "'") if wanted else None
            return h._reply(200, {"value": [f for f in self.graph_folders if name is None or f["displayName"] == name]})
        if path.startswith("/v1.0/me/messages/") and path.endswith("/move") and method == "POST":
            ident = path.split("/")[-2]
            target = json.loads(record["body"])["destinationId"]
            return h._reply(201, {"id": f"{ident}-in-{target}"})
        if path == "/gmail/v1/users/me/messages" and method == "GET":
            return h._reply(200, {"messages": [{"id": m["id"], "threadId": m["threadId"]} for m in self.inbox]})
        if path.startswith("/gmail/v1/users/me/messages/") and method == "GET":
            msg = next((m for m in self.inbox if m["id"] == path.rsplit("/", 1)[1]), None)
            if msg is None:
                return h._reply(404, {"error": {"code": 404, "message": "Not Found"}})
            if q.get("format") == ["raw"]:
                return h._reply(200, {"id": msg["id"], "threadId": msg["threadId"], "raw": b64url(msg["raw"])})
            parsed = email.message_from_bytes(msg["raw"], policy=email.policy.default)
            return h._reply(200, {"id": msg["id"], "labelIds": ["INBOX", "UNREAD"], "snippet": "Shall we meet at noon?",
                                  "payload": {"headers": [{"name": k, "value": str(parsed[k])}
                                                          for k in ("From", "To", "Subject", "Date")]}})
        if path in ("/gmail/v1/users/me/drafts", "/gmail/v1/users/me/messages/send") and method == "POST":
            return h._reply(200, {"id": "d1" if "drafts" in path else "s1"})
        if path == "/calendar/v3/calendars/primary/events" and method == "GET":
            return h._reply(200, {"items": [
                {"id": "g1", "iCalUID": "g1@google.com", "summary": "Standup", "start": {"dateTime": "2026-12-28T09:00:00Z"},
                 "end": {"dateTime": "2026-12-28T09:15:00Z"}, "recurringEventId": "series"},
                {"id": "g2", "summary": "Holiday", "start": {"date": "2026-12-31"}, "end": {"date": "2027-01-01"}}]})
        if path == "/calendar/v3/calendars/primary/events" and method == "POST":
            return h._reply(200, {"id": "new", "iCalUID": "new@google.com", "htmlLink": "https://calendar.example/new"})
        if path == "/v1/people:searchContacts":
            return h._reply(200, {"results": [{"person": {"resourceName": "people/1", "names": [{"displayName": "Ada Lovelace"}],
                                                          "emailAddresses": [{"value": "ada@example.org"}],
                                                          "organizations": [{"name": "Analytical Engines"}]}}]})
        if path == "/v1.0/me/mailFolders/inbox/messages":
            return h._reply(200, {"value": [
                {"id": "AAMk1", "subject": "Invoice 7", "from": {"emailAddress": {"name": "Bob", "address": "bob@example.org"}},
                 "toRecipients": [{"emailAddress": {"address": "me@example.org"}}], "receivedDateTime": "2026-12-22T10:00:00Z",
                 "bodyPreview": "Please find the invoice", "isRead": False, "hasAttachments": True},
                {"id": "AAMk0", "subject": "Old", "from": {"emailAddress": {"address": "old@example.org"}},
                 "toRecipients": [], "receivedDateTime": "2026-11-01T10:00:00Z", "bodyPreview": "", "isRead": True}]})
        if path.startswith("/v1.0/me/messages/") and path.endswith("/$value"):
            return h._reply(200, raw=mime("Bob <bob@example.org>", "me@example.org", "Invoice 7", "Please find the invoice."))
        if path in ("/v1.0/me/messages", "/v1.0/me/sendMail") and method == "POST":
            if record["headers"].get("content-type") != "text/plain":
                return h._reply(400, {"error": {"code": "ErrorMimeContentInvalid", "message": "MIME must be base64 text/plain"}})
            return h._reply(201, {"id": "gd1"}) if path.endswith("messages") else h._reply(202)
        if path == "/v1.0/me/calendarView":
            utc = record["headers"].get("prefer") == 'outlook.timezone="UTC"'
            return h._reply(200, {"value": [
                {"id": "o1", "iCalUId": "o1@outlook", "subject": "Review", "isAllDay": False,
                 "start": {"dateTime": "2026-12-29T14:00:00.0000000" if utc else "2026-12-29T15:00:00.0000000", "timeZone": "UTC"},
                 "end": {"dateTime": "2026-12-29T15:00:00.0000000", "timeZone": "UTC"}, "location": {"displayName": "Room 2"}}]})
        if path == "/v1.0/me/events" and method == "POST":
            return h._reply(201, {"id": "o2", "iCalUId": "o2@outlook", "webLink": "https://outlook.example/o2"})
        if path == "/v1.0/me/contacts":
            return h._reply(200, {"value": [
                {"id": "c1", "displayName": "Ada Lovelace", "emailAddresses": [{"address": "ada@example.org"}],
                 "mobilePhone": "+44 1", "companyName": "Analytical Engines"},
                {"id": "c2", "displayName": "Bob", "emailAddresses": [{"address": "bob@example.org"}]}]})
        return h._reply(404, {"error": {"code": 404, "message": f"no route {path}"}})
