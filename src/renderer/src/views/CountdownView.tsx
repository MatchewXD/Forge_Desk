import { useMemo, useState } from 'react'
import { COUNTDOWN_LEVELS, type CountdownStatus } from '@shared/db/countdown.ts'
import type { TaskNode } from '@shared/db/model.ts'
import { useForge } from '../store'
import { CountdownCard } from '../components/CountdownCard'

/** Countdown page: every countdown in full, with its target date, plus adding new ones. */
export function CountdownView(props: { today: string; onOpenTask: (id: number) => void }): React.JSX.Element {
  const forge = useForge()
  const [adding, setAdding] = useState(false)

  return (
    <div className="view countdown-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Countdown</h1>
            <p className="muted">How close each launch is, from the progress of its items.</p>
          </div>
          <button type="button" className="btn" onClick={() => setAdding((a) => !a)}>
            {adding ? 'Cancel' : 'New countdown'}
          </button>
        </header>
        <div className="today-scroll">
          {adding && <NewCountdown tree={forge.tree} onDone={() => setAdding(false)} />}
          {forge.countdowns.length === 0 && !adding && (
            <div className="empty">
              <h2>No countdowns yet</h2>
              <p className="muted">Pick a project (or milestone) to track its launch readiness.</p>
            </div>
          )}
          {forge.countdowns.map((c) => (
            <CountdownCard key={c.id} status={c} today={props.today} onOpenTask={props.onOpenTask}>
              <CountdownSettings status={c} />
            </CountdownCard>
          ))}
        </div>
      </div>
    </div>
  )
}

function CountdownSettings(props: { status: CountdownStatus }): React.JSX.Element {
  const { status: c } = props
  const forge = useForge()
  return (
    <div className="countdown-settings">
      <label className="countdown-field">
        <span className="muted">Launch date</span>
        <input
          type="date"
          value={c.targetDate ?? ''}
          onChange={(e) => void forge.updateCountdown(c.id, { targetDate: e.target.value || null })}
        />
      </label>
      {c.targetDate && (
        <button type="button" className="btn ghost" onClick={() => void forge.updateCountdown(c.id, { targetDate: null })}>
          Clear date
        </button>
      )}
      <label className="countdown-field">
        <span className="muted">Name</span>
        <input
          type="text"
          key={c.title}
          defaultValue={c.title}
          onBlur={(e) => {
            const title = e.target.value.trim()
            if (!title) e.target.value = c.title
            else if (title !== c.title) void forge.updateCountdown(c.id, { title })
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
          }}
        />
      </label>
      <button
        type="button"
        className="btn danger"
        onClick={() => {
          if (window.confirm(`Remove the "${c.title}" countdown? Its tasks are not touched.`)) void forge.deleteCountdown(c.id)
        }}
      >
        Remove
      </button>
    </div>
  )
}

function NewCountdown(props: { tree: TaskNode[]; onDone: () => void }): React.JSX.Element {
  const forge = useForge()
  const options = useMemo(() => {
    const out: { id: number; label: string }[] = []
    const walk = (nodes: TaskNode[], depth: number): void => {
      for (const n of nodes) {
        if (!COUNTDOWN_LEVELS.includes(n.level)) continue
        if (!n.isContext) out.push({ id: n.id, label: `${' '.repeat(depth)}${n.title}` })
        walk(n.children, depth + 1)
      }
    }
    walk(props.tree, 0)
    return out
  }, [props.tree])
  const [rootId, setRootId] = useState<number | ''>('')
  const [targetDate, setTargetDate] = useState('')

  return (
    <form
      className="countdown-new"
      onSubmit={async (e) => {
        e.preventDefault()
        if (rootId === '') return
        if (await forge.createCountdown({ rootId, targetDate: targetDate || null })) props.onDone()
      }}
    >
      <label className="countdown-field">
        <span className="muted">Track</span>
        <select value={rootId} onChange={(e) => setRootId(e.target.value ? Number(e.target.value) : '')}>
          <option value="">Choose an item…</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <label className="countdown-field">
        <span className="muted">Launch date (optional)</span>
        <input type="date" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} />
      </label>
      <button type="submit" className="btn primary" disabled={rootId === ''}>
        Add
      </button>
    </form>
  )
}
