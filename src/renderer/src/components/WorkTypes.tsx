import { useCallback, useEffect, useState } from 'react'
import { NO_WORK_TYPE, type Task, type WorkType } from '@shared/db/model.ts'
import { useForge } from '../store'

const api = window.forge

/** The editable work-type list; re-read on every data change, and after `reload()`. */
export function useWorkTypes(): { workTypes: WorkType[]; reload: () => Promise<void> } {
  const forge = useForge()
  const [workTypes, setWorkTypes] = useState<WorkType[]>([])
  const reload = useCallback(async () => {
    try {
      setWorkTypes(await api.time.workTypes())
    } catch {
      setWorkTypes([])
    }
  }, [])
  useEffect(() => {
    void reload()
  }, [reload, forge.version])
  return { workTypes, reload }
}

/** The work type an item inherits: the nearest ancestor's (ancestors root first). */
export function inheritedWorkType(ancestors: Pick<Task, 'workTypeId'>[], types: WorkType[]): WorkType | null {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const id = ancestors[i].workTypeId
    const t = id != null ? types.find((w) => w.id === id) : undefined
    if (t) return t
  }
  return null
}

/** Small coloured dot + name. */
export function WorkTypeChip(props: { name: string; color: string; title?: string }): React.JSX.Element {
  return (
    <span className="work-type-chip" title={props.title}>
      <span className="work-type-dot" style={{ background: props.color }} />
      {props.name}
    </span>
  )
}

/**
 * Select for a work type override. `value` null = no override; the empty option then says what is
 * inherited ("Inherit: Video editing", or "No work type").
 */
export function WorkTypeSelect(props: {
  value: number | null
  onChange: (id: number | null) => void
  workTypes: WorkType[]
  inherited: WorkType | null
  /** Label of the empty option when nothing is inherited */
  emptyLabel?: string
  ariaLabel?: string
  className?: string
}): React.JSX.Element {
  const empty = props.inherited ? `Inherit: ${props.inherited.name}` : (props.emptyLabel ?? NO_WORK_TYPE)
  return (
    <select
      className={props.className}
      aria-label={props.ariaLabel ?? 'Work type'}
      value={props.value ?? ''}
      onChange={(e) => props.onChange(e.target.value ? Number(e.target.value) : null)}
    >
      <option value="">{empty}</option>
      {props.workTypes.map((w) => (
        <option key={w.id} value={w.id}>
          {w.name}
        </option>
      ))}
    </select>
  )
}

/** Time page › Work types: rename, recolour, reorder, add and delete. */
export function WorkTypeEditor(): React.JSX.Element {
  const forge = useForge()
  const { workTypes, reload } = useWorkTypes()
  const [names, setNames] = useState<Record<number, string>>({})
  const [newName, setNewName] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => setNames(Object.fromEntries(workTypes.map((w) => [w.id, w.name]))), [workTypes])

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn()
      setError(null)
      await reload()
      await forge.refresh()
    } catch (e) {
      setError((e as Error).message)
      await reload()
    }
  }

  return (
    <section className="today-section work-type-editor">
      <h2 className="section-title">Work types</h2>
      <p className="muted small-print">
        The kind of work, like Clockify's tags. Set one on a project in its detail panel and everything under it counts
        as that; a milestone, task or a single time entry can override it. Deleting a work type makes its items inherit
        again.
      </p>
      {error && <p className="time-error">{error}</p>}
      <ul className="work-type-list">
        {workTypes.map((w, i) => (
          <li key={w.id}>
            <input
              type="color"
              value={w.color}
              aria-label={`Colour of ${w.name}`}
              onChange={(e) => void act(() => api.time.updateWorkType(w.id, { color: e.target.value }))}
            />
            <input
              type="text"
              value={names[w.id] ?? w.name}
              aria-label="Name"
              onChange={(e) => setNames({ ...names, [w.id]: e.target.value })}
              onBlur={() => {
                const v = (names[w.id] ?? '').trim()
                if (v && v !== w.name) void act(() => api.time.updateWorkType(w.id, { name: v }))
                else setNames({ ...names, [w.id]: w.name })
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                if (e.key === 'Escape') setNames({ ...names, [w.id]: w.name })
              }}
            />
            <button
              type="button"
              className="icon-btn"
              title="Move up"
              disabled={i === 0}
              onClick={() => void act(() => api.time.moveWorkType(w.id, i - 1))}
            >
              ↑
            </button>
            <button
              type="button"
              className="icon-btn"
              title="Move down"
              disabled={i === workTypes.length - 1}
              onClick={() => void act(() => api.time.moveWorkType(w.id, i + 1))}
            >
              ↓
            </button>
            <button
              type="button"
              className="icon-btn"
              title="Delete"
              onClick={() => {
                if (window.confirm(`Delete the work type “${w.name}”? Items and entries using it will inherit again.`)) {
                  void act(() => api.time.deleteWorkType(w.id))
                }
              }}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <form
        className="toolbar"
        onSubmit={(e) => {
          e.preventDefault()
          const name = newName.trim()
          if (!name) return
          void act(async () => {
            await api.time.createWorkType({ name })
            setNewName('')
          })
        }}
      >
        <input type="text" placeholder="New work type" value={newName} onChange={(e) => setNewName(e.target.value)} />
        <button type="submit" className="btn" disabled={!newName.trim()}>
          Add
        </button>
      </form>
    </section>
  )
}
