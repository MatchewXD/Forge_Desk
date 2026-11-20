// Forge #182: free-text timer bar, time categories (Clockify client › project) with a one-at-a-time
// linking screen, and the "Lifetime" cards. All rules live in TimeRepository; this is UI only.
import { useEffect, useMemo, useState } from 'react'
import {
  LEVEL_LABELS,
  TIMER_LEVELS,
  formatDuration,
  formatHours,
  lifetimeMark,
  type LifetimeNode,
  type LifetimeTime,
  type Level,
  type TaskNode,
  type TimeCategory
} from '@shared/db/model.ts'
import { useForge } from '../store'

const api = window.forge

export interface ItemOption {
  id: number
  level: Level
  title: string
  /** "Project › Milestone" above it (vision left out) */
  path: string
  depth: number
}

/** Every item a timer can run on (projects and below), in tree order, from the active and completed trees. */
export function useTimerItems(): ItemOption[] {
  const forge = useForge()
  return useMemo(() => {
    const out: ItemOption[] = []
    const seen = new Set<number>()
    const walk = (nodes: TaskNode[], path: string[], depth: number): void => {
      for (const n of nodes) {
        const timer = TIMER_LEVELS.includes(n.level)
        if (timer && !seen.has(n.id)) {
          seen.add(n.id)
          out.push({ id: n.id, level: n.level, title: n.title, path: path.join(' › '), depth })
        }
        walk(n.children, timer ? [...path, n.title] : path, timer ? depth + 1 : depth)
      }
    }
    walk(forge.tree, [], 0)
    walk(forge.completed, [], 0)
    return out
  }, [forge.tree, forge.completed])
}

/** <select> of timer-level items, indented by depth. */
export function ItemSelect(props: {
  value: number | null
  items: ItemOption[]
  emptyLabel: string
  onChange: (id: number | null) => void
  ariaLabel?: string
}): React.JSX.Element {
  return (
    <select value={props.value ?? ''} onChange={(e) => props.onChange(e.target.value ? Number(e.target.value) : null)} aria-label={props.ariaLabel}>
      <option value="">{props.emptyLabel}</option>
      {props.items.map((i) => (
        <option key={i.id} value={i.id}>
          {'  '.repeat(i.depth)}
          {i.title}
          {i.level !== 'project' ? ` (${LEVEL_LABELS[i.level].toLowerCase()})` : ''}
        </option>
      ))}
    </select>
  )
}

export function useTimeCategories(): { categories: TimeCategory[]; reload: () => void } {
  const forge = useForge()
  const [categories, setCategories] = useState<TimeCategory[]>([])
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    api.time
      .categories()
      .then((c) => live && setCategories(c))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [forge.version, tick])
  return { categories, reload: () => setTick((t) => t + 1) }
}

const categoryText = (c: { client: string; name: string }): string => (c.client ? `${c.client} › ${c.name}` : c.name)

/**
 * Clockify-style timer bar: "What are you working on?" plus an item, an existing client › project,
 * or a new client › project typed in.
 */
export function FreeTimerBar(): React.JSX.Element {
  const forge = useForge()
  const items = useTimerItems()
  const { categories } = useTimeCategories()
  const [note, setNote] = useState('')
  // 'i:<id>' item, 'c:<id>' category, 'new' = type a client › project
  const [target, setTarget] = useState('')
  const [client, setClient] = useState('')
  const [project, setProject] = useState('')
  const [error, setError] = useState<string | null>(null)

  const start = async (): Promise<void> => {
    setError(null)
    const input =
      target.startsWith('i:')
        ? { taskId: Number(target.slice(2)) }
        : target.startsWith('c:')
          ? { categoryId: Number(target.slice(2)) }
          : target === 'new'
            ? { client, project }
            : {}
    if (!('taskId' in input) && !('categoryId' in input) && !(target === 'new' && project.trim())) {
      return setError(target === 'new' ? 'Type a project name.' : 'Pick an item or a client › project.')
    }
    if (await forge.startFreeTimer({ ...input, note })) {
      setNote('')
      if (target === 'new') {
        setTarget('')
        setClient('')
        setProject('')
      }
    }
  }

  return (
    <div className="free-timer">
      <input
        type="text"
        className="free-timer-note"
        placeholder="What are you working on?"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && void start()}
        aria-label="Description"
      />
      <select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Item or client › project">
        <option value="">Item or client › project…</option>
        {categories.length > 0 && (
          <optgroup label="Clients › projects">
            {categories.map((c) => (
              <option key={c.id} value={`c:${c.id}`}>
                {categoryText(c)}
                {c.linkedTitle ? ` → ${c.linkedTitle}` : ''}
              </option>
            ))}
          </optgroup>
        )}
        <optgroup label="Items">
          {items.map((i) => (
            <option key={i.id} value={`i:${i.id}`}>
              {'  '.repeat(i.depth)}
              {i.title}
            </option>
          ))}
        </optgroup>
        <option value="new">+ New client › project…</option>
      </select>
      {target === 'new' && (
        <>
          <input type="text" placeholder="Client (optional)" value={client} onChange={(e) => setClient(e.target.value)} aria-label="Client" />
          <input
            type="text"
            placeholder="Project"
            value={project}
            onChange={(e) => setProject(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void start()}
            aria-label="Project"
          />
        </>
      )}
      <button type="button" className="btn primary" onClick={() => void start()}>
        ▶ Start
      </button>
      {forge.timer && (
        <button type="button" className="btn" onClick={() => void forge.stopTimer()}>
          ■ Stop
        </button>
      )}
      {error && <span className="time-error">{error}</span>}
    </div>
  )
}

