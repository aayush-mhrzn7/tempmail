import { NextResponse, type NextRequest } from 'next/server'
import { endSession } from '@/lib/server/auth'
import { route } from '@/lib/server/http'

export const POST = route((req: NextRequest) => endSession(req, NextResponse.json({ ok: true })))
