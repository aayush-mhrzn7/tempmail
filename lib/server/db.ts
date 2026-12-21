// SQLite storage with Node's built-in driver. Node runs JavaScript on one thread, so one connection is shared.
import { randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

const SCHEMA = `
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

-- Every Maildrop message ever copied here, so deleted or expired mail is not copied again.
CREATE TABLE IF NOT EXISTS imported (
  address TEXT NOT NULL,
  source_id TEXT NOT NULL,
  imported_at INTEGER NOT NULL,
  PRIMARY KEY (address, source_id)
);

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
-- Addresses saved to an account. Only the owner can read them here, and their mail never expires.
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
`

// Gmail's label colors. New labels take the next one.
const COLORS = ['#16a765', '#4986e7', '#f691b2', '#ffad47', '#a479e2', '#2da2bb', '#fb4c2f', '#b99aff', '#42d692', '#ff7537']
const SUMMARY = 'SELECT m.id, m.address, m.sender, m.subject, m.snippet, m.received_at FROM messages m'

export interface Summary {
  id: string
  address: string
  sender: string | null
  subject: string | null
  snippet: string | null
  received_at: number
  labels: string[]
}

type Row = Record<string, SQLInputValue>

// Kept on globalThis so `next dev` reloads don't open a new connection each time.
const g = globalThis as { tempmailDb?: DatabaseSync }

function conn(): DatabaseSync {
  if (!g.tempmailDb) {
    const db = new DatabaseSync(process.env.DB_PATH || 'mail.db', { timeout: 10_000 })
    db.exec('PRAGMA journal_mode=WAL')
    db.exec(SCHEMA)
    g.tempmailDb = db
  }
  return g.tempmailDb
}

/** Opens a fresh database file. For tests. */
export function reset(path: string): void {
  g.tempmailDb?.close()
  g.tempmailDb = undefined
  process.env.DB_PATH = path
}

function all<T>(sql: string, ...params: SQLInputValue[]): T[] {
  return conn().prepare(sql).all(...params) as T[]
}

function get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return conn().prepare(sql).get(...params) as T | undefined
}

function run(sql: string, ...params: SQLInputValue[]): number {
  return Number(conn().prepare(sql).run(...params).changes)
}

