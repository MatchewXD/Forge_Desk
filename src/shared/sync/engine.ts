// The sync engine (Forge #301, docs/SYNC_PLAN.md section 3 "The loop"). No Electron, React or Node
// imports: it only needs the database handle (prepare / exec, the shape node:sqlite and sqlite-wasm
// share) and a SyncTransport, so the app, the MCP server, queue.ts and later the phone can all run it.
//
// One run (sync()):
//   1. lease: one syncer per device (sync_state.lease_holder / lease_until, 2 min); others skip
//   2. schema gate: the server's sync_meta.schema_version vs SYNC_SCHEMA_VERSION
//   3. push the outbox (≤ 500 per call), stamped with hybrid logical clock times; rejections and lost
//      fields go to sync_conflicts, and the server's row is applied back (it won)
//   4. pull everything after last_pull_seq and apply it (parents first, no echo), except fields with
//      a newer local change still waiting in the outbox
//   5. number authority (the PC): items created elsewhere get their #number = the PC's local id; on
//      other devices an item is re-keyed to its #number once it has one
//   6. repair: one running timer (the earlier one is stopped at the later one's start)
import type { DbLike } from '../db/db-like.ts'
import { formatHlc, hlcReceive, hlcTick, parseHlc, type Hlc } from './hlc.ts'
import { SYNCED_TABLES, SYNC_SCHEMA_VERSION, syncTable, type SyncTable } from './tables.ts'
import { withSyncApplying } from './triggers.ts'

// ---------- transport ----------

export interface PushChange {
  table: string
  uid: string
  op: 'upsert' | 'delete'
  hlc: string
  values?: Record<string, unknown>
}

export interface PushResult {
  uid: string
  table: string
  status: 'accepted' | 'partial' | 'duplicate' | 'rejected'
  reason?: string
  lost?: unknown
  current?: Record<string, unknown>
}

export interface PulledRow {
  table: string
  seq: number
  row: Record<string, unknown>
}

export interface PullPage {
  rows: PulledRow[]
  next_seq: number
  more: boolean
}

/** How the engine talks to the server (supabase/migrations: ensure_workspace, sync_push, sync_pull). */
export interface SyncTransport {
  ensureWorkspace(): Promise<string>
  schemaVersion(): Promise<number>
  push(workspace: string, changes: PushChange[]): Promise<PushResult[]>
  pull(workspace: string, since: number, limit: number): Promise<PullPage>
}

/** The bit of a supabase-js client the transport uses (a signed-in `createClient(url, key)`). */
export interface RpcClient {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }>
  from(table: string): { select(columns: string): PromiseLike<{ data: unknown; error: { message: string } | null }> }
}

export class SyncTransportError extends Error {}

/** The real transport: the three RPCs and sync_meta through a supabase-js client. */
export class RpcSyncTransport implements SyncTransport {
  private readonly client: RpcClient

  constructor(client: RpcClient) {
    this.client = client
  }

  private async call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.client.rpc(fn, args)
    if (error) throw new SyncTransportError(`${fn}: ${error.message}`)
    return data as T
  }

  ensureWorkspace(): Promise<string> {
    return this.call<string>('ensure_workspace', {})
  }

  async schemaVersion(): Promise<number> {
    const { data, error } = await this.client.from('sync_meta').select('schema_version')
    if (error) throw new SyncTransportError(`sync_meta: ${error.message}`)
    const rows = data as { schema_version: number }[] | null
    return rows?.[0]?.schema_version ?? 0
  }

  push(workspace: string, changes: PushChange[]): Promise<PushResult[]> {
    return this.call<PushResult[]>('sync_push', { ws: workspace, changes })
  }

  pull(workspace: string, since: number, limit: number): Promise<PullPage> {
    return this.call<PullPage>('sync_pull', { ws: workspace, since, lim: limit })
  }
}

// ---------- engine ----------

export interface SyncEngineOptions {
  transport: SyncTransport
  /** True on the PC: it gives items their #number (= its local id). False on the phone. */
  numberAuthority: boolean
  /** Who holds the lease (e.g. `app:<pid>`, `mcp:<pid>`); default a random id per engine */
  holder?: string
  now?: () => Date
  /** Changes per push call / rows per pull page */
  batchSize?: number
  leaseSeconds?: number
}

