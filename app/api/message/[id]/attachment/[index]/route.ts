import type { NextRequest } from 'next/server'
import { readableMessage } from '@/lib/server/access'
import { currentUser } from '@/lib/server/auth'
import { HttpError, route } from '@/lib/server/http'
import * as mail from '@/lib/server/mail'

export const GET = route(async (req: NextRequest, ctx: { params: Promise<{ id: string; index: string }> }) => {
  const { id, index } = await ctx.params
  const row = readableMessage(id, await currentUser(req))
  const found = /^\d+$/.test(index) ? mail.attachment(await mail.parse(row.raw), Number(index)) : null
  if (!found) throw new HttpError(404, 'Not found')
  const [filename, content] = found
  // Always a download with a neutral type, so an HTML attachment can't run on our origin.
  return new Response(content as Uint8Array<ArrayBuffer>, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename || 'attachment')}`,
      'X-Content-Type-Options': 'nosniff',
    },
  })
})
