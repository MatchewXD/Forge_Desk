// Day job timer (Forge #198): the rules. Shared by the app and the MCP server.
//
// - On a work day the day-job item's timer starts at the start time (6:00 AM). If the app and the
//   MCP server weren't running then (PC asleep, app closed), the first run later that day starts it
//   backdated to the start time, so the hour isn't lost.
// - It never starts on a day off, twice a day, or after Matt stopped a day-job entry that day, or when
//   other time was already tracked after the start time (he was at his desk).
// - A business timer running at the start time is stopped there and the day job takes over.
// - It stops only by hand. TimeRepository.start() refuses to replace it with another timer unless
//   `stopDayJob` is passed (the app asks "Stop the day-job timer now?" first).
// - Still running at the cutoff (11 PM): stopped at the last PC activity before the cutoff (or at the
//   cutoff) and flagged for the Brief until its end time is changed.
import type { DatabaseSync } from 'node:sqlite'
import { addDays, toLocalDateString } from './dates.ts'
import { TIMER_LEVELS, type CalendarEvent, type Level, type TimeEntryWithPath } from './model.ts'
import type { TimeRepository } from './time.ts'
import {
  DAY_JOB_ACTIVITY_KEY,
  DAY_JOB_CALENDAR_WINDOW_DAYS,
  DAY_JOB_DEFAULT_TASK_ID,
  DAY_JOB_FLAG_DAYS,
  DAY_JOB_SETTINGS_KEY,
  DAY_JOB_STATE_KEY,
  atLocalTime,
  decideWorkDay,
  formatHm12,
  monthStartOf,
  nextPeriod,
  normalizeDayJobSettings,
  normalizeHm,
  wakingSecondsPerDay,
  weekStartOf,
  type DayJobBucket,
  type DayJobDay,
  type DayJobFlag,
  type DayJobFlagView,
  type DayJobGroupBy,
  type DayJobReport,
  type DayJobSettings,
  type DayJobSplit,
  type DayJobState,
  type DayJobStatus,
  type DayJobTickResult,
  type DayJobWeek
} from './day-job.ts'

/** The calendar, structurally (CalendarService, or a fake in tests). */
export interface DayJobCalendarLike {
  listSources(): unknown[]
  getEvents(from: string, to: string): CalendarEvent[]
}

function getSetting(db: DatabaseSync, key: string): string | null {
  const r = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
  return r?.value ?? null
}

function setSetting(db: DatabaseSync, key: string, value: string | null): void {
  if (value === null) db.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
  else {
    db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      key,
      value
    )
  }
}

/** Saved settings (defaults filled in). `saved` = Matt has saved them at least once. */
export function readDayJobSettings(db: DatabaseSync): { settings: DayJobSettings; saved: boolean } {
  const raw = getSetting(db, DAY_JOB_SETTINGS_KEY)
  if (raw === null) return { settings: normalizeDayJobSettings({}), saved: false }
  try {
    return { settings: normalizeDayJobSettings(JSON.parse(raw)), saved: true }
  } catch {
    return { settings: normalizeDayJobSettings({}), saved: false }
  }
}

/**
 * The day-job item: the saved one if it exists and can be timed. Until the settings are saved the
 * default (#197) is used only if it is called "Day job", so a different database never treats
 * some other item 197 as the day job.
 */
export function resolveDayJobItem(db: DatabaseSync): { id: number; title: string } | null {
  const { settings, saved } = readDayJobSettings(db)
  if (settings.taskId === null) return null
  const t = db.prepare('SELECT id, title, level FROM tasks WHERE id = ?').get(settings.taskId) as
    | { id: number; title: string; level: Level }
    | undefined
  if (!t || !TIMER_LEVELS.includes(t.level)) return null
  if (!saved && settings.taskId === DAY_JOB_DEFAULT_TASK_ID && !/day\s*job/i.test(t.title)) return null
  return { id: t.id, title: t.title }
}

function subtreeIds(db: DatabaseSync, rootId: number): Set<number> {
  const rows = db
    .prepare(
      `WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT t.id FROM tasks t JOIN sub ON t.parent_id = sub.id)
       SELECT id FROM sub`
    )
    .all(rootId) as { id: number }[]
  return new Set(rows.map((r) => r.id))
}

/**
 * The day-job item and everything under it, while the feature is on (null = off or no item). An
 * entry is day-job time when its effective item is in this set.
 */
