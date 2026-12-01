// The phone's Time tab (Forge #360): today's and this week's totals, start / stop the timer on any
// item, and this week's entries with their start / end editable. Kept deliberately small (the PC's
// Time page is being reworked in #354). Every read and write is a DbHost method running the shared
// TimeRepository in the worker, so it works offline and syncs like the rest of the board.
import { useEffect, useMemo, useState } from 'react'
import type { PhoneTimeView } from '../db/host.ts'
import type { TaskNode, TimeEntryWithPath } from '../../shared/db/model.ts'
import { toLocalDateString } from '../../shared/db/dates.ts'
import { clock, elapsedSeconds, tracked } from './detail.ts'
import { dueLabel, longDay } from './board.ts'
import { entriesByDay, entryForm, entrySpan, hhmm, entryTimes, recentItems, searchItems, sinceSeconds, timerItems, type EntryForm, type TimerItem } from './time.ts'
import { startTimer } from './Detail.tsx'
import type { BoardActions } from './Board.tsx'

export function TimeScreen(props: BoardActions): React.JSX.Element {
  const { host, version, onChanged, toast } = props
  const [view, setView] = useState<PhoneTimeView | null>(null)
  const [items, setItems] = useState<TimerItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [editing, setEditing] = useState<TimeEntryWithPath | null>(null)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let cancelled = false
    Promise.all([host.call<PhoneTimeView>('timeView', toLocalDateString()), host.call<TaskNode[]>('tree', 'active')])
      .then(([v, forest]) => {
        if (cancelled) return
        setView(v)
        setItems(timerItems(forest))
        setError(null)
      })
      .catch((err: Error) => !cancelled && setError(err.message))
    return () => {
      cancelled = true
    }
  }, [host, version])
  useEffect(() => {
    if (!view?.running) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [view?.running])
  const recent = useMemo(() => (view ? recentItems(view.entries, items) : []), [view, items])

  const start = async (id: number) => {
    try {
      if (await startTimer(host, id)) {
        setPicking(false)
        onChanged()
      }
    } catch (err) {
      toast((err as Error).message)
    }
  }
  const stop = async () => {
    try {
      await host.call('stopTimer')
      onChanged()
      toast('Timer stopped')
    } catch (err) {
      toast((err as Error).message)
    }
  }

  if (error) return <p className="error">{error}</p>
  if (!view) return <p className="muted">Loading…</p>
  // The totals were computed at `view.at`; a running timer keeps adding to both.
  const extra = view.running ? sinceSeconds(view.at, now) : 0
  const running = view.running
  return (
    <div className="screen">
      <div className="screen-head">
        <h2>Time</h2>
        <span className="muted">{longDay(view.today)}</span>
      </div>
      <section className="card tight">
        <div className="totals">
          <div>
            <div className="muted small">Today</div>
            <div className="total">{tracked(view.todaySeconds + extra)}</div>
          </div>
          <div>
            <div className="muted small">This week</div>
            <div className="total">{tracked(view.weekSeconds + extra)}</div>
          </div>
        </div>
        {running ? (
          <div className="row">
            <div className="grow">
              <div className="item-title">{running.entry.title}</div>
              <div className="muted small">
                Since {hhmm(running.entry.startedAt)} · {clock(elapsedSeconds(running.entry.startedAt, now))}
              </div>
            </div>
            <button className="danger" onClick={stop}>
              ■ Stop
            </button>
          </div>
        ) : (
          <p className="muted small">No timer running.</p>
        )}
        <button className="primary" onClick={() => setPicking(true)}>
          ▶ Start timer on…
        </button>
        {recent.length > 0 && (
          <div className="recent">
            {recent.map((it) => (
              <button key={it.id} className="small" disabled={running?.entry.taskId === it.id} onClick={() => start(it.id)}>
                ▶ {it.title}
              </button>
            ))}
          </div>
        )}
      </section>

      <section>
        <h3>This week</h3>
        {view.entries.length === 0 && <p className="muted small">No time tracked this week yet.</p>}
        {entriesByDay(view.entries).map((d) => (
          <div key={d.date}>
            <div className="day">
              {d.date === view.today ? 'Today' : dueLabel(d.date, view.today).label} · {tracked(d.seconds + (d.date === view.today ? extra : 0))}
            </div>
            <ul className="list">
              {d.entries.map((e) => (
                <li key={e.id} className="item">
                  <button className="item-body" onClick={() => setEditing(e)}>
                    <div className="item-title">{e.title}</div>
                    <div className="item-meta">
                      <span>{entrySpan(e)}</span>
                      {e.path.length > 1 && <span className="path">{e.path.slice(1, -1).join(' › ')}</span>}
                    </div>
                  </button>
                  <span className="due">{e.endedAt ? tracked(e.seconds) : clock(elapsedSeconds(e.startedAt, now))}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>

      {picking && <ItemPicker items={items} onPick={start} onClose={() => setPicking(false)} />}
      {editing && <EntryEditor {...props} entry={editing} onClose={() => setEditing(null)} />}
    </div>
  )
}

/** Bottom sheet: search every open item (not visions) and start the timer on one. */
function ItemPicker({ items, onPick, onClose }: { items: TimerItem[]; onPick: (id: number) => void; onClose: () => void }): React.JSX.Element {
  const [query, setQuery] = useState('')
  const hits = searchItems(items, query)
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Start timer on">
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search items…" aria-label="Search items" autoFocus />
        <ul className="list picker">
          {hits.map((it) => (
            <li key={it.id}>
              <button className="item-body pick" onClick={() => onPick(it.id)}>
                <div className="item-title">{it.title}</div>
                {it.path && <div className="item-meta path">{it.path}</div>}
              </button>
            </li>
          ))}
          {hits.length === 0 && <li className="muted small">No open item matches.</li>}
        </ul>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  )
}

/** Bottom sheet: fix an entry's start and end (the running timer has only a start). */
function EntryEditor(props: BoardActions & { entry: TimeEntryWithPath; onClose: () => void }): React.JSX.Element {
  const { host, onChanged, toast, entry, onClose } = props
  const [form, setForm] = useState<EntryForm>(() => entryForm(entry))
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    const r = entryTimes(entry, form)
    if (!r.ok) return setProblem(r.error)
    if (Object.keys(r.times).length === 0) return onClose()
    setBusy(true)
    try {
      await host.call<TimeEntryWithPath>('editEntry', entry.id, r.times)
      onChanged()
      toast('Saved')
      onClose()
    } catch (err) {
      setProblem((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <form className="sheet" onClick={(e) => e.stopPropagation()} onSubmit={save} aria-label="Edit time entry">
        <div className="item-title">{entry.title}</div>
        <label>
          Start
          <input type="datetime-local" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} />
        </label>
        {entry.endedAt ? (
          <label>
            End
            <input type="datetime-local" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} />
          </label>
        ) : (
          <p className="muted small">Still running: stop it to set an end.</p>
        )}
        {problem && <p className="error">{problem}</p>}
        <div className="row">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary grow" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </div>
  )
}
