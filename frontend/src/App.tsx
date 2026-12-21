import { useEffect, useState } from 'react'
import MessageView from './MessageView.tsx'
import type { Config, Inbox, Summary } from './types.ts'

const STORE = 'tempmail'
// 32 characters, so every random byte maps evenly. Look-alikes (0, o, 1, l) are left out.
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'
const NAME_RE = /^[a-z0-9._-]{1,64}$/

function randomName(length = 10): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('')
}

function newInbox(domain: string, name: string): Inbox {
  return { address: `${name}@${domain}`.toLowerCase(), createdAt: Date.now() }
}

function loadInbox(config: Config): Inbox | null {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) ?? 'null') as Inbox | null
    if (saved?.address.endsWith(`@${config.domain}`) && saved.createdAt + config.ttlMs > Date.now()) return saved
  } catch {
    // Corrupted storage: start with a fresh address.
  }
  return null
}

export default function App() {
  const [config, setConfig] = useState<Config | null>(null)
  const [inbox, setInbox] = useState<Inbox | null>(null)
  const [messages, setMessages] = useState<Summary[]>([])
  const [openId, setOpenId] = useState<string | null>(null)
  const [custom, setCustom] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  function switchTo(next: Inbox) {
    setInbox(next)
    setMessages([])
    setOpenId(null)
    setError('')
  }

  useEffect(() => {
    fetch('/api/config')
      .then((res) => (res.ok ? (res.json() as Promise<Config>) : Promise.reject(new Error(String(res.status)))))
      .then(
        (c) => {
          setConfig(c)
          setInbox(loadInbox(c) ?? newInbox(c.domain, randomName()))
        },
        () => setError('Could not reach the server.'),
      )
  }, [])

  useEffect(() => {
    if (inbox) localStorage.setItem(STORE, JSON.stringify(inbox))
  }, [inbox])

  // Poll the inbox every 5 seconds while it is on screen.
  const address = inbox?.address
  useEffect(() => {
    if (!address || openId) return
    let active = true
    const load = async () => {
      try {
        const res = await fetch(`/api/inbox/${encodeURIComponent(address)}`)
        if (res.ok && active) setMessages((await res.json()) as Summary[])
      } catch {
        // Network hiccup: try again on the next tick.
      }
    }
    load()
    const timer = setInterval(load, 5000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [address, openId])

  // Update the countdown, and replace the address once it expires.
  useEffect(() => {
    if (!config || !inbox) return
    const timer = setInterval(() => {
      setNow(Date.now())
      if (inbox.createdAt + config.ttlMs <= Date.now()) switchTo(newInbox(config.domain, randomName()))
    }, 30_000)
    return () => clearInterval(timer)
  }, [config, inbox])

  if (!config || !inbox) {
    return (
      <main>
        <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>
      </main>
    )
  }

  const left = Math.max(0, inbox.createdAt + config.ttlMs - now)
  const hours = Math.floor(left / 3_600_000)
  const minutes = Math.floor(left / 60_000) % 60

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(inbox.address)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setError('Copy failed. Select the address and copy it by hand.')
    }
  }

  const applyCustom = () => {
    const name = custom.trim().toLowerCase()
    if (!NAME_RE.test(name)) return setError('Use only letters, numbers, dot, dash or underscore.')
    switchTo(newInbox(config.domain, name))
  }

  return (
    <main>
      <h1>Temp Mail</h1>

      <section className="card">
        <div className="row">
          <output className="address" aria-label="Your temporary address">
            {inbox.address}
          </output>
          <button onClick={copy}>{copied ? 'Copied!' : 'Copy'}</button>
          <button className="secondary" onClick={() => switchTo(newInbox(config.domain, randomName()))}>
            New address
          </button>
        </div>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault()
            applyCustom()
          }}
        >
          <label htmlFor="custom" className="muted">
            Custom name:
          </label>
          <input
            id="custom"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            placeholder="myname"
            maxLength={64}
          />
          <button className="secondary">Use</button>
          <span className="muted">
            Expires in {hours}h {minutes}m
          </span>
        </form>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>

      {openId ? (
        <MessageView id={openId} onBack={() => setOpenId(null)} />
      ) : (
        <section className="card">
          <div className="row spread">
            <strong>Inbox</strong>
            <span className="muted">Refreshes every 5 seconds</span>
          </div>
          {messages.length === 0 ? (
            <p className="muted">Waiting for incoming email…</p>
          ) : (
            <ul>
              {messages.map((m) => (
                <li key={m.id}>
                  <button className="item" onClick={() => setOpenId(m.id)}>
                    <span className="subject">{m.subject || '(no subject)'}</span>
                    <span className="muted">
                      {m.sender} · {new Date(m.received_at).toLocaleString()}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </main>
  )
}
