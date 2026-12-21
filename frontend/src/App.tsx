import { useEffect, useState } from 'react'
import { ApiError, api, errorText } from './api.ts'
import AuthPage, { type AuthMode } from './AuthPage.tsx'
import Icon, { type IconName } from './Icon.tsx'
import LabelMenu from './LabelMenu.tsx'
import MessageView from './MessageView.tsx'
import { AppSkeleton, ListSkeleton } from './Skeleton.tsx'
import type { Address, Config, Inbox, Label, Summary, User } from './types.ts'

const STORE = 'tempmail'
const READ_STORE = 'tempmail:read'
// shortcut: stars live in this browser like read state; move them to the server if they must sync across devices
const STAR_STORE = 'tempmail:starred'
// 32 characters, so every random byte maps evenly. Look-alikes (0, o, 1, l) are left out.
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'
const NAME_RE = /^[a-z0-9._-]{1,64}$/

type View = 'inbox' | 'all' | 'starred' | `label:${string}`

function randomName(length = 10): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('')
}

function savedInbox(): Inbox | null {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? 'null') as Inbox | null
  } catch {
    return null
  }
}

// Reuse the last guest address until it expires. The server still checks that this browser holds it.
function savedGuestInbox(config: Config): Inbox | null {
  const saved = savedInbox()
  return saved?.address.endsWith(`@${config.domain}`) && saved.createdAt + config.ttlMs > Date.now() ? saved : null
}

function loadSet(key: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) ?? '[]') as string[])
  } catch {
    return new Set()
  }
}

function saveSet(key: string, set: Set<string>) {
  localStorage.setItem(key, JSON.stringify([...set].slice(-2000)))
}

