// Types and constants for the task hierarchy.
// Pure module: safe to import from the renderer, main process, and MCP server.

export const LEVELS = ['vision', 'project', 'milestone', 'task', 'microtask'] as const
export type Level = (typeof LEVELS)[number]

export const LEVEL_LABELS: Record<Level, string> = {
  vision: 'Vision',
  project: 'Project',
  milestone: 'Milestone',
  task: 'Task',
  microtask: 'Micro-task'
}

export const STATUSES = ['todo', 'in_progress', 'blocked', 'review', 'done'] as const
export type Status = (typeof STATUSES)[number]

export const STATUS_LABELS: Record<Status, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  blocked: 'Blocked',
  review: 'Review',
  done: 'Done'
}

export const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const
export type Priority = (typeof PRIORITIES)[number]

export const PRIORITY_LABELS: Record<Priority, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  urgent: 'Urgent'
}

/** Who an item is assigned to (also used as the author of notes). */
export const ASSIGNEES = ['me', 'claude-code', 'claude'] as const
export type Assignee = (typeof ASSIGNEES)[number]

export const ASSIGNEE_LABELS: Record<Assignee, string> = {
  me: 'Me',
  'claude-code': 'Claude Code',
  claude: 'Claude'
}

export const RECURRENCES = ['daily', 'weekdays', 'weekly'] as const
export type Recurrence = (typeof RECURRENCES)[number]

export const RECURRENCE_LABELS: Record<Recurrence, string> = {
  daily: 'Daily',
  weekdays: 'Weekdays',
  weekly: 'Weekly'
}

/** Only these levels may repeat. */
export const RECURRING_LEVELS: readonly Level[] = ['task', 'microtask']

/** Only these levels may carry a daily-minimum goal. */
export const GOAL_LEVELS: readonly Level[] = ['milestone', 'task']

/** Largest daily minimum a goal may ask for. */
export const MAX_DAILY_MINIMUM = 100

/** Which items a tree contains. Pruned-away ancestors are kept as `isContext` nodes. */
export type TreeView = 'all' | 'active' | 'completed'

export interface TreeOptions {
  /** Only the subtree under this item */
  rootId?: number
  view?: TreeView
  /** Only items with this assignee; their ancestors are kept as context */
  assignee?: Assignee
}

