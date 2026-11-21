// Day job timer (Forge #198): types, defaults and pure helpers. Renderer-safe (no node:sqlite).
// The rules (auto-start, backdating, the 11 PM cap, reports) live in DayJobRepository
// (day-job-repository.ts) so the app and the MCP server behave the same.
import { addDays, parseLocalDate, toLocalDateString } from './dates.ts'
import type { CalendarEvent, RunningTimer } from './model.ts'

/** app_settings keys */
export const DAY_JOB_SETTINGS_KEY = 'dayjob.settings'
export const DAY_JOB_STATE_KEY = 'dayjob.state'
/** Last time the PC showed activity (ISO), written by the app; used by the 11 PM cap. */
export const DAY_JOB_ACTIVITY_KEY = 'dayjob.lastActivityAt'

/** The "Life › Day job" project Matt made on the board. Used only while it looks like the day job. */
export const DAY_JOB_DEFAULT_TASK_ID = 197
/** 0 = Sunday … 6 = Saturday. Default: Tue, Thu, Fri, Sat. */
export const DAY_JOB_DEFAULT_WORK_DAYS: readonly number[] = [2, 4, 5, 6]
/** Calendar events with this title (case and spaces ignored) mark a work day. */
export const DAY_JOB_CALENDAR_TITLE = 'work'
/** The calendar rule only applies once "Work" events show up within this many days of the day. */
export const DAY_JOB_CALENDAR_WINDOW_DAYS = 28
/** Flags older than this are dropped from the Brief. */
export const DAY_JOB_FLAG_DAYS = 14
export const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

/** Error text the app and Claude see when a business timer would replace a running day-job timer. */
export const DAY_JOB_RUNNING_MESSAGE = 'The day-job timer is running'

export interface DayJobSettings {
  enabled: boolean
  /** The day-job item (any timer level). Its time and everything under it is day-job time. */
  taskId: number | null
  /** 0 = Sunday … 6 = Saturday */
  workDays: number[]
  /** HH:MM, when the day job starts (auto-start time) */
  startTime: string
  /** HH:MM, a still-running day-job timer is stopped at this time (or at the last PC activity before it) */
  cutoffTime: string
  /** With a calendar set up: a "Work" event makes a work day, a work weekday without one is a day off */
  useCalendar: boolean
  /** Waking-hours baseline for the "share of your waking hours" figure (HH:MM) */
  wakingStart: string
  wakingEnd: string
  /** Business time = time under this item (default: the vision called "Together Forge") */
  businessRootId: number | null
}

export const DEFAULT_DAY_JOB_SETTINGS: DayJobSettings = {
  enabled: true,
  taskId: DAY_JOB_DEFAULT_TASK_ID,
  workDays: [...DAY_JOB_DEFAULT_WORK_DAYS],
  startTime: '06:00',
  cutoffTime: '23:00',
  useCalendar: true,
  wakingStart: '06:00',
  wakingEnd: '22:00',
  businessRootId: null
}

/** An entry the 11 PM cap stopped, shown in the Brief until its end time is changed. */
export interface DayJobFlag {
  entryId: number
  /** Local date the entry started */
  date: string
  /** The end the cap gave it (ISO) */
  endedAt: string
  /** activity = last PC activity before the cutoff; cutoff = no activity known, so the cutoff time */
  reason: 'activity' | 'cutoff'
}

/** What DayJobRepository remembers between runs (app_settings DAY_JOB_STATE_KEY). */
export interface DayJobState {
  /** Local date whose auto-start has been decided (started, skipped or already stopped) */
  handledDate: string | null
  /** What happened that day, in words */
  handledNote: string | null
  flags: DayJobFlag[]
}

export type DayJobDaySource = 'weekdays' | 'calendar'

export interface DayJobDay {
  date: string
  workDay: boolean
  source: DayJobDaySource
}

export interface DayJobTickResult {
  /** The day-job entry started (backdated to the start time) by this run */
  started: number | null
  /** A running day-job entry whose start moved back to the start time */
  backdated: number | null
  /** A day-job entry stopped by the cutoff */
  capped: number | null
  /** A business timer stopped at the start time because the day job took over */
  tookOverFrom: number | null
  note: string | null
}

export interface DayJobFlagView extends DayJobFlag {
  title: string
  startedAt: string
  seconds: number
}

export interface DayJobStatus {
  enabled: boolean
  /** The resolved day-job item (null = none set, or it no longer exists) */
  item: { id: number; title: string } | null
  /** The business root used by the report */
  business: { id: number; title: string } | null
  settings: DayJobSettings
  /** True when the running timer is day-job time */
  running: boolean
  runningEntryId: number | null
  runningSince: string | null
  today: DayJobDay
  /** When today's auto-start happens / happened (ISO) */
  todayStartAt: string
  todayNote: string | null
  flags: DayJobFlagView[]
}

export type DayJobGroupBy = 'week' | 'month'

export interface DayJobBucket {
  /** First day (YYYY-MM-DD) */
  start: string
  /** Last day counted (today for the current period) */
  end: string
  dayJobSeconds: number
  businessSeconds: number
  /** Waking hours in the counted days (baseline × days) */
  wakingSeconds: number
  /** dayJob / waking (0..1) */
  share: number
  /** Days with day-job time */
  workDays: number
}

export interface DayJobReport {
  groupBy: DayJobGroupBy
  item: { id: number; title: string } | null
  business: { id: number; title: string } | null
  wakingStart: string
  wakingEnd: string
  /** Oldest first, the current period last */
  buckets: DayJobBucket[]
  /** All day-job time ever and since when */
  lifetime: { dayJobSeconds: number; businessSeconds: number; since: string | null }
}

