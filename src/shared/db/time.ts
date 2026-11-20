import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import {
  TIMER_LEVELS,
  TIME_GROUPS,
  LEVEL_LABELS,
  DEFAULT_WORK_TYPES,
  NO_WORK_TYPE,
  TIME_CATEGORY_NAME_MAX,
  categoryKey,
  type ClockifyImportResult,
  type ClockifyMapping,
  type ClockifyPreview,
  type Level,
  type LifetimeClient,
  type LifetimeNode,
  type LifetimeTime,
  type RunningTimer,
  type Task,
  type TimeBucket,
  type TimeCategory,
  type TimeCategoryInput,
  type TimeCategoryRef,
  type TimeCategorySource,
  type TimeEntry,
  type TimeEntryFilter,
  type TimeEntryInput,
  type TimeEntryWithPath,
  type TimeGroupBy,
  type TimeReport,
  type TimeReportQuery,
  type TimeReportRow,
  type TimeSource,
  type Timesheet,
  type TimerStartInput,
  type UpdateTimeEntryInput,
  type WeekTime,
  type WorkType,
  type WorkTypeInput,
  type WorkTypeRef,
  type WorkTypeTotal
} from './model.ts'
import { addDays, isValidDate, parseLocalDate, toLocalDateString } from './dates.ts'
import { clockifyKey, type ClockifyEntry } from './clockify.ts'
import { dayJobItemIds } from './day-job-repository.ts'
import { DAY_JOB_RUNNING_MESSAGE } from './day-job.ts'

export class TimeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TimeError'
  }
}

/** Starting another timer while the day-job timer runs needs `stopDayJob: true` (Forge #198). */
export class DayJobRunningError extends TimeError {
  readonly code = 'DAY_JOB_RUNNING'
  constructor(title: string) {
    super(
      `${DAY_JOB_RUNNING_MESSAGE} ("${title}"). It only stops by hand: stop it first, or start again with ` +
        'stopDayJob (MCP: stop_day_job: true) to stop it now.'
    )
    this.name = 'DayJobRunningError'
  }
}

interface EntryRow {
  id: number
  task_id: number | null
  started_at: string
  ended_at: string | null
  note: string
  source: TimeSource
  import_project: string | null
  import_client: string | null
  import_task: string | null
  work_type_id: number | null
  category_id: number | null
  tags: string | null
  billable: number | null
}

interface CategoryRow {
  id: number
  client: string
  name: string
  task_id: number | null
  source: TimeCategorySource
  created_at: string
}

/** How an unlinked category shows in reports: "Clockify: <project>" for imported ones, else "client › name". */
function categoryLabel(c: { client: string; name: string; source: TimeCategorySource }): string {
  if (c.source === 'clockify') return `Clockify: ${c.name}`
  return c.client ? `${c.client} › ${c.name}` : c.name
}

const toCategoryRef = (c: CategoryRow): TimeCategoryRef => ({
  id: c.id,
  client: c.client,
  name: c.name,
  taskId: c.task_id,
  source: c.source,
  label: categoryLabel(c)
})

/** SQL for an entry's effective item: its own, else its category's linked item. */
const ITEM_SQL = 'COALESCE(task_id, (SELECT c.task_id FROM time_categories c WHERE c.id = time_entries.category_id))'

interface TaskLite {
  id: number
  parent_id: number | null
  level: Level
  title: string
  sort_order: number
  work_type_id: number | null
}

interface WorkTypeRow {
  id: number
  name: string
  color: string
  sort_order: number
}

const toWorkType = (r: WorkTypeRow): WorkType => ({ id: r.id, name: r.name, color: r.color, sortOrder: r.sort_order })

/** Longest work type name. */
export const WORK_TYPE_NAME_MAX = 60
const NO_WORK_TYPE_COLOR = '#5b5d66'

/** Sum seconds per effective work type, most first ("No work type" is workTypeId null). */
export function totalsByWorkType(entries: { seconds: number; workType: WorkTypeRef | null }[]): WorkTypeTotal[] {
  const map = new Map<number | null, WorkTypeTotal>()
  for (const e of entries) {
    const key = e.workType?.id ?? null
    let t = map.get(key)
    if (!t) {
      t = e.workType
        ? { workTypeId: e.workType.id, name: e.workType.name, color: e.workType.color, seconds: 0 }
        : { workTypeId: null, name: NO_WORK_TYPE, color: NO_WORK_TYPE_COLOR, seconds: 0 }
      map.set(key, t)
    }
    t.seconds += e.seconds
  }
  return [...map.values()].sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name))
}

/** Seconds between two ISO timestamps (rounded). */
function secondsBetween(fromIso: string, toIso: string): number {
  return Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000))
}

function toEntry(r: EntryRow, nowIso: string): TimeEntry {
  return {
    id: r.id,
    taskId: r.task_id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    seconds: secondsBetween(r.started_at, r.ended_at ?? nowIso),
    note: r.note,
    source: r.source,
    importProject: r.import_project,
    importClient: r.import_client,
    importTask: r.import_task,
    workTypeId: r.work_type_id ?? null,
    categoryId: r.category_id ?? null,
    tags: r.tags ?? '',
    billable: r.billable === null || r.billable === undefined ? null : r.billable === 1
  }
}

/** Start of the local day `date` as an ISO instant (for comparing with stored timestamps). */
function dayStartIso(date: string): string {
  return parseLocalDate(date).toISOString()
}

function bucketStart(date: string, groupBy: TimeGroupBy): string {
  if (groupBy === 'day') return date
  if (groupBy === 'month') return `${date.slice(0, 7)}-01`
  const dow = parseLocalDate(date).getDay()
  return addDays(date, -((dow + 6) % 7))
}

function nextBucket(start: string, groupBy: TimeGroupBy): string {
  if (groupBy === 'day') return addDays(start, 1)
  if (groupBy === 'week') return addDays(start, 7)
  const d = parseLocalDate(start)
  return toLocalDateString(new Date(d.getFullYear(), d.getMonth() + 1, 1))
}

/** Parse and normalize a timestamp given by a client (ISO, or anything Date understands). */
function normalizeInstant(value: string, what: string): string {
  const ms = Date.parse(value)
  if (!value || Number.isNaN(ms)) throw new TimeError(`Invalid ${what} "${value}" (expected an ISO date-time)`)
  return new Date(ms).toISOString()
}

