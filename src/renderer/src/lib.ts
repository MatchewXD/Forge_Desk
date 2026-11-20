import type { CalendarEvent, TaskNode } from '@shared/db/model.ts'
import { daysBetween, parseLocalDate } from '@shared/db/dates.ts'

export interface IndexedNode {
  node: TaskNode
  parentId: number | null
  depth: number
}

export function indexTree(roots: TaskNode[]): Map<number, IndexedNode> {
  const map = new Map<number, IndexedNode>()
  const walk = (nodes: TaskNode[], parentId: number | null, depth: number): void => {
    for (const n of nodes) {
      map.set(n.id, { node: n, parentId, depth })
      walk(n.children, n.id, depth + 1)
    }
  }
  walk(roots, null, 0)
  return map
}

export function ancestorIds(index: Map<number, IndexedNode>, id: number): number[] {
  const out: number[] = []
  let p = index.get(id)?.parentId ?? null
  while (p != null) {
    out.unshift(p)
    p = index.get(p)?.parentId ?? null
  }
  return out
}

export function countDescendants(n: TaskNode): number {
  return n.children.reduce((sum, c) => sum + 1 + countDescendants(c), 0)
}

export type DeadlineTone = 'overdue' | 'today' | 'soon' | 'later' | 'done'

export function deadlineInfo(
  deadline: string,
  today: string,
  done = false
): { label: string; tone: DeadlineTone } {
  const diff = daysBetween(today, deadline)
  const date = parseLocalDate(deadline)
  const short = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (done) return { label: short, tone: 'done' }
  if (diff < 0) return { label: diff === -1 ? 'Yesterday' : `${-diff}d overdue`, tone: 'overdue' }
  if (diff === 0) return { label: 'Today', tone: 'today' }
  if (diff === 1) return { label: 'Tomorrow', tone: 'soon' }
  if (diff < 7) {
    return { label: date.toLocaleDateString(undefined, { weekday: 'short' }), tone: 'soon' }
  }
  const sameYear = date.getFullYear() === parseLocalDate(today).getFullYear()
  return {
    label: sameYear
      ? short
      : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
    tone: 'later'
  }
}

export function longDate(date: string): string {
  return parseLocalDate(date).toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric'
  })
}

export function pct(progress: number): string {
  return `${Math.round(progress * 100)}%`
}

/** Done items plus logged recurring occurrences in a completed-view tree. */
export function countCompleted(nodes: TaskNode[]): number {
  return nodes.reduce(
    (sum, n) =>
      sum + (n.isContext ? 0 : 1) + (n.completions?.length ?? 0) + countCompleted(n.children),
    0
  )
}

export function formatTimestamp(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

// Per-machine UI conveniences only; all real data lives in SQLite.
export function loadPref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`forge:${key}`)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}
export function savePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(`forge:${key}`, JSON.stringify(value))
  } catch {
    /* ignore */
  }
}

/** "09:05" → "9:05 AM" */
export function formatClock(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

/** How a calendar event reads on a given day: "All day", "9:00 AM – 10:00 AM", "until 1:00 AM". */
export function eventTimeLabel(e: CalendarEvent, day: string): string {
  if (e.allDay || !e.startTime || !e.endTime) return 'All day'
  const starts = e.startDate === day
  const ends = e.endDate === day
  if (starts && ends) return e.startTime === e.endTime ? formatClock(e.startTime) : `${formatClock(e.startTime)} – ${formatClock(e.endTime)}`
  if (starts) return `${formatClock(e.startTime)} →`
  if (ends) return `until ${formatClock(e.endTime)}`
  return 'All day'
}

/** Events that cover `day` (multi-day events show on every day they span). */
export function eventsOn(events: CalendarEvent[], day: string): CalendarEvent[] {
  return events.filter((e) => e.startDate <= day && e.endDate >= day)
}
