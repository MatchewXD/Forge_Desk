// The phone's item detail (Forge #307): fields (title, status, priority, deadline, description), the
// notes (read + add), the timer, and the running-timer bar above the tabs. Every read and write goes
// through DbHost in the database worker (the shared TaskRepository / TimeRepository), so it all works
// offline: changes wait in the outbox until the next sync.
import { useCallback, useEffect, useState } from 'react'
import type { HostClient } from '../db/protocol.ts'
import type { ItemDetail } from '../db/host.ts'
import { LEVEL_LABELS, PRIORITIES, PRIORITY_LABELS, STATUSES, STATUS_LABELS, type Note, type RunningTimer, type Task } from '../../shared/db/model.ts'
import { toLocalDateString } from '../../shared/db/dates.ts'
import { clock, detailForm, detailPatch, elapsedSeconds, isDayJobRefusal, isEmptyPatch, noteAuthor, tracked, type DetailForm } from './detail.ts'
import { dueLabel, itemNumber, percent } from './board.ts'
import type { BoardActions } from './Board.tsx'

/** Start the timer on an item; a running day-job timer is only replaced after asking (Forge #198). */
export async function startTimer(host: HostClient, id: number): Promise<RunningTimer | null> {
  try {
    return await host.call<RunningTimer>('startTimer', id, false)
  } catch (err) {
    const msg = (err as Error).message
    if (!isDayJobRefusal(msg)) throw err
    if (!confirm(`${msg}. Stop the day-job timer now?`)) return null
    return host.call<RunningTimer>('startTimer', id, true)
  }
}

