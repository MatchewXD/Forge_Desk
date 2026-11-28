import type { DbLike, SqlValue } from './db-like.ts'
import {
  ASSIGNEES,
  GOAL_LEVELS,
  MAX_DAILY_MINIMUM,
  PRIORITIES,
  QUEUE_MAX_HOURS,
  RECURRENCES,
  RECURRING_LEVELS,
  STATUSES,
  childLevel,
  parentLevel,
  type Assignee,
  type Completion,
  type CreateTaskInput,
  type GoalItem,
  type GoalStatus,
  type ListTasksFilter,
  type Level,
  type Note,
  type Priority,
  type QueuePick,
  type QueueStatus,
  type QueueStatusValue,
  type Recurrence,
  type Status,
  type Task,
  type TaskNode,
  type TaskWithPath,
  type TodayView,
  type TreeOptions,
  type UpdateTaskInput
} from './model.ts'
import { addDays, daysBetween, firstOccurrence, isValidDate, nextOccurrence, toLocalDateString } from './dates.ts'
import { buildWeeklyRecap, type WeeklyRecap } from './recap.ts'
import { TimeRepository, trackedSecondsByTask } from './time.ts'
import { startOfWeek } from './timeline.ts'

interface TaskRow {
  id: number
  parent_id: number | null
  level: Level
  title: string
  description: string
  status: Status
  deadline: string | null
  priority: Priority
  recurrence: Recurrence | null
  assignee: Assignee
  repo_path: string | null
  daily_minimum: number | null
  finish_by: string | null
  work_type_id: number | null
  sort_order: number
  created_at: string
  updated_at: string
  completed_at: string | null
}

interface NoteRow {
  id: number
  task_id: number
  created_at: string
  author: Assignee
  text: string
}

interface CompletionRow {
  id: number
  task_id: number
  occurrence_date: string | null
  completed_at: string
}

export class TaskError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TaskError'
  }
}

function toTask(r: TaskRow): Task {
  return {
    id: r.id,
    parentId: r.parent_id,
    level: r.level,
    title: r.title,
    description: r.description,
    status: r.status,
    deadline: r.deadline,
    priority: r.priority,
    recurrence: r.recurrence ?? null,
    assignee: r.assignee ?? 'me',
    repoPath: r.repo_path ?? null,
    dailyMinimum: r.daily_minimum ?? null,
    finishBy: r.finish_by ?? null,
    workTypeId: r.work_type_id ?? null,
    sortOrder: r.sort_order,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at
  }
}

function toNote(r: NoteRow): Note {
  return { id: r.id, taskId: r.task_id, createdAt: r.created_at, author: r.author, text: r.text }
}

function toCompletion(r: CompletionRow): Completion {
  return { id: r.id, taskId: r.task_id, occurrenceDate: r.occurrence_date, completedAt: r.completed_at }
}

const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3 }

/** No heartbeat for this long while waiting/paused => the runner is considered gone. */
export const QUEUE_STALE_SECONDS = 150
/** While on a task the runner can't heartbeat (a subagent is working), so allow much longer. */
export const QUEUE_STALE_RUNNING_SECONDS = 4 * 3600
/** queue_state.stopped_reason when a session ends at its time limit (the only end that shuts down). */
export const QUEUE_TIME_LIMIT_REASON = 'time limit reached'
/**
 * app_settings key: the last "out of work" notice the runner showed (Forge #219), as JSON
 * `{ startedAt, kind }`, so it fires once per transition instead of on every wait poll.
 */
export const QUEUE_NOTICE_KEY = 'queue.lastNotice'
/** Kinds of runner notice: the queue went idle with nothing to do, or the session stopped. */
export type QueueNoticeKind = 'idle' | 'stopped'
/** Project lanes stopped longer ago than this drop out of the status list (Forge #310). */
export const QUEUE_LANE_LIST_HOURS = 24
/** The lane's "last notice" key: the main lane keeps the old key. */
function queueNoticeKey(lane: number | null): string {
  return lane == null ? QUEUE_NOTICE_KEY : `${QUEUE_NOTICE_KEY}.${lane}`
}
/** A random id for a runner session (shown in the status, so two sessions can be told apart). */
function newRunnerId(): string {
  return globalThis.crypto.randomUUID()
}

interface QueueRow {
  id: number
  status: QueueStatusValue
  paused: number
  current_task_id: number | null
  started_at: string | null
  ends_at: string | null
  heartbeat_at: string | null
  stopped_reason: string | null
  blocked_streak: number
  shutdown_when_done: number
  shutdown_at: string | null
  last_task_id: number | null
  /** Random id of the session that started the lane (Forge #310) */
  runner_id: string | null
  updated_at: string | null
  /** null for the main lane (queue_state); the project's id for a project lane */
  project_id: number | null
}

/** A queue_lanes row (migration 27, Forge #310): one per project lane, keyed by the project. */
type QueueLaneRow = Omit<QueueRow, 'id'>

/** Work order for /next-task and /work-queue: priority, then earliest deadline (none last), then id. */
function byQueueOrder(a: Task, b: Task): number {
  const p = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
  if (p !== 0) return p
  if (a.deadline !== b.deadline) {
    if (!a.deadline) return 1
    if (!b.deadline) return -1
    return a.deadline.localeCompare(b.deadline)
  }
  return a.id - b.id
}

function byDeadlineThenPriority(a: Task, b: Task): number {
  const d = (a.deadline ?? '').localeCompare(b.deadline ?? '')
  if (d !== 0) return d
  const p = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
  return p !== 0 ? p : a.id - b.id
}

/**
 * All task reads/writes and business rules. Used by the Electron main process and the
 * MCP server alike — keep every rule here so both clients behave identically.
 */
export class TaskRepository {
  private readonly db: DbLike

  constructor(db: DbLike) {
    this.db = db
  }

  // ---------- reads ----------

