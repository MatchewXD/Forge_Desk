// When the phone syncs (Forge #305, docs/SYNC_PLAN.md section 3 "When"): at start, every 60 s while
// the app is open and online, 3 s after a local change, when the browser comes back online, when the
// app is brought to the front, and on "Sync now". A PWA can't sync in the background on Android, so
// nothing runs while it's hidden. After a failed run it backs off (5 min) unless asked. Pure timing
// rules, no browser APIs (the page feeds it events).
import { SYNC_DEBOUNCE_MS, SYNC_INTERVAL_MS, SYNC_RETRY_MS } from '../../shared/sync/model.ts'

/** Brought to the front again: sync unless the last try was this recent. */
export const FOREGROUND_MIN_GAP_MS = 10_000

export interface SyncLoopState {
  signedIn: boolean
  online: boolean
  visible: boolean
  running: boolean
  /** Last finished run (ms), null = never */
  lastRunAt: number | null
  lastFailed: boolean
  /** A local change is waiting since (ms) */
  changedAt: number | null
  /** Something asked for a run now (start, online, foreground, Sync now) */
  requested: boolean
}

export function initialSyncLoop(): SyncLoopState {
  return { signedIn: false, online: true, visible: true, running: false, lastRunAt: null, lastFailed: false, changedAt: null, requested: true }
}

/** Should a run start now? */
export function syncDue(s: SyncLoopState, now: number): boolean {
  if (!s.signedIn || !s.online || !s.visible || s.running) return false
  if (s.requested) return true
  if (s.lastRunAt === null) return true
  const since = now - s.lastRunAt
  if (s.lastFailed) return since >= SYNC_RETRY_MS
  if (s.changedAt !== null && now - s.changedAt >= SYNC_DEBOUNCE_MS) return true
  return since >= SYNC_INTERVAL_MS
}

export type SyncLoopEvent =
  | { type: 'signed-in' }
  | { type: 'signed-out' }
  | { type: 'online'; online: boolean }
  | { type: 'visible'; visible: boolean; now: number }
  | { type: 'changed'; now: number }
  | { type: 'sync-now' }
  | { type: 'started' }
  | { type: 'finished'; now: number; ok: boolean; pending: number }

export function syncLoopReduce(s: SyncLoopState, e: SyncLoopEvent): SyncLoopState {
  switch (e.type) {
    case 'signed-in':
      return { ...s, signedIn: true, requested: true, lastFailed: false }
    case 'signed-out':
      return { ...initialSyncLoop(), online: s.online, visible: s.visible, signedIn: false, requested: false }
    case 'online':
      return { ...s, online: e.online, requested: s.requested || (e.online && !s.online) }
    case 'visible': {
      const back = e.visible && !s.visible
      const recent = s.lastRunAt !== null && e.now - s.lastRunAt < FOREGROUND_MIN_GAP_MS
      return { ...s, visible: e.visible, requested: s.requested || (back && !recent) }
    }
    case 'changed':
      return { ...s, changedAt: s.changedAt ?? e.now }
    case 'sync-now':
      return { ...s, requested: true }
    case 'started':
      return { ...s, running: true, requested: false }
    case 'finished':
      // Changes made while it ran are still waiting: debounce them again from now.
      return { ...s, running: false, lastRunAt: e.now, lastFailed: !e.ok, changedAt: !e.ok ? s.changedAt : e.pending > 0 ? e.now : null }
  }
}

export interface SyncChipInput {
  online: boolean
  running: boolean
  pending: number
  conflicts: number
  lastPullAt: string | null
  lastError: string | null
}

/** The small status chip ("Offline · 3 changes waiting", plan section 12). */
export function syncChip(s: SyncChipInput, now = Date.now()): { tone: 'ok' | 'busy' | 'warn' | 'bad'; label: string } {
  const waiting = s.pending === 1 ? '1 change waiting' : `${s.pending} changes waiting`
  if (!s.online) return { tone: 'warn', label: s.pending > 0 ? `Offline · ${waiting}` : 'Offline' }
  if (s.running) return { tone: 'busy', label: 'Syncing…' }
  if (s.lastError) return { tone: 'bad', label: 'Sync problem' }
  if (s.conflicts > 0) return { tone: 'warn', label: s.conflicts === 1 ? '1 conflict' : `${s.conflicts} conflicts` }
  if (s.pending > 0) return { tone: 'busy', label: waiting }
  if (!s.lastPullAt) return { tone: 'warn', label: 'Not synced yet' }
  const min = Math.floor((now - Date.parse(s.lastPullAt)) / 60_000)
  return { tone: 'ok', label: min < 1 ? 'Synced just now' : min < 60 ? `Synced ${min} min ago` : `Synced ${Math.floor(min / 60)} h ago` }
}