export function ItemDetailScreen(props: BoardActions & { id: number; onClose: () => void }): React.JSX.Element {
  const { host, version, onChanged, toast, id } = props
  const [detail, setDetail] = useState<ItemDetail | null>(null)
  const [form, setForm] = useState<DetailForm | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let cancelled = false
    host
      .call<ItemDetail>('detail', id)
      .then((d) => {
        if (cancelled) return
        setDetail(d)
        setForm(detailForm(d.task))
        setError(null)
      })
      .catch((err: Error) =>
        !cancelled && setError(/not found/i.test(err.message) ? 'This item isn’t on the phone any more (deleted, or renumbered by the PC). Go back and open it again.' : err.message)
      )
    return () => {
      cancelled = true
    }
  }, [host, id, version])

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setProblem(null)
    try {
      await fn()
    } catch (err) {
      setProblem((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const save = () =>
    run(async () => {
      if (!detail || !form) return
      const r = detailPatch(detail.task, form)
      if (!r.ok) return setProblem(r.error)
      if (isEmptyPatch(r.patch)) return
      const after = await host.call<Task>('update', id, r.patch)
      onChanged()
      toast(detail.task.recurrence && r.patch.status === 'done' ? `Done · next one ${after.deadline ?? 'later'}` : 'Saved')
    })
  const addNote = () =>
    run(async () => {
      if (!note.trim()) return setProblem('Type a note first.')
      await host.call<Note>('addNote', id, note)
      setNote('')
      onChanged()
    })
  const timer = () =>
    run(async () => {
      if (!detail) return
      if (detail.timing) {
        await host.call('stopTimer')
        toast('Timer stopped')
      } else if (!(await startTimer(host, id))) return
      onChanged()
    })

  const today = toLocalDateString()
  const dirty = detail && form ? (() => {
    const r = detailPatch(detail.task, form)
    return !r.ok || !isEmptyPatch(r.patch)
  })() : false
  const t = detail?.task
  return (
    <div className="detail" role="dialog" aria-label="Item detail">
      <div className="detail-head">
        <button className="small" onClick={props.onClose}>
          ‹ Back
        </button>
        {t && (
          <span className="muted small">
            {LEVEL_LABELS[t.level]} · <span className="num">{itemNumber(t.id)}</span>
          </span>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      {!error && (!detail || !form || !t) && <p className="muted">Loading…</p>}
      {detail && form && t && (
        <div className="screen">
          {detail.ancestors.length > 0 && <div className="path">{detail.ancestors.map((a) => a.title).join(' › ')}</div>}
          <textarea className="title-edit" rows={2} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} aria-label="Title" />
          <div className="fields">
            <label>
              Status
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as DetailForm['status'] })}>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {STATUS_LABELS[s]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Priority
              <select value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value as DetailForm['priority'] })}>
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {PRIORITY_LABELS[p]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Deadline {form.deadline && <span className="muted small">({dueLabel(form.deadline, today).label})</span>}
              <div className="row">
                <input type="date" value={form.deadline} onChange={(e) => setForm({ ...form, deadline: e.target.value })} />
                {form.deadline && (
                  <button type="button" className="small" onClick={() => setForm({ ...form, deadline: '' })}>
                    Clear
                  </button>
                )}
              </div>
            </label>
          </div>
          {t.recurrence && <p className="muted small">↻ Repeats {t.recurrence}. Marking it done logs today’s occurrence and moves it to the next one.</p>}
          <label>
            Description
            <textarea rows={5} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="No description" />
          </label>
          {problem && <p className="error">{problem}</p>}
          {dirty && (
            <div className="row">
              <button type="button" disabled={busy} onClick={() => setForm(detailForm(t))}>
                Discard
              </button>
              <button type="button" className="primary grow" disabled={busy} onClick={save}>
                Save
              </button>
            </div>
          )}

          <section className="card tight">
            <div className="facts-row">
              {t.children.length > 0 && <span>{percent(t.progress)}% done</span>}
              <span>Tracked {tracked(t.trackedSeconds ?? 0)}</span>
            </div>
            {detail.canTime && (
              <button className={detail.timing ? 'danger' : 'primary'} disabled={busy} onClick={timer}>
                {detail.timing ? '■ Stop timer' : '▶ Start timer'}
              </button>
            )}
          </section>

          <section>
            <h3>
              Notes <span className="count">{detail.notes.length}</span>
            </h3>
            {detail.notes.length === 0 && <p className="muted small">No notes yet.</p>}
            <ul className="notes">
              {detail.notes.map((n) => (
                <li key={n.id}>
                  <div className="muted small">
                    {noteAuthor(n)} · {new Date(n.createdAt).toLocaleString()}
                  </div>
                  <div className="note-text">{n.text}</div>
                </li>
              ))}
            </ul>
            <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note…" aria-label="New note" />
            <button type="button" disabled={busy || !note.trim()} onClick={addNote}>
              Add note
            </button>
          </section>

          {detail.completions.length > 0 && (
            <section>
              <h3>
                Done before <span className="count">{detail.completions.length}</span>
              </h3>
              <ul className="notes">
                {detail.completions
                  .slice(-10)
                  .reverse()
                  .map((c) => (
                    <li key={c.id} className="muted small">
                      {new Date(c.completedAt).toLocaleString()}
                      {c.occurrenceDate ? ` (due ${c.occurrenceDate})` : ''}
                    </li>
                  ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  )
}

/** The running-timer bar above the tabs: whatever runs (also a timer started on the PC), with Stop. */
export function TimerBar(props: BoardActions): React.JSX.Element | null {
  const { host, version, onChanged, toast } = props
  const [running, setRunning] = useState<RunningTimer | null>(null)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let cancelled = false
    host.call<RunningTimer | null>('timer').then(
      (r) => !cancelled && setRunning(r),
      () => undefined
    )
    return () => {
      cancelled = true
    }
  }, [host, version])
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [running])
  const stop = useCallback(async () => {
    try {
      await host.call('stopTimer')
      onChanged()
      toast('Timer stopped')
    } catch (err) {
      toast((err as Error).message)
    }
  }, [host, onChanged, toast])
  if (!running) return null
  const id = running.entry.taskId
  return (
    <div className="timer-bar" role="status">
      <button className="timer-body" onClick={() => id !== null && props.onOpen(id)} disabled={id === null}>
        <span className="timer-dot" aria-hidden />
        <span className="timer-title">{running.entry.title}</span>
        <span className="timer-clock">{clock(elapsedSeconds(running.entry.startedAt, now))}</span>
      </button>
      <button className="small" onClick={stop}>
        Stop
      </button>
    </div>
  )
}
