import { useEffect, useState } from 'react'
import { UP_NEXT_REASON_LABELS, UP_NEXT_VISIBLE, type UpNextItem, type UpNextSuggestion } from '@shared/db/up-next.ts'
import { useForge } from '../store'
import { CheckButton, DeadlineChip, LevelTag } from '../components/Badges'
import { TimerButton } from '../components/Timer'
import { useCompleteUpNext } from '../components/UpNext'

const api = window.forge

/**
 * Up Next page (Forge #176): the short, ordered list Matt picked. Drag to reorder, ↑ to make an item
 * Now, × to remove, ▶ to start the timer, ✓ to finish (the next one becomes Now). "Plan" suggests
 * candidates to tick in; nothing is added without Matt choosing it.
 */
export function UpNextView(props: { today: string; onOpenTask: (id: number) => void }): React.JSX.Element {
  const forge = useForge()
  const items = forge.upNext
  const complete = useCompleteUpNext()
  const [planning, setPlanning] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [dragId, setDragId] = useState<number | null>(null)
  const [overId, setOverId] = useState<number | null>(null)
  const visible = showAll ? items : items.slice(0, UP_NEXT_VISIBLE)

  const moveTo = (id: number, target: number): void => {
    const ids = items.map((i) => i.id).filter((x) => x !== id)
    ids.splice(Math.max(0, Math.min(target, ids.length)), 0, id)
    void forge.setUpNext(ids)
  }

  const drop = (targetId: number): void => {
    if (dragId === null || dragId === targetId) return
    const target = items.findIndex((i) => i.id === targetId)
    moveTo(dragId, target)
  }

  return (
    <div className="view upnext-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Up Next</h1>
            <p className="muted">
              {items.length === 0
                ? 'Pick a handful of things, then just follow the list.'
                : `${items.length} item${items.length === 1 ? '' : 's'} · the top one is Now`}
            </p>
          </div>
          <div className="toolbar">
            <button type="button" className={`btn${planning ? '' : ' primary'}`} onClick={() => setPlanning(!planning)}>
              {planning ? 'Close plan' : 'Plan'}
            </button>
          </div>
        </header>
        <div className="today-scroll">
          {planning && <PlanPanel today={props.today} onDone={() => setPlanning(false)} />}
          {items.length === 0 ? (
            !planning && (
              <div className="empty">
                <h2>Nothing in Up Next</h2>
                <p className="muted">
                  Use Plan for suggestions (in progress, overdue, due soon, today's minimums, reviews), or the ☆ on any
                  row, card or item (shortcut: U on the selected item).
                </p>
                <button type="button" className="btn primary" onClick={() => setPlanning(true)}>
                  Plan
                </button>
              </div>
            )
          ) : (
            <section className="upnext-list" aria-label="Up Next, in order">
              {visible.map((t) => (
                <UpNextPageRow
                  key={t.id}
                  item={t}
                  today={props.today}
                  dragging={dragId === t.id}
                  over={overId === t.id && dragId !== t.id}
                  onOpen={props.onOpenTask}
                  onComplete={() => complete(t)}
                  onMakeNow={() => moveTo(t.id, 0)}
                  onDragStart={() => setDragId(t.id)}
                  onDragEnd={() => {
                    setDragId(null)
                    setOverId(null)
                  }}
                  onDragOver={() => setOverId(t.id)}
                  onDrop={() => {
                    drop(t.id)
                    setDragId(null)
                    setOverId(null)
                  }}
                />
              ))}
              {items.length > UP_NEXT_VISIBLE && (
                <button type="button" className="link-btn upnext-more" onClick={() => setShowAll(!showAll)}>
                  {showAll ? 'Show less' : `Show ${items.length - UP_NEXT_VISIBLE} more`}
                </button>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

function UpNextPageRow(props: {
  item: UpNextItem
  today: string
  dragging: boolean
  over: boolean
  onOpen: (id: number) => void
  onComplete: () => void
  onMakeNow: () => void
  onDragStart: () => void
  onDragEnd: () => void
  onDragOver: () => void
  onDrop: () => void
}): React.JSX.Element {
  const { item: t } = props
  const forge = useForge()
  const isNow = t.position === 0
  return (
    <div
      className={`today-row upnext-row upnext-page-row${isNow ? ' is-now' : ''}${props.dragging ? ' dragging' : ''}${props.over ? ' drop-over' : ''}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', String(t.id))
        props.onDragStart()
      }}
      onDragEnd={props.onDragEnd}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        props.onDragOver()
      }}
      onDrop={(e) => {
        e.preventDefault()
        props.onDrop()
      }}
      onClick={() => props.onOpen(t.id)}
      title="Drag to reorder · click to open in Tasks"
    >
      <span className="upnext-grip" aria-hidden>
        ⋮⋮
      </span>
      <span className={isNow ? 'upnext-now-label' : 'upnext-pos'}>{isNow ? 'Now' : t.position + 1}</span>
      <CheckButton checked={false} onToggle={props.onComplete} title={isNow ? 'Done: the next one becomes Now' : 'Mark as done'} />
      <div className="today-main">
        <div className="today-title">
          {t.title}
          {t.status === 'in_progress' && <span className="mini-status in_progress">In progress</span>}
          {t.status === 'blocked' && <span className="mini-status blocked">Blocked</span>}
          {t.status === 'review' && <span className="mini-status review">Review</span>}
        </div>
        {t.path.length > 0 && <div className="today-path">{t.path.join(' › ')}</div>}
      </div>
      <DeadlineChip deadline={t.deadline} today={props.today} />
      <LevelTag level={t.level} />
      <TimerButton task={t} large={isNow} />
      {!isNow && (
        <button
          type="button"
          className="btn ghost small"
          title="Move to the top: make this Now"
          onClick={(e) => {
            e.stopPropagation()
            props.onMakeNow()
          }}
        >
          ↑ Now
        </button>
      )}
      <button
        type="button"
        className="upnext-remove"
        title="Remove from Up Next"
        aria-label={`Remove “${t.title}” from Up Next`}
        onClick={(e) => {
          e.stopPropagation()
          void forge.removeFromUpNext(t)
        }}
      >
        ×
      </button>
    </div>
  )
}

/** Planning helper: suggestions to tick into Up Next. Suggestions only; nothing is added unasked. */
export function PlanPanel(props: { today: string; onDone: () => void }): React.JSX.Element {
  const forge = useForge()
  const [suggestions, setSuggestions] = useState<UpNextSuggestion[] | null>(null)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    api.upNext
      .suggestions(props.today)
      .then((s) => live && setSuggestions(s))
      .catch((e: Error) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [props.today, forge.version])

  const toggle = (id: number): void =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const add = async (): Promise<void> => {
    // Keep the suggestion order (most pressing first) after what's already in the list.
    const ids = (suggestions ?? []).map((s) => s.task.id).filter((id) => picked.has(id))
    await forge.setUpNext([...forge.upNext.map((i) => i.id), ...ids])
    setPicked(new Set())
    props.onDone()
  }

  return (
    <section className="upnext-plan">
      <h2 className="section-title">Plan: suggestions</h2>
      <p className="muted upnext-plan-hint">Tick what you want to do next. Nothing is added until you say so.</p>
      {error && <p className="section-empty brief-error">{error}</p>}
      {suggestions === null && !error && <p className="muted">Loading…</p>}
      {suggestions?.length === 0 && <p className="muted section-empty">No suggestions: nothing in progress, due soon or waiting for review.</p>}
      {suggestions?.map((s) => (
        <label key={s.task.id} className={`upnext-sugg${picked.has(s.task.id) ? ' picked' : ''}`}>
          <input type="checkbox" checked={picked.has(s.task.id)} onChange={() => toggle(s.task.id)} />
          <div className="today-main">
            <div className="today-title">{s.task.title}</div>
            {s.task.path.length > 0 && <div className="today-path">{s.task.path.join(' › ')}</div>}
          </div>
          <span className="upnext-reasons">
            {s.reasons.map((r) => (
              <span key={r} className={`upnext-reason reason-${r}`}>
                {UP_NEXT_REASON_LABELS[r]}
              </span>
            ))}
          </span>
          <DeadlineChip deadline={s.task.deadline} today={props.today} />
          <LevelTag level={s.task.level} />
        </label>
      ))}
      <div className="upnext-plan-actions">
        <button type="button" className="btn primary" disabled={picked.size === 0} onClick={() => void add()}>
          Add {picked.size || ''} to Up Next
        </button>
        <button type="button" className="btn ghost" onClick={props.onDone}>
          Cancel
        </button>
      </div>
    </section>
  )
}