/**
 * Clients & projects tab: the one-at-a-time linking screen for unlinked categories, then the full list
 * (link / unlink, rename, delete empty ones).
 */
export function CategoriesTab(props: { onOpenTask: (id: number) => void }): React.JSX.Element {
  const forge = useForge()
  const items = useTimerItems()
  const { categories, reload } = useTimeCategories()
  const [linking, setLinking] = useState(false)
  const [skipped, setSkipped] = useState<number[]>([])
  const [choice, setChoice] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<{ id: number; client: string; name: string } | null>(null)

  const unlinked = categories.filter((c) => c.taskId === null)
  const queue = unlinked.filter((c) => !skipped.includes(c.id)).sort((a, b) => b.seconds - a.seconds)
  const current = queue[0]
  useEffect(() => setChoice(current?.suggestedTaskId ?? null), [current?.id, current?.suggestedTaskId])

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      setError(null)
      await fn()
      reload()
      await forge.refresh()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const byClient = new Map<string, TimeCategory[]>()
  for (const c of categories) {
    const list = byClient.get(c.client) ?? []
    list.push(c)
    byClient.set(c.client, list)
  }

  return (
    <section className="today-section">
      <p className="muted small-print">
        Clockify clients and projects (and ones typed into the timer) are kept here as categories, so the history
        doesn't flood the board. Link one to an item to roll its time up there; unlinked time still counts in
        reports under its own name.
      </p>
      {error && <p className="time-error">{error}</p>}
      {linking ? (
        <div className="link-card">
          {current ? (
            <>
              <p className="muted">
                {unlinked.length - queue.length + 1} of {unlinked.length} unlinked
              </p>
              <h3>{current.name}</h3>
              <p className="muted">
                {current.client ? `${current.client} · ` : ''}
                {current.entryCount} entr{current.entryCount === 1 ? 'y' : 'ies'} · {formatHours(current.seconds)}
                {current.firstAt && ` · ${new Date(current.firstAt).toLocaleDateString()} – ${new Date(current.lastAt!).toLocaleDateString()}`}
              </p>
              <label className="field">
                <span>Roll this time up to</span>
                <ItemSelect value={choice} items={items} emptyLabel="Choose an item…" onChange={setChoice} />
              </label>
              {current.suggestedTaskId !== null && choice === current.suggestedTaskId && (
                <p className="muted small-print">Suggested: an item with the same title.</p>
              )}
              <div className="modal-actions">
                <button type="button" className="btn ghost" onClick={() => setLinking(false)}>
                  Done for now
                </button>
                <span className="spacer" />
                <button type="button" className="btn" onClick={() => setSkipped([...skipped, current.id])}>
                  Keep unlinked
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={choice === null}
                  onClick={() => void act(() => api.time.updateCategory(current.id, { taskId: choice }))}
                >
                  Link, next
                </button>
              </div>
            </>
          ) : (
            <>
              <p>Every category has been looked at. {unlinked.length > 0 && `${unlinked.length} stay unlinked.`}</p>
              <div className="modal-actions">
                <button type="button" className="btn primary" onClick={() => setLinking(false)}>
                  Done
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="toolbar">
          <button
            type="button"
            className="btn primary"
            disabled={unlinked.length === 0}
            onClick={() => {
              setSkipped([])
              setLinking(true)
            }}
          >
            Link unlinked categories ({unlinked.length})
          </button>
        </div>
      )}

      {categories.length === 0 ? (
        <p className="muted section-empty">No categories yet. Import from Clockify, or start a timer on a new client › project.</p>
      ) : (
        [...byClient].map(([client, list]) => (
          <div key={client} className="category-group">
            <h3 className="category-client">
              {client || '(No client)'}{' '}
              <span className="muted">· {formatHours(list.reduce((s, c) => s + c.seconds, 0))}</span>
            </h3>
            <table className="time-table">
              <tbody>
                {list.map((c) => (
                  <tr key={c.id}>
                    <td>
                      {renaming?.id === c.id ? (
                        <span className="category-rename">
                          <input value={renaming.client} placeholder="Client" onChange={(e) => setRenaming({ ...renaming, client: e.target.value })} aria-label="Client" />
                          <input value={renaming.name} placeholder="Project" onChange={(e) => setRenaming({ ...renaming, name: e.target.value })} aria-label="Project" />
                          <button
                            type="button"
                            className="btn primary small"
                            onClick={() =>
                              void act(async () => {
                                await api.time.updateCategory(c.id, { client: renaming.client, name: renaming.name })
                                setRenaming(null)
                              })
                            }
                          >
                            Save
                          </button>
                          <button type="button" className="btn ghost small" onClick={() => setRenaming(null)}>
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <>
                          <div className="time-table-item">{c.name}</div>
                          <div className="muted time-table-path">
                            {c.source === 'clockify' ? 'Clockify' : 'Timer'} · {c.entryCount} entr{c.entryCount === 1 ? 'y' : 'ies'}
                          </div>
                        </>
                      )}
                    </td>
                    <td>
                      <ItemSelect
                        value={c.taskId}
                        items={items}
                        emptyLabel="Not linked"
                        ariaLabel={`Link ${c.name}`}
                        onChange={(id) => void act(() => api.time.updateCategory(c.id, { taskId: id }))}
                      />
                      {c.taskId !== null && (
                        <button type="button" className="link-btn small-print" onClick={() => props.onOpenTask(c.taskId!)}>
                          Open
                        </button>
                      )}
                    </td>
                    <td className="num nowrap">{formatDuration(c.seconds)}</td>
                    <td className="time-table-actions">
                      <button type="button" className="icon-btn" title="Rename" onClick={() => setRenaming({ id: c.id, client: c.client, name: c.name })}>
                        ✎
                      </button>
                      {c.entryCount === 0 && (
                        <button type="button" className="icon-btn" title="Delete" onClick={() => void act(() => api.time.deleteCategory(c.id))}>
                          ×
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))
      )}
    </section>
  )
}

/** Progress towards the next hour mark ("100h reached · 118h to 250h"). */
function Mark(props: { seconds: number }): React.JSX.Element {
  const m = lifetimeMark(props.seconds)
  const hours = props.seconds / 3600
  return (
    <div className="lifetime-mark" title={m.next ? `${Math.ceil(m.next - hours)}h to ${m.next}h` : 'Every mark reached'}>
      {m.reached !== null && <span className="lifetime-badge">{m.reached}h</span>}
      <span className="lifetime-mark-bar">
        <span style={{ width: `${Math.round(m.progress * 100)}%` }} />
      </span>
      <span className="muted lifetime-mark-next">{m.next ? `${m.next}h` : '★'}</span>
    </div>
  )
}

/** "website 123h, videos 9h" */
function breakdown(children: { title: string; seconds: number }[], limit = 4): string {
  const shown = children.slice(0, limit).map((c) => `${c.title} ${formatHours(c.seconds)}`)
  if (children.length > limit) shown.push(`+${children.length - limit} more`)
  return shown.join(', ')
}

function LifetimeCard(props: { node: LifetimeNode; onOpenTask: (id: number) => void; big?: boolean }): React.JSX.Element {
  const n = props.node
  const max = Math.max(1, ...n.children.map((c) => c.seconds))
  return (
    <article className={`lifetime-card${props.big ? ' big' : ''}`}>
      <header>
        <button type="button" className="link-btn lifetime-title" onClick={() => props.onOpenTask(n.taskId)}>
          {n.title}
        </button>
        <span className="muted lifetime-level">{LEVEL_LABELS[n.level]} · lifetime</span>
      </header>
      <div className="lifetime-total">{formatHours(n.seconds)}</div>
      {n.children.length > 0 && <p className="lifetime-breakdown">{breakdown(n.children)}</p>}
      <Mark seconds={n.seconds} />
      {n.children.length > 0 && (
        <div className="time-rows">
          {n.children.slice(0, 6).map((c) => (
            <div key={c.taskId} className="time-row clickable" onClick={() => props.onOpenTask(c.taskId)}>
              <span className="time-row-title">{c.title}</span>
              <span className="time-row-bar">
                <span style={{ width: `${(c.seconds / max) * 100}%` }} />
              </span>
              <span className="time-row-secs">{formatHours(c.seconds)}</span>
            </div>
          ))}
        </div>
      )}
      {n.byWorkType.some((t) => t.workTypeId !== null) && (
        <p className="muted small-print">
          {n.byWorkType
            .slice(0, 4)
            .map((t) => `${t.name} ${formatHours(t.seconds)}`)
            .join(' · ')}
        </p>
      )}
      {n.firstAt && <p className="muted small-print">Since {new Date(n.firstAt).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}</p>}
    </article>
  )
}

/** Lifetime tab: rewarding all-time cards per vision and project, and per Clockify client. */
export function LifetimeTab(props: { onOpenTask: (id: number) => void }): React.JSX.Element {
  const forge = useForge()
  const [life, setLife] = useState<LifetimeTime | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    api.time
      .lifetime()
      .then((l) => live && setLife(l))
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [forge.version])

  if (error) return <p className="time-error">{error}</p>
  if (!life) return <p className="muted">Loading…</p>
  if (life.entryCount === 0) return <p className="muted section-empty">No time tracked yet. Start a timer or import from Clockify.</p>
  const projects = life.visions.flatMap((v) => v.children).sort((a, b) => b.seconds - a.seconds)
  return (
    <section className="today-section">
      <div className="lifetime-hero">
        <div className="lifetime-total">{formatHours(life.totalSeconds)}</div>
        <div className="muted">
          tracked in total · {life.entryCount} entries
          {life.firstAt && ` since ${new Date(life.firstAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}`}
        </div>
        <Mark seconds={life.totalSeconds} />
      </div>

      <h2 className="section-title">Visions</h2>
      <div className="lifetime-grid">
        {life.visions.map((v) => (
          <LifetimeCard key={v.taskId} node={v} big onOpenTask={props.onOpenTask} />
        ))}
      </div>

      {projects.length > 0 && (
        <>
          <h2 className="section-title">Projects</h2>
          <div className="lifetime-grid">
            {projects.map((p) => (
              <LifetimeCard key={p.taskId} node={p} onOpenTask={props.onOpenTask} />
            ))}
          </div>
        </>
      )}

      {life.clients.length > 0 && (
        <>
          <h2 className="section-title">Clockify clients</h2>
          <div className="lifetime-grid">
            {life.clients.map((c) => {
              const max = Math.max(1, ...c.projects.map((p) => p.seconds))
              return (
                <article key={c.client} className="lifetime-card">
                  <header>
                    <span className="lifetime-title">{c.client || '(No client)'}</span>
                    <span className="muted lifetime-level">Client · lifetime</span>
                  </header>
                  <div className="lifetime-total">{formatHours(c.seconds)}</div>
                  <p className="lifetime-breakdown">{breakdown(c.projects.map((p) => ({ title: p.name, seconds: p.seconds })))}</p>
                  <Mark seconds={c.seconds} />
                  <div className="time-rows">
                    {c.projects.slice(0, 8).map((p) => (
                      <div
                        key={p.categoryId}
                        className={`time-row${p.taskId !== null ? ' clickable' : ''}`}
                        onClick={() => p.taskId !== null && props.onOpenTask(p.taskId)}
                      >
                        <span className="time-row-title">{p.name}</span>
                        <span className="time-row-bar">
                          <span style={{ width: `${(p.seconds / max) * 100}%` }} />
                        </span>
                        <span className="time-row-secs">{formatHours(p.seconds)}</span>
                      </div>
                    ))}
                  </div>
                </article>
              )
            })}
          </div>
        </>
      )}

      {life.unlinked.length > 0 && (
        <p className="muted small-print">
          On no item: {breakdown(life.unlinked, 6)}. Link categories under Clients &amp; projects to count them on the board.
        </p>
      )}
    </section>
  )
}
