// Read-only calendar feeds (Google Calendar's "secret address in iCal format", or any .ics URL).
// Node-only (fs + fetch). Shared by the Electron main process and the MCP server, like
// TaskRepository: all calendar rules live here, never in IPC handlers, tools or UI.
//
// Files (next to the database, %APPDATA%\ForgeDesk by default; never in the repo):
//   calendars.json           the configured feeds, including their SECRET addresses
//   calendar-cache/<id>.json the last good download of each feed (+ when, and the last error)
// The secret address is never returned by this module's public API, never logged and never put
// into an error message: callers only see `urlHint`.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { defaultDbPath } from '../db/connection.ts'
import { addDays, isValidDate } from '../db/dates.ts'
import { CALENDAR_TIME_ZONE, type CalendarEvent, type CalendarSource } from '../db/model.ts'
import { expandEvents, parseIcs, type ParsedCalendar } from './ical.ts'

/** How often the app re-downloads feeds, and how stale a cache the MCP server accepts. */
export const CALENDAR_REFRESH_MS = 20 * 60_000
/** Longest range get_calendar_events / getEvents accepts, in days. */
export const CALENDAR_MAX_RANGE_DAYS = 366

const FETCH_TIMEOUT_MS = 20_000

export class CalendarError extends Error {}

interface StoredSource {
  id: string
  name: string
  url: string
}

interface CacheEntry {
  fetchedAt: string | null
  attemptedAt: string | null
  error: string | null
  ics: string | null
}

/** Folder for calendar config and cache: FORGE_DESK_CALENDAR_DIR, else the database's folder. */
export function defaultCalendarDir(): string {
  const override = process.env.FORGE_DESK_CALENDAR_DIR
  if (override) return override
  const db = defaultDbPath()
  if (db !== ':memory:') return dirname(db)
  return join(process.env.APPDATA ?? join(homedir(), '.config'), 'ForgeDesk')
}

/**
 * Accept https:// and webcal:// (Google's "Secret address in iCal format"); http:// only for
 * localhost (tests). Returns the URL to fetch.
 */