export function dayJobItemIds(db: DatabaseSync): Set<number> | null {
  const { settings } = readDayJobSettings(db)
  if (!settings.enabled) return null
  const item = resolveDayJobItem(db)
  return item ? subtreeIds(db, item.id) : null
}

const noResult = (): DayJobTickResult => ({ started: null, backdated: null, capped: null, tookOverFrom: null, note: null })

export class DayJobRepository {
  private readonly db: DatabaseSync
  private readonly time: TimeRepository
  private readonly calendar: DayJobCalendarLike | null

  constructor(db: DatabaseSync, time: TimeRepository, opts: { calendar?: DayJobCalendarLike | null } = {}) {
    this.db = db
    this.time = time
    this.calendar = opts.calendar ?? null
  }

  // ---------- settings ----------

  getSettings(): DayJobSettings {
    return readDayJobSettings(this.db).settings
  }

  saveSettings(patch: Partial<DayJobSettings>): DayJobSettings {
    const cur = this.getSettings()
    const next: DayJobSettings = { ...cur }
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled)
    if (patch.taskId !== undefined) {
      if (patch.taskId !== null) {
        const t = this.db.prepare('SELECT level FROM tasks WHERE id = ?').get(patch.taskId) as { level: Level } | undefined
        if (!t) throw new Error(`Item ${patch.taskId} not found`)
        if (!TIMER_LEVELS.includes(t.level)) throw new Error("Time can't be tracked on a vision; pick a project or an item under one")
      }
      next.taskId = patch.taskId
    }
    if (patch.workDays !== undefined) {
      if (!Array.isArray(patch.workDays) || patch.workDays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
        throw new Error('Work days are numbers 0 (Sunday) to 6 (Saturday)')
      }
      next.workDays = [...new Set(patch.workDays)].sort()
    }
    if (patch.startTime !== undefined) next.startTime = normalizeHm(patch.startTime, 'start time')
    if (patch.cutoffTime !== undefined) next.cutoffTime = normalizeHm(patch.cutoffTime, 'cutoff time')
    if (patch.wakingStart !== undefined) next.wakingStart = normalizeHm(patch.wakingStart, 'waking-hours start')
    if (patch.wakingEnd !== undefined) next.wakingEnd = normalizeHm(patch.wakingEnd, 'waking-hours end')
    if (patch.useCalendar !== undefined) next.useCalendar = Boolean(patch.useCalendar)
    if (patch.businessRootId !== undefined) {
      if (patch.businessRootId !== null && !this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(patch.businessRootId)) {
        throw new Error(`Item ${patch.businessRootId} not found`)
      }
      next.businessRootId = patch.businessRootId
    }
    if (next.startTime >= next.cutoffTime) throw new Error('The cutoff time must be after the start time')
    setSetting(this.db, DAY_JOB_SETTINGS_KEY, JSON.stringify(next))
    return next
  }

  /** The day-job item (null = none set, or it was deleted). */
  item(): { id: number; title: string } | null {
    return resolveDayJobItem(this.db)
  }

  /** Business root: the chosen item, else the vision called "Together Forge". */
  business(): { id: number; title: string } | null {
    const s = this.getSettings()
    if (s.businessRootId !== null) {
      const t = this.db.prepare('SELECT id, title FROM tasks WHERE id = ?').get(s.businessRootId) as
        | { id: number; title: string }
        | undefined
      if (t) return { id: t.id, title: t.title }
    }
    const v = this.db
      .prepare("SELECT id, title FROM tasks WHERE level = 'vision' AND lower(trim(title)) = 'together forge' ORDER BY id LIMIT 1")
      .get() as { id: number; title: string } | undefined
    return v ? { id: v.id, title: v.title } : null
  }

  // ---------- work days ----------

  /** Is `date` a work day (weekday list, or the calendar's "Work" events when it has any)? */
  workDay(date: string): DayJobDay {
    const s = this.getSettings()
    let events: CalendarEvent[] | null = null
    if (this.calendar && s.useCalendar) {
      try {
        if (this.calendar.listSources().length > 0) {
          events = this.calendar.getEvents(addDays(date, -DAY_JOB_CALENDAR_WINDOW_DAYS), addDays(date, DAY_JOB_CALENDAR_WINDOW_DAYS))
        }
      } catch {
        events = null // no usable calendar: the weekday list decides
      }
    }
    return decideWorkDay(date, s, events)
  }

  // ---------- activity ----------

  getLastActivity(): string | null {
    return getSetting(this.db, DAY_JOB_ACTIVITY_KEY)
  }

  /** Remember the last time the PC showed activity (only moves forward). */
  recordActivity(at: Date): void {
    const cur = this.getLastActivity()
    const iso = at.toISOString()
    if (cur && cur >= iso) return
    setSetting(this.db, DAY_JOB_ACTIVITY_KEY, iso)
  }

  // ---------- the rules ----------

  /**
   * Run the day-job rules for `now`: the cutoff first, then today's auto-start. Safe to call often
   * and from the app and the MCP server at once (one write transaction; today is decided once).
   * `lastActivityAt` = the last PC activity the caller knows of (else the stored one).
   */
  tick(now: Date = new Date(), opts: { lastActivityAt?: string | null } = {}): DayJobTickResult {
    const result = noResult()
    const s = this.getSettings()
    const ids = dayJobItemIds(this.db)
    const item = this.item()
    if (!s.enabled || !ids || !item) return result
    this.tx(() => {
      this.applyCutoff(now, s, opts.lastActivityAt ?? this.getLastActivity(), result)
      this.autoStart(now, s, ids, item.id, result)
    })
    return result
  }

  private applyCutoff(now: Date, s: DayJobSettings, activity: string | null, result: DayJobTickResult): void {
    const running = this.time.getRunning(now)
    if (!running?.dayJob) return
    const startedAt = running.entry.startedAt
    const day = toLocalDateString(new Date(startedAt))
    let cutoff = atLocalTime(day, s.cutoffTime)
    if (cutoff.toISOString() <= startedAt) cutoff = atLocalTime(addDays(day, 1), s.cutoffTime)
    if (now < cutoff) return
    const cutoffIso = cutoff.toISOString()
    const useActivity = activity !== null && activity > startedAt && activity < cutoffIso
    const end = useActivity ? new Date(activity) : cutoff
    const entry = this.time.stopTimer(end)
    if (!entry) return
    result.capped = entry.id
    const state = this.state()
    state.flags = [
      ...state.flags.filter((f) => f.entryId !== entry.id),
      { entryId: entry.id, date: day, endedAt: entry.endedAt!, reason: useActivity ? 'activity' : 'cutoff' }
    ]
    this.saveState(state)
  }

  private autoStart(now: Date, s: DayJobSettings, ids: Set<number>, itemId: number, result: DayJobTickResult): void {
    const today = toLocalDateString(now)
    const state = this.state()
    if (state.handledDate === today) return
    if (!this.workDay(today).workDay) return
    const startAt = atLocalTime(today, s.startTime)
    if (now < startAt) return
    const startIso = startAt.toISOString()
    const handled = (note: string): void => {
      result.note = note
      this.saveState({ ...this.state(), handledDate: today, handledNote: note })
    }
    const isDayJob = (e: TimeEntryWithPath): boolean => e.itemId !== null && ids.has(e.itemId)
    const entries = this.time.listEntries({ from: today, to: today }, now)
    if (entries.some((e) => isDayJob(e) && e.endedAt !== null)) return handled('You already stopped a day-job entry today.')

    const running = this.time.getRunning(now)
    if (running?.dayJob) {
      // Started by hand (e.g. from chat at 7:03): move its start back, unless other time sits in between.
      const r = running.entry
      if (r.startedAt > startIso && toLocalDateString(new Date(r.startedAt)) === today) {
        const between = entries.some(
          (e) => !isDayJob(e) && e.id !== r.id && (e.endedAt ?? now.toISOString()) > startIso && e.startedAt < r.startedAt
        )
        if (!between) {
          this.time.updateEntry(r.id, { startedAt: startIso }, now)
          result.backdated = r.id
          return handled(`Moved the day-job start back to ${formatHm12(s.startTime)}.`)
        }
      }
      return handled('The day-job timer was already running.')
    }
    if (now >= atLocalTime(today, s.cutoffTime)) return handled('Forge Desk first ran after the cutoff time; nothing was started.')
    // Time tracked after the start time (other than a timer still running from before it) means
    // Matt was at his desk: don't start the day job over it.
    const worked = entries.some(
      (e) => !isDayJob(e) && (e.endedAt ?? now.toISOString()) > startIso && !(e.endedAt === null && e.startedAt <= startIso)
    )
    const earlier = this.time.listEntries({ from: addDays(today, -1), to: addDays(today, -1) }, now)
    const workedFromYesterday = earlier.some((e) => !isDayJob(e) && e.endedAt !== null && e.endedAt > startIso)
    if (worked || workedFromYesterday) {
      return handled(`Not started: other time was tracked after ${formatHm12(s.startTime)}.`)
    }
    if (running) {
      // One timer at a time: the business timer stops at the start time and the day job takes over.
      this.time.stopTimer(startAt)
      result.tookOverFrom = running.entry.id
    }
    const started = this.time.start({ taskId: itemId, note: 'Day job', stopDayJob: true }, startAt)
    result.started = started.entry.id
    handled(
      now.getTime() - startAt.getTime() > 60_000
        ? `Started at ${formatHm12(s.startTime)} (backdated: Forge Desk first ran at ${formatHm12(
            `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
          )}).`
        : `Started at ${formatHm12(s.startTime)}.`
    )
  }

  // ---------- views ----------

  getStatus(now: Date = new Date()): DayJobStatus {
    const s = this.getSettings()
    const today = toLocalDateString(now)
    const running = this.time.getRunning(now)
    const state = this.state()
    return {
      enabled: s.enabled,
      item: this.item(),
      business: this.business(),
      settings: s,
      running: Boolean(running?.dayJob),
      runningEntryId: running?.dayJob ? running.entry.id : null,
      runningSince: running?.dayJob ? running.entry.startedAt : null,
      today: this.workDay(today),
      todayStartAt: atLocalTime(today, s.startTime).toISOString(),
      todayNote: state.handledDate === today ? state.handledNote : null,
      flags: this.flagViews(now)
    }
  }

  /** Stop flagging an entry (its time was checked). */
  dismissFlag(entryId: number): DayJobStatus {
    this.tx(() => {
      const state = this.state()
      this.saveState({ ...state, flags: state.flags.filter((f) => f.entryId !== entryId) })
    })
    return this.getStatus()
  }

  /**
   * Day-job hours vs business hours per week or month (`periods` of them, the current one last),
   * the share of waking hours, and the running total since the first day-job entry.
   */
  getReport(query: { groupBy?: DayJobGroupBy; periods?: number } = {}, now: Date = new Date()): DayJobReport {
    const s = this.getSettings()
    const groupBy: DayJobGroupBy = query.groupBy === 'month' ? 'month' : 'week'
    const periods = Math.max(1, Math.min(104, Math.floor(query.periods ?? (groupBy === 'week' ? 8 : 6))))
    const today = toLocalDateString(now)
    const item = this.item()
    const business = this.business()
    const cur = groupBy === 'week' ? weekStartOf(today) : monthStartOf(today)
    const starts: string[] = [cur]
    for (let i = 1; i < periods; i++) {
      const prev = groupBy === 'week' ? addDays(starts[0], -7) : monthStartOf(addDays(starts[0], -1))
      starts.unshift(prev)
    }
    const perDay = wakingSecondsPerDay(s)
    const classify = this.classifier(item, business)
    const entries = this.time.listEntries({ from: starts[0], to: today }, now)
    const buckets: DayJobBucket[] = starts.map((start) => {
      const last = addDays(nextPeriod(start, groupBy), -1)
      const end = last < today ? last : today
      let days = 0
      for (let d = start; d <= end; d = addDays(d, 1)) days++
      return { start, end, dayJobSeconds: 0, businessSeconds: 0, wakingSeconds: days * perDay, share: 0, workDays: 0 }
    })
    const workDates = buckets.map(() => new Set<string>())
    for (const e of entries) {
      const date = toLocalDateString(new Date(e.startedAt))
      const i = buckets.findIndex((b) => b.start <= date && date <= b.end)
      if (i < 0) continue
      const kind = classify(e)
      if (kind === 'dayjob') {
        buckets[i].dayJobSeconds += e.seconds
        workDates[i].add(date)
      } else if (kind === 'business') buckets[i].businessSeconds += e.seconds
    }
    buckets.forEach((b, i) => {
      b.workDays = workDates[i].size
      b.share = b.wakingSeconds > 0 ? Math.min(1, b.dayJobSeconds / b.wakingSeconds) : 0
    })
    // Running total: every day-job entry ever, and business time since the first one.
    let since: string | null = null
    let dayJobTotal = 0
    let businessTotal = 0
    if (item) {
      const all = this.time.listEntries({ underId: item.id }, now)
      for (const e of all) {
        dayJobTotal += e.seconds
        if (since === null || e.startedAt < since) since = e.startedAt
      }
      if (since !== null) {
        for (const e of this.time.listEntries({ from: toLocalDateString(new Date(since)) }, now)) {
          if (classify(e) === 'business') businessTotal += e.seconds
        }
      }
    }
    return {
      groupBy,
      item,
      business,
      wakingStart: s.wakingStart,
      wakingEnd: s.wakingEnd,
      buckets,
      lifetime: { dayJobSeconds: dayJobTotal, businessSeconds: businessTotal, since }
    }
  }

  /** Day job vs business vs other time in a date range (inclusive local dates), for get_time_report. */
  getSplit(from: string, to: string, now: Date = new Date()): DayJobSplit {
    const s = this.getSettings()
    const item = this.item()
    const business = this.business()
    const classify = this.classifier(item, business)
    const out: DayJobSplit = {
      item,
      business,
      dayJobSeconds: 0,
      businessSeconds: 0,
      otherSeconds: 0,
      wakingSeconds: 0,
      share: 0
    }
    const today = toLocalDateString(now)
    for (let d = from; d <= to && d <= today; d = addDays(d, 1)) out.wakingSeconds += wakingSecondsPerDay(s)
    for (const e of this.time.listEntries({ from, to }, now)) {
      const k = classify(e)
      if (k === 'dayjob') out.dayJobSeconds += e.seconds
      else if (k === 'business') out.businessSeconds += e.seconds
      else out.otherSeconds += e.seconds
    }
    out.share = out.wakingSeconds > 0 ? Math.min(1, out.dayJobSeconds / out.wakingSeconds) : 0
    return out
  }

  /** This week's day job vs business split, for the Brief (null = no day-job item). */
  getWeek(today: string = toLocalDateString(), now: Date = new Date()): DayJobWeek | null {
    const item = this.item()
    if (!item) return null
    const business = this.business()
    const classify = this.classifier(item, business)
    const weekStart = weekStartOf(today)
    let dayJob = 0
    let biz = 0
    for (const e of this.time.listEntries({ from: weekStart, to: today }, now)) {
      const k = classify(e)
      if (k === 'dayjob') dayJob += e.seconds
      else if (k === 'business') biz += e.seconds
    }
    const running = this.time.getRunning(now)
    return {
      weekStart,
      dayJobSeconds: dayJob,
      businessSeconds: biz,
      businessTitle: business?.title ?? null,
      itemTitle: item.title,
      running: Boolean(running?.dayJob),
      runningSince: running?.dayJob ? running.entry.startedAt : null,
      flags: this.flagViews(now)
    }
  }

  // ---------- helpers ----------

  /** dayjob / business / other for an entry. Day-job time never counts as business. */
  private classifier(
    item: { id: number } | null,
    business: { id: number } | null
  ): (e: TimeEntryWithPath) => 'dayjob' | 'business' | 'other' {
    const dj = item ? subtreeIds(this.db, item.id) : new Set<number>()
    const biz = business ? subtreeIds(this.db, business.id) : null
    return (e) => {
      if (e.itemId !== null && dj.has(e.itemId)) return 'dayjob'
      if (biz === null) return 'business' // no business root: everything else counts
      return e.itemId !== null && biz.has(e.itemId) ? 'business' : 'other'
    }
  }

  /** Flags whose entry still has the end the cutoff gave it (changing the end clears the flag). */
  private flagViews(now: Date): DayJobFlagView[] {
    const oldest = addDays(toLocalDateString(now), -DAY_JOB_FLAG_DAYS)
    const out: DayJobFlagView[] = []
    for (const f of this.state().flags) {
      if (f.date < oldest) continue
      const e = this.time.getEntry(f.entryId, now)
      if (!e || e.endedAt !== f.endedAt) continue
      out.push({ ...f, title: e.title, startedAt: e.startedAt, seconds: e.seconds })
    }
    return out
  }

  private state(): DayJobState {
    const raw = getSetting(this.db, DAY_JOB_STATE_KEY)
    const empty: DayJobState = { handledDate: null, handledNote: null, flags: [] }
    if (!raw) return empty
    try {
      const v = JSON.parse(raw) as Partial<DayJobState>
      return {
        handledDate: typeof v.handledDate === 'string' ? v.handledDate : null,
        handledNote: typeof v.handledNote === 'string' ? v.handledNote : null,
        flags: Array.isArray(v.flags) ? (v.flags as DayJobFlag[]).filter((f) => f && Number.isInteger(f.entryId)) : []
      }
    } catch {
      return empty
    }
  }

  private saveState(s: DayJobState): void {
    // Keep the flag list short.
    setSetting(this.db, DAY_JOB_STATE_KEY, JSON.stringify({ ...s, flags: s.flags.slice(-20) }))
  }

  private tx(fn: () => void): void {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
}
