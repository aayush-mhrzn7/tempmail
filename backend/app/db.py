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
  raw BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_address ON messages(address, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_received ON messages(received_at);
"""


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(os.environ.get("DB_PATH", "mail.db"), timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def init() -> None:
    with closing(_connect()) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(SCHEMA)


def insert(address: str, sender: str, subject: str, raw: bytes) -> str:
    message_id = uuid.uuid4().hex
    with closing(_connect()) as conn, conn:
        conn.execute(
            "INSERT INTO messages (id, address, sender, subject, received_at, raw) VALUES (?, ?, ?, ?, ?, ?)",
            (message_id, address.lower(), sender, subject, int(time.time() * 1000), raw),
        )
    return message_id


def inbox(address: str) -> list[dict]:
    with closing(_connect()) as conn:
        rows = conn.execute(
            "SELECT id, sender, subject, received_at FROM messages WHERE address = ? ORDER BY received_at DESC LIMIT 50",
            (address.lower(),),
        ).fetchall()
    return [dict(r) for r in rows]


def raw(message_id: str) -> bytes | None:
    with closing(_connect()) as conn:
        row = conn.execute("SELECT raw FROM messages WHERE id = ?", (message_id,)).fetchone()
    return row["raw"] if row else None


def delete_older_than(cutoff_ms: int) -> int:
    with closing(_connect()) as conn, conn:
        return conn.execute("DELETE FROM messages WHERE received_at < ?", (cutoff_ms,)).rowcount
