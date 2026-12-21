import type { NextRequest } from 'next/server'
import { requireUser } from '@/lib/server/auth'
import { DOMAIN, NAME_RE } from '@/lib/server/config'
import * as db from '@/lib/server/db'
import { HttpError, jsonBody, route, str } from '@/lib/server/http'

export const GET = route(async (req: NextRequest) => db.addresses((await requireUser(req)).id))

export const POST = route(async (req: NextRequest) => {
  const user = await requireUser(req)
  const address = str(await jsonBody(req), 'address').trim().toLowerCase()
  const [name, domain] = address.split('@')
  if (domain !== DOMAIN || !NAME_RE.test(name)) throw new HttpError(400, 'Use only letters, numbers, dot, dash or underscore')
  if (!db.claim(address, user.id)) throw new HttpError(409, 'This address belongs to another account')
  return { ok: true }
})
