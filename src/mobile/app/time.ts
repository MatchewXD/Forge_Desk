// The phone's Time tab (Forge #360): pure helpers. No browser APIs and no rules of their own: the
// totals, the one-timer rule and the entry checks are the shared TimeRepository's (through DbHost);
// these only shape them for a small screen (the item picker, entries grouped by day, the start/end form).
import { toLocalDateString } from '../../shared/db/dates.ts'
import { TIMER_LEVELS, type TaskNode, type TimeEntryWithPath } from '../../shared/db/model.ts'
import type { EntryTimes } from '../db/host.ts'

export interface TimerItem {
  id: number
  title: string
  /** "Forge Desk › Phone app" (the ancestors below the vision) */
  path: string
}

/** Every open item a timer can run on (not visions), in tree order, with its path. */
export function timerItems(forest: readonly TaskNode[]): TimerItem[] {
  const out: TimerItem[] = []
  const walk = (list: readonly TaskNode[], path: string[]) => {
    for (const n of list) {
      if (n.status === 'done') continue
      if (TIMER_LEVELS.includes(n.level)) out.push({ id: n.id, title: n.title, path: path.slice(1).join(' › ') })
      walk(n.children, [...path, n.title])
    }
  }
  walk(forest, [])
  return out
}

/** The picker's search: every word must appear in the title or the path (case-insensitive). */
export function searchItems(items: readonly TimerItem[], query: string, limit = 30): TimerItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const hits = words.length
    ? items.filter((i) => {
        const hay = `${i.title} ${i.path}`.toLowerCase()
        return words.every((w) => hay.includes(w))
      })
    : items
  return hits.slice(0, limit)
}

/** The items timed most recently (newest first, each once), for one-tap restarts. */
export function recentItems(entries: readonly TimeEntryWithPath[], items: readonly TimerItem[], n = 5): TimerItem[] {
  const open = new Map(items.map((i) => [i.id, i]))
  const out: TimerItem[] = []
  for (const e of entries) {
    const it = e.taskId !== null ? open.get(e.taskId) : undefined
    if (it && !out.includes(it)) out.push(it)
    if (out.length >= n) break
  }
  return out
}

/** Entries grouped by the local day they started on, newest day first (entries keep their order). */
export function entriesByDay(entries: readonly TimeEntryWithPath[]): { date: string; seconds: number; entries: TimeEntryWithPath[] }[] {
  const out: { date: string; seconds: number; entries: TimeEntryWithPath[] }[] = []
  for (const e of entries) {
    const date = toLocalDateString(new Date(e.startedAt))
    let day = out.find((d) => d.date === date)
    if (!day) {
      day = { date, seconds: 0, entries: [] }
      out.push(day)
    }
    day.entries.push(e)
    day.seconds += e.seconds
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
}

/** A running timer's time since the totals were computed (`at`), so the totals tick live. */
export function sinceSeconds(at: string, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - Date.parse(at)) / 1000))
}

const pad = (n: number) => String(n).padStart(2, '0')

/** "9:05", local time. */
export function hhmm(iso: string): string {
  const d = new Date(iso)
  return `${d.getHours()}:${pad(d.getMinutes())}`
}

/** An entry's span: "9:05 – 10:30", or "9:05 – now" while it runs. */
export function entrySpan(e: Pick<TimeEntryWithPath, 'startedAt' | 'endedAt'>): string {
  return `${hhmm(e.startedAt)} – ${e.endedAt ? hhmm(e.endedAt) : 'now'}`
}

/** An ISO instant as a datetime-local input's value ("2026-11-30T09:05", local time, to the minute). */
export function toLocalInput(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A datetime-local value back to an ISO instant (local time); null when it isn't one. */
export function fromLocalInput(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0))
  const date = new Date(y, mo - 1, d, h, mi, s || 0, 0)
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d || date.getHours() !== h) return null
  return date.toISOString()
}

/** The edit form: start and end as datetime-local values ('' end = the running timer). */
export interface EntryForm {
  start: string
  end: string
}

export function entryForm(e: Pick<TimeEntryWithPath, 'startedAt' | 'endedAt'>): EntryForm {
  return { start: toLocalInput(e.startedAt), end: e.endedAt ? toLocalInput(e.endedAt) : '' }
}

/**
 * What to send for an edited entry: only the times that changed (to the minute; an untouched field
 * keeps its seconds), or the problem to show. The repository checks the rest (not in the future).
 */
export function entryTimes(
  e: Pick<TimeEntryWithPath, 'startedAt' | 'endedAt'>,
  form: EntryForm
): { ok: true; times: EntryTimes } | { ok: false; error: string } {
  const before = entryForm(e)
  const times: EntryTimes = {}
  let start = e.startedAt
  if (form.start !== before.start) {
    const s = fromLocalInput(form.start)
    if (!s) return { ok: false, error: 'Pick a start time.' }
    times.startedAt = start = s
  }
  let end = e.endedAt
  if (e.endedAt !== null && form.end !== before.end) {
    const x = fromLocalInput(form.end)
    if (!x) return { ok: false, error: 'Pick an end time.' }
    times.endedAt = end = x
  }
  if (end !== null && Date.parse(end) < Date.parse(start)) return { ok: false, error: 'The end is before the start.' }
  return { ok: true, times }
}