export interface SyncRunResult {
  status: 'ok' | 'skipped' | 'blocked' | 'error'
  /** Why it was skipped / blocked / failed */
  reason: string | null
  pushed: number
  pulled: number
  conflicts: number
  /** The server's schema is newer than this app: it still syncs the columns it knows ("update Forge Desk") */
  serverNewer: boolean
}

type Row = Record<string, unknown>
const NEW_TASK_ID_FLOOR = 1_000_000_000

/** Order rows of one table so parents come first (tasks: by level). */
const LEVELS = ['vision', 'project', 'milestone', 'task', 'microtask']

export class SyncEngine {
  private readonly db: DbLike
  private readonly o: Required<SyncEngineOptions>
  private running = false

  constructor(db: DbLike, opts: SyncEngineOptions) {
    this.db = db
    this.o = {
      holder: opts.holder ?? `engine:${Math.random().toString(36).slice(2, 10)}`,
      now: opts.now ?? (() => new Date()),
      batchSize: opts.batchSize ?? 500,
      leaseSeconds: opts.leaseSeconds ?? 120,
      ...opts
    } as Required<SyncEngineOptions>
    // On a device that isn't the number authority, items it creates get ids far above any #number, so
    // an item can later be re-keyed to the number the PC gives it without colliding.
    if (!this.o.numberAuthority) {
      const top = (this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'tasks'").get() as { seq: number } | undefined)?.seq ?? 0
      if (top < NEW_TASK_ID_FLOOR) {
        this.db.prepare("INSERT INTO sqlite_sequence (name, seq) SELECT 'tasks', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'tasks')").run()
        this.db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'tasks'").run(Math.max(top, NEW_TASK_ID_FLOOR))
      }
    }
  }

  // ----- state -----

  private state(): { enabled: number; device_id: string; last_pull_seq: number; hlc_last: string | null; lease_holder: string | null; lease_until: string | null } {
    return this.db.prepare('SELECT enabled, device_id, last_pull_seq, hlc_last, lease_holder, lease_until FROM sync_state WHERE id = 1').get() as never
  }

  private setState(fields: Record<string, string | number | null>): void {
    const keys = Object.keys(fields)
    this.db.prepare(`UPDATE sync_state SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = 1`).run(...keys.map((k) => fields[k]))
  }

  /** Take (or renew) the lease. False when another syncer holds a live one. */
  acquireLease(): boolean {
    const now = this.o.now()
    const until = new Date(now.getTime() + this.o.leaseSeconds * 1000).toISOString()
    const r = this.db
      .prepare('UPDATE sync_state SET lease_holder = ?, lease_until = ? WHERE id = 1 AND (lease_holder IS NULL OR lease_holder = ? OR lease_until IS NULL OR lease_until < ?)')
      .run(this.o.holder, until, this.o.holder, now.toISOString())
    return Number(r.changes) === 1
  }

  releaseLease(): void {
    this.db.prepare('UPDATE sync_state SET lease_holder = NULL, lease_until = NULL WHERE id = 1 AND lease_holder = ?').run(this.o.holder)
  }

  // ----- the run -----

  async sync(): Promise<SyncRunResult> {
    const result: SyncRunResult = { status: 'ok', reason: null, pushed: 0, pulled: 0, conflicts: 0, serverNewer: false }
    if (this.running) return { ...result, status: 'skipped', reason: 'a sync is already running here' }
    if (this.state().enabled !== 1) return { ...result, status: 'skipped', reason: 'sync is off' }
    if (!this.acquireLease()) return { ...result, status: 'skipped', reason: 'another process is syncing' }
    this.running = true
    try {
      const server = await this.o.transport.schemaVersion()
      this.setState({ server_schema_version: server })
      if (server < SYNC_SCHEMA_VERSION) {
        const reason = `The sync server is at schema ${server}, this Forge Desk needs ${SYNC_SCHEMA_VERSION}: run “supabase db push”. Working locally until then.`
        this.setState({ last_error: reason })
        return { ...result, status: 'blocked', reason }
      }
      result.serverNewer = server > SYNC_SCHEMA_VERSION
      const ws = await this.o.transport.ensureWorkspace()
      result.pushed = await this.push(ws, result)
      this.setState({ last_push_at: this.o.now().toISOString() })
      this.acquireLease()
      result.pulled = await this.pull(ws, result)
      this.setState({ last_pull_at: this.o.now().toISOString() })
      if (this.o.numberAuthority) result.pushed += await this.assignNumbers(ws, result)
      this.repair()
      this.setState({ last_error: result.serverNewer ? 'The sync server is newer than this Forge Desk: update Forge Desk.' : null })
      return result
    } catch (err) {
      const reason = (err as Error).message
      this.setState({ last_error: reason })
      return { ...result, status: 'error', reason }
    } finally {
      this.running = false
      this.releaseLease()
    }
  }

  // ----- push -----

  private clockLast(): Hlc | null {
    const s = this.state().hlc_last
    return s ? parseHlc(s) : null
  }

  private async push(ws: string, result: SyncRunResult): Promise<number> {
    const device = this.state().device_id
    let pushed = 0
    for (;;) {
      const entries = this.db.prepare('SELECT * FROM sync_outbox ORDER BY id LIMIT ?').all(this.o.batchSize) as {
        id: number
        table_name: string
        uid: string
        op: 'insert' | 'update' | 'delete'
        columns: string | null
        hlc: string
      }[]
      if (!entries.length) return pushed
      let last = this.clockLast()
      const changes: PushChange[] = []
      for (const e of entries) {
        const t = syncTable(e.table_name)
        if (!t) continue
        // The trigger wrote the wall-clock part; make it a proper HLC: never backwards, never behind
        // anything this device has seen from the server.
        last = hlcTick(last, parseHlc(e.hlc)?.ms ?? this.o.now().getTime(), device)
        const h = formatHlc(last)
        if (e.op === 'delete') {
          changes.push({ table: t.name, uid: e.uid, op: 'delete', hlc: h })
          continue
        }
        const row = this.db.prepare(`SELECT * FROM ${t.name} WHERE uid = ?`).get(e.uid) as Row | undefined
        if (!row) continue // deleted since: its delete entry follows
        const cols = e.op === 'insert' || !e.columns ? t.columns.map((c) => c.name) : (JSON.parse(e.columns) as string[])
        const values = this.toServer(t, row, cols)
        if (t.name === 'tasks' && this.o.numberAuthority && e.op === 'insert') values.number = row.id
        changes.push({ table: t.name, uid: e.uid, op: 'upsert', hlc: h, values })
      }
      if (last) this.setState({ hlc_last: formatHlc(last) })
      const results = changes.length ? await this.o.transport.push(ws, changes) : []
      this.afterPush(results, changes, result)
      // Only what was sent: anything written meanwhile (other processes) waits for the next round.
      this.db.prepare('DELETE FROM sync_outbox WHERE id <= ?').run(entries[entries.length - 1].id)
      pushed += changes.length
      this.acquireLease()
    }
  }

  /** Local row -> the server's column names (references as uids). */
  private toServer(t: SyncTable, row: Row, cols: string[]): Row {
    const out: Row = {}
    for (const name of cols) {
      const c = t.columns.find((x) => x.name === name)
      if (!c) continue
      if (c.ref) out[c.as!] = row[name] == null ? null : this.uidOf(c.ref, row[name] as number)
      else out[name] = row[name]
    }
    return out
  }

  private uidOf(table: string, id: number): string | null {
    return (this.db.prepare(`SELECT uid FROM ${table} WHERE rowid = ?`).get(id) as { uid: string } | undefined)?.uid ?? null
  }

  /** Local id of a row of a table that references point at (all of them have a rowid). */
  private idOf(table: string, uid: string): number | null {
    return (this.db.prepare(`SELECT rowid AS id FROM ${table} WHERE uid = ?`).get(uid) as { id: number } | undefined)?.id ?? null
  }

  /** Whether a row exists here (by uid: works for WITHOUT ROWID tables like idea_tags too). */
  private has(table: string, uid: string): boolean {
    return this.db.prepare(`SELECT 1 AS x FROM ${table} WHERE uid = ?`).get(uid) !== undefined
  }

  private afterPush(results: PushResult[], changes: PushChange[], result: SyncRunResult): void {
    const sent = new Map(changes.map((c) => [c.uid, c]))
    withSyncApplying(this.db, () => {
      for (const r of results) {
        if (r.status === 'accepted') continue
        const t = syncTable(r.table)
        if (r.status !== 'duplicate') {
          this.conflict(r.table, r.uid, r.reason === 'deleted' ? 'deleted-elsewhere' : Array.isArray(r.lost) ? 'lost-fields' : 'rejected', {
            change: sent.get(r.uid) ?? null,
            lost: r.lost ?? null
          }, r.reason ?? null)
          result.conflicts++
        }
        if (!t || !r.current) continue
        // The server's version won: apply it here too (a deleted row is removed, a refused move undone).
        if (r.status === 'duplicate') {
          // The same occurrence was logged elsewhere first: keep the server's row, drop ours.
          this.db.prepare(`DELETE FROM ${t.name} WHERE uid = ?`).run(r.uid)
        }
        this.applyRow(t, r.current, new Set())
      }
    })
  }

  private conflict(table: string, uid: string, kind: string, lost: unknown, note: string | null): void {
    this.db
      .prepare('INSERT INTO sync_conflicts (at, table_name, uid, kind, lost, note) VALUES (?, ?, ?, ?, ?, ?)')
      .run(this.o.now().toISOString(), table, uid, kind, JSON.stringify(lost), note)
  }

  // ----- pull + apply -----

  private async pull(ws: string, result: SyncRunResult): Promise<number> {
    let since = this.state().last_pull_seq
    const rows: PulledRow[] = []
    for (;;) {
      const page = await this.o.transport.pull(ws, since, this.o.batchSize)
      rows.push(...page.rows)
      since = page.next_seq
      if (!page.more) break
    }
    if (!rows.length) {
      // Nothing new, but rows that failed before may apply now.
      const before = result.pulled
      const upTo = (this.db.prepare('SELECT coalesce(max(id), 0) AS n FROM sync_conflicts').get() as { n: number }).n
      withSyncApplying(this.db, () => this.retryFailed(new Map(), upTo, result))
      return result.pulled - before
    }
    // Fields changed here after the push (still in the outbox) win or lose at the server next round.
    const pending = new Map<string, Set<string>>()
    for (const e of this.db.prepare('SELECT uid, op, columns FROM sync_outbox').all() as { uid: string; op: string; columns: string | null }[]) {
      const set = pending.get(e.uid) ?? new Set<string>()
      for (const c of e.columns ? (JSON.parse(e.columns) as string[]) : ['*']) set.add(c)
      pending.set(e.uid, set)
    }
    // Apply the newest version of each row, tables in dependency order, tasks parents first.
    const latest = new Map<string, PulledRow>()
    for (const r of rows) latest.set(`${r.table}:${r.row.uid}`, r)
    const ordered = [...latest.values()].sort((a, b) => {
      const ta = SYNCED_TABLES.findIndex((t) => t.name === a.table)
      const tb = SYNCED_TABLES.findIndex((t) => t.name === b.table)
      if (ta !== tb) return ta - tb
      if (a.table === 'tasks') return LEVELS.indexOf(String(a.row.level)) - LEVELS.indexOf(String(b.row.level)) || a.seq - b.seq
      // Stopped timers before running ones: a running entry never meets a local one that the server
      // already stopped (one running timer, enforced by a unique index here).
      if (a.table === 'time_entries') return Number(a.row.ended_at == null) - Number(b.row.ended_at == null) || a.seq - b.seq
      return a.seq - b.seq
    })
    let last = this.clockLast()
    const device = this.state().device_id
    // Failures logged before this pull are retried after it (not the ones this pull logs).
    const earlier = (this.db.prepare('SELECT coalesce(max(id), 0) AS n FROM sync_conflicts').get() as { n: number }).n
    withSyncApplying(this.db, () => {
      // Each row on its own: a row that can't be applied is rolled back alone, logged and retried
      // later, so one bad row never stops the whole pull.
      const applyOne = (t: SyncTable, r: PulledRow): void => {
        this.db.exec('SAVEPOINT sync_row')
        try {
          this.applyRow(t, r.row, pending.get(String(r.row.uid)) ?? new Set())
          this.db.exec('RELEASE sync_row')
        } catch (err) {
          this.db.exec('ROLLBACK TO sync_row')
          this.db.exec('RELEASE sync_row')
          this.conflict(r.table, String(r.row.uid), 'apply-failed', r.row, (err as Error).message)
          result.conflicts++
        }
      }
      // Deletes children-first, so a cascade never runs into a row that is applied later.
      for (const r of [...ordered].reverse()) {
        const t = syncTable(r.table)
        if (t && r.row.deleted_at) applyOne(t, r)
      }
      for (const r of ordered) {
        const t = syncTable(r.table)
        if (t && !r.row.deleted_at) applyOne(t, r)
      }
      this.retryFailed(latest, earlier, result)
      for (const r of ordered) {
        for (const v of Object.values((r.row.field_clocks ?? {}) as Record<string, string>)) {
          const h = typeof v === 'string' ? parseHlc(v) : null
          if (h) last = hlcReceive(last, h, this.o.now().getTime(), device)
        }
      }
      this.setState({ last_pull_seq: since, ...(last ? { hlc_last: formatHlc(last) } : {}) })
    })
    return ordered.length
  }

  /**
   * Rows that failed to apply earlier (logged as `apply-failed`, not resolved) are retried after each
   * pull, since last_pull_seq has moved past them: resolved when they apply now, or when this pull
   * brought a newer version of the same row (applied above).
   */
  private retryFailed(latest: Map<string, PulledRow>, upTo: number, result: SyncRunResult): void {
    const failed = this.db
      .prepare("SELECT id, table_name, uid, lost FROM sync_conflicts WHERE kind = 'apply-failed' AND resolved_at IS NULL AND id <= ? ORDER BY id")
      .all(upTo) as { id: number; table_name: string; uid: string; lost: string }[]
    const resolve = this.db.prepare('UPDATE sync_conflicts SET resolved_at = ? WHERE id = ?')
    const now = this.o.now().toISOString()
    const seen = new Set<string>()
    for (const f of failed) {
      const key = `${f.table_name}:${f.uid}`
      const t = syncTable(f.table_name)
      if (!t || latest.has(key) || seen.has(key)) {
        resolve.run(now, f.id) // superseded by a newer version (applied above, or logged again)
        continue
      }
      seen.add(key)
      this.db.exec('SAVEPOINT sync_retry')
      try {
        this.applyRow(t, JSON.parse(f.lost) as Row, new Set())
        this.db.exec('RELEASE sync_retry')
        resolve.run(now, f.id)
        result.pulled++
      } catch {
        this.db.exec('ROLLBACK TO sync_retry')
        this.db.exec('RELEASE sync_retry')
      }
    }
  }

  /** Apply one server row (server column names) locally. Writes are not recorded (applying). */
  private applyRow(t: SyncTable, row: Row, skip: Set<string>): void {
    const uid = String(row.uid)
    const exists = this.has(t.name, uid)
    if (t.name === 'tasks' && this.o.numberAuthority && row.number == null && !row.deleted_at) this.unnumbered.push(uid)
    if (row.deleted_at) {
      if (exists && !skip.has('*')) this.db.prepare(`DELETE FROM ${t.name} WHERE uid = ?`).run(uid)
      return
    }
    const vals: Row = {}
    for (const c of t.columns) {
      if (skip.has(c.name) || skip.has('*')) continue
      if (c.ref) {
        const ref = row[c.as!] as string | null
        const id = ref == null ? null : this.idOf(c.ref, ref)
        if (ref != null && id == null) throw new Error(`${c.as} ${ref} isn’t here (yet)`)
        vals[c.name] = id
      } else vals[c.name] = row[c.name] ?? null
    }
    const cols = Object.keys(vals)
    if (exists) {
      if (t.appendOnly) return // never changes once written (the server enforces it too)
      if (cols.length) this.db.prepare(`UPDATE ${t.name} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE uid = ?`).run(...cols.map((c) => vals[c] as never), uid)
      if (t.name === 'tasks' && !this.o.numberAuthority && typeof row.number === 'number') this.rekeyTask(this.idOf('tasks', uid)!, row.number)
      return
    }
    const insertCols = ['uid', ...cols]
    const params: unknown[] = [uid, ...cols.map((c) => vals[c])]
    // Tasks keep their #number as the local id where it is free (always on the PC, which assigned it).
    let numberTaken = false
    if (t.name === 'tasks' && typeof row.number === 'number') {
      numberTaken = Boolean(this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(row.number))
      if (!numberTaken) {
        insertCols.push('id')
        params.push(row.number)
      }
    }
    try {
      this.db.prepare(`INSERT INTO ${t.name} (${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`).run(...(params as never[]))
    } catch (err) {
      // Same natural key here already (e.g. the seeded work types): adopt the server's row. Never on
      // an empty key (time entries without a Clockify import key): that would match any of them.
      if (!t.natural || !/UNIQUE|PRIMARY KEY/i.test((err as Error).message)) throw err
      if (t.natural.some((k) => vals[k] == null)) throw err
      const where = t.natural.map((k) => `${k} IS ?`).join(' AND ')
      const key = t.natural.map((k) => vals[k] as never)
      if (this.db.prepare(`SELECT 1 AS x FROM ${t.name} WHERE ${where}`).get(...key) === undefined) throw err
      this.db
        .prepare(`UPDATE ${t.name} SET uid = ?${cols.length ? `, ${cols.map((c) => `${c} = ?`).join(', ')}` : ''} WHERE ${where}`)
        .run(uid, ...cols.map((c) => vals[c] as never), ...key)
      return
    }
    if (numberTaken) {
      // Another item here already has that #number (e.g. the PC's database was restored from an old
      // copy): the PC gives this one a new number; elsewhere it keeps its own id.
      this.conflict('tasks', uid, 'number-taken', { number: row.number }, `#${row.number} is another item here`)
      if (this.o.numberAuthority) this.unnumbered.push(uid)
    }
  }

  /**
   * Off the PC: give an item its #number as local id once the PC has assigned one, moving every
   * reference with it (inside the applying transaction; foreign keys are checked at commit).
   */
  private rekeyTask(oldId: number, number: number): void {
    if (oldId === number || this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(number)) return
    this.db.exec('PRAGMA defer_foreign_keys = ON')
    this.db.prepare('UPDATE tasks SET id = ? WHERE id = ?').run(number, oldId)
    // Every column that references tasks, synced or local-only (queue_state, assets, …), read from
    // the schema so a new one is never missed.
    const refs = this.db
      .prepare(
        `SELECT m.name AS tbl, f."from" AS col FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
          WHERE m.type = 'table' AND f."table" = 'tasks'`
      )
      .all() as { tbl: string; col: string }[]
    for (const r of refs) this.db.prepare(`UPDATE "${r.tbl}" SET "${r.col}" = ? WHERE "${r.col}" = ?`).run(number, oldId)
  }

  // ----- number authority -----

  /** The PC gives items created elsewhere their #number (its local id) and pushes it. */
  private async assignNumbers(ws: string, result: SyncRunResult): Promise<number> {
    const rows = this.db.prepare('SELECT id, uid FROM tasks WHERE uid IN (SELECT value FROM json_each(?))').all(JSON.stringify(this.unnumbered)) as {
      id: number
      uid: string
    }[]
    this.unnumbered = []
    if (!rows.length) return 0
    const device = this.state().device_id
    let last = this.clockLast()
    const changes = rows.map((r) => {
      last = hlcTick(last, this.o.now().getTime(), device)
      return { table: 'tasks', uid: r.uid, op: 'upsert' as const, hlc: formatHlc(last), values: { number: r.id } }
    })
    if (last) this.setState({ hlc_last: formatHlc(last) })
    const results = await this.o.transport.push(ws, changes)
    this.afterPush(results, changes, result)
    return changes.length
  }

  private unnumbered: string[] = []

  // ----- repair -----

  /** One running timer: after a pull, every running entry but the latest is stopped at its start. */
  repair(): number {
    const running = this.db.prepare('SELECT id, started_at FROM time_entries WHERE ended_at IS NULL ORDER BY started_at DESC, id DESC').all() as {
      id: number
      started_at: string
    }[]
    if (running.length < 2) return 0
    const stop = this.db.prepare('UPDATE time_entries SET ended_at = ?, updated_at = ? WHERE id = ?')
    for (const r of running.slice(1)) stop.run(running[0].started_at, this.o.now().toISOString(), r.id)
    return running.length - 1
  }

  // ----- first upload / re-upload -----

  /**
   * Put every synced row in the outbox (first upload, or "Re-upload everything" to a fresh project)
   * and pull from the start again. Rows go parents first. Returns how many were queued.
   */
  uploadAll(): number {
    if (!this.o.numberAuthority) {
      throw new Error('Only the PC uploads everything; another device pulls the board instead.')
    }
    const now = this.o.now().getTime()
    const device = this.state().device_id
    const stamp = `${String(now).padStart(13, '0')}.0000.${device}`
    let n = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const t of SYNCED_TABLES) {
        const order = t.name === 'tasks' ? `ORDER BY CASE level ${LEVELS.map((l, i) => `WHEN '${l}' THEN ${i}`).join(' ')} END, id` : ''
        const cols = JSON.stringify(t.columns.map((c) => c.name))
        const r = this.db
          .prepare(`INSERT INTO sync_outbox (table_name, uid, op, columns, hlc, created_at) SELECT ?, uid, 'insert', ?, ?, ? FROM ${t.name} ${order}`)
          .run(t.name, cols, stamp, new Date(now).toISOString())
        n += Number(r.changes)
      }
      this.db.prepare('UPDATE sync_state SET last_pull_seq = 0 WHERE id = 1').run()
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return n
  }
}
