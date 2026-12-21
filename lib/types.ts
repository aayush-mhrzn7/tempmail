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
  // Only in the All mail list.
  address?: string
  sender: string | null
  subject: string | null
  snippet: string | null
  received_at: number
  labels: string[]
}

export interface Message {
  from: { name: string; address: string }
  subject: string
  date: string | null
  text: string | null
  html: string | null
  attachments: { filename: string | null; size: number }[]
}

export interface User {
  id: string
  email: string
}

export interface Address {
  address: string
  created_at: number
}

export interface Label {
  id: string
  name: string
  color: string
}
