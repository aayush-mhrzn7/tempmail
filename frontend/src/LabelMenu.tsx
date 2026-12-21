import { useState, type FormEvent } from 'react'
import Icon from './Icon.tsx'
import type { Label } from './types.ts'

interface Props {
  labels: Label[]
  // How many of the target messages have each label: all, some or none.
  state: (labelId: string) => 'all' | 'some' | 'none'
  onToggle: (labelId: string, on: boolean) => void
  onCreate: (name: string) => Promise<Label | null>
}

// Gmail's "Label as" dropdown: tick labels on or off, or create one and apply it.
export default function LabelMenu({ labels, state, onToggle, onCreate }: Props) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')

  const create = async (e: FormEvent) => {
    e.preventDefault()
    const label = await onCreate(name)
    if (!label) return
    onToggle(label.id, true)
    setName('')
  }

  return (
    <div className="popover-anchor">
      <button className="icon-button" onClick={() => setOpen((o) => !o)} title="Label as" aria-label="Label as" aria-expanded={open}>
        <Icon name="labelOutline" />
      </button>
      {open && (
        <>
          <div className="backdrop" onClick={() => setOpen(false)} />
          <div className="label-menu">
            <strong>Label as:</strong>
            <ul>
              {labels.map((l) => {
                const s = state(l.id)
                return (
                  <li key={l.id}>
                    <label>
                      <input
                        type="checkbox"
                        checked={s === 'all'}
                        ref={(el) => {
                          if (el) el.indeterminate = s === 'some'
                        }}
                        onChange={() => onToggle(l.id, s !== 'all')}
                      />
                      <Icon name="label" color={l.color} />
                      <span>{l.name}</span>
                    </label>
                  </li>
                )
              })}
            </ul>
            <form onSubmit={create}>
              <input aria-label="New label name" placeholder="Create new label" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
              <button className="icon-button small" disabled={!name.trim()} title="Create" aria-label="Create label">
                <Icon name="add" />
              </button>
            </form>
          </div>
        </>
      )}
    </div>
  )
}
