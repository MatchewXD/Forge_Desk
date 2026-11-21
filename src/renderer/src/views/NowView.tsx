import { useEffect, useMemo, useState } from 'react'
import { LEVEL_LABELS, TIMER_LEVELS, formatClock, formatDuration } from '@shared/db/model.ts'
import { nowSummaryText, type NowState } from '@shared/db/now.ts'
import type { UpNextItem } from '@shared/db/up-next.ts'
import { useForge } from '../store'
import { indexTree } from '../lib'
import { DeadlineChip } from '../components/Badges'
import { useNow, useTimerElapsed } from '../components/Timer'
import { PlanPanel } from './UpNextView'
import { DayJobBanner } from '../components/DayJob'
import { HealthStrip } from '../components/HealthStrip'

/**
 * The Now page (Forge #181): only the current task, as one big calm card, so the order is decided once
 * and then Matt just works. Two modes:
 * - Plan mode (no session): order the list for this session (or pick from suggestions), then Get started.
 * - Work mode: Done → Next (button, card click, Enter) completes Now and shows the next one; Skip for
 *   now (S), Back (B, undo), Pause / Stop session (P). The timer follows Now (setting, on by default).
 * When the list runs out, or on Stop, a short summary shows. Rules in NowRepository.
 */
export function NowView(props: { today: string; onOpenTask: (id: number) => void; onOpenUpNext: () => void; onOpenHealth?: () => void }): React.JSX.Element {
  const forge = useForge()
  const state = forge.now
  const [planning, setPlanning] = useState(false)
  const index = useMemo(() => indexTree(forge.tree), [forge.tree])
  const [busy, setBusy] = useState(false)

  const act = async (fn: Parameters<typeof forge.nowAction>[0]): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await forge.nowAction(fn)
    } finally {
      setBusy(false)
    }
  }

  const current = state?.current ?? null
  const session = state?.session ?? null
  const working = session !== null && current !== null

  /** Done → Next; a parent with open sub-items asks before completing them too. */
  const done = (): void => {
    if (!current) return
    const node = index.get(current.id)?.node
    const open = node ? node.leafCount - node.leafDone : 0
    let cascade = false
    if (!current.recurrence && node && node.children.length > 0 && open > 0) {
      if (!window.confirm(`Mark "${current.title}" and its ${open} open sub-item(s) as done?`)) return
      cascade = true
    }
    void act((a) => a.complete(cascade))
  }
  const skip = (): void => void act((a) => a.skip())
  const back = (): void => void act((a) => a.back())
  const togglePause = (): void => void act((a) => (session?.paused ? a.resume() : a.pause()))

  // Keyboard: Enter/Space = Done → Next, S = Skip, B = Back, P = Pause/Resume (work mode only).
  useEffect(() => {
    if (!working) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const el = e.target as HTMLElement | null
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(el.tagName))) return
      const k = e.key.toLowerCase()
      if ((k === 'enter' || k === ' ') && !session?.paused) {
        e.preventDefault()
        done()
      } else if (k === 's' && !session?.paused && (state?.remaining ?? 0) > 1) {
        e.preventDefault()
        skip()
      } else if (k === 'b' && state?.undo) {
        e.preventDefault()
        back()
      } else if (k === 'p') {
        e.preventDefault()
        togglePause()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (!state) return <div className="view now-view" />

  return (
    <div className="view now-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Now</h1>
            <p className="muted">{working ? <SessionLine state={state} /> : 'Decide the order once, then just work.'}</p>
          </div>
          <div className="toolbar">
            <label className="now-auto" title="When a card becomes Now in a session, start its timer; Done stops it">
              <input type="checkbox" checked={state.autoTimer} onChange={(e) => void act((a) => a.setAutoTimer(e.target.checked))} />
              Timer follows Now
            </label>
            {session && (
              <>
                <button type="button" className="btn ghost" onClick={togglePause} disabled={busy} title="P">
                  {session.paused ? 'Resume' : 'Pause'}
                </button>
                <button type="button" className="btn ghost" onClick={() => void act((a) => a.stop())} disabled={busy}>
                  Stop session
                </button>
              </>
            )}
          </div>
        </header>
        <div className="today-scroll now-scroll">
          <DayJobBanner />
          <HealthStrip onOpen={props.onOpenHealth} />
          {state.summary && !session && (
            <SummaryCard state={state} onDismiss={() => void act((a) => a.dismissSummary())} onBack={state.undo?.kind === 'done' ? back : undefined} />
          )}
          {working && current ? (
            <WorkCard
              item={current}
              state={state}
              today={props.today}
              busy={busy}
              onDone={done}
              onSkip={skip}
              onBack={back}
              onResume={togglePause}
              onOpen={() => props.onOpenTask(current.id)}
            />
          ) : current === null ? (
            <>
              {!planning && (
                <div className="empty now-empty">
                  <h2>Nothing planned.</h2>
                  <p className="muted">Plan with Claude or pick from suggestions.</p>
                  <button type="button" className="btn primary" onClick={() => setPlanning(true)}>
                    Pick from suggestions
                  </button>
                </div>
              )}
              {planning && <PlanPanel today={props.today} onDone={() => setPlanning(false)} />}
            </>
          ) : (
            <PlanMode
              items={forge.upNext}
              today={props.today}
              planning={planning}
              setPlanning={setPlanning}
              busy={busy}
              onStart={() => void act((a) => a.start())}
              onOpenUpNext={props.onOpenUpNext}
            />
          )}
        </div>
      </div>
    </div>
  )
}

