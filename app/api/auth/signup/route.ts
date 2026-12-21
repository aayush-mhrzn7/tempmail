import bcrypt from 'bcryptjs'
import { NextResponse, type NextRequest } from 'next/server'
import { clientIp, startSession } from '@/lib/server/auth'
import { EMAIL_RE } from '@/lib/server/config'
import * as db from '@/lib/server/db'
import { HttpError, jsonBody, route, str } from '@/lib/server/http'

export const POST = route(async (req: NextRequest) => {
  const body = await jsonBody(req)
  const email = str(body, 'email').trim().toLowerCase()
  const password = str(body, 'password')
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address')
  const bytes = new TextEncoder().encode(password).length
  if (bytes < 8 || bytes > 72) throw new HttpError(400, 'Password must be 8 to 72 characters') // bcrypt only uses 72 bytes
  const userId = db.createUser(email, await bcrypt.hash(password, 12))
  if (!userId) throw new HttpError(409, 'An account with this email already exists')
  console.info(`New account ${email} from ${clientIp(req)}`)
  const user = { id: userId, email }
  return startSession(user, req, NextResponse.json(user))
})
