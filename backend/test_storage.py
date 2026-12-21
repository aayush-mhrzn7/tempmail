"""Stdlib-only checks for parsing and storage. Run: python3 test_storage.py (or pytest)."""

import os
import tempfile
from email.message import EmailMessage

os.environ["DB_PATH"] = os.path.join(tempfile.mkdtemp(), "test.db")

from app import db, mail  # noqa: E402


def make_raw() -> bytes:
    msg = EmailMessage()
    msg["From"] = "Alice <alice@sender.com>"
    msg["To"] = "test@example.com"
    msg["Subject"] = "Hello"
    msg["Date"] = "Mon, 21 Dec 2026 10:00:00 +0000"
    msg.set_content("plain body")
    msg.add_alternative("<p>html body</p>", subtype="html")
    msg.add_attachment(b"\x00\x01data", maintype="application", subtype="octet-stream", filename="file.bin")
    return msg.as_bytes()


def test_parse_and_store():
    raw = make_raw()
    parsed = mail.parse(raw)
    assert mail.sender_and_subject(parsed) == ("alice@sender.com", "Hello")

    data = mail.to_json(parsed)
    assert data["from"] == {"name": "Alice", "address": "alice@sender.com"}
    assert data["text"].strip() == "plain body"
    assert data["html"].strip() == "<p>html body</p>"
    assert data["date"] == "2026-12-21T10:00:00+00:00"
    assert data["attachments"] == [{"filename": "file.bin", "size": 6}]
    assert mail.attachment(parsed, 0) == ("file.bin", b"\x00\x01data")
    assert mail.attachment(parsed, 1) is None
    assert mail.attachment(parsed, -1) is None

    db.init()
    message_id = db.insert("Test@Example.com", "alice@sender.com", "Hello", raw)
    [row] = db.inbox("test@example.com")
    assert row["id"] == message_id and row["subject"] == "Hello"
    assert db.raw(message_id) == raw
    assert db.delete_older_than(0) == 0
    assert db.delete_older_than(row["received_at"] + 1) == 1
    assert db.inbox("test@example.com") == []


def test_broken_mail_does_not_crash():
    parsed = mail.parse(b"Subject: x\nContent-Type: text/plain; charset=nope\n\nhi\n")
    data = mail.to_json(parsed)
    assert data["text"].strip() == "hi"
    assert data["date"] is None


if __name__ == "__main__":
    test_parse_and_store()
    test_broken_mail_does_not_crash()
    print("ok")
