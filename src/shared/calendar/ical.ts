// Minimal iCalendar (RFC 5545) reader: parses VEVENTs and expands them into occurrences in a
// date range, handling time zones (TZID / UTC / floating), all-day events, RRULE recurrence,
// EXDATE / RDATE and moved or cancelled occurrences (RECURRENCE-ID).
// Pure module (only Intl), erasable TypeScript: runs under plain Node and in Electron.
import type { CalendarEvent } from '../db/model.ts'

const DAY_MS = 86_400_000

// ---------------------------------------------------------------------------------------------
// Wall-clock values and time zones
// ---------------------------------------------------------------------------------------------

/** A calendar date and time-of-day with no zone attached. */
export interface Wall {
  y: number
  m: number // 1-12
  d: number
  hh: number
  mi: number
  ss: number
}

/** Treat a wall-clock value as if it were UTC: lets us do date arithmetic without DST surprises. */
function wallToFloating(w: Wall): number {
  return Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mi, w.ss)
}

function floatingToWall(ms: number): Wall {
  const d = new Date(ms)
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    hh: d.getUTCHours(),
    mi: d.getUTCMinutes(),
    ss: d.getUTCSeconds()
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
    formatters.set(tz, f)
  }
  return f
}

/** The wall-clock time in `tz` at the instant `utcMs`. */
export function zonedWall(utcMs: number, tz: string): Wall {
  const parts: Record<string, number> = {}
  for (const p of formatter(tz).formatToParts(new Date(utcMs))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value)
  }
  return { y: parts.year, m: parts.month, d: parts.day, hh: parts.hour % 24, mi: parts.minute, ss: parts.second }
}

function offsetMs(utcMs: number, tz: string): number {
  const whole = Math.floor(utcMs / 1000) * 1000
  return wallToFloating(zonedWall(whole, tz)) - whole
}

/** The instant at which the wall clock in `tz` shows `w` (DST-aware; times in a spring-forward gap move later). */
export function zonedToUtc(w: Wall, tz: string): number {
  const floating = wallToFloating(w)
  const off1 = offsetMs(floating, tz)
  const guess = floating - off1
  const off2 = offsetMs(guess, tz)
  return off1 === off2 ? guess : floating - off2
}

// Outlook/Exchange feeds sometimes use Windows zone names instead of IANA ones.
const WINDOWS_ZONES: Record<string, string> = {
  'Pacific Standard Time': 'America/Los_Angeles',
  'Mountain Standard Time': 'America/Denver',
  'US Mountain Standard Time': 'America/Phoenix',
  'Central Standard Time': 'America/Chicago',
  'Eastern Standard Time': 'America/New_York',
  'Alaskan Standard Time': 'America/Anchorage',
  'Hawaiian Standard Time': 'Pacific/Honolulu',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Romance Standard Time': 'Europe/Paris',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'AUS Eastern Standard Time': 'Australia/Sydney',
  UTC: 'UTC'
}

const validZones = new Map<string, boolean>()
function isValidZone(tz: string): boolean {
  let ok = validZones.get(tz)
  if (ok === undefined) {
    try {
      formatter(tz)
      ok = true
    } catch {
      ok = false
    }
    validZones.set(tz, ok)
  }
  return ok
}

/** Resolve a TZID to an IANA zone, falling back to `fallback` if it can't be recognised. */
export function resolveZone(tzid: string | undefined, fallback: string): string {
  if (!tzid) return fallback
  const clean = tzid.replace(/^"|"$/g, '').trim()
  if (isValidZone(clean)) return clean
  const win = WINDOWS_ZONES[clean]
  if (win) return win
  // e.g. "/mozilla.org/20050126_1/America/Los_Angeles"
  const m = /([A-Za-z]+\/[A-Za-z_+-]+(?:\/[A-Za-z_+-]+)?)$/.exec(clean)
  if (m && isValidZone(m[1])) return m[1]
  return fallback
}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

interface Prop {
  name: string
  params: Record<string, string>
  value: string
}

/** A DTSTART-style value. `tz` is an IANA zone, 'UTC', or null for floating times. */
export interface IcsTime {
  allDay: boolean
  wall: Wall
  tz: string | null
}

