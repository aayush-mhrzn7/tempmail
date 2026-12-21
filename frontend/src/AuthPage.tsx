import { useState, type FormEvent } from 'react'
import { api, errorText } from './api.ts'
import Icon from './Icon.tsx'
import type { User } from './types.ts'

export type AuthMode = 'login' | 'signup'

interface Props {
  mode: AuthMode
  onModeChange: (mode: AuthMode) => void
  onDone: (user: User) => void
  onCancel: () => void
}

export default function AuthPage({ mode, onModeChange, onDone, onCancel }: Props) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const signup = mode === 'signup'

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      onDone(await api<User>(signup ? '/api/auth/signup' : '/api/auth/login', { method: 'POST', body: { email, password } }))
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <div className="logo">
          <Icon name="mail" />
          Temp Mail
        </div>
        <h1>{signup ? 'Create your account' : 'Sign in'}</h1>
        <p className="muted">
          {signup
            ? 'Keep your addresses and their mail. Your current guest address is saved to the account.'
            : 'to get back to your saved addresses'}
        </p>
        <label>
          Email
          <input type="email" autoComplete="email" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete={signup ? 'new-password' : 'current-password'}
            required
            minLength={signup ? 8 : undefined}
            maxLength={72}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {signup && <span className="hint">At least 8 characters</span>}
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="auth-actions">
          <button type="button" className="text-button" onClick={() => onModeChange(signup ? 'login' : 'signup')}>
            {signup ? 'Sign in instead' : 'Create account'}
          </button>
          <button className="primary" disabled={busy}>
            {busy ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}
          </button>
        </div>
        <button type="button" className="guest-link" onClick={onCancel}>
          Continue as guest
        </button>
      </form>
    </div>
  )
}
