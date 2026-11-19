// Countdowns: a launch tracker over one item of the task tree (e.g. the "Go Public" project).
// Pure and renderer-safe: types, the status computed from a TaskNode subtree, and the
// "what should we celebrate" rule. Storage lives in countdown-repository.ts.
import type { Level, Priority, Status, TaskNode } from './model.ts'
import { daysBetween } from './dates.ts'

/** Levels a countdown can track (a micro-task has no parts to break down). */
export const COUNTDOWN_LEVELS: readonly Level[] = ['vision', 'project', 'milestone', 'task']

/** How many open items "Next up" lists. */
export const COUNTDOWN_NEXT_LIMIT = 5

/** A stored countdown: which item it tracks and an optional target date. */
export interface Countdown {
  id: number
  title: string
  /** The tracked item (any level but micro-task). Deleting it deletes the countdown. */
  rootId: number
  /** Target date (YYYY-MM-DD), or null = "No date yet" */
  targetDate: string | null
  sortOrder: number
  createdAt: string
  updatedAt: string
}

export interface CreateCountdownInput {
  rootId: number
  /** Defaults to the tracked item's title */
  title?: string
  targetDate?: string | null
}

export interface UpdateCountdownInput {
  title?: string
  rootId?: number
  /** null clears it */
  targetDate?: string | null
}

/** One direct child of the tracked item (for a project: its milestones). */
export interface CountdownPart {
  id: number
  title: string
  level: Level
  status: Status
  progress: number
  leafCount: number
  leafDone: number
  done: boolean
}

export interface CountdownNextItem {
  id: number
  title: string
  level: Level
  status: Status
  priority: Priority
  deadline: string | null
  /** Titles between the tracked item and this one (exclusive), e.g. ["YouTube marketing", "Music video"] */
  path: string[]
}

export interface CountdownStatus extends Countdown {
  rootTitle: string
  rootLevel: Level
  /** Rolled-up progress of the tracked item, 0..1 (same number as the Tasks tree) */
  progress: number
  /** Whole percent for display: rounded down, and 100 only when complete */
  percent: number
  complete: boolean
  leafCount: number
  leafDone: number
  parts: CountdownPart[]
  partsDone: number
  /** The next few open items: in progress first, then priority, then deadline, then tree order */
  nextItems: CountdownNextItem[]
  /** Days from today to targetDate (negative once passed), or null when no date is set */
  daysLeft: number | null
}

const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3 }

const isDone = (n: TaskNode): boolean => n.status === 'done' || n.progress >= 1

/** Build a countdown's status from its tracked item's subtree (from a full, unpruned tree). */
export function buildCountdownStatus(
  countdown: Countdown,
  root: TaskNode,
  today: string,
  nextLimit = COUNTDOWN_NEXT_LIMIT
): CountdownStatus {
  const complete = isDone(root)
  const parts: CountdownPart[] = root.children.map((c) => ({
    id: c.id,
    title: c.title,
    level: c.level,
    status: c.status,
    progress: c.progress,
    leafCount: c.leafCount,
    leafDone: c.leafDone,
    done: isDone(c)
  }))

  // Open leaves under the root, in tree order.
  const open: (CountdownNextItem & { order: number })[] = []
  const walk = (n: TaskNode, path: string[]): void => {
    for (const c of n.children) {
      if (c.status === 'done') continue
      if (c.children.length === 0) {
        open.push({
          id: c.id,
          title: c.title,
          level: c.level,
          status: c.status,
          priority: c.priority,
          deadline: c.deadline,
          path,
          order: open.length
        })
      } else walk(c, [...path, c.title])
    }
  }
  walk(root, [])
  open.sort(
    (a, b) =>
      Number(b.status === 'in_progress') - Number(a.status === 'in_progress') ||
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      (a.deadline ?? '9999-99-99').localeCompare(b.deadline ?? '9999-99-99') ||
      a.order - b.order
  )

  return {
    ...countdown,
    rootTitle: root.title,
    rootLevel: root.level,
    progress: complete ? 1 : root.progress,
    percent: complete ? 100 : Math.min(99, Math.floor(root.progress * 100)),
    complete,
    leafCount: root.leafCount,
    leafDone: root.leafDone,
    parts,
    partsDone: parts.filter((p) => p.done).length,
    nextItems: open.slice(0, nextLimit).map(({ order: _o, ...item }) => item),
    daysLeft: countdown.targetDate ? daysBetween(today, countdown.targetDate) : null
  }
}

/** "12 days left", "Tomorrow", "Today!", "3 days past", or "No date yet". */
export function countdownLabel(daysLeft: number | null): string {
  if (daysLeft === null) return 'No date yet'
  if (daysLeft === 0) return 'Today!'
  if (daysLeft === 1) return 'Tomorrow'
  if (daysLeft > 1) return `${daysLeft} days left`
  return daysLeft === -1 ? '1 day past' : `${-daysLeft} days past`
}

/** What a viewer last saw of a countdown, to decide what's new enough to celebrate. */
export interface CelebrationMemory {
  /** Parts that were done */
  done: number[]
  complete: boolean
}

export interface Celebrations {
  /** Parts that became done since last seen */
  parts: CountdownPart[]
  /** The whole countdown reached 100% since last seen */
  complete: boolean
  /** Store this as the new memory */
  memory: CelebrationMemory
}

/**
 * Compare a countdown's status with what was last seen. With no memory (first time on this
 * machine) nothing is celebrated: already-finished milestones aren't news.
 */
export function celebrationsFor(prev: CelebrationMemory | null, status: CountdownStatus): Celebrations {
  const memory: CelebrationMemory = {
    done: status.parts.filter((p) => p.done).map((p) => p.id),
    complete: status.complete
  }
  if (!prev) return { parts: [], complete: false, memory }
  const seen = new Set(prev.done)
  return {
    parts: status.parts.filter((p) => p.done && !seen.has(p.id)),
    complete: status.complete && !prev.complete,
    memory
  }
}