export interface RawEvent {
  uid: string
  summary: string
  location: string | null
  description: string | null
  status: string | null
  start: IcsTime
  end: IcsTime | null
  /** From DURATION, if there's no DTEND */
  durationMs: number | null
  durationDays: number | null
  rrule: string | null
  exdates: IcsTime[]
  rdates: IcsTime[]
  recurrenceId: IcsTime | null
}

export interface ParsedCalendar {
  /** X-WR-TIMEZONE: the calendar's own zone, used for floating times */
  timeZone: string | null
  events: RawEvent[]
}

function unfold(text: string): string[] {
  const out: string[] = []
  for (const line of text.split(/\r\n|\n|\r/)) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) out[out.length - 1] += line.slice(1)
    else if (line.length > 0) out.push(line)
  }
  return out
}

function parseLine(line: string): Prop | null {
  // NAME *(;PARAM=VALUE) : VALUE — parameter values may be quoted and contain ':' or ';'
  let i = 0
  let quoted = false
  const segments: string[] = []
  let cur = ''
  for (; i < line.length; i++) {
    const c = line[i]
    if (c === '"') quoted = !quoted
    if (!quoted && (c === ';' || c === ':')) {
      segments.push(cur)
      cur = ''
      if (c === ':') break
      continue
    }
    cur += c
  }
  if (i >= line.length) return null
  const [name, ...rawParams] = segments
  const params: Record<string, string> = {}
  for (const p of rawParams) {
    const eq = p.indexOf('=')
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '')
  }
  return { name: name.toUpperCase(), params, value: line.slice(i + 1) }
}

function unescapeText(v: string): string {
  return v.replace(/\\([nN,;\\])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c))
}

const DATE_RE = /^(\d{4})(\d{2})(\d{2})$/
const DATETIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/

function parseTime(value: string, params: Record<string, string>): IcsTime | null {
  const v = value.trim()
  const dm = DATE_RE.exec(v)
  if (dm) return { allDay: true, wall: { y: +dm[1], m: +dm[2], d: +dm[3], hh: 0, mi: 0, ss: 0 }, tz: null }
  const tm = DATETIME_RE.exec(v)
  if (!tm) return null
  const wall = { y: +tm[1], m: +tm[2], d: +tm[3], hh: +tm[4], mi: +tm[5], ss: +tm[6] }
  return { allDay: false, wall, tz: tm[7] ? 'UTC' : (params.TZID ?? null) }
}

function parseTimeList(prop: Prop): IcsTime[] {
  if (prop.params.VALUE === 'PERIOD') return []
  return prop.value
    .split(',')
    .map((v) => parseTime(v, prop.params))
    .filter((t): t is IcsTime => t !== null)
}

/** "P1D", "PT1H30M", "-P2W" → whole days + exact milliseconds. */
function parseDuration(v: string): { days: number; ms: number } | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim())
  if (!m) return null
  const sign = m[1] === '-' ? -1 : 1
  const days = (Number(m[2] ?? 0) * 7 + Number(m[3] ?? 0)) * sign
  const ms = ((Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0)) * 60 + Number(m[6] ?? 0)) * 1000 * sign
  return { days, ms }
}

/** Parse an .ics document. Unknown components and properties are ignored. */
export function parseIcs(text: string): ParsedCalendar {
  const events: RawEvent[] = []
  let timeZone: string | null = null
  const stack: string[] = []
  let props: Prop[] | null = null

  for (const line of unfold(text)) {
    const prop = parseLine(line)
    if (!prop) continue
    if (prop.name === 'BEGIN') {
      const comp = prop.value.trim().toUpperCase()
      stack.push(comp)
      if (comp === 'VEVENT') props = []
      continue
    }
    if (prop.name === 'END') {
      const comp = stack.pop()
      if (comp === 'VEVENT' && props) {
        const ev = buildEvent(props)
        if (ev) events.push(ev)
        props = null
      }
      continue
    }
    const top = stack[stack.length - 1]
    if (top === 'VEVENT' && props) props.push(prop)
    else if (top === 'VCALENDAR' && prop.name === 'X-WR-TIMEZONE') timeZone = prop.value.trim()
  }
  return { timeZone, events }
}

