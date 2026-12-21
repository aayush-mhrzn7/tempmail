import type { NextRequest } from 'next/server'
import { requireUser } from '@/lib/server/auth'
import * as db from '@/lib/server/db'
import { route } from '@/lib/server/http'
import { syncAddress } from '@/lib/server/sync'

// All mail, or one label with ?label=id, across the user's saved addresses.
export const GET = route(async (req: NextRequest) => {
  const user = await requireUser(req)
  await Promise.all(db.addresses(user.id).map((a) => syncAddress(a.address)))
  return db.allMessages(user.id, req.nextUrl.searchParams.get('label'))
})
