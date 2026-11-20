// Timeline model: open items with a deadline, grouped by week, plus the items that have no deadline.
// Pure module (types + functions over an already-loaded tree): safe to import from the renderer.
import { PRIORITIES, type TaskNode } from './model.ts'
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

export interface TimelineGroup {
  kind: TimelineGroupKind
  /** Monday of the week (YYYY-MM-DD); null for the overdue group */
  weekStart: string | null
  items: TimelineItem[]
}

export interface Timeline {
  /** Overdue first, then this week, next week, then one group per later week. Empty groups omitted. */
  groups: TimelineGroup[]
  /** Open items without a deadline, in tree order (visions left out: they're open-ended by design) */
  noDeadline: TimelineItem[]
}

export interface TimelineOptions {
  /** Only items under this project, and the project itself (null/undefined = all projects) */
  projectId?: number | null
}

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
 * Build the timeline from an active tree (getTree({ view: 'active', assignee? })). Context nodes
 * and done items never appear. A recurring task is one node with its current (next) deadline,
 * so it appears once, at its next occurrence.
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

  const thisWeek = startOfWeek(today)
  const nextWeek = addDays(thisWeek, 7)
  const groups: TimelineGroup[] = []
  for (const item of dated) {
    const d = item.node.deadline!
    let kind: TimelineGroupKind
    let weekStart: string | null
    if (d < today) {
      kind = 'overdue'
      weekStart = null
    } else {
      weekStart = startOfWeek(d)
      kind = weekStart === thisWeek ? 'this_week' : weekStart === nextWeek ? 'next_week' : 'later'
    }
    const last = groups[groups.length - 1]
    if (last && last.kind === kind && last.weekStart === weekStart) last.items.push(item)
    else groups.push({ kind, weekStart, items: [item] })
  }
  return { groups, noDeadline }
}
