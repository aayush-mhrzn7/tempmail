import type { NextRequest } from 'next/server'
import { readableMessage } from '@/lib/server/access'
import { currentUser } from '@/lib/server/auth'
import * as db from '@/lib/server/db'
import { route } from '@/lib/server/http'
import * as mail from '@/lib/server/mail'

type Ctx = { params: Promise<{ id: string }> }

export const GET = route(async (req: NextRequest, ctx: Ctx) => {
  const row = readableMessage((await ctx.params).id, await currentUser(req))
  return mail.toJson(await mail.parse(row.raw))
})

// Deletes the copy here. Maildrop keeps its own copy until it expires there.
export const DELETE = route(async (req: NextRequest, ctx: Ctx) => {
  const { id } = await ctx.params
  readableMessage(id, await currentUser(req))
  db.deleteMessage(id)
  return { ok: true }
})
