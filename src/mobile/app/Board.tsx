// The phone's board screens (Forge #306): Today, the task tree, quick add, complete / reopen. Every
// read and write goes through DbHost in the database worker (the shared TaskRepository), so the
// rules are the PC's and everything works offline: writes wait in the outbox until the next sync.
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { HostClient } from '../db/protocol.ts'
import type { QuickAddInput } from '../db/host.ts'
import type { GoalStatus, Task, TaskNode, TaskWithPath, TodayView } from '../../shared/db/model.ts'
import { toLocalDateString } from '../../shared/db/dates.ts'
import {
  defaultExpanded,
  dueFromChoice,
  dueLabel,
  groupByDate,
  itemNumber,
  longDay,
  openDescendants,
  parentOptions,
  percent,
  pickParent,
  quickAddInput,
  todayCount,
  treeRows,
  type DueChoice
} from './board.ts'

const EXPANDED_KEY = 'forge:mobile:expanded'
const LAST_PARENT_KEY = 'forge:mobile:lastParent'

const load = (key: string): string | null => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
const save = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* private mode: kept for this visit only */
  }
}

export interface BoardActions {
  host: HostClient
  /** Bumped after every write and every sync that pulled something: screens reload */
  version: number
  /** A write happened: refresh the status chip and schedule a sync */
  onChanged: () => void
  /** Show a short message, optionally with an Undo */
  toast: (text: string, undo?: () => void) => void
  /** Open an item's detail screen (Forge #307) */
  onOpen: (id: number) => void
}

/** Complete (asking first when open sub-items would be closed too) and reopen, shared by both screens. */
function useCompletion({ host, onChanged, toast }: BoardActions) {
  const complete = useCallback(
    async (item: Task, openBelow = 0) => {
      let cascade = false
      if (openBelow > 0) {
        if (!confirm(`“${item.title}” has ${openBelow} open item${openBelow === 1 ? '' : 's'} under it. Mark ${openBelow === 1 ? 'it' : 'them'} done too?`)) return
        cascade = true
      }
      try {
        const after = await host.call<Task>('complete', item.id, cascade)
        onChanged()
        if (item.recurrence) toast(`Done · next one ${after.deadline ?? 'later'}`)
        else
          toast('Marked done', async () => {
            await host.call<Task>('reopen', item.id)
            onChanged()
          })
      } catch (err) {
        toast((err as Error).message)
      }
    },
    [host, onChanged, toast]
  )
  const reopen = useCallback(
    async (item: Task) => {
      try {
        await host.call<Task>('reopen', item.id)
        onChanged()
        toast('Reopened')
      } catch (err) {
        toast((err as Error).message)
      }
    },
    [host, onChanged, toast]
  )
  return { complete, reopen }
}

function Check({ done, onToggle, label }: { done: boolean; onToggle: () => void; label: string }): React.JSX.Element {
  return (
    <button className={`check ${done ? 'on' : ''}`} onClick={onToggle} aria-label={done ? `Reopen ${label}` : `Mark ${label} done`} aria-pressed={done}>
      {done ? '✓' : ''}
    </button>
  )
}

function Due({ deadline, today }: { deadline: string | null; today: string }): React.JSX.Element | null {
  if (!deadline) return null
  const d = dueLabel(deadline, today)
  return <span className={`due ${d.tone}`}>{d.label}</span>
}

function ItemRow({ item, today, onToggle, onOpen, sub }: { item: Task; today: string; onToggle: () => void; onOpen: (id: number) => void; sub?: string }): React.JSX.Element {
  const done = item.status === 'done'
  return (
    <li className={`item ${done ? 'done' : ''}`}>
      <Check done={done} onToggle={onToggle} label={item.title} />
      <button className="item-body" onClick={() => onOpen(item.id)}>
        <div className="item-title">
          {item.priority === 'urgent' || item.priority === 'high' ? <span className={`prio ${item.priority}`} aria-label={item.priority} /> : null}
          {item.title}
        </div>
        <div className="item-meta">
          <span className="num">{itemNumber(item.id)}</span>
          {sub && <span className="path">{sub}</span>}
          {item.recurrence && <span className="tag">↻ {item.recurrence}</span>}
          {item.status !== 'todo' && item.status !== 'done' && <span className="tag">{item.status.replace('_', ' ')}</span>}
        </div>
      </button>
      <Due deadline={done ? null : item.deadline} today={today} />
    </li>
  )
}

// ---------- Today ----------

