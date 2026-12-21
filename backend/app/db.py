"""SQLite storage. Each call opens its own connection because the SMTP server runs in a separate thread."""

import os
import sqlite3
import time
import uuid
from contextlib import closing

SCHEMA = """
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  sender TEXT,
  subject TEXT,
  received_at INTEGER NOT NULL,
  raw BLOB NOT NULL,
  snippet TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_address ON messages(address, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_received ON messages(received_at);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- One row per sign-in. The JWT carries the id, so a session can be revoked before the token expires.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  ip TEXT,
  user_agent TEXT
);
-- Addresses saved to an account. Only the owner can read them, and their mail never expires.
CREATE TABLE IF NOT EXISTS addresses (
  address TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_addresses_user ON addresses(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, name)
);
CREATE TABLE IF NOT EXISTS message_labels (
  message_id TEXT NOT NULL,
  label_id TEXT NOT NULL,
  PRIMARY KEY (message_id, label_id)
);
CREATE INDEX IF NOT EXISTS idx_message_labels_label ON message_labels(label_id);
"""

# Gmail's label colors. New labels take the next one.
COLORS = ["#16a765", "#4986e7", "#f691b2", "#ffad47", "#a479e2", "#2da2bb", "#fb4c2f", "#b99aff", "#42d692", "#ff7537"]
SUMMARY = "SELECT m.id, m.address, m.sender, m.subject, m.snippet, m.received_at FROM messages m"


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(os.environ.get("DB_PATH", "mail.db"), timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def _now() -> int:
    return int(time.time() * 1000)


def init() -> None:
    with closing(_connect()) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(SCHEMA)
        try:  # Databases from before previews existed.
            conn.execute("ALTER TABLE messages ADD COLUMN snippet TEXT")
        except sqlite3.OperationalError:
            pass  # Column already there.


# Messages


def insert(address: str, sender: str, subject: str, raw: bytes, snippet: str = "") -> str:
    message_id = uuid.uuid4().hex
    with closing(_connect()) as conn, conn:
        conn.execute(
            "INSERT INTO messages (id, address, sender, subject, received_at, raw, snippet) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (message_id, address.lower(), sender, subject, _now(), raw, snippet),
        )
    return message_id


def _with_labels(conn: sqlite3.Connection, rows: list[sqlite3.Row], user_id: str | None) -> list[dict]:
    result = [{**dict(r), "labels": []} for r in rows]
    if user_id and result:
        by_id = {m["id"]: m for m in result}
        marks = ",".join("?" * len(by_id))
        for message_id, label_id in conn.execute(
            f"""SELECT ml.message_id, ml.label_id FROM message_labels ml JOIN labels l ON l.id = ml.label_id
                WHERE l.user_id = ? AND ml.message_id IN ({marks})""",
            (user_id, *by_id),
        ):
            by_id[message_id]["labels"].append(label_id)
    return result


def inbox(address: str, user_id: str | None = None) -> list[dict]:
    with closing(_connect()) as conn:
        rows = conn.execute(
            f"{SUMMARY} WHERE m.address = ? ORDER BY m.received_at DESC LIMIT 100", (address.lower(),)
        ).fetchall()
        return _with_labels(conn, rows, user_id)


def all_messages(user_id: str, label_id: str | None = None) -> list[dict]:
    """Mail across the user's saved addresses, optionally only one label."""
    label_filter = "AND m.id IN (SELECT message_id FROM message_labels WHERE label_id = ?)" if label_id else ""
    with closing(_connect()) as conn:
        rows = conn.execute(
            f"""{SUMMARY} JOIN addresses a ON a.address = m.address
                WHERE a.user_id = ? {label_filter} ORDER BY m.received_at DESC LIMIT 500""",
            (user_id, label_id) if label_id else (user_id,),
        ).fetchall()
        return _with_labels(conn, rows, user_id)


def message(message_id: str) -> sqlite3.Row | None:
    with closing(_connect()) as conn:
        return conn.execute("SELECT address, raw FROM messages WHERE id = ?", (message_id,)).fetchone()


def delete_message(message_id: str) -> None:
    with closing(_connect()) as conn, conn:
        conn.execute("DELETE FROM messages WHERE id = ?", (message_id,))
        conn.execute("DELETE FROM message_labels WHERE message_id = ?", (message_id,))


def delete_older_than(cutoff_ms: int) -> int:
    """Expire guest mail. Mail for addresses saved to an account is kept."""
    with closing(_connect()) as conn, conn:
        return conn.execute(
            "DELETE FROM messages WHERE received_at < ? AND address NOT IN (SELECT address FROM addresses)",
            (cutoff_ms,),
        ).rowcount


# Users and sessions


def create_user(email: str, password_hash: str) -> str | None:
    """Returns the new user id, or None if the email is taken."""
    user_id = uuid.uuid4().hex
    try:
        with closing(_connect()) as conn, conn:
            conn.execute(
                "INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
                (user_id, email, password_hash, _now()),
            )
    except sqlite3.IntegrityError:
        return None
    return user_id


def user_by_email(email: str) -> dict | None:
    with closing(_connect()) as conn:
        row = conn.execute("SELECT id, email, password_hash FROM users WHERE email = ?", (email,)).fetchone()
    return dict(row) if row else None


def create_session(user_id: str, expires_at: int, ip: str | None, user_agent: str | None) -> str:
    session_id = uuid.uuid4().hex
    with closing(_connect()) as conn, conn:
        conn.execute(
            "INSERT INTO sessions (id, user_id, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
            (session_id, user_id, _now(), expires_at, ip, (user_agent or "")[:300]),
        )
    return session_id


def session_user(session_id: str) -> dict | None:
    with closing(_connect()) as conn:
        row = conn.execute(
            """SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id
               WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > ?""",
            (session_id, _now()),
        ).fetchone()
    return dict(row) if row else None


def revoke_session(session_id: str) -> None:
    with closing(_connect()) as conn, conn:
        conn.execute("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", (_now(), session_id))


# Saved addresses


def owner(address: str) -> str | None:
    with closing(_connect()) as conn:
        row = conn.execute("SELECT user_id FROM addresses WHERE address = ?", (address.lower(),)).fetchone()
    return row["user_id"] if row else None


def claim(address: str, user_id: str) -> bool:
    """Saves the address to the account. False if another account already has it."""
    with closing(_connect()) as conn, conn:
        conn.execute(
            "INSERT OR IGNORE INTO addresses (address, user_id, created_at) VALUES (?, ?, ?)",
            (address.lower(), user_id, _now()),
        )
    return owner(address) == user_id


def addresses(user_id: str) -> list[dict]:
    with closing(_connect()) as conn:
        rows = conn.execute(
            "SELECT address, created_at FROM addresses WHERE user_id = ? ORDER BY created_at DESC", (user_id,)
        ).fetchall()
    return [dict(r) for r in rows]


def delete_address(address: str, user_id: str) -> bool:
    """Removes the address from the account and deletes its mail."""
    with closing(_connect()) as conn, conn:
        if not conn.execute("DELETE FROM addresses WHERE address = ? AND user_id = ?", (address, user_id)).rowcount:
            return False
        conn.execute(
            "DELETE FROM message_labels WHERE message_id IN (SELECT id FROM messages WHERE address = ?)", (address,)
        )
        conn.execute("DELETE FROM messages WHERE address = ?", (address,))
    return True


# Labels


def labels(user_id: str) -> list[dict]:
    with closing(_connect()) as conn:
        rows = conn.execute(
            "SELECT id, name, color FROM labels WHERE user_id = ? ORDER BY name COLLATE NOCASE", (user_id,)
        ).fetchall()
    return [dict(r) for r in rows]


def create_label(user_id: str, name: str) -> dict | None:
    """Returns the new label, or None if the user already has one with this name."""
    label_id = uuid.uuid4().hex
    try:
        with closing(_connect()) as conn, conn:
            count = conn.execute("SELECT COUNT(*) FROM labels WHERE user_id = ?", (user_id,)).fetchone()[0]
            color = COLORS[count % len(COLORS)]
            conn.execute(
                "INSERT INTO labels (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)",
                (label_id, user_id, name, color, _now()),
            )
    except sqlite3.IntegrityError:
        return None
    return {"id": label_id, "name": name, "color": color}


def delete_label(user_id: str, label_id: str) -> bool:
    with closing(_connect()) as conn, conn:
        if not conn.execute("DELETE FROM labels WHERE id = ? AND user_id = ?", (label_id, user_id)).rowcount:
            return False
        conn.execute("DELETE FROM message_labels WHERE label_id = ?", (label_id,))
    return True


def label_owner(label_id: str) -> str | None:
    with closing(_connect()) as conn:
        row = conn.execute("SELECT user_id FROM labels WHERE id = ?", (label_id,)).fetchone()
    return row["user_id"] if row else None


def set_label(message_ids: list[str], label_id: str, on: bool) -> None:
    with closing(_connect()) as conn, conn:
        sql = (
            "INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)"
            if on
            else "DELETE FROM message_labels WHERE message_id = ? AND label_id = ?"
        )
        conn.executemany(sql, [(m, label_id) for m in message_ids])