// Gmail style: time for today's mail, otherwise the date.
function shortDate(ms: number): string {
  const d = new Date(ms)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

function LabelChips({ ids, labels }: { ids: string[]; labels: Map<string, Label> }) {
  return ids.map((id) => {
    const l = labels.get(id)
    return (
      l && (
        <span key={id} className="chip" style={{ background: `${l.color}33`, color: '#202124' }}>
          {l.name}
        </span>
      )
    )
  })
}

export default function App() {
  const [config, setConfig] = useState<Config | null>(null)
  const [user, setUser] = useState<User | null>(null)
  const [addresses, setAddresses] = useState<Address[]>([])
  const [labels, setLabels] = useState<Label[]>([])
  const [inbox, setInbox] = useState<Inbox | null>(null)
  const [view, setView] = useState<View>('inbox')
  const [messages, setMessages] = useState<Summary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [authMode, setAuthMode] = useState<AuthMode | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [newLabel, setNewLabel] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [custom, setCustom] = useState('')
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const [read, setRead] = useState(() => loadSet(READ_STORE))
  const [starred, setStarred] = useState(() => loadSet(STAR_STORE))
  const [reloadKey, setReloadKey] = useState(0)
  const [now, setNow] = useState(() => Date.now())

  function notify(text: string) {
    setToast(text)
    setTimeout(() => setToast((current) => (current === text ? '' : current)), 2500)
  }

  function switchTo(next: Inbox) {
    setInbox(next)
    show('inbox')
    setError('')
  }

  function show(next: View) {
    setView(next)
    setMessages([])
    setLoaded(false)
    setOpenId(null)
    setSelected(new Set())
  }

  // The server hands out addresses: saved to the account when signed in, else held by this browser as a guest.
  // Either way nobody else can read them.
  async function createAddress(domain: string, name: string, signedIn: boolean) {
    const address = `${name}@${domain}`.toLowerCase()
    try {
      if (signedIn) {
        await api('/api/addresses', { method: 'POST', body: { address } })
        setAddresses(await api<Address[]>('/api/addresses'))
        switchTo({ address, createdAt: Date.now() })
      } else {
        const held = await api<{ address: string; created_at: number }>('/api/guest/addresses', { method: 'POST', body: { address } })
        switchTo({ address: held.address, createdAt: held.created_at })
      }
    } catch (e) {
      setError(errorText(e))
    }
  }

  // After sign-in: load labels, then open the last used saved address, or make one.
  async function enterAccount(domain: string, claim?: string) {
    if (claim) await api('/api/addresses', { method: 'POST', body: { address: claim } }).catch(() => {})
    const [list, labelList] = await Promise.all([api<Address[]>('/api/addresses'), api<Label[]>('/api/labels')])
    setAddresses(list)
    setLabels(labelList)
    const saved = savedInbox()
    const pick = list.find((a) => a.address === saved?.address) ?? list[0]
    if (pick) switchTo({ address: pick.address, createdAt: pick.created_at })
    else await createAddress(domain, randomName(), true)
  }

  async function becomeGuest(domain: string, notice = '') {
    setUser(null)
    setAddresses([])
    setLabels([])
    setMenuOpen(false)
    await createAddress(domain, randomName(), false)
    if (notice) setError(notice)
  }

  useEffect(() => {
    Promise.all([api<Config>('/api/config'), api<{ user: User | null }>('/api/auth/me')])
      .then(async ([c, me]) => {
        setConfig(c)
        setUser(me.user)
        const saved = savedGuestInbox(c)
        if (me.user) await enterAccount(c.domain)
        else if (saved) setInbox(saved)
        else await createAddress(c.domain, randomName(), false)
      })
      .catch((e) => setError(errorText(e)))
  }, [])

  useEffect(() => {
    if (inbox) localStorage.setItem(STORE, JSON.stringify(inbox))
  }, [inbox])

  // Poll the open list every 5 seconds while it is on screen.
  const address = inbox?.address
  const signedIn = user !== null
  useEffect(() => {
    if (!config || !address || openId) return
    const url =
      view === 'inbox' || (view === 'starred' && !signedIn)
        ? `/api/inbox/${encodeURIComponent(address)}`
        : view.startsWith('label:')
          ? `/api/messages?label=${encodeURIComponent(view.slice(6))}`
          : '/api/messages'
    let active = true
    const load = async () => {
      try {
        const list = await api<Summary[]>(url)
        if (!active) return
        setMessages(list)
        setLoaded(true)
      } catch (e) {
        if (!active || !(e instanceof ApiError)) return // Network hiccup: try again on the next tick.
        if (e.status !== 401 && e.status !== 403) return
        // 401/403: the session ended, or this browser no longer holds the guest address.
        becomeGuest(
          config.domain,
          signedIn ? 'Your session ended. Sign in again to see your saved addresses.' : 'That address is no longer yours, so you got a new one.',
        )
      }
    }
    load()
    const timer = setInterval(load, 5000)
    // Browsers slow down timers in background tabs, so check right away when the tab is shown again.
    const onVisible = () => {
      if (document.visibilityState === 'visible') load()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      active = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [config, address, openId, view, signedIn, reloadKey])

  // Guest addresses expire: update the countdown and replace the address when it runs out.
  useEffect(() => {
    if (!config || !inbox || signedIn) return
    const timer = setInterval(() => {
      setNow(Date.now())
      if (inbox.createdAt + config.ttlMs <= Date.now()) createAddress(config.domain, randomName(), false)
    }, 30_000)
    return () => clearInterval(timer)
  }, [config, inbox, signedIn])

  if (authMode && config) {
    return (
      <AuthPage
        mode={authMode}
        onModeChange={setAuthMode}
        onCancel={() => setAuthMode(null)}
        onDone={(u) => {
          setUser(u)
          setAuthMode(null)
          notify(authMode === 'signup' ? 'Account created. This address is now saved.' : `Signed in as ${u.email}`)
          enterAccount(config.domain, authMode === 'signup' ? inbox?.address : undefined).catch((e) => setError(errorText(e)))
        }}
      />
    )
  }

  if (!config || !inbox) {
    return error ? <p className="page-status error">{error}</p> : <AppSkeleton />
  }

  const left = Math.max(0, inbox.createdAt + config.ttlMs - now)
  const hours = Math.floor(left / 3_600_000)
  const minutes = Math.floor(left / 60_000) % 60
  const ttlHours = Math.round(config.ttlMs / 3_600_000)
  const labelById = new Map(labels.map((l) => [l.id, l]))
  const currentLabel = view.startsWith('label:') ? labelById.get(view.slice(6)) : undefined

  const q = query.trim().toLowerCase()
  const shown = messages.filter(
    (m) =>
      (view !== 'starred' || starred.has(m.id)) &&
      (!q || [m.sender, m.subject, m.snippet, m.address].some((s) => s?.toLowerCase().includes(q))),
  )
  const unread = view === 'inbox' ? messages.filter((m) => !read.has(m.id)).length : 0
  const selectedIds = shown.filter((m) => selected.has(m.id)).map((m) => m.id)
  const allSelected = shown.length > 0 && selectedIds.length === shown.length

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(inbox.address)
      notify('Address copied')
    } catch {
      setError('Copy failed. Select the address and copy it by hand.')
    }
  }

  const applyCustom = () => {
    const name = custom.trim().toLowerCase()
    if (!NAME_RE.test(name)) return setError('Use only letters, numbers, dot, dash or underscore.')
    setCustom('')
    createAddress(config.domain, name, signedIn)
  }

  const setReadState = (ids: string[], isRead: boolean) =>
    setRead((prev) => {
      const next = new Set(prev)
      for (const id of ids) {
        if (isRead) next.add(id)
        else next.delete(id)
      }
      saveSet(READ_STORE, next)
      return next
    })

  const toggleStar = (id: string) =>
    setStarred((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      saveSet(STAR_STORE, next)
      return next
    })

  const toggleSelect = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })

  const openMessage = (id: string) => {
    setOpenId(id)
    setReadState([id], true)
  }

  const deleteMessages = async (ids: string[]) => {
    try {
      await Promise.all(ids.map((id) => api(`/api/message/${encodeURIComponent(id)}`, { method: 'DELETE' })))
      setMessages((list) => list.filter((m) => !ids.includes(m.id)))
      setSelected(new Set())
      if (openId && ids.includes(openId)) setOpenId(null)
      notify(ids.length === 1 ? 'Message deleted' : `${ids.length} messages deleted`)
    } catch (e) {
      setError(errorText(e))
      setReloadKey((k) => k + 1) // Some may be gone already: reload the list.
    }
  }

  const labelState = (ids: string[]) => (labelId: string) => {
    const n = messages.filter((m) => ids.includes(m.id) && m.labels.includes(labelId)).length
    return n === 0 ? 'none' : n === ids.length ? 'all' : 'some'
  }

  const applyLabel = async (ids: string[], labelId: string, on: boolean) => {
    try {
      await api('/api/messages/labels', { method: 'POST', body: { ids, label: labelId, on } })
      setMessages((list) =>
        list.map((m) =>
          !ids.includes(m.id) ? m : { ...m, labels: on ? [...new Set([...m.labels, labelId])] : m.labels.filter((l) => l !== labelId) },
        ),
      )
      const name = labelById.get(labelId)?.name ?? 'label'
      notify(on ? `Added to "${name}"` : `Removed from "${name}"`)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const createLabel = async (name: string): Promise<Label | null> => {
    try {
      const label = await api<Label>('/api/labels', { method: 'POST', body: { name } })
      setLabels((list) => [...list, label].sort((a, b) => a.name.localeCompare(b.name)))
      return label
    } catch (e) {
      setError(errorText(e))
      return null
    }
  }

  const deleteLabel = async (label: Label) => {
    if (!confirm(`Delete the label "${label.name}"? Messages keep everything else.`)) return
    try {
      await api(`/api/labels/${encodeURIComponent(label.id)}`, { method: 'DELETE' })
      setLabels((list) => list.filter((l) => l.id !== label.id))
      setMessages((list) => list.map((m) => ({ ...m, labels: m.labels.filter((l) => l !== label.id) })))
      if (view === `label:${label.id}`) show('inbox')
      notify('Label deleted')
    } catch (e) {
      setError(errorText(e))
    }
  }

  const deleteAddress = async (target: string) => {
    if (!confirm(`Delete ${target} and all of its mail? This can't be undone.`)) return
    try {
      await api(`/api/addresses/${encodeURIComponent(target)}`, { method: 'DELETE' })
      const list = await api<Address[]>('/api/addresses')
      setAddresses(list)
      if (target === inbox.address) {
        if (list[0]) switchTo({ address: list[0].address, createdAt: list[0].created_at })
        else await createAddress(config.domain, randomName(), true)
      }
      notify('Address deleted')
    } catch (e) {
      setError(errorText(e))
    }
  }

  const logout = async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {})
    becomeGuest(config.domain)
    notify('Signed out. You are in guest mode.')
  }

  const navItem = (target: View, icon: IconName, text: string, count = 0) => (
    <button className={`nav-item ${view === target ? 'active' : ''}`} onClick={() => show(target)} title={text}>
      <Icon name={icon} />
      <span className="nav-label">{text}</span>
      {count > 0 && <span className="count">{count}</span>}
    </button>
  )

  const emptyText = q
      ? 'No messages match your search.'
      : view === 'starred'
        ? 'No starred messages. Stars let you give messages a special status to make them easier to find.'
        : currentLabel
          ? `There are no conversations with this label.`
          : view === 'all'
            ? 'No mail yet.'
            : 'Waiting for incoming email. Use this address to sign up somewhere.'

  return (
    <div className={`app ${collapsed ? 'collapsed' : ''}`}>
      <header className="topbar">
        <button className="icon-button" onClick={() => setCollapsed((c) => !c)} title="Main menu" aria-label="Main menu">
          <Icon name="menu" />
        </button>
        <div className="logo">
          <Icon name="mail" />
          Temp Mail
        </div>
        <label className="search">
          <Icon name="search" />
          <input type="search" placeholder="Search mail" aria-label="Search mail" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <div className="account">
          {user ? (
            <div className="popover-anchor">
              <button
                className="avatar"
                onClick={() => setMenuOpen((open) => !open)}
                title={user.email}
                aria-label={`Account: ${user.email}`}
                aria-expanded={menuOpen}
              >
                {user.email.charAt(0).toUpperCase()}
              </button>
              {menuOpen && (
                <>
                  <div className="backdrop" onClick={() => setMenuOpen(false)} />
                  <div className="menu">
                    <span className="avatar large">{user.email.charAt(0).toUpperCase()}</span>
                    <strong>{user.email}</strong>
                    <span className="muted">
                      {addresses.length} saved {addresses.length === 1 ? 'address' : 'addresses'} · {labels.length}{' '}
                      {labels.length === 1 ? 'label' : 'labels'}
                    </span>
                    <button className="outline-button" onClick={logout}>
                      <Icon name="logout" />
                      Sign out
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : (
            <>
              <span className="guest-badge">Guest</span>
              <button className="primary" onClick={() => setAuthMode('login')}>
                Sign in
              </button>
            </>
          )}
        </div>
      </header>

      <nav className="sidebar">
        <button className="compose" onClick={() => createAddress(config.domain, randomName(), signedIn)} title="New address">
          <Icon name="edit" />
          <span className="nav-label">New address</span>
        </button>
        {navItem('inbox', 'inbox', 'Inbox', unread)}
        {navItem('starred', 'starOutline', 'Starred')}
        {user && navItem('all', 'mail', 'All mail')}

        {user ? (
          <>
            <div className="nav-heading">
              <span>Labels</span>
              <button className="icon-button small" onClick={() => setNewLabel('')} title="Create new label" aria-label="Create new label">
                <Icon name="add" />
              </button>
            </div>
            {newLabel !== null && (
              <form
                className="new-label"
                onSubmit={async (e) => {
                  e.preventDefault()
                  if (await createLabel(newLabel)) setNewLabel(null)
                }}
              >
                <input
                  autoFocus
                  aria-label="New label name"
                  placeholder="New label name"
                  maxLength={40}
                  value={newLabel}
                  onChange={(e) => setNewLabel(e.target.value)}
                  onKeyDown={(e) => e.key === 'Escape' && setNewLabel(null)}
                />
                <button className="text-button" disabled={!newLabel.trim()}>
                  Create
                </button>
              </form>
            )}
            <ul>
              {labels.map((l) => (
                <li key={l.id} className={`side-item ${view === `label:${l.id}` ? 'active' : ''}`}>
                  <button className="nav-item" onClick={() => show(`label:${l.id}`)} title={l.name}>
                    <Icon name="label" color={l.color} />
                    <span className="nav-label">{l.name}</span>
                  </button>
                  <button className="icon-button small" onClick={() => deleteLabel(l)} title="Delete label" aria-label={`Delete label ${l.name}`}>
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ul>

            <div className="nav-heading">
              <span>Addresses</span>
            </div>
            <ul>
              {addresses.map((a) => (
                <li key={a.address} className={`side-item ${a.address === inbox.address ? 'current' : ''}`}>
                  <button className="nav-item" onClick={() => switchTo({ address: a.address, createdAt: a.created_at })} title={a.address}>
                    <Icon name="at" />
                    <span className="nav-label">{a.address.split('@')[0]}</span>
                  </button>
                  <button className="icon-button small" onClick={() => deleteAddress(a.address)} title="Delete address" aria-label={`Delete ${a.address}`}>
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <div className="guest-card">
            <strong>You're in guest mode</strong>
            <p>
              Guest addresses work only in this browser and are deleted with their mail after {ttlHours} hours. An account
              keeps your addresses and their mail on every device, and lets you label it.
            </p>
            <button className="primary" onClick={() => setAuthMode('signup')}>
              Create free account
            </button>
          </div>
        )}
      </nav>

      <main className="panel">
        {openId ? (
          <MessageView
            key={openId}
            id={openId}
            onBack={() => setOpenId(null)}
            onDelete={() => deleteMessages([openId])}
            actions={
              <>
                <button className="icon-button" onClick={() => {
                    setReadState([openId], false)
                    setOpenId(null)
                  }} title="Mark as unread" aria-label="Mark as unread">
                  <Icon name="mail" />
                </button>
                {user && (
                  <LabelMenu labels={labels} state={labelState([openId])} onToggle={(id, on) => applyLabel([openId], id, on)} onCreate={createLabel} />
                )}
              </>
            }
            chips={<LabelChips ids={messages.find((m) => m.id === openId)?.labels ?? []} labels={labelById} />}
          />
        ) : (
          <>
            {view === 'inbox' && (
              <section className="address-card">
                <div>
                  <span className="eyebrow">{user ? 'Saved address' : 'Your temporary address'}</span>
                  <div className="address-line">
                    <output aria-label="Current address">{inbox.address}</output>
                    <button className="icon-button" onClick={copy} title="Copy address" aria-label="Copy address">
                      <Icon name="copy" />
                    </button>
                  </div>
                  <span className="muted">
                    {user ? 'Private to your account. Mail is kept until you delete it.' : `Expires in ${hours}h ${minutes}m`}
                  </span>
                </div>
                <form
                  className="custom"
                  onSubmit={(e) => {
                    e.preventDefault()
                    applyCustom()
                  }}
                >
                  <input aria-label="Custom name" placeholder="custom-name" maxLength={64} value={custom} onChange={(e) => setCustom(e.target.value)} />
                  <span className="muted">@{config.domain}</span>
                  <button className="outline-button">Use</button>
                </form>
              </section>
            )}
            <div className="toolbar">
              <input
                type="checkbox"
                className="checkbox"
                aria-label="Select all"
                title="Select"
                checked={allSelected}
                ref={(el) => {
                  if (el) el.indeterminate = selectedIds.length > 0 && !allSelected
                }}
                onChange={() => setSelected(allSelected ? new Set() : new Set(shown.map((m) => m.id)))}
              />
              {selectedIds.length > 0 ? (
                <>
                  <button className="icon-button" onClick={() => deleteMessages(selectedIds)} title="Delete" aria-label="Delete selected">
                    <Icon name="delete" />
                  </button>
                  <button className="icon-button" onClick={() => setReadState(selectedIds, true)} title="Mark as read" aria-label="Mark selected as read">
                    <Icon name="markRead" />
                  </button>
                  <button className="icon-button" onClick={() => setReadState(selectedIds, false)} title="Mark as unread" aria-label="Mark selected as unread">
                    <Icon name="mail" />
                  </button>
                  {user && (
                    <LabelMenu
                      labels={labels}
                      state={labelState(selectedIds)}
                      onToggle={(id, on) => applyLabel(selectedIds, id, on)}
                      onCreate={createLabel}
                    />
                  )}
                  <span className="muted">{selectedIds.length} selected</span>
                </>
              ) : (
                <>
                  <button className="icon-button" onClick={() => setReloadKey((k) => k + 1)} title="Refresh" aria-label="Refresh">
                    <Icon name="refresh" />
                  </button>
                  {currentLabel && (
                    <span className="view-title">
                      <Icon name="label" color={currentLabel.color} />
                      {currentLabel.name}
                    </span>
                  )}
                </>
              )}
              <span className="muted range">{shown.length ? `1–${shown.length} of ${shown.length}` : ''}</span>
            </div>
            {error && (
              <p className="error banner" role="alert">
                {error}
              </p>
            )}
            {!loaded ? (
              <ListSkeleton />
            ) : shown.length === 0 ? (
              <div className="empty">
                <Icon name={view === 'starred' ? 'starOutline' : currentLabel ? 'labelOutline' : 'inbox'} />
                <p>{emptyText}</p>
              </div>
            ) : (
              <ul className="message-list">
                {shown.map((m) => {
                  const isRead = read.has(m.id)
                  const isStarred = starred.has(m.id)
                  return (
                    <li key={m.id} className={`${isRead ? 'read' : 'unread'} ${selected.has(m.id) ? 'selected' : ''}`}>
                      <input type="checkbox" className="checkbox" aria-label="Select message" checked={selected.has(m.id)} onChange={() => toggleSelect(m.id)} />
                      <button
                        className={`star ${isStarred ? 'on' : ''}`}
                        onClick={() => toggleStar(m.id)}
                        title={isStarred ? 'Starred' : 'Not starred'}
                        aria-label={isStarred ? 'Remove star' : 'Add star'}
                        aria-pressed={isStarred}
                      >
                        <Icon name={isStarred ? 'star' : 'starOutline'} />
                      </button>
                      <button className="row" onClick={() => openMessage(m.id)}>
                        <span className="sender">
                          <span className="sender-name">{m.sender || '(unknown sender)'}</span>
                          {!isRead && <span className="new-badge">New</span>}
                        </span>
                        <span className="subject">
                          {m.address && view !== 'inbox' && <span className="chip">{m.address.split('@')[0]}</span>}
                          <LabelChips ids={m.labels.filter((id) => `label:${id}` !== view)} labels={labelById} />
                          <span className="subject-text">{m.subject || '(no subject)'}</span>
                          {m.snippet && <span className="snippet"> - {m.snippet}</span>}
                        </span>
                        <span className="date">{shortDate(m.received_at)}</span>
                      </button>
                      <span className="row-actions">
                        <button className="icon-button" onClick={() => deleteMessages([m.id])} title="Delete" aria-label="Delete message">
                          <Icon name="delete" />
                        </button>
                        <button
                          className="icon-button"
                          onClick={() => setReadState([m.id], !isRead)}
                          title={isRead ? 'Mark as unread' : 'Mark as read'}
                          aria-label={isRead ? 'Mark as unread' : 'Mark as read'}
                        >
                          <Icon name={isRead ? 'mail' : 'markRead'} />
                        </button>
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
          </>
        )}
      </main>

      <div className="toast" role="status" aria-live="polite" hidden={!toast}>
        {toast}
      </div>
    </div>
  )
}