/** Day job vs business in a range (MCP get_time_report). */
export interface DayJobSplit {
  item: { id: number; title: string } | null
  business: { id: number; title: string } | null
  dayJobSeconds: number
  businessSeconds: number
  /** Everything else (neither the day job nor under the business root) */
  otherSeconds: number
  /** Waking-hours baseline over the range's days up to today */
  wakingSeconds: number
  /** dayJob / waking */
  share: number
}

/** This week's split for the Brief card. */
export interface DayJobWeek {
  weekStart: string
  dayJobSeconds: number
  businessSeconds: number
  businessTitle: string | null
  itemTitle: string
  running: boolean
  runningSince: string | null
  flags: DayJobFlagView[]
}

/** True when a RunningTimer is the day job (set by TimeRepository.getRunning). */
export const isDayJobTimer = (t: RunningTimer | null | undefined): boolean => Boolean(t?.dayJob)

// ---------- pure helpers ----------

const HM = /^([01]?\d|2[0-3]):([0-5]\d)$/

export function isValidHm(v: unknown): v is string {
  return typeof v === 'string' && HM.test(v)
}

/** "6:00" → "06:00"; throws on anything else. */
export function normalizeHm(v: string, what = 'time'): string {
  const m = HM.exec((v ?? '').trim())
  if (!m) throw new Error(`Invalid ${what} "${v}" (expected HH:MM)`)
  return `${m[1].padStart(2, '0')}:${m[2]}`
}

export function hmMinutes(hm: string): number {
  const [h, m] = hm.split(':').map(Number)
  return h * 60 + m
}

/** The local instant `hm` on `date`. */
export function atLocalTime(date: string, hm: string): Date {
  const d = parseLocalDate(date)
  const [h, m] = hm.split(':').map(Number)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0)
}

/** "06:00" → "6:00 AM" */
export function formatHm12(hm: string): string {
  const [h, m] = hm.split(':').map(Number)
  const suffix = h < 12 ? 'AM' : 'PM'
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${suffix}`
}

/** Seconds in the waking-hours baseline of one day (wakingEnd before wakingStart wraps past midnight). */
export function wakingSecondsPerDay(s: Pick<DayJobSettings, 'wakingStart' | 'wakingEnd'>): number {
  let mins = hmMinutes(s.wakingEnd) - hmMinutes(s.wakingStart)
  if (mins <= 0) mins += 24 * 60
  return mins * 60
}

/** Fill in defaults and drop anything invalid (stored JSON may be old or hand-edited). */
export function normalizeDayJobSettings(raw: unknown): DayJobSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof DayJobSettings, unknown>>
  const d = DEFAULT_DAY_JOB_SETTINGS
  const days = Array.isArray(r.workDays)
    ? [...new Set(r.workDays.filter((x): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 6))].sort()
    : [...d.workDays]
  const id = (v: unknown, dflt: number | null): number | null =>
    v === null ? null : Number.isInteger(v) && (v as number) > 0 ? (v as number) : dflt
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : d.enabled,
    taskId: id(r.taskId, d.taskId),
    workDays: days,
    startTime: isValidHm(r.startTime) ? normalizeHm(r.startTime) : d.startTime,
    cutoffTime: isValidHm(r.cutoffTime) ? normalizeHm(r.cutoffTime) : d.cutoffTime,
    useCalendar: typeof r.useCalendar === 'boolean' ? r.useCalendar : d.useCalendar,
    wakingStart: isValidHm(r.wakingStart) ? normalizeHm(r.wakingStart) : d.wakingStart,
    wakingEnd: isValidHm(r.wakingEnd) ? normalizeHm(r.wakingEnd) : d.wakingEnd,
    businessRootId: id(r.businessRootId, d.businessRootId)
  }
}

/** A calendar event that marks a work day ("Work", all-day or timed). */
export function isWorkEvent(e: Pick<CalendarEvent, 'title'>): boolean {
  return e.title.trim().replace(/\s+/g, ' ').toLowerCase() === DAY_JOB_CALENDAR_TITLE
}

/**
 * Is `date` a work day? From the weekday list, unless `events` (calendar occurrences around the day,
 * or null without a calendar) contain "Work" events: then the calendar decides, a "Work" event on the
 * day makes it a work day and none makes it a day off.
 */
export function decideWorkDay(
  date: string,
  settings: Pick<DayJobSettings, 'workDays' | 'useCalendar'>,
  events: Pick<CalendarEvent, 'title' | 'startDate' | 'endDate'>[] | null
): DayJobDay {
  const work = events && settings.useCalendar ? events.filter(isWorkEvent) : []
  if (work.length > 0) {
    return { date, workDay: work.some((e) => e.startDate <= date && date <= e.endDate), source: 'calendar' }
  }
  return { date, workDay: settings.workDays.includes(parseLocalDate(date).getDay()), source: 'weekdays' }
}

/** Monday of the week containing `date`. */
export function weekStartOf(date: string): string {
  const dow = parseLocalDate(date).getDay()
  return addDays(date, -((dow + 6) % 7))
}

export function monthStartOf(date: string): string {
  return `${date.slice(0, 7)}-01`
}

export function nextPeriod(start: string, groupBy: DayJobGroupBy): string {
  if (groupBy === 'week') return addDays(start, 7)
  const d = parseLocalDate(start)
  return toLocalDateString(new Date(d.getFullYear(), d.getMonth() + 1, 1))
}

/** Hours with one decimal, e.g. "46.5 h". */
export function hoursText(seconds: number): string {
  const h = Math.max(0, seconds) / 3600
  return `${h >= 100 ? Math.round(h) : Math.round(h * 10) / 10} h`
}
