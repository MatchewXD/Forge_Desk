import { useEffect, useState } from 'react'
import { TIMER_LEVELS, formatClock, type Level } from '@shared/db/model.ts'
import { useForge } from '../store'

/** Current time in ms, re-rendering every `intervalMs` while `active`. */
export function useNow(active = true, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [active, intervalMs])
  return now
}

/** Seconds the running timer has been going (live). */
export function useTimerElapsed(): number {
  const { timer } = useForge()
  const now = useNow(timer !== null)
  return timer ? Math.max(0, (now - Date.parse(timer.entry.startedAt)) / 1000) : 0
}

const PlayIcon = (): React.JSX.Element => (
  <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden>
    <path d="M5 3.5v9l7-4.5z" fill="currentColor" />
  </svg>
)
const StopIcon = (): React.JSX.Element => (
  <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden>
    <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" />
  </svg>
)

/**
 * Small play/stop button for an item row or card. Starting stops whatever else is running.
 * Renders nothing for levels a timer can't run on (visions).
 */
export function TimerButton(props: { task: { id: number; level: Level; title: string }; large?: boolean }): React.JSX.Element | null {
  const forge = useForge()
  if (!TIMER_LEVELS.includes(props.task.level)) return null
  const running = forge.timer?.entry.taskId === props.task.id
  const label = running ? `Stop timer on “${props.task.title}”` : `Start timer on “${props.task.title}”`
  return (
    <button
      type="button"
      className={`timer-btn${running ? ' running' : ''}${props.large ? ' large' : ''}`}
      title={running ? 'Stop timer' : forge.timer ? 'Start timer here (stops the current one)' : 'Start timer'}
      aria-label={label}
      aria-pressed={running}
      draggable={false}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        void (running ? forge.stopTimer() : forge.startTimer(props.task.id))
      }}
    >
      {running ? <StopIcon /> : <PlayIcon />}
      {props.large && <span>{running ? 'Stop timer' : 'Start timer'}</span>}
    </button>
  )
}

/** Sidebar: the running timer with elapsed time, Stop and Focus. Nothing when no timer runs. */
export function TimerBadge(props: { onOpen: (taskId: number) => void; onFocus: () => void }): React.JSX.Element | null {
  const forge = useForge()
  const elapsed = useTimerElapsed()
  const t = forge.timer
  if (!t) return null
  const where = t.entry.path.join(' › ')
  const itemId = t.entry.itemId
  // A free-text timer shows its description first, then where the time goes.
  const name = t.entry.note || t.entry.title
  return (
    <div className="timer-badge" role="timer" aria-label={`Timer running on ${t.entry.title}`}>
      <button
        type="button"
        className="timer-badge-title"
        title={[where ? `${where} › ${t.entry.title}` : t.entry.title, t.entry.note].filter(Boolean).join(' · ')}
        onClick={() => itemId !== null && props.onOpen(itemId)}
      >
        <span className="timer-dot" aria-hidden />
        <span className="timer-badge-name">{name}</span>
      </button>
      {t.entry.note && <div className="timer-badge-sub muted">{t.entry.title}</div>}
      <div className="timer-badge-row">
        <span className="timer-clock">{formatClock(elapsed)}</span>
        <span className="spacer" />
        <button type="button" className="btn ghost small" onClick={props.onFocus} title="Calm full-window view">
          Focus
        </button>
        <button type="button" className="btn small" onClick={() => void forge.stopTimer()}>
          Stop
        </button>
      </div>
    </div>
  )
}