export function normalizeFeedUrl(raw: string): string {
  const trimmed = raw.trim()
  let url: URL
  try {
    url = new URL(trimmed.replace(/^webcals?:\/\//i, 'https://'))
  } catch {
    throw new CalendarError('That is not a valid web address. Paste the full "Secret address in iCal format".')
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    throw new CalendarError('The calendar address must start with https:// (or webcal://).')
  return url.toString()
}

/** "calendar.google.com/…/basic.ics": enough to recognise a feed without revealing its secret. */
export function feedUrlHint(url: string): string {
  try {
    const u = new URL(url)
    const last = u.pathname.split('/').filter(Boolean).pop()
    return last ? `${u.hostname}/…/${last}` : u.hostname
  } catch {
    return '(invalid address)'
  }
}

/** Make sure no message we store or show can contain the secret address (or its path). */
function scrub(message: string, url: string): string {
  let out = message
  try {
    const u = new URL(url)
    for (const s of [url, u.pathname, decodeURIComponent(u.pathname)]) if (s.length > 1) out = out.split(s).join('…')
  } catch {
    out = out.split(url).join('…')
  }
  return out
}

function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, path)
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

export interface CalendarServiceOptions {
  dir?: string
  timeZone?: string
  /** Injected for tests */
  fetch?: typeof fetch
  now?: () => Date
}

/**
 * Configured feeds + their cached copies. Reads the files on every call, so the app and the MCP
 * server (separate processes) always see each other's changes.
 */
export class CalendarService {
  readonly dir: string
  readonly timeZone: string
  private readonly fetchFn: typeof fetch
  private readonly now: () => Date
  private parsed = new Map<string, { fetchedAt: string | null; cal: ParsedCalendar }>()

  constructor(opts: CalendarServiceOptions = {}) {
    this.dir = opts.dir ?? defaultCalendarDir()
    this.timeZone = opts.timeZone ?? CALENDAR_TIME_ZONE
    this.fetchFn = opts.fetch ?? fetch
    this.now = opts.now ?? (() => new Date())
  }

  private get configPath(): string {
    return join(this.dir, 'calendars.json')
  }
  private cachePath(id: string): string {
    return join(this.dir, 'calendar-cache', `${id}.json`)
  }

  private readSources(): StoredSource[] {
    const cfg = readJson<{ calendars?: StoredSource[] }>(this.configPath, {})
    return Array.isArray(cfg.calendars)
      ? cfg.calendars.filter((c) => c && typeof c.id === 'string' && typeof c.url === 'string')
      : []
  }
  private writeSources(list: StoredSource[]): void {
    writeJsonAtomic(this.configPath, { calendars: list })
  }
  private readCache(id: string): CacheEntry {
    return readJson<CacheEntry>(this.cachePath(id), { fetchedAt: null, attemptedAt: null, error: null, ics: null })
  }

  private toPublic(s: StoredSource): CalendarSource {
    const c = this.readCache(s.id)
    return {
      id: s.id,
      name: s.name,
      urlHint: feedUrlHint(s.url),
      lastFetchedAt: c.fetchedAt,
      lastAttemptAt: c.attemptedAt,
      lastError: c.error
    }
  }

  listSources(): CalendarSource[] {
    return this.readSources().map((s) => this.toPublic(s))
  }

  /** Add a feed. Does not download it: call refresh() afterwards. */
  addSource(name: string, rawUrl: string): CalendarSource {
    const url = normalizeFeedUrl(rawUrl)
    const list = this.readSources()
    if (list.some((s) => s.url === url)) throw new CalendarError('That calendar is already added.')
    const source: StoredSource = { id: randomUUID().slice(0, 8), name: name.trim() || 'Calendar', url }
    list.push(source)
    this.writeSources(list)
    return this.toPublic(source)
  }

  renameSource(id: string, name: string): CalendarSource {
    const list = this.readSources()
    const s = list.find((x) => x.id === id)
    if (!s) throw new CalendarError(`Calendar ${id} not found`)
    s.name = name.trim() || s.name
    this.writeSources(list)
    return this.toPublic(s)
  }

  removeSource(id: string): void {
    const list = this.readSources()
    if (!list.some((s) => s.id === id)) throw new CalendarError(`Calendar ${id} not found`)
    this.writeSources(list.filter((s) => s.id !== id))
    rmSync(this.cachePath(id), { force: true })
    this.parsed.delete(id)
  }

  /**
   * Download feeds whose last attempt is older than `maxAgeMs` (all of them with force). A failed
   * download keeps the previous copy (offline use) and records the error. Never throws.
   */
  async refresh(opts: { force?: boolean; maxAgeMs?: number } = {}): Promise<CalendarSource[]> {
    const maxAge = opts.maxAgeMs ?? CALENDAR_REFRESH_MS
    const now = this.now()
    await Promise.all(
      this.readSources().map(async (s) => {
        const prev = this.readCache(s.id)
        const last = prev.attemptedAt ? Date.parse(prev.attemptedAt) : 0
        if (!opts.force && now.getTime() - last < maxAge) return
        const entry: CacheEntry = { ...prev, attemptedAt: now.toISOString() }
        try {
          const res = await this.fetchFn(s.url, {
            headers: { Accept: 'text/calendar, */*' },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
          })
          if (!res.ok) throw new CalendarError(res.status === 404 ? 'HTTP 404: the address was not found (was it reset in Google Calendar?)' : `HTTP ${res.status}`)
          const text = await res.text()
          if (!text.includes('BEGIN:VCALENDAR')) throw new CalendarError('The address did not return an iCal calendar.')
          entry.ics = text
          entry.fetchedAt = now.toISOString()
          entry.error = null
        } catch (err) {
          const e = err as Error & { cause?: { code?: string } }
          const msg =
            e instanceof CalendarError
              ? e.message
              : e.name === 'TimeoutError' || e.name === 'AbortError'
                ? 'Timed out'
                : `Network error${e.cause?.code ? ` (${e.cause.code})` : ''}`
          entry.error = scrub(msg, s.url)
        }
        writeJsonAtomic(this.cachePath(s.id), entry)
      })
    )
    return this.listSources()
  }

  /** True if any feed hasn't been attempted within `maxAgeMs`. */
  isStale(maxAgeMs: number = CALENDAR_REFRESH_MS): boolean {
    const now = this.now().getTime()
    return this.readSources().some((s) => {
      const at = this.readCache(s.id).attemptedAt
      return !at || now - Date.parse(at) >= maxAgeMs
    })
  }

  /** Occurrences overlapping [from, to] (inclusive YYYY-MM-DD in CALENDAR_TIME_ZONE), from the cached copies. */
  getEvents(from: string, to: string = from): CalendarEvent[] {
    if (!isValidDate(from) || !isValidDate(to)) throw new CalendarError('Dates must be YYYY-MM-DD')
    if (to < from) throw new CalendarError('`to` must not be before `from`')
    if (addDays(from, CALENDAR_MAX_RANGE_DAYS) < to)
      throw new CalendarError(`The range can be at most ${CALENDAR_MAX_RANGE_DAYS} days`)
    const out: CalendarEvent[] = []
    for (const s of this.readSources()) {
      const cal = this.parsedFor(s.id)
      if (!cal) continue
      out.push(
        ...expandEvents(cal, { from, to, timeZone: this.timeZone, calendarId: s.id, calendarName: s.name })
      )
    }
    return out.sort((a, b) =>
      a.startDate !== b.startDate
        ? a.startDate < b.startDate ? -1 : 1
        : a.allDay !== b.allDay
          ? a.allDay ? -1 : 1
          : a.start < b.start ? -1 : a.start > b.start ? 1 : 0
    )
  }

  private parsedFor(id: string): ParsedCalendar | null {
    if (!existsSync(this.cachePath(id))) return null
    const c = this.readCache(id)
    if (!c.ics) return null
    const hit = this.parsed.get(id)
    if (hit && hit.fetchedAt === c.fetchedAt) return hit.cal
    const cal = parseIcs(c.ics)
    this.parsed.set(id, { fetchedAt: c.fetchedAt, cal })
    return cal
  }
}
