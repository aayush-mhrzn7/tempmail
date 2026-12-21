import type { NextRequest } from 'next/server'
import { requireUser } from '@/lib/server/auth'
import * as db from '@/lib/server/db'
import { HttpError, route } from '@/lib/server/http'

export const DELETE = route(async (req: NextRequest, ctx: { params: Promise<{ address: string }> }) => {
  const user = await requireUser(req)
  const address = (await ctx.params).address.toLowerCase()
  if (!db.deleteAddress(address, user.id)) throw new HttpError(404, 'Not found')
  console.info(`User ${user.email} deleted address ${address}`)
  return { ok: true }
})
