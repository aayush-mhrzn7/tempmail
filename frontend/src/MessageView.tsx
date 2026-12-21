import { useEffect, useState } from 'react'
import type { Message } from './types.ts'

// Blocks scripts and all remote loads (tracking pixels, remote images). Links open in a new tab.
const EMAIL_HEAD = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><base target="_blank">`

interface Props {
  id: string
  onBack: () => void
}

export default function MessageView({ id, onBack }: Props) {
  const [message, setMessage] = useState<Message | null>(null)
  const [failed, setFailed] = useState(false)
  const base = `/api/message/${encodeURIComponent(id)}`

  useEffect(() => {
    let active = true
    fetch(base)
      .then((res) => (res.ok ? (res.json() as Promise<Message>) : Promise.reject(new Error(String(res.status)))))
      .then(
        (m) => active && setMessage(m),
        () => active && setFailed(true),
      )
    return () => {
      active = false
    }
  }, [base])

  return (
    <section className="card">
      <button className="secondary" onClick={onBack}>
        ← Back to inbox
      </button>
      {failed && (
        <p className="error" role="alert">
          This message could not be loaded. It may have expired.
        </p>
      )}
      {!message && !failed && <p className="muted">Loading…</p>}
      {message && (
        <>
          <h2>{message.subject || '(no subject)'}</h2>
          <p className="muted">
            From {message.from.name} &lt;{message.from.address}&gt;
            {message.date && ` · ${new Date(message.date).toLocaleString()}`}
          </p>
          {message.attachments.length > 0 && (
            <ul>
              {message.attachments.map((a, i) => (
                <li key={i}>
                  <a href={`${base}/attachment/${i}`}>
                    📎 {a.filename || 'attachment'} ({Math.ceil(a.size / 1024)} KB)
                  </a>
                </li>
              ))}
            </ul>
          )}
          {message.html ? (
            <iframe
              title="Email content"
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              srcDoc={EMAIL_HEAD + message.html}
            />
          ) : (
            <pre>{message.text}</pre>
          )}
        </>
      )}
    </section>
  )
}
