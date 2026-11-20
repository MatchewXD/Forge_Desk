// Timeline model: open items with a deadline, grouped by week, plus the items that have no deadline,
// with the user's calendar events (read-only) listed alongside them.
// Pure module (types + functions over an already-loaded tree): safe to import from the renderer.
import { PRIORITIES, type CalendarEvent, type TaskNode } from './model.ts'
import { addDays, parseLocalDate } from './dates.ts'
import { hasSubItems } from './board.ts'

export interface TimelineItem {
  node: TaskNode
  /** Ancestor titles below the vision, root first (e.g. Project › Milestone) */
  path: string[]
  /** The project this item sits under (a project's own id for a project), if any */
  projectId: number | null
  /** Open sub-items in the full tree (completing the item cascades to these) */
  openDescendants: number
}

export type TimelineGroupKind = 'overdue' | 'this_week' | 'next_week' | 'later'

/** A calendar event as listed on the timeline: once, on `date`. */
export interface TimelineEvent {
  event: CalendarEvent
  /** The day it's listed on: its first day, or today for an event that started earlier and is still on */
  date: string
}

/** One row of a group, in display order: tasks and calendar events interleaved by date. */
export type TimelineEntry =
  | { kind: 'item'; date: string; item: TimelineItem }
  | { kind: 'event'; date: string; event: TimelineEvent }

export interface TimelineGroup {
  kind: TimelineGroupKind
  /** Monday of the week (YYYY-MM-DD); null for the overdue group */
  weekStart: string | null
  /** The group's tasks (no events), by date then priority */
  items: TimelineItem[]
  /** The group's calendar events, by date then time (all-day first) */
  events: TimelineEvent[]
  /** Items and events together: by date; on a day, events first, then the day's items */
  entries: TimelineEntry[]
}

export interface Timeline {
  /**
   * Overdue first, then this week, next week, then one group per later week. Empty groups omitted;
   * a week with only calendar events is a group too (with no items).
   */
  groups: TimelineGroup[]
  /** Open items without a deadline, in tree order (visions left out: they're open-ended by design) */
  noDeadline: TimelineItem[]
  /** Calendar events listed (0 when a project filter hides them) */
  eventCount: number
}

export interface TimelineOptions {
  /** Only items under this project, and the project itself (null/undefined = all projects) */
  projectId?: number | null
  /**
   * Calendar events to list alongside the deadlines (from getCalendarEvents(timelineEventRange())).
   * They belong to no project, so they show only for "All projects". Events that ended before
   * today are left out (there's no overdue for an appointment).
   */
  events?: CalendarEvent[] | null
}

/** How far ahead the Timeline lists calendar events: at least this many weeks after this one. */
export const TIMELINE_EVENT_MIN_WEEKS = 4
/** ...and at most this many days (the calendar service accepts ranges up to 366 days). */
export const TIMELINE_EVENT_MAX_DAYS = 365

/** Monday of the week containing `date` (weeks run Monday to Sunday). */
export function startOfWeek(date: string): string {
  const dow = parseLocalDate(date).getDay() // 0 = Sunday
  return addDays(date, -((dow + 6) % 7))
}

/** Earliest deadline first, then higher priority, then sort order, then id. */
export function compareTimelineItems(a: TaskNode, b: TaskNode): number {
  if (a.deadline !== b.deadline) {
    if (a.deadline == null) return 1
    if (b.deadline == null) return -1
    return a.deadline < b.deadline ? -1 : 1
  }
  const pa = PRIORITIES.indexOf(a.priority)
  const pb = PRIORITIES.indexOf(b.priority)
  if (pa !== pb) return pb - pa
  return a.sortOrder - b.sortOrder || a.id - b.id
}

/**
 * The days to fetch calendar events for: today through the Sunday of the week of the latest open
 * deadline in the tree, but at least TIMELINE_EVENT_MIN_WEEKS weeks after this one and at most
 * TIMELINE_EVENT_MAX_DAYS days. So events cover every week the deadlines reach, plus a month ahead.
 */