function transaction<T>(fn: () => T): T {
  const db = conn()
  db.exec('BEGIN')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

const id = () => randomUUID().replaceAll('-', '')

// Messages

export interface NewMessage {
  address: string
  sender: string
  subject: string
  raw: Uint8Array
  snippet: string
  receivedAt?: number
}

export function insert(m: NewMessage): string {
  const messageId = id()
  run(
    'INSERT INTO messages (id, address, sender, subject, received_at, raw, snippet) VALUES (?, ?, ?, ?, ?, ?, ?)',
    messageId,
    m.address.toLowerCase(),
    m.sender,
    m.subject,
    m.receivedAt ?? Date.now(),
    m.raw,
    m.snippet,
  )
  return messageId
}

/** Records a Maildrop message as copied. False if it was copied before. */
export function markImported(address: string, sourceId: string): boolean {
  return run('INSERT OR IGNORE INTO imported (address, source_id, imported_at) VALUES (?, ?, ?)', address.toLowerCase(), sourceId, Date.now()) === 1
}

/** Forgets that a message was copied, so a failed copy is retried. */
export function unmarkImported(address: string, sourceId: string): void {
  run('DELETE FROM imported WHERE address = ? AND source_id = ?', address.toLowerCase(), sourceId)
}

function withLabels(rows: Row[], userId: string | null): Summary[] {
  const result = rows.map((r) => ({ ...r, labels: [] as string[] }) as unknown as Summary)
  if (userId && result.length) {
    const byId = new Map(result.map((m) => [m.id, m]))
    const marks = result.map(() => '?').join(',')
    const pairs = all<{ message_id: string; label_id: string }>(
      `SELECT ml.message_id, ml.label_id FROM message_labels ml JOIN labels l ON l.id = ml.label_id
       WHERE l.user_id = ? AND ml.message_id IN (${marks})`,
      userId,
      ...byId.keys(),
    )
    for (const p of pairs) byId.get(p.message_id)?.labels.push(p.label_id)
  }
  return result
}

export function inbox(address: string, userId: string | null = null): Summary[] {
  const rows = all<Row>(`${SUMMARY} WHERE m.address = ? ORDER BY m.received_at DESC LIMIT 100`, address.toLowerCase())
  return withLabels(rows, userId)
}

/** Mail across the user's saved addresses, optionally only one label. */
export function allMessages(userId: string, labelId: string | null = null): Summary[] {
  const labelFilter = labelId ? 'AND m.id IN (SELECT message_id FROM message_labels WHERE label_id = ?)' : ''
  const params = labelId ? [userId, labelId] : [userId]
  const rows = all<Row>(
    `${SUMMARY} JOIN addresses a ON a.address = m.address
     WHERE a.user_id = ? ${labelFilter} ORDER BY m.received_at DESC LIMIT 500`,
    ...params,
  )
  return withLabels(rows, userId)
}

export function message(messageId: string): { address: string; raw: Uint8Array } | undefined {
  return get('SELECT address, raw FROM messages WHERE id = ?', messageId)
}

/** Addresses of the given messages, for permission checks without loading the raw mail. */
export function messageAddresses(messageIds: string[]): Map<string, string> {
  if (!messageIds.length) return new Map()
  const rows = all<{ id: string; address: string }>(
    `SELECT id, address FROM messages WHERE id IN (${messageIds.map(() => '?').join(',')})`,
    ...messageIds,
  )
  return new Map(rows.map((r) => [r.id, r.address]))
}

export function deleteMessage(messageId: string): void {
  transaction(() => {
    run('DELETE FROM messages WHERE id = ?', messageId)
    run('DELETE FROM message_labels WHERE message_id = ?', messageId)
  })
}

/** Expires guest mail. Mail for addresses saved to an account is kept. */
export function deleteOlderThan(cutoffMs: number): number {
  return transaction(() => {
    // The import log only has to outlive Maildrop's copy, which is gone within a day or two.
    run('DELETE FROM imported WHERE imported_at < ?', cutoffMs - 7 * 86_400_000)
    return run('DELETE FROM messages WHERE received_at < ? AND address NOT IN (SELECT address FROM addresses)', cutoffMs)
  })
}

// Users and sessions

/** Returns the new user id, or null if the email is taken. */
export function createUser(email: string, passwordHash: string): string | null {
  const userId = id()
  try {
    run('INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)', userId, email, passwordHash, Date.now())
  } catch (e) {
    if (e instanceof Error && /UNIQUE/.test(e.message)) return null
    throw e
  }
  return userId
}

export function userByEmail(email: string): { id: string; email: string; password_hash: string } | undefined {
  return get('SELECT id, email, password_hash FROM users WHERE email = ?', email)
}

export function createSession(userId: string, expiresAt: number, ip: string | null, userAgent: string | null): string {
  const sessionId = id()
  run(
    'INSERT INTO sessions (id, user_id, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)',
    sessionId,
    userId,
    Date.now(),
    expiresAt,
    ip,
    (userAgent ?? '').slice(0, 300),
  )
  return sessionId
}

export function sessionUser(sessionId: string): { id: string; email: string } | null {
  const row = get<{ id: string; email: string }>(
    `SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
    sessionId,
    Date.now(),
  )
  return row ? { id: row.id, email: row.email } : null
}

export function revokeSession(sessionId: string): void {
  run('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), sessionId)
}

// Saved addresses

export function owner(address: string): string | null {
  return get<{ user_id: string }>('SELECT user_id FROM addresses WHERE address = ?', address.toLowerCase())?.user_id ?? null
}

/** Saves the address to the account. False if another account already has it. */
export function claim(address: string, userId: string): boolean {
  run('INSERT OR IGNORE INTO addresses (address, user_id, created_at) VALUES (?, ?, ?)', address.toLowerCase(), userId, Date.now())
  return owner(address) === userId
}

export function addresses(userId: string): { address: string; created_at: number }[] {
  return all('SELECT address, created_at FROM addresses WHERE user_id = ? ORDER BY created_at DESC', userId)
}

/** Removes the address from the account and deletes its mail. */
export function deleteAddress(address: string, userId: string): boolean {
  return transaction(() => {
    if (!run('DELETE FROM addresses WHERE address = ? AND user_id = ?', address, userId)) return false
    run('DELETE FROM message_labels WHERE message_id IN (SELECT id FROM messages WHERE address = ?)', address)
    run('DELETE FROM messages WHERE address = ?', address)
    return true
  })
}

// Labels

export interface Label {
  id: string
  name: string
  color: string
}

export function labels(userId: string): Label[] {
  return all('SELECT id, name, color FROM labels WHERE user_id = ? ORDER BY name COLLATE NOCASE', userId)
}

/** Returns the new label, or null if the user already has one with this name. */
export function createLabel(userId: string, name: string): Label | null {
  const labelId = id()
  const count = get<{ n: number }>('SELECT COUNT(*) AS n FROM labels WHERE user_id = ?', userId)?.n ?? 0
  const color = COLORS[count % COLORS.length]
  try {
    run('INSERT INTO labels (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)', labelId, userId, name, color, Date.now())
  } catch (e) {
    if (e instanceof Error && /UNIQUE/.test(e.message)) return null
    throw e
  }
  return { id: labelId, name, color }
}

export function deleteLabel(userId: string, labelId: string): boolean {
  return transaction(() => {
    if (!run('DELETE FROM labels WHERE id = ? AND user_id = ?', labelId, userId)) return false
    run('DELETE FROM message_labels WHERE label_id = ?', labelId)
    return true
  })
}

export function labelOwner(labelId: string): string | null {
  return get<{ user_id: string }>('SELECT user_id FROM labels WHERE id = ?', labelId)?.user_id ?? null
}

export function setLabel(messageIds: string[], labelId: string, on: boolean): void {
  const stmt = conn().prepare(
    on
      ? 'INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)'
      : 'DELETE FROM message_labels WHERE message_id = ? AND label_id = ?',
  )
  transaction(() => {
    for (const m of messageIds) stmt.run(m, labelId)
  })
}