export function TodayScreen(props: BoardActions): React.JSX.Element {
  const { host, version } = props
  const [view, setView] = useState<TodayView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { complete, reopen } = useCompletion(props)
  useEffect(() => {
    let cancelled = false
    host
      .call<TodayView>('today', toLocalDateString())
      .then((v) => !cancelled && (setView(v), setError(null)))
      .catch((err: Error) => !cancelled && setError(err.message))
    return () => {
      cancelled = true
    }
  }, [host, version])
  if (error) return <p className="error">{error}</p>
  if (!view) return <p className="muted">Loading…</p>
  const toggle = (t: Task) => (t.status === 'done' ? reopen(t) : complete(t))
  const path = (t: TaskWithPath) => t.path.slice(1).join(' › ')
  return (
    <div className="screen">
      <div className="screen-head">
        <h2>Today</h2>
        <span className="muted">{longDay(view.today)}</span>
      </div>
      {todayCount(view) === 0 && <p className="empty">Nothing due in the next 7 days. Quick add (+) puts something on the board.</p>}
      {view.goals.length > 0 && (
        <section>
          <h3>Daily minimums</h3>
          {view.goals.map((g) => (
            <Goal key={g.goal.id} goal={g} today={view.today} onToggle={toggle} onOpen={props.onOpen} />
          ))}
        </section>
      )}
      <Section title="Overdue" tone="overdue" items={view.overdue} today={view.today} onToggle={toggle} onOpen={props.onOpen} path={path} />
      <Section title="Due today" tone="today" items={view.dueToday} today={view.today} onToggle={toggle} onOpen={props.onOpen} path={path} />
      {view.upcoming.length > 0 && (
        <section>
          <h3>Next 7 days</h3>
          {groupByDate(view.upcoming).map((g) => (
            <div key={g.date}>
              <div className="day">{dueLabel(g.date, view.today).label}</div>
              <ul className="list">
                {g.items.map((t) => (
                  <ItemRow key={t.id} item={t} today={view.today} onToggle={() => toggle(t)} onOpen={props.onOpen} sub={path(t)} />
                ))}
              </ul>
            </div>
          ))}
        </section>
      )}
    </div>
  )
}

function Section(props: {
  title: string
  tone: string
  items: TaskWithPath[]
  today: string
  onToggle: (t: Task) => void
  onOpen: (id: number) => void
  path: (t: TaskWithPath) => string
}): React.JSX.Element | null {
  if (props.items.length === 0) return null
  return (
    <section>
      <h3 className={props.tone}>
        {props.title} <span className="count">{props.items.length}</span>
      </h3>
      <ul className="list">
        {props.items.map((t) => (
          <ItemRow key={t.id} item={t} today={props.today} onToggle={() => props.onToggle(t)} onOpen={props.onOpen} sub={props.path(t)} />
        ))}
      </ul>
    </section>
  )
}

function Goal({ goal, today, onToggle, onOpen }: { goal: GoalStatus; today: string; onToggle: (t: Task) => void; onOpen: (id: number) => void }): React.JSX.Element {
  const done = Math.min(goal.doneToday, goal.dailyMinimum)
  return (
    <div className={`goal ${goal.metToday ? 'met' : ''}`}>
      <div className="goal-head">
        <div className="goal-title">{goal.goal.title}</div>
        <div className="goal-count">
          {goal.doneToday} of {goal.dailyMinimum}
        </div>
      </div>
      <div className="bar" aria-hidden>
        <span style={{ width: `${(done / goal.dailyMinimum) * 100}%` }} />
      </div>
      <div className="item-meta">
        {goal.streak > 0 && <span>🔥 {goal.streak} day{goal.streak === 1 ? '' : 's'}</span>}
        <span>{goal.remaining} left</span>
        {goal.projectedFinish && <span>done by {dueLabel(goal.projectedFinish, today).label}</span>}
        {goal.behind && goal.requiredPace && <span className="due overdue">needs {goal.requiredPace}/day</span>}
      </div>
      <ul className="list">
        {goal.todayItems.map((t) => (
          <ItemRow key={t.id} item={t} today={today} onToggle={() => onToggle(t)} onOpen={onOpen} sub={t.path.join(' › ')} />
        ))}
      </ul>
    </div>
  )
}

// ---------- Task tree ----------

