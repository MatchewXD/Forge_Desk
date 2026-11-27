// Sync triggers (docs/SYNC_PLAN.md section 3; Forge #299).
//
// Every synced table (tables.ts) gets three triggers, generated from the column map and (re)installed
// by openDatabase() whenever the generated SQL changes, so a new synced column needs no trigger
// migration:
//   sync_ins_<t>  AFTER INSERT: gives the new row a uid (always), then records it in sync_outbox
//   sync_upd_<t>  AFTER UPDATE: records only the synced columns that actually changed
//   sync_del_<t>  AFTER DELETE: records the uid (foreign-key cascades fire it too)
//
// The triggers are plain SQL on purpose: they call no application-defined function, so a connection
// that knows nothing about sync (an older installed Forge Desk, an MCP server started before the
// update, the sqlite3 shell) can still write, and its changes are recorded like everyone else's.
// - Recording happens only while sync is switched on (`sync_state.enabled`), so with sync not set
//   up nothing is recorded and everything behaves as before.
// - Not while the engine applies pulled changes (`sync_state.applying`, set by withSyncApplying()
//   inside the engine's own write transaction, where no other connection can write), so pulled
//   changes are never echoed back.
// - Each change is stamped `<wall ms>.0000.<device id>`; the engine turns those into proper hybrid
//   logical clock stamps at push time (ties broken by outbox id, never behind the server's clock).
import type { DatabaseSync } from 'node:sqlite'
import { SYNCED_TABLES, UUID_SQL, type SyncTable } from './tables.ts'

const q = (name: string): string => `"${name.replace(/"/g, '""')}"`

function keyMatch(t: SyncTable, row: 'NEW' | 'OLD'): string {
  return t.key.map((k) => `${q(t.name)}.${k} = ${row}.${k}`).join(' AND ')
}

/** Record only while sync is on and the engine isn't applying pulled changes. */
const RECORD_WHERE = 'WHERE (SELECT enabled = 1 AND applying = 0 FROM sync_state WHERE id = 1)'
const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
/** Wall-clock stamp in the HLC text format (sync/hlc.ts) with counter 0; the engine refines it. */
const STAMP_SQL =
  "printf('%013d', CAST(round((julianday('now') - 2440587.5) * 86400000) AS INTEGER)) || '.0000.' || (SELECT device_id FROM sync_state WHERE id = 1)"

/** The three triggers of one synced table. */
export function triggerSql(t: SyncTable): string {
  const name = q(t.name)
  const cols = t.columns.map((c) => c.name)
  const all = `'${JSON.stringify(cols)}'`
  const changed = cols.map((c) => `OLD.${q(c)} IS NOT NEW.${q(c)}`)
  const changedJson =
    `(SELECT json_group_array(c) FROM (` +
    cols.map((c) => `SELECT '${c}' AS c WHERE OLD.${q(c)} IS NOT NEW.${q(c)}`).join(' UNION ALL ') +
    '))'
  const insertOutbox = 'INSERT INTO sync_outbox (table_name, uid, op, columns, hlc, created_at)'
  return [
    `CREATE TRIGGER sync_ins_${t.name} AFTER INSERT ON ${name} BEGIN`,
    `  UPDATE ${name} SET uid = ${UUID_SQL} WHERE ${keyMatch(t, 'NEW')} AND uid IS NULL;`,
    `  ${insertOutbox}`,
    `    SELECT '${t.name}', (SELECT uid FROM ${name} WHERE ${keyMatch(t, 'NEW')}), 'insert', ${all}, ${STAMP_SQL}, ${NOW_SQL} ${RECORD_WHERE};`,
    'END;',
    // OLD.uid IS NULL = the insert trigger filling the uid in: not a change of its own.
    `CREATE TRIGGER sync_upd_${t.name} AFTER UPDATE ON ${name} WHEN OLD.uid IS NOT NULL AND (${changed.join(' OR ')}) BEGIN`,
    `  ${insertOutbox}`,
    `    SELECT '${t.name}', NEW.uid, 'update', ${changedJson}, ${STAMP_SQL}, ${NOW_SQL} ${RECORD_WHERE};`,
    'END;',
    `CREATE TRIGGER sync_del_${t.name} AFTER DELETE ON ${name} WHEN OLD.uid IS NOT NULL BEGIN`,
    `  ${insertOutbox}`,
    `    SELECT '${t.name}', OLD.uid, 'delete', NULL, ${STAMP_SQL}, ${NOW_SQL} ${RECORD_WHERE};`,
    'END;'
  ].join('\n')
}

export function allTriggerSql(): string {
  return SYNCED_TABLES.map(triggerSql).join('\n')
}

/** Identifies the installed trigger set: changes whenever the generated SQL does. */
export function triggersVersion(): string {
  const sql = allTriggerSql()
  let h = 5381
  for (let i = 0; i < sql.length; i++) h = ((h * 33) ^ sql.charCodeAt(i)) >>> 0
  return `${sql.length}-${h.toString(16)}`
}

/**
 * Install (or re-install) the sync triggers when the stored version differs. Safe when the app and
 * the MCP server open the DB at the same time (re-checked under the write lock). No-op before
 * migration 24.
 */
export function installSyncTriggers(db: DatabaseSync): boolean {
  const version = triggersVersion()
  const stored = (): string | null | undefined => {
    try {
      return (db.prepare('SELECT triggers_version FROM sync_state WHERE id = 1').get() as { triggers_version: string | null } | undefined)
        ?.triggers_version
    } catch {
      return undefined
    }
  }
  const now = stored()
  if (now === undefined || now === version) return false
  db.exec('BEGIN IMMEDIATE')
  try {
    if (stored() === version) {
      db.exec('COMMIT')
      return false
    }
    const old = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (name GLOB 'sync_ins_*' OR name GLOB 'sync_upd_*' OR name GLOB 'sync_del_*')")
      .all() as { name: string }[]
    for (const t of old) db.exec(`DROP TRIGGER IF EXISTS ${q(t.name)}`)
    db.exec(allTriggerSql())
    db.prepare('UPDATE sync_state SET triggers_version = ? WHERE id = 1').run(version)
    db.exec('COMMIT')
    return true
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/**
 * Run `fn` (the engine applying pulled changes) with recording off for its writes: inside one write
 * transaction (its own, or the caller's), `sync_state.applying` is 1 and is back to 0 before the
 * transaction ends, so no other connection ever sees it set.
 */
export function withSyncApplying<T>(db: DatabaseSync, fn: () => T): T {
  const own = !db.isTransaction
  if (own) db.exec('BEGIN IMMEDIATE')
  try {
    db.exec('UPDATE sync_state SET applying = 1 WHERE id = 1')
    let out: T
    try {
      out = fn()
    } finally {
      db.exec('UPDATE sync_state SET applying = 0 WHERE id = 1')
    }
    if (own) db.exec('COMMIT')
    return out
  } catch (err) {
    if (own) db.exec('ROLLBACK')
    throw err
  }
}
