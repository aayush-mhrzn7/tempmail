import type { NextRequest } from 'next/server'
import { requireUser } from '@/lib/server/auth'
import * as db from '@/lib/server/db'
import { HttpError, jsonBody, route, str } from '@/lib/server/http'

// Adds or removes one label on several messages. Only on mail of the user's own saved addresses.
export const POST = route(async (req: NextRequest) => {
  const user = await requireUser(req)
  const body = await jsonBody(req)
  const label = str(body, 'label')
  const ids = body.ids
  if (typeof body.on !== 'boolean') throw new HttpError(400, 'on must be true or false')
  if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) throw new HttpError(400, 'ids must be strings')
  if (db.labelOwner(label) !== user.id || ids.length < 1 || ids.length > 500) throw new HttpError(404, 'Not found')
  const found = db.messageAddresses(ids)
  for (const id of ids) {
    const address = found.get(id)
    if (!address || db.owner(address) !== user.id) throw new HttpError(404, 'Not found')
  }
  db.setLabel(ids, label, body.on)
  return { ok: true }
})
