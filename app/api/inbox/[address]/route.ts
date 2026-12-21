import type { NextRequest } from 'next/server'
import { canRead } from '@/lib/server/access'
import { currentUser } from '@/lib/server/auth'
import { DOMAIN, NAME_RE } from '@/lib/server/config'
import * as db from '@/lib/server/db'
import { HttpError, route } from '@/lib/server/http'
import { syncAddress } from '@/lib/server/sync'

export const GET = route(async (req: NextRequest, ctx: { params: Promise<{ address: string }> }) => {
  const address = (await ctx.params).address.toLowerCase()
  const [name, domain] = address.split('@')
  if (domain !== DOMAIN || !NAME_RE.test(name)) throw new HttpError(400, 'Not a valid address')
  const user = await currentUser(req)
  if (!canRead(address, user)) throw new HttpError(403, 'This address belongs to an account')
  await syncAddress(address)
  return db.inbox(address, user?.id ?? null)
})
