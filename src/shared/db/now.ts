// The "Now" page (Forge #181): one current-task card with Done → Next, on top of the Up Next list.
// Pure module (types + helpers): safe to import from the renderer. State lives in `app_settings`
// (keys below) and the rules in NowRepository (now-repository.ts), so the app and the MCP server
// (complete_current) behave the same.
import { formatDuration } from './model.ts'
import type { UpNextItem } from './up-next.ts'

/** app_settings keys */
export const NOW_SESSION_KEY = 'now.session'
export const NOW_AUTO_TIMER_KEY = 'now.autoTimer'
export const NOW_UNDO_KEY = 'now.undo'
export const NOW_SUMMARY_KEY = 'now.lastSummary'

export interface NowDoneItem {
  id: number
  title: string
  /** ISO instant */
  at: string
}

/** What is stored under NOW_SESSION_KEY while a work session runs. */
export interface NowSessionData {
  startedAt: string
  /** Non-null while paused */
  pausedAt: string | null
  /** Paused time before the current pause */
  pausedSeconds: number
  /** The item the session last showed as Now (to notice it changing elsewhere) */
  currentId: number | null
  done: NowDoneItem[]
}

/** A running (or paused) session, as the page shows it. */
export interface NowSession {
  startedAt: string
  paused: boolean
  /** Time since Get started, minus pauses */
  activeSeconds: number
  done: NowDoneItem[]
}

/** Shown when a session ends ("You finished 7 tasks in 3h 12m"). */
export interface NowSummary {
  startedAt: string
  endedAt: string
  /** Active time (pauses left out) */
  seconds: number
  done: NowDoneItem[]
  /** finished = the list ran out; stopped = Stop session */
  reason: 'finished' | 'stopped'
}

/** The last Done or Skip, for Back. */
export type NowUndo =
  | { kind: 'done'; id: number; title: string }
  | { kind: 'skip'; id: number; title: string }

export interface NowState {
  /** Up Next items[0], or null when nothing is planned */
  current: UpNextItem | null
  /** The one after it (the one-line peek) */
  next: UpNextItem | null
  /** Items in the list, Now included */
  remaining: number
  /** null = plan mode (no session running) */
  session: NowSession | null
  /** Start the timer when a card becomes Now (setting, default on) */
  autoTimer: boolean
  /** What Back would undo */
  undo: NowUndo | null
  /** The last session's summary, until dismissed */
  summary: NowSummary | null
}

/** Seconds between two ISO instants (never negative). */
export function secondsBetween(fromIso: string, toIso: string): number {
  return Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000))
}

/** Active time of a session at `nowIso`: since it started, minus pauses (incl. a pause still going). */
export function sessionActiveSeconds(s: NowSessionData, nowIso: string): number {
  const end = s.pausedAt ?? nowIso
  return Math.max(0, secondsBetween(s.startedAt, end) - s.pausedSeconds)
}

/** "You finished 7 tasks in 3h 12m" */
export function nowSummaryText(s: Pick<NowSummary, 'done' | 'seconds'>): string {
  const n = s.done.length
  const what = n === 0 ? 'no tasks' : n === 1 ? '1 task' : `${n} tasks`
  return `You finished ${what} in ${formatDuration(s.seconds)}`
}
