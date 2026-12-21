// Mail comes from Maildrop (https://maildrop.cc), a free public temp mail service.
// Every name@maildrop.cc inbox already exists there and anyone who knows the name can read it.
export const DOMAIN = 'maildrop.cc'
// How long guest mail is kept here. Mail for addresses saved to an account is kept until deleted.
export const TTL_MS = Number(process.env.TTL_HOURS || 24) * 3_600_000
export const SESSION_DAYS = 30
export const NAME_RE = /^[a-z0-9._-]{1,64}$/
export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

// Read at request time, not import time, so `next build` works without secrets.
export function jwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET
  if (!secret) throw new Error('Set JWT_SECRET in .env')
  return new TextEncoder().encode(secret)
}
