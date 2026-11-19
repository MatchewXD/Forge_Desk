import { useEffect, useMemo, useState } from 'react'
import {
  celebrationsFor,
  countdownLabel,
  type CelebrationMemory,
  type CountdownStatus
} from '@shared/db/countdown.ts'
import { longDate } from '../lib'
import { DeadlineChip, LevelTag, PriorityDot } from './Badges'

const memoryKey = (id: number): string => `forge:countdownSeen:${id}`

function readMemory(id: number): CelebrationMemory | null {
  try {
    const raw = localStorage.getItem(memoryKey(id))
    return raw ? (JSON.parse(raw) as CelebrationMemory) : null
  } catch {
    return null
  }
}

function writeMemory(id: number, m: CelebrationMemory): void {
  try {
    localStorage.setItem(memoryKey(id), JSON.stringify(m))
  } catch {
    /* ignore: celebrations are a nicety */
  }
}

/**
 * Celebrate what finished since this machine last showed the countdown: newly done parts glow for
 * a few seconds, and reaching 100% sets off confetti. First sight records the state silently.
 */
function useCelebrations(status: CountdownStatus): { parts: Set<number>; big: boolean; message: string | null } {
  const [state, setState] = useState<{ parts: Set<number>; big: boolean; message: string | null }>({
    parts: new Set(),
    big: false,
    message: null
  })
  const doneKey = status.parts
    .filter((p) => p.done)
    .map((p) => p.id)
    .join(',')
  useEffect(() => {
    const c = celebrationsFor(readMemory(status.id), status)
    writeMemory(status.id, c.memory)
    if (!c.complete && c.parts.length === 0) return
    const message = c.complete
      ? `${status.title} is 100% ready!`
      : c.parts.length === 1
        ? `Milestone done: ${c.parts[0].title}`
        : `${c.parts.length} milestones done: ${c.parts.map((p) => p.title).join(', ')}`
    setState({ parts: new Set(c.parts.map((p) => p.id)), big: c.complete, message })
    const t = setTimeout(() => setState({ parts: new Set(), big: false, message: null }), c.complete ? 8000 : 5000)
    return () => clearTimeout(t)
    // Re-check only when what's done changes.
  }, [status.id, doneKey, status.complete])
  return state
}

