import type { NextRequest } from 'next/server'
import { requireUser } from '@/lib/server/auth'
import * as db from '@/lib/server/db'
import { HttpError, route } from '@/lib/server/http'

export const DELETE = route(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const user = await requireUser(req)
  if (!db.deleteLabel(user.id, (await ctx.params).id)) throw new HttpError(404, 'Not found')
  return { ok: true }
})
