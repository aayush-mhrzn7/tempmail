import type { NextRequest } from 'next/server'
import { currentUser } from '@/lib/server/auth'
import { route } from '@/lib/server/http'

export const GET = route(async (req: NextRequest) => ({ user: await currentUser(req) }))