export function timelineEventRange(tree: TaskNode[], today: string): { from: string; to: string } {
  let latest = addDays(startOfWeek(today), 7 * TIMELINE_EVENT_MIN_WEEKS)
  const walk = (nodes: TaskNode[]): void => {
    for (const n of nodes) {
      if (!n.isContext && n.status !== 'done' && n.deadline && n.deadline > latest) latest = n.deadline
      walk(n.children)
    }
  }
  walk(tree)
  const to = addDays(startOfWeek(latest), 6)
  const max = addDays(today, TIMELINE_EVENT_MAX_DAYS)
  return { from: today, to: to < max ? to : max }
}

/** Calendar events on one day: all-day first, then by start time, then title. */
function compareEvents(a: CalendarEvent, b: CalendarEvent): number {
  if (a.allDay !== b.allDay) return a.allDay ? -1 : 1
  if (a.start !== b.start) return a.start < b.start ? -1 : 1
  return a.title.localeCompare(b.title)
}

/**
 * Build the timeline from an active tree (getTree({ view: 'active', assignee? })). Context nodes
 * and done items never appear. A recurring task is one node with its current (next) deadline,
 * so it appears once, at its next occurrence. Calendar events (opts.events) are listed once each,
 * on their first day (or today, if they started earlier and are still on).
 */
export function buildTimeline(tree: TaskNode[], today: string, opts: TimelineOptions = {}): Timeline {
  const dated: TimelineItem[] = []
  const noDeadline: TimelineItem[] = []
  const walk = (nodes: TaskNode[], ancestors: TaskNode[], projectId: number | null): void => {
    for (const n of nodes) {
      const pid = n.level === 'project' ? n.id : projectId
      const inProject = opts.projectId == null || pid === opts.projectId
      if (inProject && !n.isContext && n.status !== 'done') {
        const item: TimelineItem = {
          node: n,
          path: ancestors.filter((a) => a.level !== 'vision').map((a) => a.title),
          projectId: pid,
          openDescendants: hasSubItems(n) ? n.leafCount - n.leafDone : 0
        }
        if (n.deadline) dated.push(item)
        else if (n.level !== 'vision') noDeadline.push(item)
      }
      walk(n.children, [...ancestors, n], pid)
    }
  }
  walk(tree, [], null)
  dated.sort((a, b) => compareTimelineItems(a.node, b.node))

  // Calendar events: only for "All projects", only those still on today or later, once each.
  const events: TimelineEvent[] =
    opts.projectId == null
      ? (opts.events ?? [])
          .filter((e) => e.endDate >= today)
          .map((e) => ({ event: e, date: e.startDate < today ? today : e.startDate }))
          .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : compareEvents(a.event, b.event)))
      : []

  // Merge: by date; on the same day events come first (they're fixed in time), then the day's items.
  const entries: TimelineEntry[] = []
  let ei = 0
  for (const item of dated) {
    const d = item.node.deadline!
    while (ei < events.length && events[ei].date <= d) {
      entries.push({ kind: 'event', date: events[ei].date, event: events[ei] })
      ei++
    }
    entries.push({ kind: 'item', date: d, item })
  }
  for (; ei < events.length; ei++) entries.push({ kind: 'event', date: events[ei].date, event: events[ei] })

  const thisWeek = startOfWeek(today)
  const nextWeek = addDays(thisWeek, 7)
  const groups: TimelineGroup[] = []
  for (const entry of entries) {
    const d = entry.date
    let kind: TimelineGroupKind
    let weekStart: string | null
    if (d < today) {
      kind = 'overdue'
      weekStart = null
    } else {
      weekStart = startOfWeek(d)
      kind = weekStart === thisWeek ? 'this_week' : weekStart === nextWeek ? 'next_week' : 'later'
    }
    let g = groups[groups.length - 1]
    if (!g || g.kind !== kind || g.weekStart !== weekStart) {
      g = { kind, weekStart, items: [], events: [], entries: [] }
      groups.push(g)
    }
    g.entries.push(entry)
    if (entry.kind === 'item') g.items.push(entry.item)
    else g.events.push(entry.event)
  }
  return { groups, noDeadline, eventCount: events.length }
}
