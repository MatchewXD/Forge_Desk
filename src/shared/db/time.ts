import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import {
  TIMER_LEVELS,
  TIME_GROUPS,
  LEVEL_LABELS,
  DEFAULT_WORK_TYPES,
  NO_WORK_TYPE,
  type ClockifyImportResult,
  type ClockifyMapping,
  type ClockifyPreview,
  type Level,
  type RunningTimer,
  type Task,
  type TimeBucket,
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
  type UpdateTimeEntryInput,
  type WeekTime,
  type WorkType,
  type WorkTypeInput,
  type WorkTypeRef,
  type WorkTypeTotal
} from './model.ts'
import { addDays, isValidDate, parseLocalDate, toLocalDateString } from './dates.ts'
import { clockifyKey, type ClockifyEntry } from './clockify.ts'

export class TimeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TimeError'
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
}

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
    workTypeId: r.work_type_id ?? null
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

/** Own (not rolled-up) tracked seconds per task id. A running timer counts up to `now`. */
export function trackedSecondsByTask(db: DatabaseSync, now: Date = new Date()): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT task_id, SUM(MAX(0, ROUND((julianday(COALESCE(ended_at, ?)) - julianday(started_at)) * 86400))) AS secs
       FROM time_entries WHERE task_id IS NOT NULL GROUP BY task_id`
    )
    .all(now.toISOString()) as { task_id: number; secs: number }[]
  return new Map(rows.map((r) => [r.task_id, r.secs]))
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
    return { entry, task: row.task_id != null ? this.getTask(row.task_id) : null }
  }

  /** Start a timer on an item, stopping any other running timer first. */
  startTimer(taskId: number, opts: { now?: Date; note?: string; workTypeId?: number | null } = {}): RunningTimer {
    const now = opts.now ?? new Date()
    const iso = now.toISOString()
    const task = this.requireTimerTask(taskId)
    const workTypeId = this.checkWorkTypeId(opts.workTypeId)
    this.tx(() => {
      const running = this.db.prepare('SELECT * FROM time_entries WHERE ended_at IS NULL').get() as EntryRow | undefined
      if (running?.task_id === task.id) return
      if (running) this.closeEntry(running, iso)
      this.db
        .prepare(
          `INSERT INTO time_entries (task_id, started_at, ended_at, note, source, work_type_id, created_at, updated_at)
           VALUES (?, ?, NULL, ?, 'timer', ?, ?, ?)`
        )
        .run(task.id, iso, opts.note ?? '', workTypeId, iso, iso)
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
      where.push('task_id = ?')
      params.push(filter.taskId)
    }
    if (filter.underId !== undefined) {
      where.push(
        `task_id IN (WITH RECURSIVE sub(id) AS (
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
    this.requireTimerTask(input.taskId)
    const start = normalizeInstant(input.startedAt, 'start')
    const end = normalizeInstant(input.endedAt, 'end')
    this.checkRange(start, end, now)
    const workTypeId = this.checkWorkTypeId(input.workTypeId)
    const iso = now.toISOString()
    const res = this.db
      .prepare(
        `INSERT INTO time_entries (task_id, started_at, ended_at, note, source, work_type_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'manual', ?, ?, ?)`
      )
      .run(input.taskId, start, end, (input.note ?? '').trim(), workTypeId, iso, iso)
    return this.getEntry(Number(res.lastInsertRowid), now)!
  }

  updateEntry(id: number, patch: UpdateTimeEntryInput, now: Date = new Date()): TimeEntryWithPath {
    const row = this.db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id) as EntryRow | undefined
    if (!row) throw new TimeError(`Time entry ${id} not found`)
    if (patch.taskId !== undefined) this.requireTimerTask(patch.taskId)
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
        `UPDATE time_entries SET task_id = ?, started_at = ?, ended_at = ?, note = ?, work_type_id = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.taskId !== undefined ? patch.taskId : row.task_id,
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
      if (e.taskId !== null && tasks.has(e.taskId)) own.set(e.taskId, (own.get(e.taskId) ?? 0) + e.seconds)
      else {
        const label = e.importProject ? `Clockify: ${e.importProject}` : '(deleted item)'
        imported.set(label, (imported.get(label) ?? 0) + e.seconds)
      }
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
      const pid = e.taskId !== null && tasks.has(e.taskId) ? this.projectOf(tasks, e.taskId) : null
      const title = pid !== null ? tasks.get(pid)!.title : e.importProject ? `Clockify: ${e.importProject}` : '(deleted item)'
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
      const title = pid !== null ? tasks.get(pid)!.title : e.importProject ? `Clockify: ${e.importProject}` : '(deleted item)'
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
    const lines = [['Date', 'Start', 'End', 'Duration', 'Hours', 'Project', 'Path', 'Item', 'Level', 'Work type', 'Note', 'Source']]
    for (const e of entries) {
      const level = e.taskId !== null ? tasks.get(e.taskId)?.level : undefined
      lines.push([
        toLocalDateString(new Date(e.startedAt)),
        time(e.startedAt),
        e.endedAt ? time(e.endedAt) : 'running',
        hms(e.seconds),
        (e.seconds / 3600).toFixed(2),
        e.path[0] ?? (e.importProject ?? ''),
        e.path.slice(1).join(' › '),
        e.title,
        level ? LEVEL_LABELS[level] : '',
        e.workType?.name ?? '',
        e.note,
        e.source
      ])
    }
    return lines.map((l) => l.map(csvField).join(',')).join('\r\n') + '\r\n'
  }

  // ---------- Clockify import ----------

  /** Summarize parsed Clockify entries for the mapping screen. */
  previewClockify(fileName: string, entries: ClockifyEntry[], warnings: string[] = []): ClockifyPreview {
    const projects = this.db
      .prepare("SELECT id, title FROM tasks WHERE level = 'project' ORDER BY sort_order, id")
      .all() as { id: number; title: string }[]
    const byName = new Map<string, { name: string; client: string; entryCount: number; seconds: number }>()
    let total = 0
    let first: Date | null = null
    let last: Date | null = null
    const exists = this.db.prepare('SELECT 1 FROM time_entries WHERE import_key = ?')
    let already = 0
    for (const e of entries) {
      const secs = Math.round((e.end.getTime() - e.start.getTime()) / 1000)
      total += secs
      if (!first || e.start < first) first = e.start
      if (!last || e.start > last) last = e.start
      const p = byName.get(e.project) ?? { name: e.project, client: e.client, entryCount: 0, seconds: 0 }
      p.entryCount++
      p.seconds += secs
      byName.set(e.project, p)
      if (exists.get(clockifyKey(e))) already++
    }
    return {
      fileName,
      entryCount: entries.length,
      totalSeconds: total,
      from: first ? toLocalDateString(first) : null,
      to: last ? toLocalDateString(last) : null,
      projects: [...byName.values()]
        .sort((a, b) => b.seconds - a.seconds)
        .map((p) => ({
          ...p,
          suggestedProjectId:
            projects.find((fp) => fp.title.trim().toLowerCase() === p.name.trim().toLowerCase())?.id ?? null
        })),
      warnings,
      alreadyImported: already
    }
  }

  /**
   * Store Clockify entries. `mapping` gives each Clockify project a Forge Desk project (or null /
   * missing = keep as imported, under its Clockify name). An entry of a mapped project lands on the
   * milestone/task/micro-task under that project whose title matches its Clockify task name (case
   * ignored), else on the project itself. Entries already imported are skipped.
   */
  importClockify(entries: ClockifyEntry[], mapping: ClockifyMapping, now: Date = new Date()): ClockifyImportResult {
    for (const [name, pid] of Object.entries(mapping)) {
      if (pid === null) continue
      const t = this.getTask(pid)
      if (!t || t.level !== 'project') throw new TimeError(`Clockify project "${name}": item ${pid} is not a project`)
    }
    const iso = now.toISOString()
    const result: ClockifyImportResult = { imported: 0, skipped: 0, matchedItems: 0, keptAsImported: 0 }
    const titleIndex = new Map<number, Map<string, number>>()
    const itemByTitle = (projectId: number, title: string): number | null => {
      if (!title) return null
      let idx = titleIndex.get(projectId)
      if (!idx) {
        idx = new Map()
        const rows = this.db
          .prepare(
            `WITH RECURSIVE sub(id) AS (
               SELECT id FROM tasks WHERE parent_id = ?
               UNION ALL SELECT t.id FROM tasks t JOIN sub ON t.parent_id = sub.id
             ) SELECT t.id, t.title FROM tasks t JOIN sub ON sub.id = t.id ORDER BY t.id`
          )
          .all(projectId) as { id: number; title: string }[]
        for (const r of rows) {
          const k = r.title.trim().toLowerCase()
          if (!idx.has(k)) idx.set(k, r.id)
        }
        titleIndex.set(projectId, idx)
      }
      return idx.get(title.trim().toLowerCase()) ?? null
    }
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO time_entries
         (task_id, started_at, ended_at, note, source, import_project, import_client, import_task, import_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'clockify', ?, ?, ?, ?, ?, ?)`
    )
    this.tx(() => {
      for (const e of entries) {
        const pid = mapping[e.project] ?? null
        let taskId: number | null = null
        if (pid !== null) {
          const item = itemByTitle(pid, e.task)
          taskId = item ?? pid
          if (item !== null) result.matchedItems++
        }
        const res = insert.run(
          taskId,
          e.start.toISOString(),
          e.end.toISOString(),
          [e.description, e.tags ? `[${e.tags}]` : ''].filter(Boolean).join(' '),
          e.project,
          e.client || null,
          e.task || null,
          clockifyKey(e),
          iso,
          iso
        )
        if (res.changes === 0) {
          result.skipped++
          if (pid !== null && taskId !== pid) result.matchedItems--
          continue
        }
        result.imported++
        if (pid === null) result.keptAsImported++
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
    return entries.map((e) => {
      const t = e.taskId !== null ? tasks.get(e.taskId) : undefined
      const workType = this.resolveWorkType(e.workTypeId, t ? t.id : null, tasks, types)
      if (!t) {
        return {
          ...e,
          title: e.importProject ? `Clockify: ${e.importProject}` : '(deleted item)',
          path: [],
          projectId: null,
          workType
        }
      }
      const path: string[] = []
      for (let cur = t.parent_id != null ? tasks.get(t.parent_id) : undefined; cur; cur = cur.parent_id != null ? tasks.get(cur.parent_id) : undefined) {
        if (cur.level === 'vision') break
        path.unshift(cur.title)
      }
      return { ...e, title: t.title, path, projectId: this.projectOf(tasks, t.id), workType }
    })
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
