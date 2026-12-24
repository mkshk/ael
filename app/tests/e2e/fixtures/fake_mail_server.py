"""Fake IMAP and SMTP servers on loopback for tests/e2e/accounts.spec.ts: the engine's own test fakes
(engine/tests/fake_mail.py), with the user me@example.org and the password app-pass.

Prints {"imap": <port>, "smtp": <port>} on one line, then, for each line "sent" on stdin, the messages
the SMTP server took, as one JSON line. Ends when stdin closes."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "engine" / "tests"))
from fake_mail import FakeIMAP, FakeSMTP  # noqa: E402

imap, smtp = FakeIMAP(), FakeSMTP()
print(json.dumps({"imap": imap.port, "smtp": smtp.port}), flush=True)
for line in sys.stdin:
    if line.strip() == "sent":
        print(json.dumps([{"from": m["from"], "to": m["to"], "data": m["data"].decode("utf-8", "replace")} for m in smtp.sent]), flush=True)
imap.close()
smtp.close()