function buildEvent(props: Prop[]): RawEvent | null {
  const get = (n: string): Prop | undefined => props.find((p) => p.name === n)
  const dtstart = get('DTSTART')
  const start = dtstart ? parseTime(dtstart.value, dtstart.params) : null
  if (!start) return null
  const dtend = get('DTEND')
  const duration = get('DURATION')
  const dur = duration ? parseDuration(duration.value) : null
  const rid = get('RECURRENCE-ID')
  const text = (n: string): string | null => {
    const p = get(n)
    const v = p ? unescapeText(p.value).trim() : ''
    return v ? v : null
  }
  return {
    uid: get('UID')?.value.trim() ?? '',
    summary: text('SUMMARY') ?? '(No title)',
    location: text('LOCATION'),
    description: text('DESCRIPTION'),
    status: get('STATUS')?.value.trim().toUpperCase() ?? null,
    start,
    end: dtend ? parseTime(dtend.value, dtend.params) : null,
    durationMs: dur ? dur.ms : null,
    durationDays: dur ? dur.days : null,
    rrule: get('RRULE')?.value.trim() ?? null,
    exdates: props.filter((p) => p.name === 'EXDATE').flatMap(parseTimeList),
    rdates: props.filter((p) => p.name === 'RDATE').flatMap(parseTimeList),
    recurrenceId: rid ? parseTime(rid.value, rid.params) : null
  }
}

// ---------------------------------------------------------------------------------------------
// Recurrence rules
// ---------------------------------------------------------------------------------------------

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

interface Rule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
  interval: number
  count: number | null
  until: IcsTime | null
  byDay: { n: number; wd: number }[]
  byMonthDay: number[]
  byMonth: number[]
  bySetPos: number[]
  wkst: number
}

function parseRule(s: string): Rule | null {
  const parts: Record<string, string> = {}
  for (const kv of s.split(';')) {
    const eq = kv.indexOf('=')
    if (eq > 0) parts[kv.slice(0, eq).toUpperCase()] = kv.slice(eq + 1).toUpperCase()
  }
  const freq = parts.FREQ
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') return null
  const nums = (v: string | undefined): number[] =>
    v ? v.split(',').map(Number).filter((n) => Number.isInteger(n) && n !== 0) : []
  const byDay: { n: number; wd: number }[] = []
  for (const tok of (parts.BYDAY ?? '').split(',')) {
    const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(tok.trim())
    if (m) byDay.push({ n: m[1] ? Number(m[1]) : 0, wd: WEEKDAYS.indexOf(m[2]) })
  }
  return {
    freq,
    interval: Math.max(1, Number(parts.INTERVAL) || 1),
    count: parts.COUNT ? Math.max(0, Number(parts.COUNT) || 0) : null,
    until: parts.UNTIL ? parseTime(parts.UNTIL, {}) : null,
    byDay,
    byMonthDay: nums(parts.BYMONTHDAY),
    byMonth: nums(parts.BYMONTH),
    bySetPos: nums(parts.BYSETPOS),
    wkst: parts.WKST ? Math.max(0, WEEKDAYS.indexOf(parts.WKST)) : 1
  }
}

// Day numbers: whole days since 1970-01-01 (a Thursday).
const dayNum = (y: number, m: number, d: number): number => Math.floor(Date.UTC(y, m - 1, d) / DAY_MS)
const weekday = (n: number): number => (((n + 4) % 7) + 7) % 7
const daysInMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate()
function dayParts(n: number): { y: number; m: number; d: number } {
  const dt = new Date(n * DAY_MS)
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() }
}

/** Days of month (y, m) selected by BYMONTHDAY / BYDAY, defaulting to `defaultDay`. */
function monthCandidates(rule: Rule, y: number, m: number, defaultDay: number): number[] {
  const dim = daysInMonth(y, m)
  const first = dayNum(y, m, 1)
  let days: number[]
  if (rule.byMonthDay.length) {
    days = rule.byMonthDay.map((v) => (v > 0 ? v : dim + 1 + v)).filter((v) => v >= 1 && v <= dim)
    if (rule.byDay.length) days = days.filter((v) => rule.byDay.some((b) => b.wd === weekday(first + v - 1)))
  } else if (rule.byDay.length) {
    days = []
    for (const b of rule.byDay) {
      const matching: number[] = []
      for (let v = 1; v <= dim; v++) if (weekday(first + v - 1) === b.wd) matching.push(v)
      if (b.n === 0) days.push(...matching)
      else {
        const pick = b.n > 0 ? matching[b.n - 1] : matching[matching.length + b.n]
        if (pick !== undefined) days.push(pick)
      }
    }
  } else {
    days = defaultDay <= dim ? [defaultDay] : []
  }
  return days.map((v) => first + v - 1)
}