function SessionLine(props: { state: NowState }): React.JSX.Element {
  const s = props.state.session!
  const now = useNow(!s.paused)
  // activeSeconds is as of the last refresh; add the time since then while running.
  const base = useMemo(() => ({ at: Date.now(), secs: s.activeSeconds }), [s.activeSeconds, s.paused])
  const secs = s.paused ? s.activeSeconds : base.secs + Math.max(0, (now - base.at) / 1000)
  const n = s.done.length
  return (
    <>
      {n === 0 ? 'Session started' : `${n} done`} · {formatDuration(secs)}
      {s.paused ? ' · Paused' : ''} · {props.state.remaining} to go
    </>
  )
}

function WorkCard(props: {
  item: UpNextItem
  state: NowState
  today: string
  busy: boolean
  onDone: () => void
  onSkip: () => void
  onBack: () => void
  onResume: () => void
  onOpen: () => void
}): React.JSX.Element {
  const { item: t, state } = props
  const forge = useForge()
  const elapsed = useTimerElapsed()
  const paused = state.session?.paused ?? false
  const timing = forge.timer?.entry.taskId === t.id
  return (
    <section className={`now-stage${paused ? ' paused' : ''}`}>
      <div
        className="now-card"
        role="button"
        tabIndex={0}
        aria-label={`${t.title}. Click for Done, next`}
        title={paused ? 'Paused' : 'Click when it’s done (Enter)'}
        onClick={() => !paused && !props.busy && props.onDone()}
      >
        <div className="now-card-kind">{LEVEL_LABELS[t.level]}</div>
        {t.path.length > 0 && <div className="now-card-path">{t.path.join(' › ')}</div>}
        <div className="now-card-title">{t.title}</div>
        <div className="now-card-meta">
          <DeadlineChip deadline={t.deadline} today={props.today} />
          {timing && <span className="now-clock">{formatClock(elapsed)}</span>}
          {!timing && !paused && state.autoTimer && !TIMER_LEVELS.includes(t.level) && (
            <span className="muted">No timer on visions</span>
          )}
          {paused && <span className="now-paused">Paused</span>}
        </div>
      </div>
      {paused ? (
        <button type="button" className="btn primary now-done" onClick={props.onResume} disabled={props.busy}>
          Resume
        </button>
      ) : (
        <button type="button" className="btn primary now-done" onClick={props.onDone} disabled={props.busy} title="Enter">
          Done → Next
        </button>
      )}
      <div className="now-secondary">
        <button type="button" className="link-btn" onClick={props.onSkip} disabled={props.busy || paused || state.remaining < 2} title="Move it later in the list (S)">
          Skip for now
        </button>
        <button
          type="button"
          className="link-btn"
          onClick={props.onBack}
          disabled={props.busy || !state.undo}
          title={state.undo ? `Undo ${state.undo.kind === 'done' ? 'Done' : 'Skip'}: “${state.undo.title}” (B)` : 'Nothing to undo'}
        >
          Back
        </button>
        <button type="button" className="link-btn" onClick={props.onOpen}>
          Open in Tasks
        </button>
      </div>
      <p className="now-peek muted">{state.next ? <>Then: {state.next.title}</> : 'This is the last one.'}</p>
    </section>
  )
}

