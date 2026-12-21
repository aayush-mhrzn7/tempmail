// Client for Maildrop's public GraphQL API (https://maildrop.cc). It keeps about the last 10 messages per inbox.
const API = 'https://api.maildrop.cc/graphql'

export interface MaildropSummary {
  id: string
  date: string
}

export interface MaildropSource {
  inbox(mailbox: string): Promise<MaildropSummary[]>
  /** The raw MIME source of one message, or null if it is gone. */
  raw(mailbox: string, id: string): Promise<string | null>
}

async function query<T>(gql: string, variables: Record<string, string>): Promise<T> {
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: gql, variables }),
    signal: AbortSignal.timeout(10_000),
    cache: 'no-store',
  })
  const body = (await res.json().catch(() => null)) as { data?: T; errors?: { message: string }[] } | null
  if (!res.ok || !body?.data) throw new Error(`Maildrop ${res.status}: ${body?.errors?.[0]?.message ?? 'no data'}`)
  return body.data
}

export const maildrop: MaildropSource = {
  async inbox(mailbox) {
    const data = await query<{ inbox: MaildropSummary[] | null }>(
      'query($m: String!) { inbox(mailbox: $m) { id date } }',
      { m: mailbox },
    )
    return data.inbox ?? []
  },
  async raw(mailbox, id) {
    const data = await query<{ message: { data: string } | null }>(
      'query($m: String!, $id: String!) { message(mailbox: $m, id: $id) { data } }',
      { m: mailbox, id },
    )
    return data.message?.data ?? null
  },
}
