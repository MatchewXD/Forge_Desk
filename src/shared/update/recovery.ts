// Crash recovery rules (Forge #334): when the window's renderer dies or hangs, the main process reloads
// it, at most once per RECOVERY_WINDOW_MS (a page that crashes again right away must not reload in a
// loop), and every event goes to a crash log in the app's data folder. Pure (no Electron / Node
// imports), so the rules are tested in plain Node.

/** At most one automatic reload per this long. */
export const RECOVERY_WINDOW_MS = 60_000
/** A renderer that stays unresponsive this long is ended and reloaded. */
export const UNRESPONSIVE_GRACE_MS = 10_000
/** The crash log, relative to the app's data folder (next to the DB). */
export const CRASH_LOG_FILE = 'logs/crash.log'
/** Longest message / stack kept per log line. */
export const CRASH_LOG_MAX_CHARS = 4000

/** Should the window be reloaded automatically now? Only if no automatic reload happened within the window. */
export function shouldAutoReload(reloadsAt: readonly number[], now: number): boolean {
  return !reloadsAt.some((t) => now - t < RECOVERY_WINDOW_MS)
}

export type CrashKind = 'renderer-gone' | 'unresponsive' | 'responsive' | 'reloaded' | 'page-error'

export interface CrashEvent {
  kind: CrashKind
  /** Electron's reason (render-process-gone), or what was done */
  reason?: string
  /** The page (sidebar view) for a page error */
  page?: string
  message?: string
  stack?: string
}

/** Anything that looks like a secret or a private link becomes "…" (the log must hold no secrets). */
export function scrubCrashText(text: string): string {
  return text
    .replace(/\b(sk-ant-|sb_secret_|sb_publishable_|ghp_|AKIA)[\w-]+/g, '$1…')
    .replace(/\bBearer\s+[\w.-]+/gi, 'Bearer …')
    .replace(/\b(eyJ[\w-]+)\.[\w-]+\.[\w-]+/g, 'eyJ…')
    .replace(/(https?:\/\/[^\s?#'"]+)[?#][^\s'"]*/gi, '$1?…')
    .replace(/\b(key|token|secret|password|topic|apikey)=([^\s&'"]+)/gi, '$1=…')
}

/** One log line (JSON) for an event at `at`, scrubbed and cut to size. */
export function crashLogLine(e: CrashEvent, at: Date): string {
  const cut = (s: string | undefined): string | undefined =>
    s === undefined ? undefined : scrubCrashText(s).slice(0, CRASH_LOG_MAX_CHARS)
  return JSON.stringify({ at: at.toISOString(), kind: e.kind, reason: e.reason, page: e.page, message: cut(e.message), stack: cut(e.stack) })
}

/** What the reloaded page shows once ("Forge Desk recovered from a crash"). */
export interface RecoveryNotice {
  at: string
  reason: string
  logPath: string
}
