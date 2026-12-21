import bcrypt from 'bcryptjs'
import { NextResponse, type NextRequest } from 'next/server'
import { setTimeout as sleep } from 'node:timers/promises'
import { clientIp, startSession } from '@/lib/server/auth'
import * as db from '@/lib/server/db'
import { HttpError, jsonBody, route, str } from '@/lib/server/http'

// Checked against when the email is unknown, so a wrong email takes as long as a wrong password.
let dummyHash: Promise<string> | undefined

export const POST = route(async (req: NextRequest) => {
  const body = await jsonBody(req)
  const email = str(body, 'email').trim().toLowerCase()
  const password = str(body, 'password')
  const user = db.userByEmail(email)
  const stored = user?.password_hash ?? (await (dummyHash ??= bcrypt.hash('dummy-password', 12)))
  const ok = new TextEncoder().encode(password).length <= 72 && (await bcrypt.compare(password, stored))
  if (!ok || !user) {
    console.warn(`Failed sign-in for ${email} from ${clientIp(req)}`)
    await sleep(1000) // shortcut: slows guessing but is no real rate limit; add one if signups are public
    throw new HttpError(401, 'Wrong email or password')
  }
  console.info(`Sign-in ${email} from ${clientIp(req)}`)
  return startSession(user, req, NextResponse.json({ id: user.id, email: user.email }))
})
