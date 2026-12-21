import { DOMAIN, TTL_MS } from '@/lib/server/config'
import { route } from '@/lib/server/http'

export const GET = route(() => ({ domain: DOMAIN, ttlMs: TTL_MS }))
