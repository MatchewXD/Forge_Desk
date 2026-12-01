// Settings › Sync (Forge #303, docs/SYNC_PLAN.md section 13 task 4): types and pure helpers shared by
// the main process and the renderer. Renderer-safe: no Node imports.

/** Saved connection: the Supabase project URL and its PUBLIC key (never a secret / service-role key). */
export interface SyncConfig {
  url: string
  publishableKey: string
}

/** Windows Credential Manager name of the refresh token (plan section 6). The access token stays in memory. */
export const SYNC_REFRESH_TOKEN_TARGET = 'ForgeDesk/Sync refresh token'
/** Sync at least this often while signed in (plan section 3 "When"). */
export const SYNC_INTERVAL_MS = 60_000
/** …and this long after a local change (debounce). */
export const SYNC_DEBOUNCE_MS = 3_000
/** After a failed run, wait this long before the timer tries again (Sync now always works). */
export const SYNC_RETRY_MS = 5 * 60_000

/** The first-upload screen's warning (plan section 4, "One thing to be aware of"). */
export const FIRST_UPLOAD_WARNING =
  'Task titles, descriptions, notes, time-entry notes and idea text are uploaded to your Supabase project as they are. ' +
  'While sync is on, the Watch later list (title, channel, length, thumbnail and link of each saved video) goes up too, for the phone. ' +
  'Money, email, the rest of the Watch List, the AI asset library, repo paths, settings and every secret stay on this PC. ' +
  'If a description or note holds a password or key, remove it before uploading.'

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const json = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
    const v = JSON.parse(json) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Check and tidy a connection (throws Error with a plain message). The URL must be https (http only for
 * localhost, for tests); the key must be a publishable key (`sb_publishable_…`) or a legacy anon JWT.
 * Secret keys (`sb_secret_…`) and service-role JWTs are refused: they bypass Row Level Security.
 */
export function validateSyncConfig(input: Partial<SyncConfig> | null | undefined): SyncConfig {
  const rawUrl = (input?.url ?? '').trim()
  const key = (input?.publishableKey ?? '').trim()
  if (!rawUrl) throw new Error('Paste the Project URL (Supabase › Project Settings › API).')
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    throw new Error('The Project URL doesn’t look like a web address (https://<ref>.supabase.co).')
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('The Project URL must start with https://')
  if (u.username || u.password || u.search || u.hash) throw new Error('Use the plain Project URL, without a path or query.')
  if (u.pathname !== '/' && u.pathname !== '') throw new Error('Use the plain Project URL (https://<ref>.supabase.co), without a path.')
  if (/togetherforge/i.test(u.hostname)) throw new Error('That is a togetherforge.net address; use the Forge Desk sync project.')
  if (!key) throw new Error('Paste the publishable key (Supabase › Project Settings › API).')
  if (/^sb_secret_/i.test(key)) {
    throw new Error('That is a secret key. Never paste it into Forge Desk: use the publishable key (sb_publishable_…).')
  }
  if (/^sb_publishable_[\w-]{8,}$/.test(key)) return { url: u.origin, publishableKey: key }
  const payload = decodeJwtPayload(key)
  if (payload) {
    if (payload.role !== 'anon') {
      throw new Error(`That key has the role “${String(payload.role ?? 'unknown')}”, not anon. Never paste a service-role key: use the publishable key.`)
    }
    return { url: u.origin, publishableKey: key }
  }
  throw new Error('That doesn’t look like a publishable key (sb_publishable_…).')
}

/** A short, safe hint of the key for the UI (never the whole key). */
export function keyHint(key: string): string {
  return key.startsWith('sb_publishable_') ? `sb_publishable_…${key.slice(-4)}` : `…${key.slice(-4)}`
}

export interface SyncRunSummary {
  status: 'ok' | 'skipped' | 'blocked' | 'error'
  reason: string | null
  pushed: number
  pulled: number
  conflicts: number
  at: string
}

export interface SyncConflictView {
  id: number
  at: string
  table: string
  kind: string
  note: string | null
  resolvedAt: string | null
}

/** What Settings › Sync and the sidebar badge show. */
export interface SyncOverview {
  /** Project URL + a key hint, or null when not set up */
  config: { url: string; keyHint: string } | null
  signedIn: boolean
  email: string | null
  /** Sync switched on (after the first upload) */
  enabled: boolean
  firstUploadAt: string | null
  lastPushAt: string | null
  lastPullAt: string | null
  lastError: string | null
  serverSchemaVersion: number | null
  /** Local changes waiting to be pushed */
  pending: number
  /** Open (unresolved) conflicts */
  openConflicts: number
  conflicts: SyncConflictView[]
  running: boolean
  lastRun: SyncRunSummary | null
}

export interface FirstUploadSummary {
  tables: { table: string; label: string; rows: number }[]
  total: number
  warning: string
}

export type SyncBadgeTone = 'ok' | 'busy' | 'warn' | 'bad'

/** The sidebar sync badge (null = sync not set up: no badge, nothing changes for Matt). */
export function syncBadge(o: SyncOverview | null, now = Date.now()): { tone: SyncBadgeTone; label: string; detail: string } | null {
  if (!o || !o.config) return null
  if (!o.signedIn) return { tone: 'warn', label: 'Sync: signed out', detail: 'Sign in under Settings › Sync.' }
  if (!o.enabled) return { tone: 'warn', label: 'Sync: not uploaded yet', detail: 'Finish the first upload under Settings › Sync.' }
  if (o.running) return { tone: 'busy', label: 'Syncing…', detail: 'Syncing with Supabase.' }
  if (o.lastError) return { tone: 'bad', label: 'Sync problem', detail: o.lastError }
  if (o.openConflicts) {
    return { tone: 'warn', label: `Sync: ${o.openConflicts} conflict${o.openConflicts === 1 ? '' : 's'}`, detail: 'See Settings › Sync.' }
  }
  const last = o.lastPullAt ? Date.parse(o.lastPullAt) : null
  const ago = last ? Math.max(0, Math.round((now - last) / 60_000)) : null
  const when = ago == null ? 'not yet' : ago < 1 ? 'just now' : `${ago} min ago`
  if (o.pending) return { tone: 'busy', label: `Sync: ${o.pending} to send`, detail: `Last synced ${when}.` }
  return { tone: 'ok', label: `Synced ${when}`, detail: `Last synced ${when}.` }
}
