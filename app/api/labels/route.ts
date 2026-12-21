import type { NextRequest } from 'next/server'
import { requireUser } from '@/lib/server/auth'
import * as db from '@/lib/server/db'
import { HttpError, jsonBody, route, str } from '@/lib/server/http'

export const GET = route(async (req: NextRequest) => db.labels((await requireUser(req)).id))

export const POST = route(async (req: NextRequest) => {
  const user = await requireUser(req)
  const name = str(await jsonBody(req), 'name').split(/\s+/).filter(Boolean).join(' ')
  if (name.length < 1 || name.length > 40) throw new HttpError(400, 'Label names are 1 to 40 characters')
  const label = db.createLabel(user.id, name)
  if (!label) throw new HttpError(409, 'You already have a label with this name')
  return label
})
