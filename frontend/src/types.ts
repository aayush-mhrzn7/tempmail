export interface Config {
  domain: string
  ttlMs: number
}

export interface Inbox {
  address: string
  createdAt: number
}

export interface Summary {
  id: string
  sender: string
  subject: string
  received_at: number
}

export interface Message {
  from: { name: string; address: string }
  subject: string
  date: string | null
  text: string | null
  html: string | null
  attachments: { filename: string | null; size: number }[]
}
