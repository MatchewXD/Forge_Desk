import { useEffect, useState } from 'react'
import { FOCUS_DEFAULT_MINUTES, formatClock, formatDuration, type Note } from '@shared/db/model.ts'
import { useForge } from '../store'
import { loadPref, savePref } from '../lib'
import { useNow, useTimerElapsed } from '../components/Timer'

const LENGTHS = [15, 25, 45, 60, 0] as const

interface Session {
  entryId: number
  /** When this focus session started (ms) */
  startMs: number
  /** 0 = no limit */
  minutes: number
}

/**
 * Focus mode: a calm full-window view of the running timer's item. The optional session length is
 * a starting trick, not a deadline: when it's up, a gentle "keep going or stop?" — nothing else
 * happens, and the timer keeps running either way.
 */
export function FocusView(props: { onExit: () => void }): React.JSX.Element {
  const forge = useForge()
  const timer = forge.timer
  const elapsed = useTimerElapsed()
  const now = useNow()
  const [notes, setNotes] = useState<Note[]>([])
  const [preferred, setPreferred] = useState<number>(() => loadPref('focusMinutes', FOCUS_DEFAULT_MINUTES))
  const [session, setSessionState] = useState<Session | null>(() => loadPref<Session | null>('focusSession', null))
  const setSession = (s: Session | null): void => {
    setSessionState(s)
    savePref('focusSession', s)
  }

  // A new timer (or the first visit) starts a fresh session at the preferred length.
  useEffect(() => {
    if (timer && session?.entryId !== timer.entry.id) {
      setSession({ entryId: timer.entry.id, startMs: Date.now(), minutes: preferred })
    }
  }, [timer?.entry.id])

  const taskId = timer?.entry.taskId ?? null
  useEffect(() => {
    if (taskId === null) return setNotes([])
    forge.listNotes(taskId).then(setNotes).catch(() => setNotes([]))
  }, [taskId, forge.version])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') props.onExit()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [props.onExit])

  const pickLength = (m: number): void => {
    setPreferred(m)
    savePref('focusMinutes', m)
    if (timer) setSession({ entryId: timer.entry.id, startMs: session?.startMs ?? Date.now(), minutes: m })
  }

  const sessionSecs = session ? Math.max(0, (now - session.startMs) / 1000) : 0
  const limitSecs = session && session.minutes > 0 ? session.minutes * 60 : 0
  const sessionUp = timer !== null && limitSecs > 0 && sessionSecs >= limitSecs
  const left = limitSecs > 0 ? Math.max(0, limitSecs - sessionSecs) : 0

  const keepGoing = (minutes: number): void => {
    if (timer) setSession({ entryId: timer.entry.id, startMs: Date.now(), minutes })
  }

  const task = timer?.task ?? null

  return (
    <div className="focus-view" role="dialog" aria-label="Focus mode">
      <button type="button" className="btn ghost focus-exit" onClick={props.onExit} title="Back to Forge Desk (Esc)">
        ← Back
      </button>
      {!timer ? (
        <div className="focus-center">
          <p className="focus-path">No timer running</p>
          <h1 className="focus-title">Nice work.</h1>
          <p className="muted">Start a timer on any item to come back here.</p>
          <button type="button" className="btn primary" onClick={props.onExit}>
            Back to Forge Desk
          </button>
        </div>
      ) : (
        <div className="focus-center">
          {timer.entry.path.length > 0 && <p className="focus-path">{timer.entry.path.join(' › ')}</p>}
          <h1 className="focus-title">{timer.entry.title}</h1>
          {timer.entry.note && <p className="focus-path">{timer.entry.note}</p>}
          <div className="focus-clock" aria-live="off">
            {formatClock(elapsed)}
          </div>
          {sessionUp ? (
            <div className="focus-prompt" role="status">
              <p>
                That's {formatDuration(limitSecs)} in. Keep going, or stop here?
              </p>
              <div className="focus-actions">
                <button type="button" className="btn primary" onClick={() => keepGoing(session!.minutes)}>
                  Keep going ({session!.minutes} min)
                </button>
                <button type="button" className="btn" onClick={() => keepGoing(0)}>
                  Keep going, no limit
                </button>
                <button type="button" className="btn ghost" onClick={() => void forge.stopTimer()}>
                  Stop here
                </button>
              </div>
            </div>
          ) : (
            <p className="focus-session muted">
              {limitSecs > 0 ? `${formatClock(left)} left in this session` : 'No session limit'}
            </p>
          )}
          <div className="focus-lengths" role="group" aria-label="Session length">
            {LENGTHS.map((m) => (
              <button
                key={m}
                type="button"
                className={`chip${(session?.minutes ?? preferred) === m ? ' active' : ''}`}
                onClick={() => pickLength(m)}
              >
                {m === 0 ? 'No limit' : `${m} min`}
              </button>
            ))}
          </div>
          {!sessionUp && (
            <button type="button" className="btn focus-stop" onClick={() => void forge.stopTimer()}>
              Stop timer
            </button>
          )}
          {(task?.description || notes.length > 0) && (
            <div className="focus-notes">
              {task?.description && <p className="focus-desc">{task.description}</p>}
              {notes.map((n) => (
                <div key={n.id} className="focus-note">
                  <span className="muted">{new Date(n.createdAt).toLocaleDateString()}</span> {n.text}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
