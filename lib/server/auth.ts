import { jwtVerify, SignJWT } from 'jose'
import type { NextRequest, NextResponse } from 'next/server'
import { jwtSecret, SESSION_DAYS } from './config.ts'
import * as db from './db.ts'
import { HttpError } from './http.ts'

export interface User {
  id: string
  email: string
}

export function clientIp(req: NextRequest): string | null {
  // Behind Cloudflare or Caddy the socket address is the proxy, so use the forwarded headers.
  return req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? null
}

async function sessionId(req: NextRequest): Promise<string | null> {
  const token = req.cookies.get('session')?.value
  if (!token) return null
  try {
    const { payload } = await jwtVerify(token, jwtSecret(), { algorithms: ['HS256'] })
    return typeof payload.sid === 'string' ? payload.sid : null
  } catch {
    return null
  }
}

/** The signed-in user, or null for guests. */
export async function currentUser(req: NextRequest): Promise<User | null> {
  const sid = await sessionId(req)
  return sid ? db.sessionUser(sid) : null
}

export async function requireUser(req: NextRequest): Promise<User> {
  const user = await currentUser(req)
  if (!user) throw new HttpError(401, 'Sign in first')
  return user
}

export async function startSession(user: User, req: NextRequest, res: NextResponse): Promise<NextResponse> {
  const expires = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86_400
  const sid = db.createSession(user.id, expires * 1000, clientIp(req), req.headers.get('user-agent'))
  const token = await new SignJWT({ sid })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setExpirationTime(expires)
    .sign(jwtSecret())
  const proto = req.headers.get('x-forwarded-proto') ?? req.nextUrl.protocol.replace(':', '')
  res.cookies.set('session', token, {
    maxAge: SESSION_DAYS * 86_400,
    httpOnly: true,
    sameSite: 'lax',
    secure: proto === 'https',
    path: '/',
  })
  return res
}

export async function endSession(req: NextRequest, res: NextResponse): Promise<NextResponse> {
  const sid = await sessionId(req)
  if (sid) db.revokeSession(sid)
  res.cookies.delete('session')
  return res
}
