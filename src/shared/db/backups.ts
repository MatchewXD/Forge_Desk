// Daily local snapshots of the database (Forge #309, docs/SYNC_PLAN.md section 10). Node-only
// (node:sqlite, node:fs); PC only (the phone is a cache of Supabase).
//
// Once a day the app writes `backups/forge-desk-YYYY-MM-DD.db` next to the database with
// `VACUUM INTO` from a read-only connection (a consistent copy, even while the app, the MCP server and
// queue.ts write; the live file is never opened for writing here) and keeps the newest
// DAILY_BACKUPS_KEPT. Retention only ever removes files matching that exact daily name inside the
// backups folder: never the live database, the auto-merge backups (`forge-desk-YYYYMMDD-HHMMSS.db`)
// or the safety copies made before a restore.
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { toLocalDateString } from './dates.ts'

export const DAILY_BACKUPS_KEPT = 14
/** `forge-desk-2026-11-27.db` */
export const DAILY_BACKUP_RE = /^forge-desk-(\d{4}-\d{2}-\d{2})\.db$/

export interface BackupFile {
  path: string
  name: string
  /** Local date the snapshot is of */
  day: string
  bytes: number
}

export interface SnapshotResult {
  /** The snapshot written, or null when today's already existed (or there is no DB file) */
  created: string | null
  /** Older daily snapshots removed by retention */
  removed: string[]
}

/** The backups folder of a database: `<db folder>/backups` (shared with auto-merge's backups). */
export function backupsDir(dbPath: string): string {
  return join(dirname(dbPath), 'backups')
}

/** Today's (or `day`'s) daily snapshot path. */
export function dailyBackupPath(dbPath: string, day: string = toLocalDateString()): string {
  return join(backupsDir(dbPath), `forge-desk-${day}.db`)
}

/** Daily snapshots, newest first. */
export function listDailyBackups(dbPath: string): BackupFile[] {
  const dir = backupsDir(dbPath)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map((name) => ({ name, m: DAILY_BACKUP_RE.exec(name) }))
    .filter((x): x is { name: string; m: RegExpExecArray } => x.m !== null)
    .map(({ name, m }) => {
      const path = join(dir, name)
      return { path, name, day: m[1], bytes: statSync(path).size }
    })
    .sort((a, b) => b.day.localeCompare(a.day))
}

/**
 * Write today's snapshot unless it exists, then keep the newest `keep` daily snapshots. Safe to call
 * often (the app calls it at start and every hour). `:memory:` or a missing DB file = nothing to do.
 */
export function takeDailySnapshot(dbPath: string, opts: { now?: Date; keep?: number } = {}): SnapshotResult {
  const result: SnapshotResult = { created: null, removed: [] }
  if (dbPath === ':memory:' || !existsSync(dbPath)) return result
  const keep = Math.max(1, opts.keep ?? DAILY_BACKUPS_KEPT)
  const target = dailyBackupPath(dbPath, toLocalDateString(opts.now ?? new Date()))
  if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true })
    const partial = `${target}.partial`
    if (existsSync(partial)) unlinkSync(partial)
    const src = new DatabaseSync(dbPath, { readOnly: true })
    try {
      src.exec('PRAGMA busy_timeout = 5000')
      src.exec(`VACUUM INTO '${partial.replace(/'/g, "''")}'`)
    } finally {
      src.close()
    }
    // Only a finished copy gets the real name (same folder, so the rename is atomic).
    renameSync(partial, target)
    result.created = target
  }
  const live = resolve(dbPath).toLowerCase()
  for (const old of listDailyBackups(dbPath).slice(keep)) {
    if (resolve(old.path).toLowerCase() === live) continue // never the live database
    unlinkSync(old.path)
    result.removed.push(old.path)
  }
  return result
}
