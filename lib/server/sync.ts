// Copies new mail from Maildrop into the local database when an inbox is viewed.
// Local copies let accounts keep mail longer than Maildrop does, and carry labels.
import { TTL_MS } from './config.ts'
import * as db from './db.ts'
import { maildrop, type MaildropSource } from './maildrop.ts'
import * as mail from './mail.ts'

const MIN_INTERVAL_MS = 10_000 // The page polls every 5 seconds. Ask Maildrop at most every 10.
const CLEANUP_INTERVAL_MS = 10 * 60_000
const MAX_SIZE = 5 * 1024 * 1024

const g = globalThis as { tempmailSync?: { last: Map<string, number>; cleanedAt: number } }
const state = (g.tempmailSync ??= { last: new Map(), cleanedAt: 0 })

/** Stores one raw message. Exported for tests. */
export async function store(address: string, raw: Uint8Array, receivedAt?: number): Promise<string> {
  const parsed = await mail.parse(raw)
  const [sender, subject] = mail.senderAndSubject(parsed)
  return db.insert({ address, sender, subject, raw, snippet: mail.snippet(parsed), receivedAt })
}

/** Deletes expired guest mail, at most every 10 minutes. */
export function cleanupIfDue(now = Date.now()): void {
  if (now - state.cleanedAt < CLEANUP_INTERVAL_MS) return
  state.cleanedAt = now
  const deleted = db.deleteOlderThan(now - TTL_MS)
  if (deleted) console.info(`Deleted ${deleted} expired guest messages`)
}

/** Fetches new Maildrop mail for the address. Errors are logged, and the local copy is served anyway. */
export async function syncAddress(address: string, source: MaildropSource = maildrop, now = Date.now()): Promise<void> {
  address = address.toLowerCase()
  const last = state.last.get(address) ?? 0
  if (now - last < MIN_INTERVAL_MS) return
  state.last.set(address, now)
  if (state.last.size > 10_000) state.last.clear() // Bound memory on a busy server.
  cleanupIfDue(now)

  const mailbox = address.split('@')[0]
  const saved = db.owner(address) !== null
  try {
    for (const item of await source.inbox(mailbox)) {
      const receivedAt = Date.parse(item.date) || now
      // Guest mail older than the TTL was already deleted here, or would be right away.
      if (!saved && receivedAt < now - TTL_MS) continue
      if (!db.markImported(address, item.id)) continue
      try {
        const raw = await source.raw(mailbox, item.id)
        const bytes = raw === null ? null : new TextEncoder().encode(raw)
        if (bytes && bytes.length <= MAX_SIZE) {
          await store(address, bytes, receivedAt)
          console.info(`Mail for ${address} (${bytes.length} bytes)`)
        }
      } catch (e) {
        db.unmarkImported(address, item.id) // Try again next time.
        throw e
      }
    }
  } catch (e) {
    console.warn(`Maildrop sync failed for ${address}:`, e instanceof Error ? e.message : e)
  }
}

/** Forgets throttling. For tests. */
export function resetThrottle(): void {
  state.last.clear()
  state.cleanedAt = 0
}
