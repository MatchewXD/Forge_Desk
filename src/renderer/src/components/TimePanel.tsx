import { useEffect, useState } from 'react'
import { formatDuration, type TaskNode, type TimeEntryWithPath, type WorkType } from '@shared/db/model.ts'
import { toLocalDateString } from '@shared/db/dates.ts'
import { useForge } from '../store'
import { TimerButton, useTimerElapsed } from './Timer'
import { WorkTypeChip, WorkTypeSelect } from './WorkTypes'

const api = window.forge

const pad = (n: number): string => String(n).padStart(2, '0')
const hhmm = (iso: string): string => {
  const d = new Date(iso)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

interface Draft {
  date: string
  start: string
  end: string
  note: string
  /** Override of the item's work type (null = the item's) */
  workTypeId: number | null
}

function draftOf(e: TimeEntryWithPath): Draft {
  return {
    date: toLocalDateString(new Date(e.startedAt)),
    start: hhmm(e.startedAt),
    end: e.endedAt ? hhmm(e.endedAt) : '',
    note: e.note,
    workTypeId: e.workTypeId
  }
}

/** Local date + HH:MM → ISO. An end time before the start means the entry ran past midnight. */
function toRange(d: Draft): { startedAt: string; endedAt: string } {
  const start = new Date(`${d.date}T${d.start}`)
  const end = new Date(`${d.date}T${d.end}`)
  if (end <= start) end.setDate(end.getDate() + 1)
  return { startedAt: start.toISOString(), endedAt: end.toISOString() }
}

/**
 * Detail panel section: timer button, tracked total (with sub-items) and the item's own time,
 * entries with their work type, add/edit/delete.
 */
export function TimePanel(props: { node: TaskNode; workTypes: WorkType[]; itemWorkType: WorkType | null }): React.JSX.Element {
  const { node } = props
  const forge = useForge()
  const [entries, setEntries] = useState<TimeEntryWithPath[]>([])
  const [showAll, setShowAll] = useState(false)
  const [editing, setEditing] = useState<number | 'new' | null>(null)
  const [draft, setDraft] = useState<Draft>({ date: toLocalDateString(), start: '', end: '', note: '', workTypeId: null })
  const [error, setError] = useState<string | null>(null)
  const elapsed = useTimerElapsed()
  const runningHere = forge.timer?.entry.taskId === node.id

  useEffect(() => {
    let live = true
    api.time
      .entries({ underId: node.id, limit: 200 })
      .then((e) => live && setEntries(e))
      .catch(() => live && setEntries([]))
    return () => {
      live = false
    }
  }, [node.id, forge.version])

  useEffect(() => {
    setEditing(null)
    setError(null)
  }, [node.id])

  // The running entry's share is counted live; trackedSeconds was computed at the last refresh.
  const running = forge.timer && entries.find((e) => e.id === forge.timer!.entry.id)
  const live = (running ? elapsed - running.seconds : 0)
  const total = node.trackedSeconds + live
  const own = node.ownTrackedSeconds + (running && running.taskId === node.id ? live : 0)

  const startNew = (): void => {
    const now = new Date()
    const hourAgo = new Date(now.getTime() - 3600_000)
    setDraft({
      date: toLocalDateString(hourAgo),
      start: hhmm(hourAgo.toISOString()),
      end: hhmm(now.toISOString()),
      note: '',
      workTypeId: null
    })
    setEditing('new')
    setError(null)
  }

  const save = async (): Promise<void> => {
    if (!draft.date || !draft.start || (!draft.end && editing === 'new')) return setError('Fill in the date, start and end.')
    try {
      if (editing === 'new') {
        await api.time.addEntry({ taskId: node.id, ...toRange(draft), note: draft.note, workTypeId: draft.workTypeId })
      } else if (typeof editing === 'number') {
        const entry = entries.find((e) => e.id === editing)!
        if (entry.endedAt === null) {
          await api.time.updateEntry(editing, {
            startedAt: new Date(`${draft.date}T${draft.start}`).toISOString(),
            note: draft.note,
            workTypeId: draft.workTypeId
          })
        } else {
          await api.time.updateEntry(editing, { ...toRange(draft), note: draft.note, workTypeId: draft.workTypeId })
        }
      }
      setEditing(null)
      setError(null)
      await forge.refresh()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const remove = async (e: TimeEntryWithPath): Promise<void> => {
    if (!window.confirm(`Delete ${formatDuration(e.seconds)} on “${e.title}”?`)) return
    try {
      await api.time.deleteEntry(e.id)
      await forge.refresh()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const shown = showAll ? entries : entries.slice(0, 8)
  const form = (
    <div className="time-form">
      <input type="date" value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} aria-label="Date" />
      <input type="time" value={draft.start} onChange={(e) => setDraft({ ...draft, start: e.target.value })} aria-label="Start" />
      <span className="muted">–</span>
      <input
        type="time"
        value={draft.end}
        disabled={typeof editing === 'number' && entries.find((e) => e.id === editing)?.endedAt === null}
        onChange={(e) => setDraft({ ...draft, end: e.target.value })}
        aria-label="End"
      />
      <input
        type="text"
        className="time-note-input"
        placeholder="Note (optional)"
        value={draft.note}
        onChange={(e) => setDraft({ ...draft, note: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void save()
          if (e.key === 'Escape') setEditing(null)
        }}
      />
      <WorkTypeSelect
        className="time-type-input"
        value={draft.workTypeId}
        workTypes={props.workTypes}
        inherited={editing === 'new' ? props.itemWorkType : null}
        emptyLabel="Item's work type"
        onChange={(id) => setDraft({ ...draft, workTypeId: id })}
      />
      <button type="button" className="btn primary small" onClick={() => void save()}>
        Save
      </button>
      <button type="button" className="btn ghost small" onClick={() => setEditing(null)}>
        Cancel
      </button>
    </div>
  )

  return (
    <section className="time-panel" aria-label="Time tracking">
      <div className="time-panel-head">
        <span className="field-label">Time</span>
        <span className="time-total" title="Tracked on this item and everything under it">
          {total > 0 ? formatDuration(total) : 'Nothing tracked yet'}
          {runningHere && <span className="timer-dot inline" aria-label="running" />}
        </span>
        {total > 0 && own !== total && (
          <span className="muted time-own" title="Logged directly on this item (the total includes its sub-items)">
            {formatDuration(own)} on this item
          </span>
        )}
        <span className="spacer" />
        <button type="button" className="btn ghost small" onClick={startNew} title="Add time you forgot to track">
          + Add time
        </button>
        <TimerButton task={node} large />
      </div>
      {error && <p className="time-error">{error}</p>}
      {editing === 'new' && form}
      {entries.length > 0 && (
        <ul className="time-entries">
          {shown.map((e) =>
            editing === e.id ? (
              <li key={e.id}>{form}</li>
            ) : (
              <li key={e.id} className={`time-entry${e.endedAt === null ? ' running' : ''}`}>
                <span className="time-entry-date">
                  {new Date(e.startedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                </span>
                <span className="time-entry-range muted">
                  {hhmm(e.startedAt)}–{e.endedAt ? hhmm(e.endedAt) : 'now'}
                </span>
                <span className="time-entry-dur">{e.endedAt ? formatDuration(e.seconds) : formatDuration(elapsed)}</span>
                <span className="time-entry-what" title={[...e.path, e.title].join(' › ')}>
                  {e.taskId !== node.id && <span className="time-entry-item">{e.title}</span>}
                  {e.note && <span className="muted"> {e.note}</span>}
                  {e.source === 'clockify' && <span className="time-src">Clockify</span>}
                  {e.workType && (e.workTypeId !== null || e.taskId !== node.id) && (
                    <WorkTypeChip
                      name={e.workType.name}
                      color={e.workType.color}
                      title={e.workTypeId !== null ? 'Set on this entry' : "The item's work type"}
                    />
                  )}
                </span>
                <button type="button" className="icon-btn" title="Edit" onClick={() => (setDraft(draftOf(e)), setEditing(e.id), setError(null))}>
                  ✎
                </button>
                <button type="button" className="icon-btn" title="Delete" onClick={() => void remove(e)}>
                  ×
                </button>
              </li>
            )
          )}
        </ul>
      )}
      {entries.length > 8 && (
        <button type="button" className="link-btn" onClick={() => setShowAll(!showAll)}>
          {showAll ? 'Show fewer' : `Show all ${entries.length}`}
        </button>
      )}
    </section>
  )
}
