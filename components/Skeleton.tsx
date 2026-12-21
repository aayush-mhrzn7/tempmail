// Gray placeholders shown while data loads, shaped like the content they stand in for.

function Bone({ width, height = 12, round = false }: { width: number | string; height?: number; round?: boolean }) {
  return <span className={`bone ${round ? 'round' : ''}`} style={{ width, height }} />
}

// Varied widths so the rows don't look like a grid.
const ROWS = [
  [120, '62%'],
  [150, '48%'],
  [96, '70%'],
  [138, '55%'],
  [110, '66%'],
  [160, '40%'],
  [128, '58%'],
  [104, '50%'],
] as const

export function ListSkeleton({ rows = ROWS.length }: { rows?: number }) {
  return (
    <ul className="message-list skeleton" aria-busy="true" aria-label="Loading messages">
      {ROWS.slice(0, rows).map(([sender, subject], i) => (
        <li key={i}>
          <Bone width={16} height={16} />
          <Bone width={18} height={18} round />
          <span className="row">
            <Bone width={sender} />
            <Bone width={subject} />
            <Bone width={44} />
          </span>
        </li>
      ))}
    </ul>
  )
}

export function MessageSkeleton() {
  return (
    <div className="message-skeleton" aria-busy="true" aria-label="Loading message">
      <Bone width="45%" height={22} />
      <div className="from">
        <Bone width={36} height={36} round />
        <div className="from-lines">
          <Bone width={180} />
          <Bone width={120} height={10} />
        </div>
      </div>
      <div className="body-lines">
        {['92%', '88%', '95%', '70%', '84%', '40%'].map((w, i) => (
          <Bone key={i} width={w} />
        ))}
      </div>
    </div>
  )
}

/** The whole page before the app has its config and address. */
export function AppSkeleton() {
  return (
    <div className="app skeleton" aria-busy="true" aria-label="Loading Temp Mail">
      <header className="topbar">
        <Bone width={24} height={24} round />
        <Bone width={120} height={22} />
        <span className="search-bone">
          <Bone width="100%" height={46} />
        </span>
      </header>
      <nav className="sidebar">
        <Bone width={150} height={54} />
        {[96, 80, 88].map((w, i) => (
          <span key={i} className="nav-bone">
            <Bone width={20} height={20} round />
            <Bone width={w} />
          </span>
        ))}
      </nav>
      <main className="panel">
        <section className="address-card">
          <div className="address-bones">
            <Bone width={140} height={10} />
            <Bone width={260} height={24} />
            <Bone width={110} height={10} />
          </div>
        </section>
        <div className="toolbar">
          <Bone width={18} height={18} />
          <Bone width={20} height={20} round />
        </div>
        <ListSkeleton />
      </main>
    </div>
  )
}