export function TreeScreen(props: BoardActions & { onAddUnder: (parentId: number) => void }): React.JSX.Element {
  const { host, version } = props
  const [showDone, setShowDone] = useState(false)
  const [forest, setForest] = useState<TaskNode[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<number> | null>(() => {
    const saved = load(EXPANDED_KEY)
    try {
      return saved ? new Set(JSON.parse(saved) as number[]) : null
    } catch {
      return null
    }
  })
  const { complete, reopen } = useCompletion(props)
  useEffect(() => {
    let cancelled = false
    host
      .call<TaskNode[]>('tree', showDone ? 'all' : 'active')
      .then((f) => {
        if (cancelled) return
        setForest(f)
        setError(null)
        setExpanded((e) => e ?? defaultExpanded(f))
      })
      .catch((err: Error) => !cancelled && setError(err.message))
    return () => {
      cancelled = true
    }
  }, [host, version, showDone])
  const toggleOpen = (id: number) =>
    setExpanded((e) => {
      const next = new Set(e ?? [])
      if (next.has(id)) next.delete(id)
      else next.add(id)
      save(EXPANDED_KEY, JSON.stringify([...next]))
      return next
    })
  const rows = useMemo(() => (forest && expanded ? treeRows(forest, expanded) : []), [forest, expanded])
  if (error) return <p className="error">{error}</p>
  if (!forest) return <p className="muted">Loading…</p>
  const today = toLocalDateString()
  return (
    <div className="screen">
      <div className="screen-head">
        <h2>Tasks</h2>
        <label className="switch">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
          Show done
        </label>
      </div>
      {forest.length === 0 && <p className="empty">The board is empty here. It arrives with the first sync from the PC.</p>}
      <ul className="tree">
        {rows.map(({ node, depth, hasChildren, expanded: open }) => {
          const done = node.status === 'done'
          const context = node.isContext === true
          return (
            <li key={node.id} className={`node lvl-${node.level} ${done ? 'done' : ''} ${context ? 'context' : ''}`} style={{ paddingLeft: 4 + depth * 14 }}>
              <button className="twisty" onClick={() => hasChildren && toggleOpen(node.id)} aria-label={open ? 'Collapse' : 'Expand'} disabled={!hasChildren}>
                {hasChildren ? (open ? '▾' : '▸') : ''}
              </button>
              {node.level === 'vision' ? (
                <span className="check-spacer" />
              ) : (
                <Check done={done} onToggle={() => (done ? reopen(node) : complete(node, openDescendants(node)))} label={node.title} />
              )}
              <button className="node-body" onClick={() => props.onOpen(node.id)}>
                <span className="node-title">{node.title}</span>
                <span className="item-meta">
                  <span className="num">{itemNumber(node.id)}</span>
                  {hasChildren && <span>{percent(node.progress)}%</span>}
                  {!done && node.deadline && <Due deadline={node.deadline} today={today} />}
                </span>
                {hasChildren && (
                  <span className="bar thin" aria-hidden>
                    <span style={{ width: `${percent(node.progress)}%` }} />
                  </span>
                )}
              </button>
              {node.level !== 'microtask' && node.level !== 'vision' && !done && (
                <button className="add-under" onClick={() => props.onAddUnder(node.id)} aria-label={`Add under ${node.title}`}>
                  +
                </button>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

// ---------- Quick add ----------

export function QuickAdd(props: BoardActions & { parentId: number | null; onClose: () => void }): React.JSX.Element {
  const { host } = props
  const [forest, setForest] = useState<TaskNode[] | null>(null)
  const [title, setTitle] = useState('')
  const [parentId, setParentId] = useState<number | null>(null)
  const [due, setDue] = useState<DueChoice>('none')
  const [picked, setPicked] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    void host.call<TaskNode[]>('tree', 'active').then((f) => {
      setForest(f)
      const last = Number(load(LAST_PARENT_KEY)) || null
      setParentId(pickParent(parentOptions(f), props.parentId, last))
    })
  }, [host, props.parentId])
  const options = useMemo(() => (forest ? parentOptions(forest) : []), [forest])
  const today = toLocalDateString()
  const submit = async (e: React.FormEvent, again: boolean) => {
    e.preventDefault()
    const r = quickAddInput(title, parentId, dueFromChoice(due, today, picked))
    if (!r.ok) return setProblem(r.error)
    setBusy(true)
    try {
      const input: QuickAddInput = r.input
      await host.call<Task>('quickAdd', input)
      save(LAST_PARENT_KEY, String(r.input.parentId))
      props.onChanged()
      props.toast(`Added “${r.input.title}”`)
      if (again) {
        setTitle('')
        setProblem(null)
      } else props.onClose()
    } catch (err) {
      setProblem((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const chosen = options.find((o) => o.id === parentId)
  return (
    <div className="sheet-backdrop" onClick={props.onClose}>
      <form className="sheet" onClick={(e) => e.stopPropagation()} onSubmit={(e) => submit(e, false)}>
        <div className="screen-head">
          <h2>Quick add</h2>
          <button type="button" className="small" onClick={props.onClose}>
            Close
          </button>
        </div>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What needs doing?" autoFocus enterKeyHint="done" />
        <label>
          Under {chosen && <span className="muted small">(becomes a {chosen.childLevel})</span>}
          <select value={parentId ?? ''} onChange={(e) => setParentId(Number(e.target.value) || null)} disabled={!forest}>
            {options.length === 0 && <option value="">Nothing to add under yet</option>}
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <div className="choices" role="radiogroup" aria-label="Due">
          {(['none', 'today', 'tomorrow', 'date'] as const).map((c) => (
            <button type="button" key={c} role="radio" aria-checked={due === c} className={due === c ? 'on' : ''} onClick={() => setDue(c)}>
              {c === 'none' ? 'No date' : c === 'today' ? 'Today' : c === 'tomorrow' ? 'Tomorrow' : 'Pick…'}
            </button>
          ))}
        </div>
        {due === 'date' && <input type="date" value={picked} min={today} onChange={(e) => setPicked(e.target.value)} />}
        {problem && <p className="error">{problem}</p>}
        <div className="row">
          <button type="button" disabled={busy} onClick={(e) => submit(e as unknown as React.FormEvent, true)}>
            Add another
          </button>
          <button type="submit" className="primary grow" disabled={busy}>
            Add
          </button>
        </div>
      </form>
    </div>
  )
}
