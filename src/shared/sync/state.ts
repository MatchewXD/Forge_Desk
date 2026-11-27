// Local sync bookkeeping (Forge #299): the sync_state row, the outbox and the conflicts log.
// Node-only (node:sqlite types). The engine itself (push / pull / apply) comes in a later task.
import type { DatabaseSync } from 'node:sqlite'

export interface SyncState {
  /** Sync switched on (Settings › Sync). Off = the triggers record nothing. */
  enabled: boolean
  deviceId: string
  lastPullSeq: number
  hlcLast: string | null
  leaseHolder: string | null
  leaseUntil: string | null
  lastPushAt: string | null
  lastPullAt: string | null
  lastError: string | null
  serverSchemaVersion: number | null
  triggersVersion: string | null
}

export type OutboxOp = 'insert' | 'update' | 'delete'

export interface OutboxEntry {
  id: number
  table: string
  uid: string
  op: OutboxOp
  /** Changed (update) or all (insert) synced columns; null for a delete */
  columns: string[] | null
  hlc: string
  createdAt: string
}

export interface SyncConflict {
  id: number
  at: string
  table: string
  uid: string
  kind: string
  /** The change that lost (JSON) */
  lost: unknown
  note: string | null
  /** Set when it no longer needs attention (a failed row applied on a later sync) */
  resolvedAt: string | null
}

interface StateRow {
  enabled: number
  device_id: string
  last_pull_seq: number
  hlc_last: string | null
  lease_holder: string | null
  lease_until: string | null
  last_push_at: string | null
  last_pull_at: string | null
  last_error: string | null
  server_schema_version: number | null
  triggers_version: string | null
}

export function getSyncState(db: DatabaseSync): SyncState {
  const r = db.prepare('SELECT * FROM sync_state WHERE id = 1').get() as unknown as StateRow
  return {
    enabled: r.enabled === 1,
    deviceId: r.device_id,
    lastPullSeq: r.last_pull_seq,
    hlcLast: r.hlc_last,
    leaseHolder: r.lease_holder,
    leaseUntil: r.lease_until,
    lastPushAt: r.last_push_at,
    lastPullAt: r.last_pull_at,
    lastError: r.last_error,
    serverSchemaVersion: r.server_schema_version,
    triggersVersion: r.triggers_version
  }
}

/** Switch recording on or off (every connection sees it at its next write: the triggers read it). */
export function setSyncEnabled(db: DatabaseSync, on: boolean): SyncState {
  db.prepare('UPDATE sync_state SET enabled = ? WHERE id = 1').run(on ? 1 : 0)
  return getSyncState(db)
}

/** Pending changes, oldest first. */
export function listOutbox(db: DatabaseSync, limit = 500): OutboxEntry[] {
  const rows = db.prepare('SELECT * FROM sync_outbox ORDER BY id LIMIT ?').all(limit) as {
    id: number
    table_name: string
    uid: string
    op: OutboxOp
    columns: string | null
    hlc: string
    created_at: string
  }[]
  return rows.map((r) => ({
    id: r.id,
    table: r.table_name,
    uid: r.uid,
    op: r.op,
    columns: r.columns ? (JSON.parse(r.columns) as string[]) : null,
    hlc: r.hlc,
    createdAt: r.created_at
  }))
}

export function outboxCount(db: DatabaseSync): number {
  return (db.prepare('SELECT count(*) AS n FROM sync_outbox').get() as { n: number }).n
}

export function listConflicts(db: DatabaseSync): SyncConflict[] {
  const rows = db.prepare('SELECT * FROM sync_conflicts ORDER BY id DESC').all() as {
    id: number
    at: string
    table_name: string
    uid: string
    kind: string
    lost: string | null
    note: string | null
    resolved_at: string | null
  }[]
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    table: r.table_name,
    uid: r.uid,
    kind: r.kind,
    lost: r.lost ? JSON.parse(r.lost) : null,
    note: r.note,
    resolvedAt: r.resolved_at
  }))
}