export function CountdownCard(props: {
  status: CountdownStatus
  today: string
  onOpenTask: (id: number) => void
  /** Compact card (Today / Brief) links to the Countdown page; the page shows the full card. */
  onOpenPage?: () => void
  nextLimit?: number
  children?: React.ReactNode
}): React.JSX.Element {
  const { status: s } = props
  const party = useCelebrations(s)
  const next = s.nextItems.slice(0, props.nextLimit ?? s.nextItems.length)
  const dayTone =
    s.daysLeft === null ? 'none' : s.daysLeft < 0 ? 'past' : s.daysLeft <= 7 ? 'soon' : 'later'

  return (
    <section className={`countdown-card${s.complete ? ' complete' : ''}${party.big ? ' party' : ''}`}>
      {party.big && <Confetti />}
      <header className="countdown-head">
        <div className="countdown-titles">
          <h2 className="countdown-title" onClick={() => props.onOpenTask(s.rootId)} title="Open in Tasks">
            {s.title}
          </h2>
          <div className="countdown-sub muted">
            {s.leafDone} of {s.leafCount} items done · {s.partsDone} of {s.parts.length}{' '}
            {s.rootLevel === 'project' ? 'milestones' : 'parts'}
          </div>
        </div>
        <div className={`countdown-days tone-${dayTone}`} title={s.targetDate ? `Target: ${longDate(s.targetDate)}` : 'No target date set'}>
          <span className="countdown-days-value">
            {s.daysLeft !== null && s.daysLeft > 1 ? s.daysLeft : countdownLabel(s.daysLeft)}
          </span>
          {s.daysLeft !== null && s.daysLeft > 1 && <span className="countdown-days-label">days left</span>}
          {s.targetDate && <span className="countdown-days-label">{longDate(s.targetDate)}</span>}
        </div>
        <div className="countdown-percent" aria-label={`${s.percent}% ready`}>
          {s.percent}
          <span>%</span>
        </div>
      </header>

      <div className="countdown-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={s.percent}>
        <span className="countdown-bar-fill" style={{ width: `${s.progress * 100}%` }} />
      </div>

      {party.message && (
        <div className={`countdown-cheer${party.big ? ' big' : ''}`} role="status">
          {party.message}
        </div>
      )}

      {s.parts.length > 0 && (
        <ul className="countdown-parts">
          {s.parts.map((p) => (
            <li
              key={p.id}
              className={`countdown-part${p.done ? ' done' : ''}${party.parts.has(p.id) ? ' celebrate' : ''}`}
              onClick={() => props.onOpenTask(p.id)}
              title="Open in Tasks"
            >
              <span className="countdown-part-mark" aria-hidden>
                {p.done ? '✓' : ''}
              </span>
              <span className="countdown-part-title">{p.title}</span>
              <span className="progress-track">
                <span
                  className={`progress-fill${p.done ? ' complete' : ''}`}
                  style={{ width: `${(p.done ? 1 : p.progress) * 100}%` }}
                />
              </span>
              <span className="countdown-part-count">
                {p.leafDone}/{p.leafCount}
              </span>
            </li>
          ))}
        </ul>
      )}

      {next.length > 0 ? (
        <div className="countdown-next">
          <h3 className="countdown-next-title">Next up</h3>
          {next.map((t) => (
            <div key={t.id} className="countdown-next-row" onClick={() => props.onOpenTask(t.id)} title="Open in Tasks">
              <div className="today-main">
                <div className="today-title">
                  {t.title}
                  {t.status === 'in_progress' && <span className="mini-status in_progress">In progress</span>}
                  {t.status === 'blocked' && <span className="mini-status blocked">Blocked</span>}
                  {t.status === 'review' && <span className="mini-status review">Review</span>}
                </div>
                {t.path.length > 0 && <div className="today-path">{t.path.join(' › ')}</div>}
              </div>
              <LevelTag level={t.level} />
              <PriorityDot priority={t.priority} />
              <DeadlineChip deadline={t.deadline} today={props.today} />
            </div>
          ))}
        </div>
      ) : (
        !s.complete && <p className="muted countdown-empty">Nothing open under {s.rootTitle}.</p>
      )}

      {(props.onOpenPage || props.children) && (
        <footer className="countdown-foot">
          {props.children}
          {props.onOpenPage && (
            <button type="button" className="btn ghost countdown-more" onClick={props.onOpenPage}>
              Open countdown ›
            </button>
          )}
        </footer>
      )}
    </section>
  )
}

const CONFETTI_COLORS = ['#f08a3c', '#3fbf7f', '#5b9cf0', '#b07cf0', '#e7b343', '#ef5d5d']

/** A one-off confetti burst over the window (CSS only; skipped with reduced motion). */
function Confetti(): React.JSX.Element {
  const pieces = useMemo(
    () =>
      Array.from({ length: 90 }, (_, i) => ({
        left: Math.random() * 100,
        delay: Math.random() * 1.2,
        duration: 2.6 + Math.random() * 2,
        drift: (Math.random() - 0.5) * 220,
        spin: (Math.random() - 0.5) * 1080,
        color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
        wide: Math.random() < 0.5
      })),
    []
  )
  return (
    <div className="confetti" aria-hidden>
      {pieces.map((p, i) => (
        <span
          key={i}
          className={`confetti-piece${p.wide ? ' wide' : ''}`}
          style={
            {
              left: `${p.left}%`,
              background: p.color,
              animationDelay: `${p.delay}s`,
              animationDuration: `${p.duration}s`,
              '--drift': `${p.drift}px`,
              '--spin': `${p.spin}deg`
            } as React.CSSProperties
          }
        />
      ))}
    </div>
  )
}