export interface Task {
  id: number
  parentId: number | null
  level: Level
  title: string
  description: string
  status: Status
  /** Local calendar date, YYYY-MM-DD */
  deadline: string | null
  priority: Priority
  /** Set on recurring tasks: completing one logs a Completion and rolls the deadline forward. */
  recurrence: Recurrence | null
  assignee: Assignee
  /** Project level only: absolute path of the project's local git repo (used by /next-task). */
  repoPath: string | null
  /** Milestone/task only: daily-minimum goal, N open leaf items under it per day. */
  dailyMinimum: number | null
  /** Optional target date (YYYY-MM-DD) for finishing a daily-minimum goal. */
  finishBy: string | null
  sortOrder: number
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

/** An append-only note on an item. */
export interface Note {
  id: number
  taskId: number
  createdAt: string
  author: Assignee
  text: string
}

/** One logged occurrence of a recurring task. */
export interface Completion {
  id: number
  taskId: number
  /** The deadline of the occurrence that was completed (YYYY-MM-DD), if it had one */
  occurrenceDate: string | null
  completedAt: string
}

export interface TaskNode extends Task {
  children: TaskNode[]
  /** 0..1, rolled up from children (leaf: 1 if done else 0). Always computed on the full tree. */
  progress: number
  /** Count of leaf descendants (or 1 for a leaf) and how many are done */
  leafCount: number
  leafDone: number
  /**
   * In a filtered view: true when this node doesn't itself belong to the view and is only
   * shown so its descendants keep their place in the hierarchy (render greyed out).
   */
  isContext?: boolean
  /** Completed view only: logged occurrences of a recurring task, newest first. */
  completions?: Completion[]
}

/** A task with its ancestor titles, root first — used for breadcrumbs in flat lists. */
export interface TaskWithPath extends Task {
  path: string[]
}

/** A leaf item in a goal's "Today's N", with the titles between the goal and the item. */
export interface GoalItem extends Task {
  /** Titles from the goal (exclusive) down to the item's parent */
  path: string[]
}

/** Today's state of one daily-minimum goal (milestone or task with dailyMinimum set). */
export interface GoalStatus {
  goal: TaskWithPath
  dailyMinimum: number
  finishBy: string | null
  /**
   * "Today's N": the items finished today (local date) under the goal, then the next open leaf
   * items in tree order, topped up to N. Never more than N open items, whatever happened before.
   */
  todayItems: GoalItem[]
  /** Leaf items under the goal completed today (may exceed dailyMinimum) */
  doneToday: number
  /** doneToday >= dailyMinimum */
  metToday: boolean
  /**
   * Days in a row the minimum was met, ending today (if met) or yesterday (today isn't over yet,
   * so not having met it so far doesn't break the streak).
   */
  streak: number
  /** Open leaf items left under the goal */
  remaining: number
  /** All leaf items under the goal */
  total: number
  /** Day the last item gets done at dailyMinimum per day (today's unfilled slots count); null when nothing remains */
  projectedFinish: string | null
  /** finishBy is set and projectedFinish is after it */
  behind: boolean
  /** When behind: items per day needed from today to make finishBy (null if finishBy has passed) */
  requiredPace: number | null
}

export interface TodayView {
  today: string
  /** Daily-minimum goals, in tree order. Items under a goal are left out of the lists below. */
  goals: GoalStatus[]
  overdue: TaskWithPath[]
  dueToday: TaskWithPath[]
  upcoming: TaskWithPath[]
}

export interface CreateTaskInput {
  parentId?: number | null
  /** Optional; inferred from the parent when omitted (root => vision). */
  level?: Level
  title: string
  description?: string
  status?: Status
  deadline?: string | null
  priority?: Priority
  /** task/microtask only. Without a deadline, the first occurrence is due today. */
  recurrence?: Recurrence | null
  /** Default 'me' */
  assignee?: Assignee
  /** Project level only */
  repoPath?: string | null
  /** Milestone/task only: daily-minimum goal (null = none) */
  dailyMinimum?: number | null
  /** Milestone/task only: target finish date for the goal */
  finishBy?: string | null
}

export interface UpdateTaskInput {
  title?: string
  description?: string
  status?: Status
  deadline?: string | null
  priority?: Priority
  recurrence?: Recurrence | null
  assignee?: Assignee
  /** Project level only; null or '' clears it */
  repoPath?: string | null
  /** Milestone/task only; null clears the goal */
  dailyMinimum?: number | null
  /** Milestone/task only; null clears it */
  finishBy?: string | null
}

/** /work-queue runner state. 'running' = working on a task, 'idle' = waiting for one. */
export const QUEUE_STATUSES = ['running', 'idle', 'paused', 'stopped'] as const
export type QueueStatusValue = (typeof QUEUE_STATUSES)[number]

/** Longest /work-queue session, in hours. */
export const QUEUE_MAX_HOURS = 12

export interface QueueStatus {
  status: QueueStatusValue
  /** Pause requested (via set_queue_paused). Takes effect between tasks. */
  paused: boolean
  currentTaskId: number | null
  currentTaskTitle: string | null
  startedAt: string | null
  /** When the session stops taking new tasks */
  endsAt: string | null
  heartbeatAt: string | null
  heartbeatAgeSeconds: number | null
  /**
   * False when stopped, or when the runner has gone quiet for too long (no heartbeat for
   * QUEUE_STALE_SECONDS while waiting, or QUEUE_STALE_RUNNING_SECONDS while on a task) —
   * e.g. the Claude Code session was closed.
   */
  alive: boolean
  stoppedReason: string | null
  /** Tasks in a row that ended blocked; the runner stops at 3 */
  blockedStreak: number
}

/** A queue pick: the task plus the project (and repo) it belongs to. */
export interface QueuePick {
  task: Task
  project: Task
  repoPath: string
}

export interface ListTasksFilter {
  parentId?: number | null
  level?: Level
  status?: Status | Status[]
  dueOnOrBefore?: string
  includeDone?: boolean
  assignee?: Assignee
  /** Only descendants of this item (any depth) */
  underId?: number
  /** Only the project whose repo_path matches this path (normalized: slashes, case, trailing slash) */
  repoPath?: string
}

export function levelIndex(level: Level): number {
  return LEVELS.indexOf(level)
}

/** The level a child of `level` must have, or null if `level` is a leaf level. */
export function childLevel(level: Level): Level | null {
  const i = levelIndex(level)
  return i < LEVELS.length - 1 ? LEVELS[i + 1] : null
}

/** The level a parent of `level` must have, or null for root-level items. */
export function parentLevel(level: Level): Level | null {
  const i = levelIndex(level)
  return i > 0 ? LEVELS[i - 1] : null
}
