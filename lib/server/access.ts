import type { User } from './auth.ts'
import * as db from './db.ts'
import { HttpError } from './http.ts'

/** Guest addresses are open to anyone who knows them. Saved addresses only to their owner. */
export function canRead(address: string, user: User | null): boolean {
  const owner = db.owner(address)
  return owner === null || (user !== null && owner === user.id)
}

export function readableMessage(messageId: string, user: User | null): { address: string; raw: Uint8Array } {
  const row = db.message(messageId)
  if (!row || !canRead(row.address, user)) throw new HttpError(404, 'Not found')
  return row
}
