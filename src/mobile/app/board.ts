// The phone's board screens (Forge #306): pure helpers for Today, the task tree and quick add. No
// browser APIs and no rules of their own: the data comes from the shared TaskRepository through
// DbHost; these only shape it for a small screen (labels, which rows show, the parent list).
import { addDays, daysBetween, parseLocalDate } from '../../shared/db/dates.ts'
import { childLevel, type Level, type TaskNode, type TodayView } from '../../shared/db/model.ts'

/** Items made on the phone get a temporary id at or above this until the PC numbers them (sync engine). */
export const PHONE_ID_FLOOR = 1_000_000_000

/** "#123", or "new" for an item the PC hasn't numbered yet. */
export function itemNumber(id: number): string {
  return id >= PHONE_ID_FLOOR ? 'new' : `#${id}`
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** A deadline relative to today: "Today", "Tomorrow", "Yesterday", "3 d overdue", "Fri", "Dec 4". */
export function dueLabel(deadline: string, today: string): { label: string; tone: 'overdue' | 'today' | 'soon' | 'later' } {
  const d = daysBetween(today, deadline)
  if (d === 0) return { label: 'Today', tone: 'today' }
  if (d === -1) return { label: 'Yesterday', tone: 'overdue' }
  if (d < 0) return { label: `${-d} d overdue`, tone: 'overdue' }
  if (d === 1) return { label: 'Tomorrow', tone: 'soon' }
  const date = parseLocalDate(deadline)
  if (d < 7) return { label: WEEKDAYS[date.getDay()], tone: 'soon' }
  const sameYear = deadline.slice(0, 4) === today.slice(0, 4)
  return { label: `${MONTHS[date.getMonth()]} ${date.getDate()}${sameYear ? '' : ` ${date.getFullYear()}`}`, tone: 'later' }
}

/** Long heading for the Today screen: "Friday, November 27". */
export function longDay(date: string): string {
  const d = parseLocalDate(date)
  const day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getDay()]
  const month = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][d.getMonth()]
  return `${day}, ${month} ${d.getDate()}`
}

/** Everything on the Today screen counts as "nothing to do" when this is 0. */
export function todayCount(v: TodayView): number {
  return v.goals.length + v.overdue.length + v.dueToday.length + v.upcoming.length
}

/** Upcoming items grouped by date, in date order (the list is already sorted by the repository). */
export function groupByDate<T extends { deadline: string | null }>(items: readonly T[]): { date: string; items: T[] }[] {
  const out: { date: string; items: T[] }[] = []
  for (const t of items) {
    if (!t.deadline) continue
    const last = out[out.length - 1]
    if (last && last.date === t.deadline) last.items.push(t)
    else out.push({ date: t.deadline, items: [t] })
  }
  return out
}

export interface TreeRow {
  node: TaskNode
  depth: number
  /** Has children to show (in the current view) */
  hasChildren: boolean
  expanded: boolean
}

/** The visible rows of the tree: depth-first, only under expanded items. */
export function treeRows(forest: readonly TaskNode[], expanded: ReadonlySet<number>): TreeRow[] {
  const rows: TreeRow[] = []
  const walk = (list: readonly TaskNode[], depth: number) => {
    for (const node of list) {
      const hasChildren = node.children.length > 0
      const open = hasChildren && expanded.has(node.id)
      rows.push({ node, depth, hasChildren, expanded: open })
      if (open) walk(node.children, depth + 1)
    }
  }
  walk(forest, 0)
  return rows
}

/** First visit: visions and projects open, so the milestones show. */
export function defaultExpanded(forest: readonly TaskNode[]): Set<number> {
  const out = new Set<number>()
  for (const v of forest) {
    out.add(v.id)
    for (const p of v.children) out.add(p.id)
  }
  return out
}

/** Progress as a whole percentage (the repository's 0..1 roll-up). */
export function percent(progress: number): number {
  return Math.round(Math.max(0, Math.min(1, progress)) * 100)
}

/** Open items under a node (any depth): completing it asks first when there are some. */
export function openDescendants(node: TaskNode): number {
  let n = 0
  for (const c of node.children) n += (c.status !== 'done' ? 1 : 0) + openDescendants(c)
  return n
}

export interface ParentOption {
  id: number
  /** "Forge Desk › Phone app" */
  label: string
  level: Level
  /** What a new item under it becomes */
  childLevel: Level
}

/**
 * Where quick add can put a new item: every open item that can have children (not micro-tasks), in
 * tree order, labelled with its path. Visions are left out: a new project is a PC-sized decision.
 */
export function parentOptions(forest: readonly TaskNode[]): ParentOption[] {
  const out: ParentOption[] = []
  const walk = (list: readonly TaskNode[], path: string[]) => {
    for (const n of list) {
      if (n.status === 'done') continue
      const next = childLevel(n.level)
      const here = [...path, n.title]
      if (next && n.level !== 'vision') out.push({ id: n.id, label: here.slice(1).join(' › ') || n.title, level: n.level, childLevel: next })
      walk(n.children, here)
    }
  }
  walk(forest, [])
  return out
}

/** The quick-add parent: the one asked for, else the last one used, else the first milestone, else the first option. */
export function pickParent(options: readonly ParentOption[], wanted: number | null, last: number | null): number | null {
  for (const id of [wanted, last]) if (id != null && options.some((o) => o.id === id)) return id
  return (options.find((o) => o.level === 'milestone') ?? options[0])?.id ?? null
}

export type DueChoice = 'none' | 'today' | 'tomorrow' | 'date'

/** The deadline quick add stores for a choice ("date" = the picked date, if valid). */
export function dueFromChoice(choice: DueChoice, today: string, picked = ''): string | null {
  if (choice === 'today') return today
  if (choice === 'tomorrow') return addDays(today, 1)
  if (choice === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(picked) ? picked : null
  return null
}

/** What quick add sends, or the problem to show. */
export function quickAddInput(
  title: string,
  parentId: number | null,
  due: string | null
): { ok: true; input: { parentId: number; title: string; deadline: string | null } } | { ok: false; error: string } {
  const t = title.trim()
  if (!t) return { ok: false, error: 'Type a title first.' }
  if (parentId == null) return { ok: false, error: 'Pick where it goes.' }
  return { ok: true, input: { parentId, title: t, deadline: due } }
}

/** Open items in a forest (for the tree tab's count). */
export function openCount(forest: readonly TaskNode[]): number {
  let n = 0
  const walk = (list: readonly TaskNode[]) => {
    for (const x of list) {
      if (x.status !== 'done') n++
      walk(x.children)
    }
  }
  walk(forest)
  return n
}