/**
 * Own (not rolled-up) tracked seconds per task id: entries on the item plus entries of time
 * categories linked to it. A running timer counts up to `now`.
 */
export function trackedSecondsByTask(db: DatabaseSync, now: Date = new Date()): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT item_id, SUM(secs) AS secs FROM (
         SELECT ${ITEM_SQL} AS item_id,
                MAX(0, ROUND((julianday(COALESCE(ended_at, ?)) - julianday(started_at)) * 86400)) AS secs
         FROM time_entries
       ) WHERE item_id IS NOT NULL GROUP BY item_id`
    )
    .all(now.toISOString()) as { item_id: number; secs: number }[]
  return new Map(rows.map((r) => [r.item_id, r.secs]))
}

/**
 * Time tracking: the single running timer, manual entries, reports and the Clockify import.
 * Shared by the app and the MCP server (start_timer / stop_timer / get_time_report).
 *
 * Rules:
 * - One timer at a time: starting a timer stops the running one (at the same instant). Starting
 *   the item that is already running is a no-op. Timers run on projects, milestones, tasks and
 *   micro-tasks (not visions).
 * - Entries count on the local day they started. Deleting an item keeps its entries (task_id
 *   becomes null) so the hours stay in reports.
 * - Manual entries must end after they start and not in the future.
 */
export class TimeRepository {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  // ---------- timer ----------

  getRunning(now: Date = new Date()): RunningTimer | null {
    const row = this.db.prepare('SELECT * FROM time_entries WHERE ended_at IS NULL').get() as EntryRow | undefined
    if (!row) return null
    const [entry] = this.withPaths([toEntry(row, now.toISOString())])
    const dayJob = dayJobItemIds(this.db)
    return {
      entry,
      task: row.task_id != null ? this.getTask(row.task_id) : null,
      dayJob: Boolean(dayJob && entry.itemId !== null && dayJob.has(entry.itemId))
    }
  }

  /** Start a timer on an item, stopping any other running timer first. */
  startTimer(
    taskId: number,
    opts: { now?: Date; note?: string; workTypeId?: number | null; stopDayJob?: boolean } = {}
  ): RunningTimer {
    return this.start({ taskId, note: opts.note, workTypeId: opts.workTypeId, stopDayJob: opts.stopDayJob }, opts.now)
  }

  /**
   * Fix when an entry started ("I actually left at 6"): `value` is an ISO date-time, or HH:MM on the
   * entry's own day (today for the running timer). `entryId` null = the running timer.
   */
  setStart(entryId: number | null, value: string, now: Date = new Date()): TimeEntryWithPath {
    const row = (
      entryId === null
        ? this.db.prepare('SELECT * FROM time_entries WHERE ended_at IS NULL').get()
        : this.db.prepare('SELECT * FROM time_entries WHERE id = ?').get(entryId)
    ) as EntryRow | undefined
    if (!row) throw new TimeError(entryId === null ? 'No timer is running' : `Time entry ${entryId} not found`)
    const hm = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(value)
    let start: string
    if (hm) {
      const h = Number(hm[1])
      const m = Number(hm[2])
      if (h > 23 || m > 59) throw new TimeError(`Invalid time "${value}" (expected HH:MM)`)
      const day = new Date(row.started_at)
      start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0).toISOString()
    } else start = normalizeInstant(value, 'start')
    return this.updateEntry(row.id, { startedAt: start }, now)
  }

  /**
   * Start a timer like Clockify: a description plus an item, a time category, or a client › project
   * by name (found or created), stopping any other running timer first. Starting the same item and
   * category again is a no-op unless a different description is given (that starts a new entry).
   */
  start(input: TimerStartInput, now: Date = new Date()): RunningTimer {
    const iso = now.toISOString()
    const taskId = input.taskId != null ? this.requireTimerTask(input.taskId).id : null
    const note = (input.note ?? '').trim()
    const workTypeId = this.checkWorkTypeId(input.workTypeId)
    if (input.categoryId != null) this.requireCategory(input.categoryId)
    const project = (input.project ?? '').trim()
    if (taskId === null && input.categoryId == null && !project) {
      throw new TimeError('Pick an item or a client/project for the timer')
    }
    this.tx(() => {
      const categoryId =
        input.categoryId != null ? input.categoryId : project ? this.ensureCategory(input.client ?? '', project, 'manual').id : null
      const running = this.db.prepare('SELECT * FROM time_entries WHERE ended_at IS NULL').get() as EntryRow | undefined
      if (
        running &&
        running.task_id === taskId &&
        (running.category_id ?? null) === categoryId &&
        (note === '' || note === running.note)
      ) {
        return
      }
      if (running && !input.stopDayJob) {
        // The day-job timer only stops by hand (Forge #198): another day-job item may replace it, nothing else.
        const dayJob = dayJobItemIds(this.db)
        const itemOf = (tid: number | null, cid: number | null): number | null =>
          tid ?? (cid !== null ? (this.categoryMap().get(cid)?.task_id ?? null) : null)
        const runningItem = itemOf(running.task_id, running.category_id ?? null)
        const nextItem = itemOf(taskId, categoryId)
        if (dayJob && runningItem !== null && dayJob.has(runningItem) && !(nextItem !== null && dayJob.has(nextItem))) {
          throw new DayJobRunningError(this.getTask(runningItem)?.title ?? 'Day job')
        }
      }
      if (running) this.closeEntry(running, iso)
      this.db
        .prepare(
          `INSERT INTO time_entries (task_id, category_id, started_at, ended_at, note, source, work_type_id, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, 'timer', ?, ?, ?)`
        )
        .run(taskId, categoryId, iso, note, workTypeId, iso, iso)
    })
    return this.getRunning(now)!
  }

  /** Stop the running timer. Returns the finished entry, or null if nothing was running. */
  stopTimer(now: Date = new Date()): TimeEntryWithPath | null {
    const iso = now.toISOString()
    const running = this.db.prepare('SELECT * FROM time_entries WHERE ended_at IS NULL').get() as EntryRow | undefined
    if (!running) return null
    this.closeEntry(running, iso)
    return this.getEntry(running.id)
  }

  private closeEntry(row: EntryRow, iso: string): void {
    // A clock that went backwards must not produce a negative entry.
    const end = iso < row.started_at ? row.started_at : iso
    this.db.prepare('UPDATE time_entries SET ended_at = ?, updated_at = ? WHERE id = ?').run(end, iso, row.id)
  }

  // ---------- entries ----------

  getEntry(id: number, now: Date = new Date()): TimeEntryWithPath | null {
    const row = this.db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id) as EntryRow | undefined
    return row ? this.withPaths([toEntry(row, now.toISOString())])[0] : null
  }

  /** Entries, newest first. */
  listEntries(filter: TimeEntryFilter = {}, now: Date = new Date()): TimeEntryWithPath[] {
    const where: string[] = []
    const params: SQLInputValue[] = []
    if (filter.taskId !== undefined) {
      where.push(`${ITEM_SQL} = ?`)
      params.push(filter.taskId)
    }
    if (filter.categoryId !== undefined) {
      where.push('category_id = ?')
      params.push(filter.categoryId)
    }
    if (filter.underId !== undefined) {
      where.push(
        `${ITEM_SQL} IN (WITH RECURSIVE sub(id) AS (
           SELECT ? UNION ALL SELECT t.id FROM tasks t JOIN sub ON t.parent_id = sub.id
         ) SELECT id FROM sub)`
      )
      params.push(filter.underId)
    }
    if (filter.from) {
      where.push('started_at >= ?')
      params.push(dayStartIso(this.checkDate(filter.from)))
    }
    if (filter.to) {
      where.push('started_at < ?')
      params.push(dayStartIso(addDays(this.checkDate(filter.to), 1)))
    }
    let sql = 'SELECT * FROM time_entries' + (where.length ? ` WHERE ${where.join(' AND ')}` : '')
    sql += ' ORDER BY started_at DESC, id DESC'
    const limit = filter.limit ? Math.max(1, Math.floor(filter.limit)) : null
    // The effective work type is resolved up the tree, so that filter runs after the query.
    const byType = filter.workTypeId !== undefined
    if (limit !== null && !byType) sql += ` LIMIT ${limit}`
    const rows = this.db.prepare(sql).all(...params) as unknown as EntryRow[]
    const nowIso = now.toISOString()
    let out = this.withPaths(rows.map((r) => toEntry(r, nowIso)))
    if (byType) out = out.filter((e) => (e.workType?.id ?? null) === filter.workTypeId)
    return limit !== null ? out.slice(0, limit) : out
  }

  /** Add a finished entry by hand ("forgot to start the timer"). */
  addEntry(input: TimeEntryInput, now: Date = new Date()): TimeEntryWithPath {
    const taskId = input.taskId != null ? this.requireTimerTask(input.taskId).id : null
    const categoryId = input.categoryId != null ? this.requireCategory(input.categoryId).id : null
    if (taskId === null && categoryId === null) throw new TimeError('A time entry needs an item or a client/project')
    const start = normalizeInstant(input.startedAt, 'start')
    const end = normalizeInstant(input.endedAt, 'end')
    this.checkRange(start, end, now)
    const workTypeId = this.checkWorkTypeId(input.workTypeId)
    const iso = now.toISOString()
    const res = this.db
      .prepare(
        `INSERT INTO time_entries (task_id, category_id, started_at, ended_at, note, source, work_type_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'manual', ?, ?, ?)`
      )
      .run(taskId, categoryId, start, end, (input.note ?? '').trim(), workTypeId, iso, iso)
    return this.getEntry(Number(res.lastInsertRowid), now)!
  }

  updateEntry(id: number, patch: UpdateTimeEntryInput, now: Date = new Date()): TimeEntryWithPath {
    const row = this.db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id) as EntryRow | undefined
    if (!row) throw new TimeError(`Time entry ${id} not found`)
    if (patch.taskId != null) this.requireTimerTask(patch.taskId)
    if (patch.categoryId != null) this.requireCategory(patch.categoryId)
    const taskId = patch.taskId !== undefined ? patch.taskId : row.task_id
    const categoryId = patch.categoryId !== undefined ? patch.categoryId : (row.category_id ?? null)
    if (taskId === null && categoryId === null && (patch.taskId !== undefined || patch.categoryId !== undefined)) {
      throw new TimeError('A time entry needs an item or a client/project')
    }
    const start = patch.startedAt !== undefined ? normalizeInstant(patch.startedAt, 'start') : row.started_at
    let end = row.ended_at
    if (patch.endedAt !== undefined) {
      if (row.ended_at === null) throw new TimeError('Stop the running timer before setting its end time')
      end = normalizeInstant(patch.endedAt, 'end')
    }
    if (end !== null) this.checkRange(start, end, now)
    else if (Date.parse(start) > now.getTime()) throw new TimeError("The running timer can't start in the future")
    const workTypeId = patch.workTypeId !== undefined ? this.checkWorkTypeId(patch.workTypeId) : row.work_type_id
    this.db
      .prepare(
        `UPDATE time_entries SET task_id = ?, category_id = ?, started_at = ?, ended_at = ?, note = ?, work_type_id = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        taskId,
        categoryId,
        start,
        end,
        patch.note !== undefined ? patch.note.trim() : row.note,
        workTypeId,
        now.toISOString(),
        id
      )
    return this.getEntry(id, now)!
  }

  deleteEntry(id: number): void {
    const res = this.db.prepare('DELETE FROM time_entries WHERE id = ?').run(id)
    if (res.changes === 0) throw new TimeError(`Time entry ${id} not found`)
  }

  // ---------- reports ----------

  getReport(query: TimeReportQuery, now: Date = new Date()): TimeReport {
    const from = this.checkDate(query.from)
    const to = this.checkDate(query.to)
    if (to < from) throw new TimeError('The report range ends before it starts')
    const groupBy = query.groupBy ?? 'day'
    if (!(TIME_GROUPS as readonly string[]).includes(groupBy)) throw new TimeError(`Invalid group_by "${groupBy}"`)
    const projectId = query.projectId ?? null
    const tasks = this.taskMap()
    if (projectId !== null && tasks.get(projectId)?.level !== 'project') {
      throw new TimeError(`Item ${projectId} is not a project`)
    }
    if (query.workTypeId != null) this.requireWorkType(query.workTypeId)
    const entries = this.filterEntries(this.entriesInRange(from, to, now), query)

    // Buckets: every period in the range, empty ones included.
    const buckets = new Map<string, number>()
    for (let b = bucketStart(from, groupBy); b <= to; b = nextBucket(b, groupBy)) buckets.set(b, 0)
    let total = 0
    const own = new Map<number, number>()
    const imported = new Map<string, number>()
    for (const e of entries) {
      total += e.seconds
      const key = bucketStart(toLocalDateString(new Date(e.startedAt)), groupBy)
      buckets.set(key, (buckets.get(key) ?? 0) + e.seconds)
      if (e.itemId !== null && tasks.has(e.itemId)) own.set(e.itemId, (own.get(e.itemId) ?? 0) + e.seconds)
      else imported.set(e.title, (imported.get(e.title) ?? 0) + e.seconds)
    }

    // Rows: projects › milestones › tasks … for every item with time (or with time below it).
    const rolled = new Map<number, number>()
    for (const [id, secs] of own) {
      for (let cur: TaskLite | undefined = tasks.get(id); cur; cur = cur.parent_id != null ? tasks.get(cur.parent_id) : undefined) {
        if (cur.level === 'vision') break
        rolled.set(cur.id, (rolled.get(cur.id) ?? 0) + secs)
      }
    }
    const children = new Map<number | null, TaskLite[]>()
    for (const t of tasks.values()) {
      if (!rolled.has(t.id)) continue
      const key = t.level === 'project' ? null : t.parent_id
      const list = children.get(key) ?? []
      list.push(t)
      children.set(key, list)
    }
    const rows: TimeReportRow[] = []
    const walk = (parent: number | null, depth: number): void => {
      const list = (children.get(parent) ?? []).sort((a, b) =>
        depth === 0 ? rolled.get(b.id)! - rolled.get(a.id)! : a.sort_order - b.sort_order || a.id - b.id
      )
      for (const t of list) {
        rows.push({
          key: `task:${t.id}`,
          taskId: t.id,
          title: t.title,
          level: t.level,
          depth,
          seconds: rolled.get(t.id)!,
          ownSeconds: own.get(t.id) ?? 0
        })
        walk(t.id, depth + 1)
      }
    }
    walk(null, 0)
    for (const [label, secs] of [...imported].sort((a, b) => b[1] - a[1])) {
      rows.push({ key: `import:${label}`, taskId: null, title: label, level: null, depth: 0, seconds: secs, ownSeconds: secs })
    }

    const bucketList: TimeBucket[] = [...buckets].map(([start, seconds]) => ({ start, seconds }))
    return {
      from,
      to,
      groupBy,
      projectId,
      totalSeconds: total,
      entryCount: entries.length,
      buckets: bucketList,
      rows,
      byWorkType: totalsByWorkType(entries)
    }
  }

  /** Time tracked this week (Monday through today). */
  getWeekTime(today: string = toLocalDateString(), now: Date = new Date()): WeekTime {
    const weekStart = bucketStart(today, 'week')
    const tasks = this.taskMap()
    const entries = this.entriesInRange(weekStart, today, now)
    const byProject = new Map<string, { projectId: number | null; title: string; seconds: number }>()
    let total = 0
    let todaySecs = 0
    for (const e of entries) {
      total += e.seconds
      if (toLocalDateString(new Date(e.startedAt)) === today) todaySecs += e.seconds
      const pid = e.projectId
      const title = pid !== null ? tasks.get(pid)!.title : e.title
      const key = pid !== null ? `p${pid}` : title
      const cur = byProject.get(key) ?? { projectId: pid, title, seconds: 0 }
      cur.seconds += e.seconds
      byProject.set(key, cur)
    }
    return {
      weekStart,
      today,
      totalSeconds: total,
      todaySeconds: todaySecs,
      byProject: [...byProject.values()].sort((a, b) => b.seconds - a.seconds),
      byWorkType: totalsByWorkType(entries)
    }
  }

  /** Weekly timesheet: the seven days (Monday first) of the week containing `date` × projects. */
  getTimesheet(date: string = toLocalDateString(), opts: { workTypeId?: number | null } = {}, now: Date = new Date()): Timesheet {
    const weekStart = bucketStart(this.checkDate(date), 'week')
    const days = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i))
    if (opts.workTypeId != null) this.requireWorkType(opts.workTypeId)
    const entries = this.filterEntries(this.entriesInRange(weekStart, days[6], now), { workTypeId: opts.workTypeId })
    const tasks = this.taskMap()
    const rows = new Map<string, Timesheet['rows'][number]>()
    const dayTotals = days.map(() => 0)
    let total = 0
    for (const e of entries) {
      const day = days.indexOf(toLocalDateString(new Date(e.startedAt)))
      if (day < 0) continue
      const pid = e.projectId
      const title = pid !== null ? tasks.get(pid)!.title : e.title
      const key = pid !== null ? `p${pid}` : title
      let row = rows.get(key)
      if (!row) {
        row = { projectId: pid, title, seconds: days.map(() => 0), totalSeconds: 0 }
        rows.set(key, row)
      }
      row.seconds[day] += e.seconds
      row.totalSeconds += e.seconds
      dayTotals[day] += e.seconds
      total += e.seconds
    }
    return {
      weekStart,
      days,
      rows: [...rows.values()].sort((a, b) => b.totalSeconds - a.totalSeconds || a.title.localeCompare(b.title)),
      dayTotals,
      totalSeconds: total
    }
  }

  // ---------- work types ----------

  listWorkTypes(): WorkType[] {
    const rows = this.db.prepare('SELECT * FROM work_types ORDER BY sort_order, id').all() as unknown as WorkTypeRow[]
    return rows.map(toWorkType)
  }

  createWorkType(input: WorkTypeInput): WorkType {
    const name = this.checkWorkTypeName(input.name)
    const count = (this.db.prepare('SELECT count(*) AS n FROM work_types').get() as { n: number }).n
    const color =
      input.color !== undefined ? checkColor(input.color) : DEFAULT_WORK_TYPES[count % DEFAULT_WORK_TYPES.length].color
    const next = this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM work_types').get() as { n: number }
    const res = this.db
      .prepare('INSERT INTO work_types (name, color, sort_order, created_at) VALUES (?, ?, ?, ?)')
      .run(name, color, next.n, new Date().toISOString())
    return this.requireWorkType(Number(res.lastInsertRowid))
  }

  updateWorkType(id: number, patch: WorkTypeInput): WorkType {
    const cur = this.requireWorkType(id)
    const name = patch.name !== undefined ? this.checkWorkTypeName(patch.name, id) : cur.name
    const color = patch.color !== undefined ? checkColor(patch.color) : cur.color
    this.db.prepare('UPDATE work_types SET name = ?, color = ? WHERE id = ?').run(name, color, id)
    return this.requireWorkType(id)
  }

  /** Delete a work type. Items and entries that used it go back to inheriting. */
  deleteWorkType(id: number): void {
    this.requireWorkType(id)
    this.tx(() => {
      this.db.prepare('UPDATE tasks SET work_type_id = NULL WHERE work_type_id = ?').run(id)
      this.db.prepare('UPDATE time_entries SET work_type_id = NULL WHERE work_type_id = ?').run(id)
      this.db.prepare('DELETE FROM work_types WHERE id = ?').run(id)
    })
  }

  /** Move a work type to `index` in the list (0 = first). */
  moveWorkType(id: number, index: number): WorkType[] {
    this.requireWorkType(id)
    const ids = this.listWorkTypes().map((w) => w.id).filter((x) => x !== id)
    ids.splice(Math.max(0, Math.min(ids.length, Math.floor(index))), 0, id)
    this.tx(() => {
      const set = this.db.prepare('UPDATE work_types SET sort_order = ? WHERE id = ?')
      ids.forEach((x, i) => set.run(i, x))
    })
    return this.listWorkTypes()
  }

  /** The work type an item's time counts as: its own, else its nearest ancestor's (null = none). */
  effectiveWorkType(taskId: number): WorkTypeRef | null {
    return this.resolveWorkType(null, taskId, this.taskMap(), this.workTypeMap())
  }

  /** The report's entries as CSV (one line per entry, oldest first). */
  reportCsv(query: TimeReportQuery, now: Date = new Date()): string {
    this.getReport(query, now) // validates the query
    const tasks = this.taskMap()
    const entries = this.filterEntries(this.entriesInRange(query.from, query.to, now), query).reverse()
    const pad = (n: number): string => String(n).padStart(2, '0')
    const time = (iso: string): string => {
      const d = new Date(iso)
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
    const hms = (s: number): string => `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`
    const lines = [
      ['Date', 'Start', 'End', 'Duration', 'Hours', 'Project', 'Path', 'Item', 'Level', 'Work type', 'Note', 'Source', 'Client', 'Category', 'Tags', 'Billable']
    ]
    for (const e of entries) {
      const level = e.itemId !== null ? tasks.get(e.itemId)?.level : undefined
      lines.push([
        toLocalDateString(new Date(e.startedAt)),
        time(e.startedAt),
        e.endedAt ? time(e.endedAt) : 'running',
        hms(e.seconds),
        (e.seconds / 3600).toFixed(2),
        e.projectId !== null ? (tasks.get(e.projectId)?.title ?? '') : (e.category?.name ?? e.importProject ?? ''),
        e.path.slice(e.projectId !== null && e.itemId !== e.projectId ? 1 : 0).join(' › '),
        e.title,
        level ? LEVEL_LABELS[level] : '',
        e.workType?.name ?? '',
        e.note,
        e.source,
        e.category?.client ?? e.importClient ?? '',
        e.category?.name ?? '',
        e.tags,
        e.billable === null ? '' : e.billable ? 'Yes' : 'No'
      ])
    }
    return lines.map((l) => l.map(csvField).join(',')).join('\r\n') + '\r\n'
  }

  // ---------- time categories (Clockify client › project) ----------

  /** Every category with its totals and link, by client then name. */
  listCategories(now: Date = new Date()): TimeCategory[] {
    const rows = this.db
      .prepare('SELECT * FROM time_categories ORDER BY client COLLATE NOCASE, name COLLATE NOCASE, id')
      .all() as unknown as CategoryRow[]
    const stats = new Map(
      (
        this.db
          .prepare(
            `SELECT category_id, count(*) AS n, MIN(started_at) AS first_at, MAX(started_at) AS last_at,
                    SUM(MAX(0, ROUND((julianday(COALESCE(ended_at, ?)) - julianday(started_at)) * 86400))) AS secs
             FROM time_entries WHERE category_id IS NOT NULL GROUP BY category_id`
          )
          .all(now.toISOString()) as { category_id: number; n: number; first_at: string; last_at: string; secs: number }[]
      ).map((r) => [r.category_id, r])
    )
    const tasks = this.taskMap()
    const byTitle = new Map<string, TaskLite>()
    for (const t of [...tasks.values()].sort((a, b) => levelRank(a.level) - levelRank(b.level) || a.id - b.id)) {
      if (!TIMER_LEVELS.includes(t.level)) continue
      const k = t.title.trim().toLowerCase()
      if (!byTitle.has(k)) byTitle.set(k, t)
    }
    return rows.map((c) => {
      const st = stats.get(c.id)
      const linked = c.task_id !== null ? tasks.get(c.task_id) : undefined
      return {
        ...toCategoryRef(c),
        entryCount: st?.n ?? 0,
        seconds: st?.secs ?? 0,
        firstAt: st?.first_at ?? null,
        lastAt: st?.last_at ?? null,
        linkedTitle: linked?.title ?? null,
        linkedPath: linked ? this.pathOf(tasks, linked) : [],
        suggestedTaskId: c.task_id === null ? (byTitle.get(c.name.trim().toLowerCase())?.id ?? null) : null,
        createdAt: c.created_at
      }
    })
  }

  getCategory(id: number): TimeCategory | null {
    return this.listCategories().find((c) => c.id === id) ?? null
  }

  /** A new (manual) category; an existing client › project of the same name is returned instead. */
  createCategory(input: { client?: string; name: string; taskId?: number | null }): TimeCategory {
    return this.tx(() => {
      const c = this.ensureCategory(input.client ?? '', input.name, 'manual')
      if (input.taskId !== undefined) this.updateCategory(c.id, { taskId: input.taskId })
      return this.getCategory(c.id)!
    })
  }

  /** Rename a category or link it to an item (any timer level; null unlinks). */
  updateCategory(id: number, patch: TimeCategoryInput): TimeCategory {
    const cur = this.requireCategory(id)
    const client = patch.client !== undefined ? this.checkCategoryName(patch.client, 'client', true) : cur.client
    const name = patch.name !== undefined ? this.checkCategoryName(patch.name, 'project') : cur.name
    const clash = this.db
      .prepare('SELECT id FROM time_categories WHERE client = ? AND name = ? AND id <> ?')
      .get(client, name, id) as { id: number } | undefined
    if (clash) throw new TimeError(`There is already a category "${client ? `${client} › ` : ''}${name}"`)
    let taskId = cur.task_id
    if (patch.taskId !== undefined) taskId = patch.taskId === null ? null : this.requireTimerTask(patch.taskId).id
    this.db.prepare('UPDATE time_categories SET client = ?, name = ?, task_id = ? WHERE id = ?').run(client, name, taskId, id)
    return this.getCategory(id)!
  }

  /** Delete a category that has no time entries. */
  deleteCategory(id: number): void {
    this.requireCategory(id)
    const n = (this.db.prepare('SELECT count(*) AS n FROM time_entries WHERE category_id = ?').get(id) as { n: number }).n
    if (n > 0) throw new TimeError(`This category has ${n} time entr${n === 1 ? 'y' : 'ies'}; it can't be deleted`)
    this.db.prepare('DELETE FROM time_categories WHERE id = ?').run(id)
  }

  /** Find a client › project category (case-insensitive), or create it. */
  private ensureCategory(client: string, name: string, source: TimeCategorySource): CategoryRow {
    const c = this.checkCategoryName(client, 'client', true)
    const n = this.checkCategoryName(name, 'project')
    const found = this.db.prepare('SELECT * FROM time_categories WHERE client = ? AND name = ?').get(c, n) as CategoryRow | undefined
    if (found) return found
    const res = this.db
      .prepare('INSERT INTO time_categories (client, name, source, created_at) VALUES (?, ?, ?, ?)')
      .run(c, n, source, new Date().toISOString())
    return this.requireCategory(Number(res.lastInsertRowid))
  }

  private requireCategory(id: number): CategoryRow {
    const r = this.db.prepare('SELECT * FROM time_categories WHERE id = ?').get(id) as CategoryRow | undefined
    if (!r) throw new TimeError(`Time category ${id} not found`)
    return r
  }

  private checkCategoryName(value: string, what: 'client' | 'project', allowEmpty = false): string {
    const v = (value ?? '').trim().replace(/\s+/g, ' ')
    if (!v && !allowEmpty) throw new TimeError(`A ${what} needs a name`)
    if (v.length > TIME_CATEGORY_NAME_MAX) throw new TimeError(`${what === 'client' ? 'Client' : 'Project'} names are at most ${TIME_CATEGORY_NAME_MAX} characters`)
    return v
  }

  private categoryMap(): Map<number, CategoryRow> {
    const rows = this.db.prepare('SELECT * FROM time_categories').all() as unknown as CategoryRow[]
    return new Map(rows.map((r) => [r.id, r]))
  }

  // ---------- lifetime totals ----------

  /**
   * All time ever: per vision › project › milestone (entries on an item or on a category linked to
   * it count there), per Clockify client › project (by category, linked or not), and the time that
   * is on no item.
   */
  getLifetime(now: Date = new Date()): LifetimeTime {
    const entries = this.listEntries({}, now)
    const tasks = this.taskMap()
    const cats = this.categoryMap()
    interface Acc {
      seconds: number
      entryCount: number
      firstAt: string | null
      types: { seconds: number; workType: WorkTypeRef | null }[]
    }
    const acc = new Map<number, Acc>()
    const unlinked = new Map<string, number>()
    const clients = new Map<string, LifetimeClient>()
    let total = 0
    let firstAt: string | null = null
    for (const e of entries) {
      total += e.seconds
      if (firstAt === null || e.startedAt < firstAt) firstAt = e.startedAt
      if (e.itemId !== null && tasks.has(e.itemId)) {
        for (let cur = tasks.get(e.itemId); cur; cur = cur.parent_id != null ? tasks.get(cur.parent_id) : undefined) {
          let a = acc.get(cur.id)
          if (!a) {
            a = { seconds: 0, entryCount: 0, firstAt: null, types: [] }
            acc.set(cur.id, a)
          }
          a.seconds += e.seconds
          a.entryCount++
          if (a.firstAt === null || e.startedAt < a.firstAt) a.firstAt = e.startedAt
          a.types.push({ seconds: e.seconds, workType: e.workType })
        }
      } else unlinked.set(e.title, (unlinked.get(e.title) ?? 0) + e.seconds)
      const cat = e.categoryId !== null ? cats.get(e.categoryId) : undefined
      if (cat) {
        const key = cat.client.toLowerCase()
        let cl = clients.get(key)
        if (!cl) {
          cl = { client: cat.client, seconds: 0, entryCount: 0, projects: [] }
          clients.set(key, cl)
        }
        cl.seconds += e.seconds
        cl.entryCount++
        let p = cl.projects.find((x) => x.categoryId === cat.id)
        if (!p) {
          p = { categoryId: cat.id, name: cat.name, taskId: cat.task_id, seconds: 0, entryCount: 0 }
          cl.projects.push(p)
        }
        p.seconds += e.seconds
        p.entryCount++
      }
    }
    const most = (a: { seconds: number }, b: { seconds: number }): number => b.seconds - a.seconds
    const node = (t: TaskLite, depth: number): LifetimeNode => {
      const a = acc.get(t.id)!
      const children =
        depth < 2
          ? [...tasks.values()]
              .filter((c) => c.parent_id === t.id && acc.has(c.id))
              .map((c) => node(c, depth + 1))
              .sort((x, y) => most(x, y) || x.title.localeCompare(y.title))
          : []
      return {
        taskId: t.id,
        title: t.title,
        level: t.level,
        seconds: a.seconds,
        entryCount: a.entryCount,
        firstAt: a.firstAt,
        children,
        byWorkType: totalsByWorkType(a.types)
      }
    }
    const visions = [...tasks.values()]
      .filter((t) => t.level === 'vision' && acc.has(t.id))
      .map((t) => node(t, 0))
      .sort((x, y) => most(x, y) || x.title.localeCompare(y.title))
    return {
      totalSeconds: total,
      entryCount: entries.length,
      firstAt,
      visions,
      clients: [...clients.values()]
        .map((c) => ({ ...c, projects: c.projects.sort((x, y) => most(x, y) || x.name.localeCompare(y.name)) }))
        .sort((x, y) => most(x, y) || x.client.localeCompare(y.client)),
      unlinked: [...unlinked].map(([title, seconds]) => ({ title, seconds })).sort(most),
      byWorkType: totalsByWorkType(entries)
    }
  }

  // ---------- Clockify import ----------

  /** Summarize parsed Clockify entries for the mapping screen (one row per client › project). */
  previewClockify(fileName: string, entries: ClockifyEntry[], warnings: string[] = []): ClockifyPreview {
    const projects = this.db
      .prepare("SELECT id, title FROM tasks WHERE level = 'project' ORDER BY sort_order, id")
      .all() as { id: number; title: string }[]
    const byKey = new Map<string, { key: string; name: string; client: string; entryCount: number; seconds: number }>()
    let total = 0
    let first: Date | null = null
    let last: Date | null = null
    const exists = this.db.prepare('SELECT 1 FROM time_entries WHERE import_key = ?')
    const findCat = this.db.prepare('SELECT * FROM time_categories WHERE client = ? AND name = ?')
    let already = 0
    for (const e of entries) {
      const secs = Math.round((e.end.getTime() - e.start.getTime()) / 1000)
      total += secs
      if (!first || e.start < first) first = e.start
      if (!last || e.start > last) last = e.start
      const key = categoryKey(e.client, e.project)
      const p = byKey.get(key) ?? { key, name: e.project, client: e.client, entryCount: 0, seconds: 0 }
      p.entryCount++
      p.seconds += secs
      byKey.set(key, p)
      if (exists.get(clockifyKey(e))) already++
    }
    return {
      fileName,
      entryCount: entries.length,
      totalSeconds: total,
      from: first ? toLocalDateString(first) : null,
      to: last ? toLocalDateString(last) : null,
      projects: [...byKey.values()]
        .sort((a, b) => b.seconds - a.seconds)
        .map((p) => {
          const cat = findCat.get(p.client.trim(), p.name.trim()) as CategoryRow | undefined
          const titled = projects.find((fp) => fp.title.trim().toLowerCase() === p.name.trim().toLowerCase())?.id ?? null
          return {
            ...p,
            categoryId: cat?.id ?? null,
            suggestedProjectId: cat ? cat.task_id : titled
          }
        }),
      warnings,
      alreadyImported: already
    }
  }

  /**
   * Store Clockify entries (from a Detailed report file or the API). Each client › project becomes a
   * time category (no board tasks are created). `mapping` (categoryKey → item id, or null) links a
   * category to any item it should roll up to; keys left out keep the category's current link. An
   * entry of a linked category lands on the item under the linked one whose title matches its
   * Clockify task name (case ignored), else it counts for the linked item through its category.
   * Entries already imported (same start, end, project, task and description) are skipped, so the
   * import can be re-run any time.
   */
  importClockify(entries: ClockifyEntry[], mapping: ClockifyMapping, now: Date = new Date()): ClockifyImportResult {
    const validated = new Map<string, number | null>()
    for (const [key, tid] of Object.entries(mapping)) {
      if (tid !== null) {
        const t = this.getTask(tid)
        if (!t) throw new TimeError(`Clockify project "${key}": item ${tid} not found`)
        if (!TIMER_LEVELS.includes(t.level)) throw new TimeError(`Clockify project "${key}": time can't be tracked on a ${t.level}`)
      }
      validated.set(key, tid)
    }
    const iso = now.toISOString()
    const result: ClockifyImportResult = { imported: 0, skipped: 0, matchedItems: 0, keptAsImported: 0 }
    const titleIndex = new Map<number, Map<string, number>>()
    const itemByTitle = (rootId: number, title: string): number | null => {
      if (!title) return null
      let idx = titleIndex.get(rootId)
      if (!idx) {
        idx = new Map()
        const rows = this.db
          .prepare(
            `WITH RECURSIVE sub(id) AS (
               SELECT id FROM tasks WHERE parent_id = ?
               UNION ALL SELECT t.id FROM tasks t JOIN sub ON t.parent_id = sub.id
             ) SELECT t.id, t.title FROM tasks t JOIN sub ON sub.id = t.id ORDER BY t.id`
          )
          .all(rootId) as { id: number; title: string }[]
        for (const r of rows) {
          const k = r.title.trim().toLowerCase()
          if (!idx.has(k)) idx.set(k, r.id)
        }
        titleIndex.set(rootId, idx)
      }
      return idx.get(title.trim().toLowerCase()) ?? null
    }
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO time_entries
         (task_id, category_id, started_at, ended_at, note, source, import_project, import_client, import_task, import_key,
          tags, billable, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'clockify', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    this.tx(() => {
      const cats = new Map<string, CategoryRow>()
      const categoryFor = (e: ClockifyEntry): CategoryRow => {
        const key = categoryKey(e.client, e.project)
        let c = cats.get(key)
        if (!c) {
          c = this.ensureCategory(e.client, e.project, 'clockify')
          if (validated.has(key) && validated.get(key) !== c.task_id) {
            this.db.prepare('UPDATE time_categories SET task_id = ? WHERE id = ?').run(validated.get(key)!, c.id)
            c = this.requireCategory(c.id)
          }
          cats.set(key, c)
        }
        return c
      }
      for (const e of entries) {
        const cat = categoryFor(e)
        const item = cat.task_id !== null ? itemByTitle(cat.task_id, e.task) : null
        const res = insert.run(
          item,
          cat.id,
          e.start.toISOString(),
          e.end.toISOString(),
          e.description,
          e.project,
          e.client || null,
          e.task || null,
          clockifyKey(e),
          e.tags,
          e.billable === null ? null : e.billable ? 1 : 0,
          iso,
          iso
        )
        if (res.changes === 0) {
          result.skipped++
          continue
        }
        result.imported++
        if (item !== null) result.matchedItems++
        if (cat.task_id === null) result.keptAsImported++
      }
    })
    return result
  }

  // ---------- helpers ----------

  private entriesInRange(from: string, to: string, now: Date): TimeEntryWithPath[] {
    return this.listEntries({ from, to }, now)
  }

  /** Project and work-type filters of a report (with a project, imported time is left out). */
  private filterEntries(
    entries: TimeEntryWithPath[],
    q: { projectId?: number | null; workTypeId?: number | null }
  ): TimeEntryWithPath[] {
    const projectId = q.projectId ?? null
    return entries.filter(
      (e) =>
        (projectId === null || e.projectId === projectId) &&
        (q.workTypeId === undefined || (e.workType?.id ?? null) === q.workTypeId)
    )
  }

  private taskMap(): Map<number, TaskLite> {
    const rows = this.db
      .prepare('SELECT id, parent_id, level, title, sort_order, work_type_id FROM tasks')
      .all() as unknown as TaskLite[]
    return new Map(rows.map((r) => [r.id, r]))
  }

  private workTypeMap(): Map<number, WorkTypeRef> {
    return new Map(this.listWorkTypes().map((w) => [w.id, { id: w.id, name: w.name, color: w.color }]))
  }

  /** Entry override, else the item's work type, else the nearest ancestor's. */
  private resolveWorkType(
    override: number | null,
    taskId: number | null,
    tasks: Map<number, TaskLite>,
    types: Map<number, WorkTypeRef>
  ): WorkTypeRef | null {
    if (override !== null && types.has(override)) return types.get(override)!
    for (let cur = taskId !== null ? tasks.get(taskId) : undefined; cur; cur = cur.parent_id != null ? tasks.get(cur.parent_id) : undefined) {
      if (cur.work_type_id !== null && types.has(cur.work_type_id)) return types.get(cur.work_type_id)!
    }
    return null
  }

  private projectOf(tasks: Map<number, TaskLite>, id: number): number | null {
    for (let cur = tasks.get(id); cur; cur = cur.parent_id != null ? tasks.get(cur.parent_id) : undefined) {
      if (cur.level === 'project') return cur.id
    }
    return null
  }

  /** Titles for entries: the item, and the path from its project down to its parent. */
  private withPaths(entries: TimeEntry[]): TimeEntryWithPath[] {
    if (entries.length === 0) return []
    const tasks = this.taskMap()
    const types = this.workTypeMap()
    const cats = this.categoryMap()
    return entries.map((e) => {
      const cat = e.categoryId !== null ? cats.get(e.categoryId) : undefined
      const category = cat ? toCategoryRef(cat) : null
      // The entry's own item, else the item its category is linked to.
      const t =
        (e.taskId !== null ? tasks.get(e.taskId) : undefined) ?? (cat?.task_id != null ? tasks.get(cat.task_id) : undefined)
      const workType = this.resolveWorkType(e.workTypeId, t ? t.id : null, tasks, types)
      if (!t) {
        return {
          ...e,
          title: category ? category.label : e.importProject ? `Clockify: ${e.importProject}` : '(deleted item)',
          path: [],
          projectId: null,
          workType,
          itemId: null,
          category
        }
      }
      return { ...e, title: t.title, path: this.pathOf(tasks, t), projectId: this.projectOf(tasks, t.id), workType, itemId: t.id, category }
    })
  }

  /** Titles from the item's project down to its parent (the vision left out). */
  private pathOf(tasks: Map<number, TaskLite>, t: TaskLite): string[] {
    const path: string[] = []
    for (let cur = t.parent_id != null ? tasks.get(t.parent_id) : undefined; cur; cur = cur.parent_id != null ? tasks.get(cur.parent_id) : undefined) {
      if (cur.level === 'vision') break
      path.unshift(cur.title)
    }
    return path
  }

  private getTask(id: number): Task | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (!r) return null
    return {
      id: r.id as number,
      parentId: r.parent_id as number | null,
      level: r.level as Level,
      title: r.title as string,
      description: r.description as string,
      status: r.status as Task['status'],
      deadline: r.deadline as string | null,
      priority: r.priority as Task['priority'],
      recurrence: (r.recurrence ?? null) as Task['recurrence'],
      assignee: r.assignee as Task['assignee'],
      repoPath: (r.repo_path ?? null) as string | null,
      dailyMinimum: (r.daily_minimum ?? null) as number | null,
      finishBy: (r.finish_by ?? null) as string | null,
      workTypeId: (r.work_type_id ?? null) as number | null,
      sortOrder: r.sort_order as number,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
      completedAt: r.completed_at as string | null
    }
  }

  private requireTimerTask(id: number): Task {
    const t = this.getTask(id)
    if (!t) throw new TimeError(`Task ${id} not found`)
    if (!TIMER_LEVELS.includes(t.level)) throw new TimeError(`Time can't be tracked on a ${t.level}; pick a project or an item under one`)
    return t
  }

  private requireWorkType(id: number): WorkType {
    const r = this.db.prepare('SELECT * FROM work_types WHERE id = ?').get(id) as WorkTypeRow | undefined
    if (!r) throw new TimeError(`Work type ${id} not found`)
    return toWorkType(r)
  }

  private checkWorkTypeId(id: number | null | undefined): number | null {
    if (id === undefined || id === null) return null
    return this.requireWorkType(id).id
  }

  private checkWorkTypeName(value: string | undefined, selfId?: number): string {
    const name = (value ?? '').trim().replace(/\s+/g, ' ')
    if (!name) throw new TimeError('A work type needs a name')
    if (name.length > WORK_TYPE_NAME_MAX) throw new TimeError(`Work type names are at most ${WORK_TYPE_NAME_MAX} characters`)
    if (name.toLowerCase() === NO_WORK_TYPE.toLowerCase()) throw new TimeError(`"${NO_WORK_TYPE}" is reserved`)
    const clash = this.db.prepare('SELECT id FROM work_types WHERE name = ? COLLATE NOCASE').get(name) as { id: number } | undefined
    if (clash && clash.id !== selfId) throw new TimeError(`There is already a work type called "${name}"`)
    return name
  }

  private checkDate(d: string): string {
    if (!isValidDate(d)) throw new TimeError(`Invalid date "${d}" (expected YYYY-MM-DD)`)
    return d
  }

  private checkRange(start: string, end: string, now: Date): void {
    if (end <= start) throw new TimeError('The end time must be after the start time')
    if (Date.parse(end) > now.getTime() + 60_000) throw new TimeError("A time entry can't end in the future")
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

function checkColor(c: string): string {
  if (!/^#[0-9a-f]{6}$/i.test(c)) throw new TimeError(`Invalid colour "${c}" (expected #rrggbb)`)
  return c.toLowerCase()
}

function csvField(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
}

/** Projects first when several items share a title. */
function levelRank(level: Level): number {
  return level === 'project' ? 0 : level === 'milestone' ? 1 : level === 'task' ? 2 : level === 'microtask' ? 3 : 4
}
