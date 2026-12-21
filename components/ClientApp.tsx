'use client'

import dynamic from 'next/dynamic'
import { AppSkeleton } from './Skeleton'

// The app reads localStorage while it renders, so it only runs in the browser.
const App = dynamic(() => import('./App'), {
  ssr: false,
  loading: () => <AppSkeleton />,
})

export default function ClientApp() {
  return <App />
}
