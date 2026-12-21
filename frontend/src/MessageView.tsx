import { useEffect, useState, type ReactNode } from 'react'
import { api } from './api.ts'
import Icon from './Icon.tsx'
import { MessageSkeleton } from './Skeleton.tsx'
import type { Message } from './types.ts'

// Blocks scripts and all remote loads (tracking pixels, remote images). Links open in a new tab.
const EMAIL_HEAD = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><base target="_blank">`

interface Props {
  id: string
  onBack: () => void
  onDelete: () => void
  // Extra toolbar buttons and the label chips, owned by the parent.
  actions?: ReactNode
  chips?: ReactNode
}

export default function MessageView({ id, onBack, onDelete, actions, chips }: Props) {
  const [message, setMessage] = useState<Message | null>(null)
  const [failed, setFailed] = useState(false)
  const base = `/api/message/${encodeURIComponent(id)}`

  useEffect(() => {
    let active = true
    api<Message>(base).then(
      (m) => active && setMessage(m),
      () => active && setFailed(true),
    )
    return () => {
      active = false
    }
  }, [base])

  const initial = (message?.from.name || message?.from.address || '?').charAt(0).toUpperCase()

  return (
    <section className="message">
      <div className="message-toolbar">
        <button className="icon-button" onClick={onBack} title="Back" aria-label="Back to list">
          <Icon name="back" />
        </button>
        <button className="icon-button" onClick={onDelete} title="Delete" aria-label="Delete message">
          <Icon name="delete" />
        </button>
        {actions}
      </div>
      {failed && (
        <p className="error" role="alert">
          This message could not be loaded. It may have expired.
        </p>
      )}
      {!message && !failed && <MessageSkeleton />}
      {message && (
        <>
          <h2>
            {message.subject || '(no subject)'} {chips}
          </h2>
          <div className="from">
            <span className="avatar" aria-hidden="true">
              {initial}
            </span>
            <div className="from-text">
              <strong>{message.from.name || message.from.address}</strong>
              {message.from.name && <span className="muted"> &lt;{message.from.address}&gt;</span>}
            </div>
            {message.date && <span className="muted date">{new Date(message.date).toLocaleString()}</span>}
          </div>
          {message.html ? (
            <iframe
              title="Email content"
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              srcDoc={EMAIL_HEAD + message.html}
            />
          ) : (
            <pre>{message.text}</pre>
          )}
          {message.attachments.length > 0 && (
            <ul className="attachments">
              {message.attachments.map((a, i) => (
                <li key={i}>
                  <a href={`${base}/attachment/${i}`}>
                    <Icon name="attach" />
                    {a.filename || 'attachment'} <span className="muted">({Math.ceil(a.size / 1024)} KB)</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  )
}
