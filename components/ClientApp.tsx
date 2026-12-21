'use client'

import dynamic from 'next/dynamic'

// The app reads localStorage while it renders, so it only runs in the browser.
const App = dynamic(() => import('./App'), {
  ssr: false,
  loading: () => <p className="page-status muted">Loading…</p>,
})

export default function ClientApp() {
  return <App />
}
