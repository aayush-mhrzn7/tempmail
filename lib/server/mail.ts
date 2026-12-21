// Parses raw emails with postal-mime.
import PostalMime, { type Address, type Email } from 'postal-mime'

export type { Email }

export function parse(raw: Uint8Array): Promise<Email> {
  return PostalMime.parse(raw)
}

function mailbox(a: Address | undefined): { name: string; address: string } {
  if (!a) return { name: '', address: '' }
  if (a.group) return mailbox(a.group[0])
  return { name: a.name || '', address: a.address || '' }
}

export function senderAndSubject(msg: Email): [string, string] {
  return [mailbox(msg.from).address, (msg.subject ?? '').slice(0, 500)]
}

export function attachment(msg: Email, index: number): [string | null, Uint8Array] | null {
  const part = Number.isInteger(index) ? msg.attachments[index] : undefined
  if (!part) return null
  const c = part.content
  return [part.filename, typeof c === 'string' ? new TextEncoder().encode(c) : new Uint8Array(c)]
}

function size(content: ArrayBuffer | Uint8Array | string): number {
  return typeof content === 'string' ? new TextEncoder().encode(content).length : content.byteLength
}

function isoDate(value: string | undefined): string | null {
  const t = value ? Date.parse(value) : NaN
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

export function toJson(msg: Email) {
  return {
    from: mailbox(msg.from),
    subject: msg.subject ?? '',
    date: isoDate(msg.date),
    text: msg.text ?? null,
    html: msg.html ?? null,
    attachments: msg.attachments.map((a) => ({ filename: a.filename, size: size(a.content) })),
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function unescapeHtml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all
    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all
  })
}

/** First 200 characters of the body as plain text, for the list preview. */
export function snippet(msg: Email): string {
  const text =
    msg.text ?? unescapeHtml((msg.html ?? '').replace(/<(style|script|head)\b[\s\S]*?<\/\1>|<[^>]+>/gi, ' '))
  return text.split(/\s+/).filter(Boolean).join(' ').slice(0, 200)
}