  getTask(id: number): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined
    return row ? toTask(row) : null
  }

  listTasks(filter: ListTasksFilter = {}): Task[] {
    const where: string[] = []
    const params: SqlValue[] = []
    if (filter.parentId !== undefined) {
      if (filter.parentId === null) where.push('parent_id IS NULL')
      else {
        where.push('parent_id = ?')
        params.push(filter.parentId)
      }
    }
    if (filter.level) {
      where.push('level = ?')
      params.push(filter.level)
    }
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status]
      where.push(`status IN (${statuses.map(() => '?').join(',')})`)
      params.push(...statuses)
    } else if (filter.includeDone === false) {
      where.push("status != 'done'")
    }
    if (filter.assignee) {
      where.push('assignee = ?')
      params.push(filter.assignee)
    }
    if (filter.dueOnOrBefore) {
      where.push('deadline IS NOT NULL AND deadline <= ?')
      params.push(filter.dueOnOrBefore)
    }
    if (filter.underId !== undefined) {
      where.push(
        `id IN (WITH RECURSIVE sub(id) AS (
           SELECT id FROM tasks WHERE parent_id = ?
           UNION ALL SELECT t.id FROM tasks t JOIN sub ON t.parent_id = sub.id
         ) SELECT id FROM sub)`
      )
      params.push(filter.underId)
    }
    if (filter.repoPath !== undefined) where.push("level = 'project' AND repo_path IS NOT NULL")
    const sql =
      'SELECT * FROM tasks' +
      (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
      ' ORDER BY parent_id, sort_order, id'
    const tasks = (this.db.prepare(sql).all(...params) as unknown as TaskRow[]).map(toTask)
    if (filter.repoPath === undefined) return tasks
    const wanted = normalizeRepoPath(filter.repoPath)
    return tasks.filter((t) => normalizeRepoPath(t.repoPath!) === wanted)
  }

  /** Logged occurrences of recurring tasks, newest first (optionally for one task). */
  listCompletions(taskId?: number): Completion[] {
    const rows =
      taskId === undefined
        ? this.db.prepare('SELECT * FROM task_completions ORDER BY completed_at DESC, id DESC').all()
        : this.db
            .prepare('SELECT * FROM task_completions WHERE task_id = ? ORDER BY completed_at DESC, id DESC')
            .all(taskId)
    return (rows as unknown as CompletionRow[]).map(toCompletion)
  }

  /**
   * The forest (or the subtree under rootId) with rolled-up progress.
   * `assignee` keeps only that person's items, with their ancestors as context.
   * View:
   * - 'all': everything.
   * - 'active': open items. A done item is kept only as greyed context (`isContext`) when it
   *   still has open descendants.
   * - 'completed': done items and recurring tasks with logged completions (`completions`),
   *   plus their open ancestors as context so the original hierarchy is visible.
   * Progress is always computed on the full tree, so bars don't change with the view.
   */
  getTree(opts: TreeOptions = {}): TaskNode[] {
    const { rootId, view = 'all', assignee } = opts
    const nodes = new Map<number, TaskNode>()
    for (const t of this.listTasks()) {
      nodes.set(t.id, { ...t, children: [], progress: 0, leafCount: 0, leafDone: 0, trackedSeconds: 0, ownTrackedSeconds: 0 })
    }
    const roots: TaskNode[] = []
    for (const n of nodes.values()) {
      const parent = n.parentId != null ? nodes.get(n.parentId) : undefined
      if (parent) parent.children.push(n)
      else roots.push(n)
    }
    const sortRec = (list: TaskNode[]): void => {
      list.sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
      for (const n of list) sortRec(n.children)
    }
    sortRec(roots)
    for (const r of roots) computeProgress(r)
    const tracked = trackedSecondsByTask(this.db)
    for (const r of roots) computeTracked(r, tracked)

    let forest = roots
    if (rootId !== undefined) {
      const root = nodes.get(rootId)
      forest = root ? [root] : []
    }
    if (view === 'all' && !assignee) return forest
    if (view === 'completed') {
      for (const c of this.listCompletions()) {
        const n = nodes.get(c.taskId)
        if (n) (n.completions ??= []).push(c)
      }
    }
    const inView = (n: TaskNode): boolean =>
      view === 'active'
        ? n.status !== 'done'
        : view === 'completed'
          ? n.status === 'done' || (n.completions?.length ?? 0) > 0
          : true
    const matches = (n: TaskNode): boolean => inView(n) && (!assignee || n.assignee === assignee)
    // In the archive, an open recurring task is shown greyed even though it carries a log.
    return prune(forest, matches, view === 'completed' ? (n) => n.status !== 'done' : undefined)
  }

  /** Ancestors of a task, root first (excluding the task itself). */
  getAncestors(id: number): Task[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE anc(id, parent_id, depth) AS (
           SELECT id, parent_id, 0 FROM tasks WHERE id = ?
           UNION ALL
           SELECT t.id, t.parent_id, anc.depth + 1 FROM tasks t JOIN anc ON t.id = anc.parent_id
         )
         SELECT t.* FROM anc JOIN tasks t ON t.id = anc.id WHERE anc.depth > 0 ORDER BY anc.depth DESC`
      )
      .all(id) as unknown as TaskRow[]
    return rows.map(toTask)
  }

  /** One item with rolled-up progress, its ancestors (root first), subtree, notes and completion log. */
  getTaskDetail(id: number): { task: TaskNode; ancestors: Task[]; notes: Note[]; completions: Completion[] } {
    const [node] = this.getTree({ rootId: id })
    if (!node) throw new TaskError(`Task ${id} not found`)
    return {
      task: node,
      ancestors: this.getAncestors(id),
      notes: this.listNotes(id),
      completions: this.listCompletions(id)
    }
  }

  /** An item's notes, oldest first. */
  listNotes(taskId: number): Note[] {
    this.requireTask(taskId)
    const rows = this.db.prepare('SELECT * FROM task_notes WHERE task_id = ? ORDER BY id').all(taskId)
    return (rows as unknown as NoteRow[]).map(toNote)
  }

  /**
   * Overdue, due today, and due in the next `days` days. Done items are excluded; recurring
   * tasks appear by their current (next) deadline.
   */
  getToday(today: string = toLocalDateString(), days = 7): TodayView {
    const horizon = addDays(today, days)
    const all = this.listTasks()
    const byId = new Map(all.map((t) => [t.id, t]))
    const withPath = (t: Task): TaskWithPath => {
      const path: string[] = []
      let p = t.parentId != null ? byId.get(t.parentId) : undefined
      while (p) {
        path.unshift(p.title)
        p = p.parentId != null ? byId.get(p.parentId) : undefined
      }
      return { ...t, path }
    }
    const { goals, covered } = this.goalStatuses(today, withPath)
    // Items under a goal show in the goal's section only, never twice.
    const open = all
      .filter((t) => t.status !== 'done' && t.deadline && t.deadline <= horizon && !covered.has(t.id))
      .sort(byDeadlineThenPriority)
    return {
      today,
      goals,
      overdue: open.filter((t) => t.deadline! < today).map(withPath),
      dueToday: open.filter((t) => t.deadline === today).map(withPath),
      upcoming: open.filter((t) => t.deadline! > today).map(withPath)
    }
  }

  /** Today's state of every open daily-minimum goal, in tree order (same as TodayView.goals). */
  getGoals(today: string = toLocalDateString()): GoalStatus[] {
    return this.getToday(today).goals
  }

  /**
   * Weekly recap (Monday to Sunday) for the week containing `date` (default: this week):
   * everything completed in it grouped by project › milestone, counts, daily-minimum streaks and
   * highlights (finished milestones/projects), and time tracked in the week (total, per project,
   * per milestone). Rules in recap.ts (`buildWeeklyRecap`).
   */
  getWeeklyRecap(date?: string, today: string = toLocalDateString(), now: Date = new Date()): WeeklyRecap {
    if (date != null && !isValidDate(date)) throw new TaskError(`Invalid date: ${date} (expected YYYY-MM-DD)`)
    if (!isValidDate(today)) throw new TaskError(`Invalid date: ${today} (expected YYYY-MM-DD)`)
    const weekStart = startOfWeek(date ?? today)
    const entries = new TimeRepository(this.db).listEntries({ from: weekStart, to: addDays(weekStart, 6) }, now)
    return buildWeeklyRecap(this.getTree(), this.listCompletions(), date ?? today, today, entries)
  }

  /**
   * Daily-minimum goals for `today`, plus the ids of every item under a goal (`covered`), which
   * the regular Today lists leave out. Rules:
   * - Today's N = items finished today under the goal + the next open leaves in tree order,
   *   topped up to N. Extra work today earns no credit for tomorrow, and missed days never
   *   pile up: every day asks for N again.
   * - Days are local dates (completed_at converted to the local calendar day).
   * - Recurring items (and their checklists) are skipped: they never stay done.
   */
  private goalStatuses(
    today: string,
    withPath: (t: Task) => TaskWithPath
  ): { goals: GoalStatus[]; covered: Set<number> } {
    const goals: GoalStatus[] = []
    const covered = new Set<number>()
    const visit = (n: TaskNode): void => {
      if (n.dailyMinimum && n.status !== 'done') goals.push(this.goalStatus(n, today, withPath, covered))
      for (const c of n.children) visit(c)
    }
    for (const r of this.getTree()) visit(r)
    return { goals, covered }
  }

  private goalStatus(
    goal: TaskNode,
    today: string,
    withPath: (t: Task) => TaskWithPath,
    covered: Set<number>
  ): GoalStatus {
    const n = goal.dailyMinimum!
    const leaves: GoalItem[] = []
    const walk = (node: TaskNode, path: string[]): void => {
      // Recurring items keep their place on the regular Today lists (they never stay done).
      if (node.recurrence) return
      if (node !== goal) covered.add(node.id)
      if (node.children.length === 0) {
        const { children: _c, progress: _p, leafCount: _l, leafDone: _d, isContext: _x, completions: _y, trackedSeconds: _s, ownTrackedSeconds: _o, ...task } = node
        leaves.push({ ...task, path })
        covered.add(node.id)
        return
      }
      const childPath = node === goal ? path : [...path, node.title]
      for (const c of node.children) walk(c, childPath)
    }
    walk(goal, [])

    const doneOn = new Map<string, number>()
    for (const l of leaves) {
      if (l.status !== 'done' || !l.completedAt) continue
      const day = toLocalDateString(new Date(l.completedAt))
      doneOn.set(day, (doneOn.get(day) ?? 0) + 1)
    }
    const doneTodayIds = new Set(
      leaves.filter((l) => l.status === 'done' && l.completedAt && toLocalDateString(new Date(l.completedAt)) === today).map((l) => l.id)
    )
    const doneToday = doneTodayIds.size
    const open = leaves.filter((l) => l.status !== 'done')
    const slotsToday = Math.max(0, n - doneToday)
    const pick = new Set([...doneTodayIds, ...open.slice(0, slotsToday).map((l) => l.id)])
    const todayItems = leaves.filter((l) => pick.has(l.id))

    const metToday = doneToday >= n
    let streak = 0
    for (let d = metToday ? today : addDays(today, -1); (doneOn.get(d) ?? 0) >= n; d = addDays(d, -1)) streak++

    const remaining = open.length
    let projectedFinish: string | null = null
    if (remaining > 0) {
      const after = remaining - slotsToday
      projectedFinish = after <= 0 ? today : addDays(today, Math.ceil(after / n))
    }
    const behind = !!(goal.finishBy && projectedFinish && projectedFinish > goal.finishBy)
    let requiredPace: number | null = null
    if (behind) {
      // Days left including today; today's pace counts what's already done today.
      const days = daysBetween(today, goal.finishBy!) + 1
      requiredPace = days > 0 ? Math.ceil((remaining + doneToday) / days) : null
    }

    const { children: _c, progress: _p, leafCount: _l, leafDone: _d, isContext: _x, completions: _y, trackedSeconds: _s, ownTrackedSeconds: _o, ...goalTask } = goal
    return {
      goal: withPath(goalTask),
      dailyMinimum: n,
      finishBy: goal.finishBy,
      todayItems,
      doneToday,
      metToday,
      streak,
      remaining,
      total: leaves.length,
      projectedFinish,
      behind,
      requiredPace
    }
  }

  // ---------- writes ----------

  createTask(input: CreateTaskInput): Task {
    const title = input.title?.trim()
    if (!title) throw new TaskError('Title is required')

    const parentId = input.parentId ?? null
    let level: Level
    if (parentId === null) {
      level = input.level ?? 'vision'
      if (level !== 'vision') throw new TaskError(`A ${level} must have a parent`)
    } else {
      const parent = this.requireTask(parentId)
      const expected = childLevel(parent.level)
      if (!expected) throw new TaskError(`A ${parent.level} cannot have children`)
      level = input.level ?? expected
      if (level !== expected) {
        throw new TaskError(`A child of a ${parent.level} must be a ${expected}, not a ${level}`)
      }
    }

    const status = input.status ?? 'todo'
    const priority = input.priority ?? 'medium'
    const recurrence = input.recurrence ?? null
    const assignee = input.assignee ?? 'me'
    validateFields({ status, priority, deadline: input.deadline, recurrence, assignee })
    validateRecurrence(level, recurrence)
    const repoPath = this.checkRepoPath(level, input.repoPath)
    const dailyMinimum = input.dailyMinimum ?? null
    const finishBy = input.finishBy || null
    validateGoal(level, dailyMinimum, finishBy)
    const workTypeId = this.checkWorkType(level, input.workTypeId)
    let deadline = input.deadline ?? null
    if (recurrence && !deadline) deadline = firstOccurrence(recurrence, toLocalDateString())

    const now = new Date().toISOString()
    return this.tx(() => {
      const next = this.db
        .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM tasks WHERE parent_id IS ?')
        .get(parentId) as { n: number }
      const result = this.db
        .prepare(
          `INSERT INTO tasks (parent_id, level, title, description, status, deadline, priority,
                              recurrence, assignee, repo_path, daily_minimum, finish_by, work_type_id,
                              sort_order, created_at, updated_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          parentId,
          level,
          title,
          input.description ?? '',
          status,
          deadline,
          priority,
          recurrence,
          assignee,
          repoPath,
          dailyMinimum,
          finishBy,
          workTypeId,
          next.n,
          now,
          now,
          status === 'done' ? now : null
        )
      return this.requireTask(Number(result.lastInsertRowid))
    })
  }

  /**
   * Patch fields. Setting status to 'done' on a recurring task completes the current occurrence
   * (see completeTask). Reopening a done item also reopens its done ancestors, so it reappears
   * in the active tree under its original parents.
   */
  updateTask(id: number, patch: UpdateTaskInput): Task {
    const current = this.requireTask(id)
    validateFields(patch)

    const recurrence = patch.recurrence !== undefined ? patch.recurrence : current.recurrence
    if (patch.recurrence !== undefined) validateRecurrence(current.level, patch.recurrence)
    if (patch.status === 'done' && recurrence && current.status !== 'done') {
      const { status: _ignored, ...rest } = patch
      this.updateTask(id, rest)
      return this.completeTask(id)
    }

    const sets: string[] = []
    const params: SqlValue[] = []
    const now = new Date().toISOString()

    if (patch.title !== undefined) {
      const title = patch.title.trim()
      if (!title) throw new TaskError('Title is required')
      sets.push('title = ?')
      params.push(title)
    }
    if (patch.description !== undefined) {
      sets.push('description = ?')
      params.push(patch.description)
    }
    if (patch.priority !== undefined) {
      sets.push('priority = ?')
      params.push(patch.priority)
    }
    if (patch.assignee !== undefined) {
      sets.push('assignee = ?')
      params.push(patch.assignee)
    }
    if (patch.repoPath !== undefined) {
      const repoPath = this.checkRepoPath(current.level, patch.repoPath, id)
      if (repoPath !== current.repoPath) {
        sets.push('repo_path = ?')
        params.push(repoPath)
      }
    }
    if (patch.dailyMinimum !== undefined || patch.finishBy !== undefined) {
      const dailyMinimum = patch.dailyMinimum !== undefined ? patch.dailyMinimum : current.dailyMinimum
      const finishBy = patch.finishBy !== undefined ? patch.finishBy || null : current.finishBy
      validateGoal(current.level, dailyMinimum, finishBy)
      if (dailyMinimum !== current.dailyMinimum) {
        sets.push('daily_minimum = ?')
        params.push(dailyMinimum)
      }
      if (finishBy !== current.finishBy) {
        sets.push('finish_by = ?')
        params.push(finishBy)
      }
    }
    if (patch.workTypeId !== undefined) {
      const workTypeId = this.checkWorkType(current.level, patch.workTypeId)
      if (workTypeId !== current.workTypeId) {
        sets.push('work_type_id = ?')
        params.push(workTypeId)
      }
    }
    let deadline = patch.deadline !== undefined ? patch.deadline || null : current.deadline
    if (patch.recurrence !== undefined) {
      sets.push('recurrence = ?')
      params.push(patch.recurrence)
      // A recurring item always has a next due date.
      if (patch.recurrence && !deadline) deadline = firstOccurrence(patch.recurrence, toLocalDateString())
    }
    if (deadline !== current.deadline) {
      sets.push('deadline = ?')
      params.push(deadline)
    }
    const reopening = patch.status !== undefined && patch.status !== 'done' && current.status === 'done'
    if (patch.status !== undefined && patch.status !== current.status) {
      sets.push('status = ?', 'completed_at = ?')
      params.push(patch.status, patch.status === 'done' ? now : null)
    }
    if (sets.length === 0) return current

    sets.push('updated_at = ?')
    params.push(now, id)
    return this.tx(() => {
      this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params)
      if (reopening) this.reopenDoneAncestors(id, now)
      if (patch.status === 'done') this.pruneUpNext()
      return this.requireTask(id)
    })
  }

  /**
   * Mark done. With cascade, also marks every open descendant done.
   * Recurring task: logs the completion, resets it (and its descendants) to todo, and moves the
   * deadline to the next occurrence. It never stays 'done'.
   */
  completeTask(id: number, opts: { cascade?: boolean } = {}): Task {
    const task = this.requireTask(id)
    const now = new Date().toISOString()
    if (task.recurrence && task.status !== 'done') {
      const today = toLocalDateString()
      const next = nextOccurrence(task.recurrence, task.deadline ?? today, today)
      return this.tx(() => {
        this.db
          .prepare('INSERT INTO task_completions (task_id, occurrence_date, completed_at) VALUES (?, ?, ?)')
          .run(id, task.deadline, now)
        this.db
          .prepare(
            `UPDATE tasks SET status = 'todo', completed_at = NULL, deadline = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(next, now, id)
        // Sub-items of a recurring task are a checklist that repeats with it.
        this.db
          .prepare(
            `WITH RECURSIVE sub(id) AS (
               SELECT id FROM tasks WHERE parent_id = ?
               UNION ALL SELECT t.id FROM tasks t JOIN sub ON t.parent_id = sub.id
             )
             UPDATE tasks SET status = 'todo', completed_at = NULL, updated_at = ?
             WHERE id IN sub AND status = 'done'`
          )
          .run(id, now)
        // Up Next: this occurrence is done, so it leaves the list (the next item becomes Now).
        this.db.prepare('DELETE FROM up_next WHERE task_id = ?').run(id)
        return this.requireTask(id)
      })
    }
    this.tx(() => {
      if (opts.cascade) {
        this.db
          .prepare(
            `WITH RECURSIVE sub(id) AS (
               SELECT ? UNION ALL SELECT t.id FROM tasks t JOIN sub ON t.parent_id = sub.id
             )
             UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ?
             WHERE id IN sub AND status != 'done'`
          )
          .run(id, now, now)
      } else {
        this.db
          .prepare(
            `UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ?
             WHERE id = ? AND status != 'done'`
          )
          .run(now, now, id)
      }
      this.pruneUpNext()
    })
    return this.requireTask(id)
  }

  /** Append a note to an item's log. Notes can't be edited or deleted. */
  addNote(taskId: number, text: string, author: Assignee = 'me'): Note {
    this.requireTask(taskId)
    const body = text?.trim()
    if (!body) throw new TaskError('Note text is required')
    validateFields({ assignee: author })
    const now = new Date().toISOString()
    return this.tx(() => {
      const r = this.db
        .prepare('INSERT INTO task_notes (task_id, created_at, author, text) VALUES (?, ?, ?, ?)')
        .run(taskId, now, author, body)
      this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now, taskId)
      return toNote(
        this.db.prepare('SELECT * FROM task_notes WHERE id = ?').get(Number(r.lastInsertRowid)) as unknown as NoteRow
      )
    })
  }

  // ---------- /work-queue ----------
  //
  // Lanes (Forge #310): several runners at once, one per project. The main lane (`lane` null, the
  // single queue_state row) takes tasks from every project that no running lane owns; a project lane
  // (`lane` = the project's id, a queue_lanes row) only takes its own project's tasks. Every queue
  // method takes the lane as its last argument and defaults to the main lane, so single-runner callers
  // work as before. A task is claimed in one write transaction (queueClaim), and a repo is never worked
  // on by two runners at once.

  /**
   * The project a `/work-queue <project or repo>` argument names: its repo path (any form
   * normalizeRepoPath accepts), the repo's folder name, or its title (exact, else a unique part of it).
   * Only open projects with a Repo path.
   */
  resolveQueueLane(arg: string): Task {
    const s = arg.trim()
    if (!s) throw new TaskError('Name a project: its title, its repo folder or its repo path')
    const projects = this.listTasks({ level: 'project' }).filter((p) => p.repoPath && p.status !== 'done')
    const key = normalizeRepoPath(s)
    const byRepo = projects.find((p) => normalizeRepoPath(p.repoPath!) === key)
    if (byRepo) return byRepo
    const lower = s.toLowerCase()
    const byFolder = projects.filter((p) => normalizeRepoPath(p.repoPath!).split('/').pop() === lower)
    if (byFolder.length === 1) return byFolder[0]
    const exact = projects.filter((p) => p.title.trim().toLowerCase() === lower)
    if (exact.length === 1) return exact[0]
    const partial = exact.length ? exact : projects.filter((p) => p.title.toLowerCase().includes(lower))
    if (partial.length === 1) return partial[0]
    if (!partial.length) {
      throw new TaskError(
        `No open project with a Repo path matches “${s}”. Projects: ${projects.map((p) => p.title).join(', ') || 'none'}`
      )
    }
    throw new TaskError(
      `“${s}” matches several projects (${partial.map((p) => `#${p.id} ${p.title}`).join(', ')}); use its full title or repo path`
    )
  }

  /**
   * The next item for a work-queue lane: the highest-priority `todo` item assigned to claude-code
   * (then earliest deadline — none last — then lowest id; same ordering as /next-task). The main lane
   * looks under every open project with a repo_path that no running lane owns; a project lane only
   * under its project. Projects whose repo another running lane is working in right now, or that are
   * listed in `skipRepos` (e.g. a running auto-merge), are left out.
   */
  nextQueueTask(opts: { lane?: number | null; skipRepos?: readonly string[]; now?: Date } = {}): QueuePick | null {
    const lane = opts.lane ?? null
    const now = opts.now ?? new Date()
    const lanes = this.queueLaneStatuses(now)
    const owned = new Set(lanes.filter((l) => l.projectId != null && l.alive).map((l) => l.projectId))
    const busy = new Set((opts.skipRepos ?? []).map(normalizeRepoPath))
    for (const l of lanes) {
      if (l.projectId === lane || !l.alive || l.currentTaskId == null) continue
      const repoPath = this.queueTaskRepo(l.currentTaskId)
      if (repoPath) busy.add(normalizeRepoPath(repoPath))
    }
    const picks: QueuePick[] = []
    for (const project of this.listTasks({ level: 'project' })) {
      if (!project.repoPath || project.status === 'done') continue
      if (lane != null ? project.id !== lane : owned.has(project.id)) continue
      if (busy.has(normalizeRepoPath(project.repoPath))) continue
      for (const task of this.listTasks({ underId: project.id, assignee: 'claude-code', status: 'todo' })) {
        picks.push({ task, project, repoPath: project.repoPath })
      }
    }
    picks.sort((a, b) => byQueueOrder(a.task, b.task))
    return picks[0] ?? null
  }

  /**
   * Pick the lane's next task and claim it in ONE write transaction: the task goes todo →
   * in_progress and the lane is running on it. Two runners racing can never get the same task (the
   * second one's transaction sees it in_progress and picks another, or nothing).
   */
  queueClaim(opts: { lane?: number | null; skipRepos?: readonly string[]; now?: Date } = {}): QueuePick | null {
    const lane = opts.lane ?? null
    const now = opts.now ?? new Date()
    return this.tx(() => {
      const pick = this.nextQueueTask({ ...opts, lane, now })
      if (!pick || this.requireTask(pick.task.id).status !== 'todo') return null
      this.updateTask(pick.task.id, { status: 'in_progress' })
      this.queueBegin(pick.task.id, now, lane)
      return { ...pick, task: this.requireTask(pick.task.id) }
    })
  }

  /** The repo path of the project an item belongs to (null if none). */
  private queueTaskRepo(taskId: number): string | null {
    const task = this.getTask(taskId)
    if (!task) return null
    const project = task.level === 'project' ? task : this.getAncestors(task.id).find((a) => a.level === 'project')
    return project?.repoPath ?? null
  }

  /**
   * One lane's status, plus `lanes`: every lane (the main lane first, then project lanes that are
   * running or stopped within the last day).
   */
  getQueueStatus(now: Date = new Date(), lane: number | null = null): QueueStatus {
    return { ...this.laneStatus(this.queueRow(lane), now), lanes: this.queueLaneStatuses(now) }
  }

  /** Every lane without the nested `lanes` list: the main lane first, then project lanes by title. */
  queueLaneStatuses(now: Date = new Date()): QueueStatus[] {
    const rows = this.db.prepare('SELECT * FROM queue_lanes').all() as unknown as QueueLaneRow[]
    const recent = now.getTime() - QUEUE_LANE_LIST_HOURS * 3_600_000
    const lanes = rows
      .map((r) => this.laneStatus({ ...r, id: 0 }, now))
      .filter((l) => l.projectTitle != null && (l.status !== 'stopped' || Date.parse(l.heartbeatAt ?? '') >= recent))
      .sort((a, b) => (a.projectTitle ?? '').localeCompare(b.projectTitle ?? ''))
    return [this.laneStatus(this.queueRow(null), now), ...lanes]
  }

  private laneStatus(r: QueueRow, now: Date): QueueStatus {
    const current = r.current_task_id != null ? this.getTask(r.current_task_id) : null
    const project = r.project_id != null ? this.getTask(r.project_id) : null
    const age = r.heartbeat_at ? Math.max(0, Math.round((now.getTime() - Date.parse(r.heartbeat_at)) / 1000)) : null
    const limit = r.status === 'running' ? QUEUE_STALE_RUNNING_SECONDS : QUEUE_STALE_SECONDS
    return {
      status: r.status,
      paused: r.paused === 1,
      currentTaskId: current?.id ?? null,
      currentTaskTitle: current?.title ?? null,
      startedAt: r.started_at,
      endsAt: r.ends_at,
      heartbeatAt: r.heartbeat_at,
      heartbeatAgeSeconds: age,
      alive: r.status !== 'stopped' && age !== null && age <= limit,
      stoppedReason: r.stopped_reason,
      blockedStreak: r.blocked_streak,
      shutdownWhenDone: r.shutdown_when_done === 1,
      shutdownAt: r.shutdown_at,
      lastTaskId: r.last_task_id,
      projectId: r.project_id,
      projectTitle: project?.title ?? null,
      repoPath: project?.repoPath ?? null,
      runnerId: r.runner_id
    }
  }

  /**
   * Start a queue session for `hours` (0 < hours <= QUEUE_MAX_HOURS = 16) in a lane (default the main
   * lane; `lane` = a project id from resolveQueueLane). Refuses if that lane's runner is alive, unless
   * `force` (e.g. the previous session crashed but its heartbeat is still recent).
   */
  queueStart(
    hours: number,
    opts: { force?: boolean; shutdownWhenDone?: boolean; now?: Date; lane?: number | null } = {}
  ): QueueStatus {
    if (!(hours > 0 && hours <= QUEUE_MAX_HOURS)) {
      throw new TaskError(`Queue hours must be more than 0 and at most ${QUEUE_MAX_HOURS}`)
    }
    const now = opts.now ?? new Date()
    const lane = opts.lane ?? null
    if (lane != null) {
      const p = this.getTask(lane)
      if (!p || p.level !== 'project' || !p.repoPath) throw new TaskError(`Lane ${lane} is not a project with a Repo path`)
    }
    const before = this.getQueueStatus(now, lane)
    if (before.alive && !opts.force) {
      const which = lane == null ? 'A work queue' : `A work queue lane for “${before.projectTitle}” (${before.repoPath})`
      throw new TaskError(
        `${which} is already ${before.status} (last heartbeat ${before.heartbeatAgeSeconds}s ago); only one runner per repo. ` +
          'Stop it first, or start with --force if that session is gone.'
      )
    }
    const ends = new Date(now.getTime() + hours * 3_600_000).toISOString()
    this.updateQueue(
      {
        status: 'idle', paused: 0, current_task_id: null, started_at: now.toISOString(), ends_at: ends,
        heartbeat_at: now.toISOString(), stopped_reason: null, blocked_streak: 0,
        shutdown_when_done: opts.shutdownWhenDone ? 1 : 0, shutdown_at: null, last_task_id: null,
        runner_id: newRunnerId()
      },
      lane
    )
    return this.getQueueStatus(now, lane)
  }

  /** Runner is alive and waiting; reports 'paused' while a pause is requested. */
  queueHeartbeat(now: Date = new Date(), lane: number | null = null): QueueStatus {
    const r = this.queueRow(lane)
    if (r.status === 'stopped') return this.getQueueStatus(now, lane)
    const status: QueueStatusValue = r.status === 'running' ? 'running' : r.paused ? 'paused' : 'idle'
    this.updateQueue({ status, heartbeat_at: now.toISOString() }, lane)
    return this.getQueueStatus(now, lane)
  }

  /** Runner picked up `taskId`. */
  queueBegin(taskId: number, now: Date = new Date(), lane: number | null = null): QueueStatus {
    this.requireTask(taskId)
    // Busy again: the next time the queue runs dry is a new "queue empty" transition.
    this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(queueNoticeKey(lane))
    this.updateQueue({ status: 'running', current_task_id: taskId, heartbeat_at: now.toISOString() }, lane)
    return this.getQueueStatus(now, lane)
  }

  /**
   * Runner finished `taskId` (whatever the outcome). Updates the blocked-in-a-row streak from
   * the task's status and goes back to waiting (or paused).
   */
  queueEnd(taskId: number, now: Date = new Date(), lane: number | null = null): { taskStatus: Status; queue: QueueStatus } {
    const task = this.requireTask(taskId)
    const r = this.queueRow(lane)
    const streak = task.status === 'blocked' ? r.blocked_streak + 1 : 0
    const status: QueueStatusValue = r.status === 'stopped' ? 'stopped' : r.paused ? 'paused' : 'idle'
    this.updateQueue(
      { status, current_task_id: null, last_task_id: taskId, blocked_streak: streak, heartbeat_at: now.toISOString() },
      lane
    )
    return { taskStatus: task.status, queue: this.getQueueStatus(now, lane) }
  }

  queueStop(reason: string, now: Date = new Date(), lane: number | null = null): QueueStatus {
    this.updateQueue(
      { status: 'stopped', current_task_id: null, stopped_reason: reason, heartbeat_at: now.toISOString() },
      lane
    )
    return this.getQueueStatus(now, lane)
  }

  /**
   * Pause or resume a lane (MCP set_queue_paused, the app's queue badge), or every lane with 'all'.
   * A pause takes effect between tasks: a task already running finishes first.
   */
  setQueuePaused(paused: boolean, now: Date = new Date(), lane: number | null | 'all' = null): QueueStatus {
    const targets = lane === 'all' ? this.queueLaneStatuses(now).map((l) => l.projectId) : [lane]
    for (const l of targets) {
      const r = this.queueRow(l)
      let status = r.status
      if (status === 'idle' && paused) status = 'paused'
      else if (status === 'paused' && !paused) status = 'idle'
      this.updateQueue({ paused: paused ? 1 : 0, status }, l)
    }
    return this.getQueueStatus(now, lane === 'all' ? null : lane)
  }

  /**
   * Switch "shut down the PC when done" on or off for a lane's current session (MCP
   * set_queue_shutdown_when_done, the app's queue badge). Only while a session is going: a stopped
   * runner has nothing left to finish (start one with `/work-queue <hours> shutdown`), and once the
   * shutdown is scheduled it can only be cancelled on the PC itself (`shutdown /a`).
   */
  setQueueShutdownWhenDone(on: boolean, now: Date = new Date(), lane: number | null = null): QueueStatus {
    const r = this.queueRow(lane)
    if (r.status === 'stopped') {
      throw new TaskError(
        'The work queue is stopped, so there is no run to finish. Start it with "/work-queue <hours> shutdown" in Claude Code.'
      )
    }
    this.updateQueue({ shutdown_when_done: on ? 1 : 0 }, lane)
    return this.getQueueStatus(now, lane)
  }

  /**
   * Should the runner schedule the shutdown now? Only when the lane's switch is on, its session has
   * stopped because its time limit was reached, no task is running, it isn't scheduled yet, and no
   * other lane is still alive (it would be cut off mid-task). Stopping for any other reason (Matt, 3
   * blocked in a row, a denied permission) never shuts down.
   */
  queueShutdownDue(lane: number | null = null, now: Date = new Date()): boolean {
    const r = this.queueRow(lane)
    const othersAlive = this.queueLaneStatuses(now).some((l) => l.projectId !== lane && l.alive)
    return (
      r.shutdown_when_done === 1 &&
      r.status === 'stopped' &&
      r.stopped_reason === QUEUE_TIME_LIMIT_REASON &&
      r.current_task_id == null &&
      r.shutdown_at == null &&
      !othersAlive
    )
  }

  /**
   * Record a scheduled shutdown at `at`: in the lane's queue status, and as a note on the session's last
   * task (`note` is its text; nothing is noted if the session handled no task).
   */
  queueShutdownScheduled(at: Date, note: string, now: Date = new Date(), lane: number | null = null): QueueStatus {
    const r = this.queueRow(lane)
    this.updateQueue({ shutdown_at: at.toISOString() }, lane)
    if (r.last_task_id != null && this.getTask(r.last_task_id)) this.addNote(r.last_task_id, note, 'claude-code')
    return this.getQueueStatus(now, lane)
  }

  /**
   * Should the lane's runner show the `kind` notice now (Forge #219)? True the first time per
   * transition: once when the session goes idle with nothing to do (again only after it has picked up
   * a task, see queueBegin), and once when the session stops. Records it, so a second call says false.
   */
  queueNoticeDue(kind: QueueNoticeKind, lane: number | null = null): boolean {
    const r = this.queueRow(lane)
    const key = queueNoticeKey(lane)
    const raw = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
    let last: { startedAt?: string | null; kind?: string } = {}
    try {
      last = raw ? JSON.parse(raw.value) : {}
    } catch {
      last = {}
    }
    if (last.startedAt === r.started_at && last.kind === kind) return false
    this.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify({ startedAt: r.started_at, kind }))
    return true
  }

  /** The lane's row: queue_state for the main lane, its queue_lanes row (or a stopped blank) otherwise. */
  private queueRow(lane: number | null): QueueRow {
    if (lane == null) {
      const r = this.db.prepare('SELECT * FROM queue_state WHERE id = 1').get() as unknown as QueueRow
      return { ...r, project_id: null }
    }
    const r = this.db.prepare('SELECT * FROM queue_lanes WHERE project_id = ?').get(lane) as unknown as QueueLaneRow | undefined
    if (r) return { ...r, id: 0 }
    return {
      id: 0, project_id: lane, status: 'stopped', paused: 0, current_task_id: null, started_at: null, ends_at: null,
      heartbeat_at: null, stopped_reason: null, blocked_streak: 0, shutdown_when_done: 0, shutdown_at: null,
      last_task_id: null, runner_id: null, updated_at: null
    }
  }

  private updateQueue(fields: Partial<Omit<QueueRow, 'id' | 'project_id' | 'updated_at'>>, lane: number | null = null): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[]
    const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?']
    const params = [...keys.map((k) => fields[k] as SqlValue), new Date().toISOString()]
    if (lane == null) {
      this.db.prepare(`UPDATE queue_state SET ${sets.join(', ')} WHERE id = 1`).run(...params)
      return
    }
    this.db.prepare('INSERT INTO queue_lanes (project_id) VALUES (?) ON CONFLICT(project_id) DO NOTHING').run(lane)
    this.db.prepare(`UPDATE queue_lanes SET ${sets.join(', ')} WHERE project_id = ?`).run(...params, lane)
  }

  /** Back to todo (and its done ancestors with it). No-op for an item that isn't done. */
  reopenTask(id: number): Task {
    const task = this.requireTask(id)
    return task.status === 'done' ? this.updateTask(id, { status: 'todo' }) : task
  }

  /**
   * Move under a new parent (must be exactly one level up) and/or to a new position among
   * its siblings. `index` defaults to the end.
   */
  moveTask(id: number, newParentId: number | null, index?: number): Task {
    const task = this.requireTask(id)
    const expectedParent = parentLevel(task.level)
    if (newParentId === null) {
      if (expectedParent) throw new TaskError(`A ${task.level} must have a parent ${expectedParent}`)
    } else {
      const parent = this.requireTask(newParentId)
      if (parent.level !== expectedParent) {
        throw new TaskError(
          expectedParent
            ? `A ${task.level} can only be moved under a ${expectedParent}`
            : `A ${task.level} must stay at the top level`
        )
      }
    }

    return this.tx(() => {
      const siblings = (
        this.db
          .prepare('SELECT id FROM tasks WHERE parent_id IS ? AND id != ? ORDER BY sort_order, id')
          .all(newParentId, id) as { id: number }[]
      ).map((r) => r.id)
      const at = index === undefined ? siblings.length : Math.max(0, Math.min(index, siblings.length))
      siblings.splice(at, 0, id)

      const setOrder = this.db.prepare('UPDATE tasks SET sort_order = ? WHERE id = ?')
      siblings.forEach((sid, i) => setOrder.run(i, sid))
      this.db
        .prepare('UPDATE tasks SET parent_id = ?, updated_at = ? WHERE id = ?')
        .run(newParentId, new Date().toISOString(), id)
      return this.requireTask(id)
    })
  }

  /** Deletes the task and (via ON DELETE CASCADE) all of its descendants and completion logs. */
  deleteTask(id: number): void {
    this.requireTask(id)
    this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id)
  }

  // ---------- helpers ----------

  /**
   * Up Next auto-advance (Forge #176): done items leave the Up Next list, so the next one becomes
   * Now. Called inside the completing transaction. List rules are in UpNextRepository.
   */
  private pruneUpNext(): void {
    this.db.exec("DELETE FROM up_next WHERE task_id IN (SELECT id FROM tasks WHERE status = 'done')")
    const ids = (this.db.prepare('SELECT task_id FROM up_next ORDER BY position, added_at').all() as { task_id: number }[]).map(
      (r) => r.task_id
    )
    const upd = this.db.prepare('UPDATE up_next SET position = ? WHERE task_id = ?')
    ids.forEach((tid, i) => upd.run(i, tid))
  }

  private reopenDoneAncestors(id: number, now: string): void {
    this.db
      .prepare(
        `WITH RECURSIVE anc(id, parent_id) AS (
           SELECT id, parent_id FROM tasks WHERE id = ?
           UNION ALL SELECT t.id, t.parent_id FROM tasks t JOIN anc ON t.id = anc.parent_id
         )
         UPDATE tasks SET status = 'todo', completed_at = NULL, updated_at = ?
         WHERE id IN (SELECT id FROM anc WHERE id != ?) AND status = 'done'`
      )
      .run(id, now, id)
  }

  /**
   * Validates a repo_path for an item of `level` and returns the value to store (trimmed, or
   * null to clear). Only projects have one, and two projects can't claim the same repo —
   * /next-task must resolve a repo to exactly one project.
   */
  /** A work type id for an item: must exist; visions have none (null = inherit). */
  private checkWorkType(level: Level, value: number | null | undefined): number | null {
    if (value === undefined || value === null) return null
    if (level === 'vision') throw new TaskError('A vision has no work type; set it on its projects')
    if (!Number.isInteger(value) || !this.db.prepare('SELECT 1 FROM work_types WHERE id = ?').get(value)) {
      throw new TaskError(`Work type ${value} not found`)
    }
    return value
  }

  private checkRepoPath(level: Level, value: string | null | undefined, selfId?: number): string | null {
    const repoPath = value?.trim() || null
    if (repoPath === null) return null
    if (level !== 'project') throw new TaskError(`Only projects have a repo path, not a ${level}`)
    const clash = this.listTasks({ repoPath }).find((t) => t.id !== selfId)
    if (clash) throw new TaskError(`Repo path is already used by project ${clash.id} "${clash.title}"`)
    return repoPath
  }

  private requireTask(id: number): Task {
    const t = this.getTask(id)
    if (!t) throw new TaskError(`Task ${id} not found`)
    return t
  }

  private tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
}

/**
 * Keep nodes matching `keep`, plus any ancestor of a kept node (marked isContext unless it
 * matches). `context` overrides which kept nodes are shown as greyed context.
 */
function prune(
  nodes: TaskNode[],
  keep: (n: TaskNode) => boolean,
  context: (n: TaskNode) => boolean = (n) => !keep(n)
): TaskNode[] {
  const out: TaskNode[] = []
  for (const n of nodes) {
    const children = prune(n.children, keep, context)
    const kept = keep(n)
    if (kept || children.length > 0) out.push({ ...n, children, isContext: !kept || context(n) })
  }
  return out
}

/** trackedSeconds = time logged on the item plus everything under it. */
function computeTracked(n: TaskNode, own: Map<number, number>): number {
  n.ownTrackedSeconds = own.get(n.id) ?? 0
  let sum = n.ownTrackedSeconds
  for (const c of n.children) sum += computeTracked(c, own)
  n.trackedSeconds = sum
  return sum
}

function computeProgress(n: TaskNode): void {
  if (n.children.length === 0) {
    n.leafCount = 1
    n.leafDone = n.status === 'done' ? 1 : 0
    n.progress = n.leafDone
    return
  }
  let sum = 0
  n.leafCount = 0
  n.leafDone = 0
  for (const c of n.children) {
    computeProgress(c)
    sum += c.progress
    n.leafCount += c.leafCount
    n.leafDone += c.leafDone
  }
  n.progress = sum / n.children.length
}

function validateGoal(level: Level, dailyMinimum: number | null, finishBy: string | null): void {
  if (dailyMinimum !== null) {
    if (!Number.isInteger(dailyMinimum) || dailyMinimum < 1 || dailyMinimum > MAX_DAILY_MINIMUM) {
      throw new TaskError(`Daily minimum must be a whole number from 1 to ${MAX_DAILY_MINIMUM} (or null)`)
    }
  }
  if (finishBy !== null && !isValidDate(finishBy)) {
    throw new TaskError(`Invalid finish-by date "${finishBy}" (expected YYYY-MM-DD)`)
  }
  if ((dailyMinimum !== null || finishBy !== null) && !GOAL_LEVELS.includes(level)) {
    throw new TaskError(`Only milestones and tasks can have a daily-minimum goal, not a ${level}`)
  }
}

function validateRecurrence(level: Level, recurrence: Recurrence | null | undefined): void {
  if (recurrence && !RECURRING_LEVELS.includes(level)) {
    throw new TaskError(`Only tasks and micro-tasks can repeat, not a ${level}`)
  }
}

/**
 * Comparable form of a repo path: forward slashes, no trailing slash, Git Bash `/e/...` turned
 * into `e:/...`, and case-folded on Windows. Stored values keep the user's spelling.
 */
export function normalizeRepoPath(p: string): string {
  let s = p.trim().replace(/\\/g, '/')
  const msys = /^\/([a-zA-Z])(\/|$)/.exec(s)
  if (msys) s = `${msys[1]}:/${s.slice(3)}`
  s = s.replace(/\/+$/, '')
  if (/^[a-zA-Z]:$/.test(s)) s += '/'
  // globalThis.process: TaskRepository also runs on the phone (no Node), where Windows rules don't apply.
  const platform = (globalThis as { process?: { platform?: string } }).process?.platform
  return platform === 'win32' || /^[a-zA-Z]:/.test(s) ? s.toLowerCase() : s
}

function validateFields(f: {
  status?: string
  priority?: string
  deadline?: string | null
  recurrence?: string | null
  assignee?: string
}): void {
  if (f.status !== undefined && !(STATUSES as readonly string[]).includes(f.status)) {
    throw new TaskError(`Invalid status "${f.status}" (expected ${STATUSES.join(', ')})`)
  }
  if (f.priority !== undefined && !(PRIORITIES as readonly string[]).includes(f.priority)) {
    throw new TaskError(`Invalid priority "${f.priority}" (expected ${PRIORITIES.join(', ')})`)
  }
  if (f.deadline && !isValidDate(f.deadline)) {
    throw new TaskError(`Invalid deadline "${f.deadline}" (expected YYYY-MM-DD)`)
  }
  if (f.assignee !== undefined && !(ASSIGNEES as readonly string[]).includes(f.assignee)) {
    throw new TaskError(`Invalid assignee "${f.assignee}" (expected ${ASSIGNEES.join(', ')})`)
  }
  if (f.recurrence && !(RECURRENCES as readonly string[]).includes(f.recurrence)) {
    throw new TaskError(`Invalid recurrence "${f.recurrence}" (expected ${RECURRENCES.join(', ')} or null)`)
  }
}
