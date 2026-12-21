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

    assert mail.snippet(parsed) == "plain body"
    html_only = mail.parse(b"Content-Type: text/html\n\n<style>p{}</style><p>Hi&amp;  <b>there</b></p>\n")
    assert mail.snippet(html_only) == "Hi& there"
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
    assert db.message(message_id)["raw"] == raw

    # Saved addresses: only one owner, their mail survives cleanup, and it shows in All mail.
    alice = db.create_user("alice@x.com", "hash")
    bob = db.create_user("bob@x.com", "hash")
    assert db.create_user("alice@x.com", "hash") is None
    db.insert("guest@example.com", "s@x.com", "Guest mail", raw)
    assert db.claim("test@example.com", alice) and db.claim("test@example.com", alice)
    assert not db.claim("test@example.com", bob)
    assert db.owner("TEST@example.com") == alice and db.owner("guest@example.com") is None
    assert [m["address"] for m in db.all_messages(alice)] == ["test@example.com"]
    assert db.all_messages(bob) == []
    assert db.delete_older_than(0) == 0
    assert db.delete_older_than(row["received_at"] + 10_000) == 1  # only the guest mail
    assert len(db.inbox("test@example.com")) == 1

    sid = db.create_session(alice, 2**62, "1.2.3.4", "test")
    assert db.session_user(sid) == {"id": alice, "email": "alice@x.com"}
    db.revoke_session(sid)
    assert db.session_user(sid) is None
    assert db.session_user(db.create_session(alice, 0, None, None)) is None  # expired

    # Labels: per user, unique names, filter All mail, gone with the message.
    work = db.create_label(alice, "Work")
    assert db.create_label(alice, "Work") is None and db.create_label(bob, "Work")
    assert db.label_owner(work["id"]) == alice
    db.set_label([message_id], work["id"], True)
    db.set_label([message_id], work["id"], True)  # applying twice is fine
    assert db.inbox("test@example.com", alice)[0]["labels"] == [work["id"]]
    assert db.inbox("test@example.com")[0]["labels"] == []  # guests see no labels
    assert [m["id"] for m in db.all_messages(alice, work["id"])] == [message_id]
    db.set_label([message_id], work["id"], False)
    assert db.all_messages(alice, work["id"]) == []
    db.set_label([message_id], work["id"], True)
    assert db.delete_label(alice, work["id"]) and not db.delete_label(alice, work["id"])
    assert db.inbox("test@example.com", alice)[0]["labels"] == []

    assert not db.delete_address("test@example.com", bob)
    assert db.delete_address("test@example.com", alice)
    assert db.inbox("test@example.com") == [] and db.addresses(alice) == []


def test_broken_mail_does_not_crash():
    parsed = mail.parse(b"Subject: x\nContent-Type: text/plain; charset=nope\n\nhi\n")
    data = mail.to_json(parsed)
    assert data["text"].strip() == "hi"
    assert data["date"] is None


if __name__ == "__main__":
    test_parse_and_store()
    test_broken_mail_does_not_crash()
    print("ok")