function applySetPos(rule: Rule, days: number[]): number[] {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  if (!rule.bySetPos.length) return sorted
  const out = rule.bySetPos
    .map((p) => (p > 0 ? sorted[p - 1] : sorted[sorted.length + p]))
    .filter((v): v is number => v !== undefined)
  return [...new Set(out)].sort((a, b) => a - b)
}

/** Candidate day numbers for period `p` (0 = the period containing DTSTART). */
function periodDays(rule: Rule, p: number, startDay: number): { days: number[]; periodStart: number } {
  const s = dayParts(startDay)
  const inMonths = (d: number): boolean => !rule.byMonth.length || rule.byMonth.includes(dayParts(d).m)
  switch (rule.freq) {
    case 'DAILY': {
      const day = startDay + p * rule.interval
      const { m, d } = dayParts(day)
      const dim = daysInMonth(dayParts(day).y, m)
      const ok =
        inMonths(day) &&
        (!rule.byMonthDay.length || rule.byMonthDay.some((v) => (v > 0 ? v : dim + 1 + v) === d)) &&
        (!rule.byDay.length || rule.byDay.some((b) => b.wd === weekday(day)))
      return { days: ok ? [day] : [], periodStart: day }
    }
    case 'WEEKLY': {
      const week0 = startDay - ((weekday(startDay) - rule.wkst + 7) % 7)
      const ws = week0 + p * 7 * rule.interval
      const wds = rule.byDay.length ? rule.byDay.map((b) => b.wd) : [weekday(startDay)]
      const days: number[] = []
      for (let i = 0; i < 7; i++) if (wds.includes(weekday(ws + i)) && inMonths(ws + i)) days.push(ws + i)
      return { days: applySetPos(rule, days), periodStart: ws }
    }
    case 'MONTHLY': {
      const idx = s.y * 12 + (s.m - 1) + p * rule.interval
      const y = Math.floor(idx / 12)
      const m = (idx % 12) + 1
      const days = rule.byMonth.length && !rule.byMonth.includes(m) ? [] : monthCandidates(rule, y, m, s.d)
      return { days: applySetPos(rule, days), periodStart: dayNum(y, m, 1) }
    }
    case 'YEARLY': {
      const y = s.y + p * rule.interval
      let days: number[] = []
      if (!rule.byMonth.length && !rule.byMonthDay.length && rule.byDay.some((b) => b.n !== 0)) {
        // e.g. BYDAY=20MO: ordinal weekdays within the whole year
        const first = dayNum(y, 1, 1)
        const len = dayNum(y + 1, 1, 1) - first
        for (const b of rule.byDay) {
          const matching: number[] = []
          for (let i = 0; i < len; i++) if (weekday(first + i) === b.wd) matching.push(first + i)
          if (b.n === 0) days.push(...matching)
          else {
            const pick = b.n > 0 ? matching[b.n - 1] : matching[matching.length + b.n]
            if (pick !== undefined) days.push(pick)
          }
        }
      } else {
        const months = rule.byMonth.length
          ? rule.byMonth
          : rule.byMonthDay.length || rule.byDay.length
            ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
            : [s.m]
        for (const m of months) days.push(...monthCandidates(rule, y, m, s.d))
      }
      return { days: applySetPos(rule, days), periodStart: dayNum(y, 1, 1) }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Expansion
// ---------------------------------------------------------------------------------------------

/** One concrete occurrence before formatting. Timed: UTC ms. All-day: floating ms of the date. */
interface Occurrence {
  ev: RawEvent
  startMs: number
  endMs: number
  recurring: boolean
}

export interface ExpandOptions {
  /** First and last day of the range (YYYY-MM-DD, inclusive, in `timeZone`) */
  from: string
  to: string
  /** Zone the result's dates and times are expressed in */
  timeZone: string
  calendarId: string
  calendarName: string
}

/** Upper bound on generated occurrences per event, so a malformed rule can't hang the app. */
const MAX_PERIODS = 100_000

/**
 * Expand a parsed calendar into the occurrences that overlap [from, to] (inclusive days in
 * `timeZone`), sorted by start (all-day events first on each day).
 */
export function expandEvents(cal: ParsedCalendar, opts: ExpandOptions): CalendarEvent[] {
  const displayTz = opts.timeZone
  const floatTz = resolveZone(cal.timeZone ?? undefined, displayTz)
  const zoneOf = (t: IcsTime): string => (t.tz === 'UTC' ? 'UTC' : resolveZone(t.tz ?? undefined, floatTz))
  /** Comparable key: UTC ms for timed values, floating ms for dates. */
  const keyOf = (t: IcsTime, asAllDay: boolean): number =>
    asAllDay
      ? Date.UTC(t.wall.y, t.wall.m - 1, t.wall.d)
      : t.allDay
        ? zonedToUtc(t.wall, floatTz)
        : zonedToUtc(t.wall, zoneOf(t))

  // Range bounds, with a 2-day margin for zone differences.
  const [fy, fm, fd] = opts.from.split('-').map(Number)
  const [ty, tm, td] = opts.to.split('-').map(Number)
  const rangeStartFloat = Date.UTC(fy, fm - 1, fd) - 2 * DAY_MS
  const rangeEndFloat = Date.UTC(ty, tm - 1, td) + 3 * DAY_MS

  // Overrides (RECURRENCE-ID) by UID: they replace or cancel the generated occurrence.
  const overrides = new Map<string, Set<number>>()
  const masters: RawEvent[] = []
  const singles: RawEvent[] = []
  const masterByUid = new Map<string, RawEvent>()
  for (const ev of cal.events) if (!ev.recurrenceId) masterByUid.set(ev.uid, ev)
  for (const ev of cal.events) {
    if (ev.recurrenceId) {
      let set = overrides.get(ev.uid)
      if (!set) overrides.set(ev.uid, (set = new Set()))
      const master = masterByUid.get(ev.uid)
      set.add(keyOf(ev.recurrenceId, master ? master.start.allDay : ev.recurrenceId.allDay))
      if (ev.status !== 'CANCELLED') singles.push(ev)
    } else if (ev.status !== 'CANCELLED') {
      masters.push(ev)
    }
  }

  const occurrences: Occurrence[] = []

  const occurrenceAt = (ev: RawEvent, start: IcsTime, recurring: boolean): Occurrence => {
    const allDay = ev.start.allDay
    if (allDay) {
      const startMs = Date.UTC(start.wall.y, start.wall.m - 1, start.wall.d)
      let days = 1
      if (ev.end) days = Math.round((Date.UTC(ev.end.wall.y, ev.end.wall.m - 1, ev.end.wall.d) - Date.UTC(ev.start.wall.y, ev.start.wall.m - 1, ev.start.wall.d)) / DAY_MS)
      else if (ev.durationDays !== null) days = ev.durationDays + Math.floor((ev.durationMs ?? 0) / DAY_MS)
      return { ev, startMs, endMs: startMs + Math.max(1, days) * DAY_MS, recurring }
    }
    const startMs = keyOf(start, false)
    let dur = 0
    if (ev.end) dur = keyOf(ev.end, false) - keyOf(ev.start, false)
    else if (ev.durationMs !== null || ev.durationDays !== null)
      dur = (ev.durationDays ?? 0) * DAY_MS + (ev.durationMs ?? 0)
    return { ev, startMs, endMs: startMs + Math.max(0, dur), recurring }
  }

  for (const ev of singles) occurrences.push(occurrenceAt(ev, ev.start, true))

  for (const ev of masters) {
    const rule = ev.rrule ? parseRule(ev.rrule) : null
    if (!rule && !ev.rdates.length) {
      occurrences.push(occurrenceAt(ev, ev.start, false))
      continue
    }
    const allDay = ev.start.allDay
    const skip = new Set<number>(ev.exdates.map((t) => keyOf(t, allDay)))
    for (const k of overrides.get(ev.uid) ?? []) skip.add(k)
    const starts: IcsTime[] = [ev.start]

    if (rule) {
      const sw = ev.start.wall
      const startDay = dayNum(sw.y, sw.m, sw.d)
      const timeOfDay = allDay ? 0 : ((sw.hh * 60 + sw.mi) * 60 + sw.ss) * 1000
      // UNTIL as a wall-clock (floating) value in the event's own zone, so candidates compare cheaply.
      let untilFloat: number | null = null
      const u = rule.until
      if (u) {
        if (u.allDay) untilFloat = Date.UTC(u.wall.y, u.wall.m - 1, u.wall.d, 23, 59, 59)
        else if (u.tz === 'UTC') untilFloat = wallToFloating(zonedWall(wallToFloating(u.wall), allDay ? floatTz : zoneOf(ev.start)))
        else untilFloat = wallToFloating(u.wall)
      }
      let count = 1 // DTSTART is always the first occurrence
      const endDay = Math.floor(rangeEndFloat / DAY_MS)
      outer: for (let p = 0; p < MAX_PERIODS; p++) {
        const { days, periodStart } = periodDays(rule, p, startDay)
        if (periodStart > endDay) break
        for (const day of days) {
          if (day <= startDay) continue
          const { y, m, d } = dayParts(day)
          const t: IcsTime = { allDay, wall: { ...sw, y, m, d }, tz: ev.start.tz }
          if (untilFloat !== null && day * DAY_MS + timeOfDay > untilFloat) break outer
          if (rule.count !== null && count >= rule.count) break outer
          count++
          if (day > endDay) break outer
          starts.push(t)
        }
        if (rule.count !== null && count >= rule.count) break
      }
    }
    for (const r of ev.rdates) {
      if (allDay) starts.push({ ...r, allDay: true })
      else if (r.allDay) starts.push({ allDay: false, wall: { ...ev.start.wall, y: r.wall.y, m: r.wall.m, d: r.wall.d }, tz: ev.start.tz })
      else starts.push(r)
    }

    const seen = new Set<number>()
    for (const t of starts) {
      const k = keyOf(t, allDay)
      if (skip.has(k) || seen.has(k)) continue
      seen.add(k)
      // Quick filter in floating time before the exact zone conversion.
      const approx = Date.UTC(t.wall.y, t.wall.m - 1, t.wall.d)
      if (approx > rangeEndFloat) continue
      const occ = occurrenceAt(ev, t, true)
      if (allDay ? occ.endMs < rangeStartFloat : occ.endMs < rangeStartFloat - 2 * DAY_MS) continue
      occurrences.push(occ)
    }
  }

  const out: CalendarEvent[] = []
  for (const o of occurrences) {
    const e = format(o, displayTz, opts)
    if (e.startDate <= opts.to && e.endDate >= opts.from) out.push(e)
  }
  out.sort((a, b) =>
    a.startDate !== b.startDate
      ? a.startDate < b.startDate ? -1 : 1
      : a.allDay !== b.allDay
        ? a.allDay ? -1 : 1
        : a.start < b.start ? -1 : a.start > b.start ? 1 : a.title.localeCompare(b.title)
  )
  return out
}

const pad = (n: number): string => String(n).padStart(2, '0')
const dateStr = (w: Wall): string => `${w.y}-${pad(w.m)}-${pad(w.d)}`
const timeStr = (w: Wall): string => `${pad(w.hh)}:${pad(w.mi)}`

function format(o: Occurrence, tz: string, opts: ExpandOptions): CalendarEvent {
  const ev = o.ev
  const base = {
    calendarId: opts.calendarId,
    calendarName: opts.calendarName,
    title: ev.summary,
    location: ev.location,
    description: ev.description,
    recurring: o.recurring
  }
  if (ev.start.allDay) {
    const s = floatingToWall(o.startMs)
    const e = floatingToWall(o.endMs)
    const last = floatingToWall(o.endMs - DAY_MS)
    return {
      ...base,
      id: `${opts.calendarId}:${ev.uid}:${dateStr(s)}`,
      allDay: true,
      startDate: dateStr(s),
      endDate: dateStr(last),
      startTime: null,
      endTime: null,
      start: dateStr(s),
      end: dateStr(e)
    }
  }
  const s = zonedWall(o.startMs, tz)
  const e = zonedWall(o.endMs, tz)
  // An event ending exactly at midnight doesn't cover the next day.
  const lastDay = o.endMs > o.startMs ? zonedWall(o.endMs - 1, tz) : s
  return {
    ...base,
    id: `${opts.calendarId}:${ev.uid}:${new Date(o.startMs).toISOString()}`,
    allDay: false,
    startDate: dateStr(s),
    endDate: dateStr(lastDay),
    startTime: timeStr(s),
    endTime: timeStr(e),
    start: new Date(o.startMs).toISOString(),
    end: new Date(o.endMs).toISOString()
  }
}