function PlanMode(props: {
  items: UpNextItem[]
  today: string
  planning: boolean
  setPlanning: (on: boolean) => void
  busy: boolean
  onStart: () => void
  onOpenUpNext: () => void
}): React.JSX.Element {
  const forge = useForge()
  const ids = props.items.map((i) => i.id)
  const move = (from: number, to: number): void => {
    if (to < 0 || to >= ids.length) return
    const next = [...ids]
    const [id] = next.splice(from, 1)
    next.splice(to, 0, id)
    void forge.setUpNext(next)
  }
  return (
    <section className="now-plan">
      <h2 className="section-title">This session, in order</h2>
      <ol className="now-plan-list">
        {props.items.map((t, i) => (
          <li key={t.id} className={`now-plan-row${i === 0 ? ' first' : ''}`}>
            <span className="upnext-pos">{i + 1}</span>
            <div className="today-main">
              <div className="today-title">{t.title}</div>
              {t.path.length > 0 && <div className="today-path">{t.path.join(' › ')}</div>}
            </div>
            <DeadlineChip deadline={t.deadline} today={props.today} />
            <button type="button" className="btn ghost small" onClick={() => move(i, i - 1)} disabled={i === 0} aria-label={`Move “${t.title}” up`}>
              ↑
            </button>
            <button
              type="button"
              className="btn ghost small"
              onClick={() => move(i, i + 1)}
              disabled={i === ids.length - 1}
              aria-label={`Move “${t.title}” down`}
            >
              ↓
            </button>
            <button type="button" className="upnext-remove" onClick={() => void forge.removeFromUpNext(t)} aria-label={`Remove “${t.title}”`}>
              ×
            </button>
          </li>
        ))}
      </ol>
      <div className="now-plan-links">
        <button type="button" className="link-btn" onClick={() => props.setPlanning(!props.planning)}>
          {props.planning ? 'Hide suggestions' : 'Add from suggestions'}
        </button>
        <button type="button" className="link-btn" onClick={props.onOpenUpNext}>
          Edit in Up Next
        </button>
      </div>
      {props.planning && <PlanPanel today={props.today} onDone={() => props.setPlanning(false)} />}
      <button type="button" className="btn primary now-start" onClick={props.onStart} disabled={props.busy}>
        Get started
      </button>
    </section>
  )
}

function SummaryCard(props: { state: NowState; onDismiss: () => void; onBack?: () => void }): React.JSX.Element {
  const s = props.state.summary!
  return (
    <section className="now-summary">
      <h2>{s.reason === 'finished' ? 'All done.' : 'Session ended.'}</h2>
      <p className="now-summary-text">{nowSummaryText(s)}.</p>
      {s.done.length > 0 && (
        <ul className="now-summary-list">
          {s.done.map((d, i) => (
            <li key={`${d.id}-${i}`}>✓ {d.title}</li>
          ))}
        </ul>
      )}
      {props.state.remaining > 0 && <p className="muted">{props.state.remaining} left in Up Next for next time.</p>}
      <div className="now-summary-actions">
        <button type="button" className="btn ghost" onClick={props.onDismiss}>
          Dismiss
        </button>
        {props.onBack && (
          <button type="button" className="link-btn" onClick={props.onBack}>
            Back (undo the last Done)
          </button>
        )}
      </div>
    </section>
  )
}
