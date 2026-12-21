"""SQLite storage. Each call opens its own connection because the SMTP server runs in a separate thread."""

import os
import sqlite3
import time
import uuid
from collections.abc import Iterator
from contextlib import closing, contextmanager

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
-- Guest addresses, held by one browser (the hash of its `guest` cookie) until they expire.
CREATE TABLE IF NOT EXISTS guest_addresses (
  address TEXT PRIMARY KEY,
  guest_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guest_addresses_expires ON guest_addresses(expires_at);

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


@contextmanager
def _write() -> Iterator[sqlite3.Connection]:
    """A transaction that takes the write lock first, so check-then-insert can't race another thread."""
    conn = _connect()
    conn.isolation_level = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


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


def message_addresses(message_ids: list[str]) -> dict[str, str]:
    """Addresses of the given messages, for permission checks without loading the raw mail."""
    if not message_ids:
        return {}
    marks = ",".join("?" * len(message_ids))
    with closing(_connect()) as conn:
        rows = conn.execute(f"SELECT id, address FROM messages WHERE id IN ({marks})", message_ids).fetchall()
    return {r["id"]: r["address"] for r in rows}


_UNHELD = """SELECT id FROM messages WHERE address NOT IN (SELECT address FROM addresses)
             AND address NOT IN (SELECT address FROM guest_addresses)"""


def delete_expired(now_ms: int | None = None) -> int:
    """Frees expired guest addresses and deletes mail of addresses nobody holds. Saved addresses keep theirs."""
    with _write() as conn:
        conn.execute("DELETE FROM guest_addresses WHERE expires_at <= ?", (now_ms or _now(),))
        conn.execute(f"DELETE FROM message_labels WHERE message_id IN ({_UNHELD})")
        return conn.execute(f"DELETE FROM messages WHERE id IN ({_UNHELD})").rowcount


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


def guest_holder(address: str) -> str | None:
    """The guest hash holding this address, if it hasn't expired."""
    with closing(_connect()) as conn:
        row = conn.execute(
            "SELECT guest_hash FROM guest_addresses WHERE address = ? AND expires_at > ?", (address.lower(), _now())
        ).fetchone()
    return row["guest_hash"] if row else None


def accepts_mail(address: str) -> bool:
    """Mail is only stored for addresses someone holds. Mail for any other name is refused."""
    return owner(address) is not None or guest_holder(address) is not None


def _clear_if_free(conn: sqlite3.Connection, address: str, now: int) -> None:
    """Deletes leftovers of an address nobody holds, so a new holder never sees an earlier holder's mail."""
    held = conn.execute(
        "SELECT 1 FROM addresses WHERE address = ? UNION ALL SELECT 1 FROM guest_addresses WHERE address = ? AND expires_at > ?",
        (address, address, now),
    ).fetchone()
    if held:
        return
    conn.execute("DELETE FROM message_labels WHERE message_id IN (SELECT id FROM messages WHERE address = ?)", (address,))
    conn.execute("DELETE FROM messages WHERE address = ?", (address,))
    conn.execute("DELETE FROM guest_addresses WHERE address = ?", (address,))


def claim_guest(address: str, guest_hash: str, ttl_ms: int) -> dict | None:
    """Gives a free address to this guest, or returns the one it already holds. None if someone else holds it."""
    address, now = address.lower(), _now()
    with _write() as conn:
        if conn.execute("SELECT 1 FROM addresses WHERE address = ?", (address,)).fetchone():
            return None
        row = conn.execute(
            "SELECT guest_hash, created_at, expires_at FROM guest_addresses WHERE address = ? AND expires_at > ?",
            (address, now),
        ).fetchone()
        if row:
            if row["guest_hash"] != guest_hash:
                return None
            return {"address": address, "created_at": row["created_at"], "expires_at": row["expires_at"]}
        _clear_if_free(conn, address, now)
        conn.execute(
            "INSERT INTO guest_addresses (address, guest_hash, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (address, guest_hash, now, now + ttl_ms),
        )
        return {"address": address, "created_at": now, "expires_at": now + ttl_ms}


def claim(address: str, user_id: str, guest_hash: str | None = None) -> bool:
    """Saves the address to the account. Works if it's free, already this account's, or held by this browser
    as a guest (its mail moves along). False if another account or another guest holds it."""
    address, now = address.lower(), _now()
    with _write() as conn:
        row = conn.execute("SELECT user_id FROM addresses WHERE address = ?", (address,)).fetchone()
        if row:
            return row["user_id"] == user_id
        guest = conn.execute(
            "SELECT guest_hash FROM guest_addresses WHERE address = ? AND expires_at > ?", (address, now)
        ).fetchone()
        if guest and (guest_hash is None or guest["guest_hash"] != guest_hash):
            return False
        if not guest:
            _clear_if_free(conn, address, now)
        conn.execute("DELETE FROM guest_addresses WHERE address = ?", (address,))
        conn.execute("INSERT INTO addresses (address, user_id, created_at) VALUES (?, ?, ?)", (address, user_id, now))
        return True


def address_count(user_id: str) -> int:
    with closing(_connect()) as conn:
        return conn.execute("SELECT COUNT(*) FROM addresses WHERE user_id = ?", (user_id,)).fetchone()[0]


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
