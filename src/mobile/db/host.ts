// The phone's database host (Forge #305): what the database worker does, without any browser API, so
// the tests run it under Node on sqlite-wasm. It opens the local database (the shared migrations and
// sync triggers, exactly as openDatabase() does on the PC), runs the shared SyncEngine (not the number
// authority: the PC gives items their #numbers), and wipes everything on sign-out or when a different
// account signs in. Screens added by later tasks get their own methods here (through the shared
// repositories), so every rule stays in src/shared/db.
import type { RpcClient } from '../../shared/sync/engine.ts'
import { RpcSyncTransport, SyncEngine, type SyncRunResult } from '../../shared/sync/engine.ts'
import { migrate } from '../../shared/db/schema.ts'
import { installSyncTriggers } from '../../shared/sync/triggers.ts'
import { getSyncState, outboxCount, setSyncEnabled } from '../../shared/sync/state.ts'
import { SYNC_SCHEMA_VERSION } from '../../shared/sync/tables.ts'
import type { DbLike } from '../../shared/db/db-like.ts'

/** app_settings key: the Supabase user this phone's copy belongs to (another account = wipe first). */
export const PHONE_USER_KEY = 'phone.userId'

export interface PhoneStatus {
  /** Sync switched on (signed in once on this phone) */
  enabled: boolean
  userId: string | null
  lastPushAt: string | null
  lastPullAt: string | null
  lastError: string | null
  /** Local changes waiting to be sent */
  pending: number
  /** Conflicts that still need a look */
  conflicts: number
  /** Board items on this phone */
  items: number
  schemaVersion: number
}

export interface PhoneSyncResult {
  result: SyncRunResult
  status: PhoneStatus
}

export interface HostDb extends DbLike {
  close(): void
}

export interface DbHostOptions {
  /** Open (creating if needed) the local database file */
  open: () => HostDb | Promise<HostDb>
  /** Delete the local database file(s); called after close() */
  erase: () => Promise<void>
  /** The server, through the page's signed-in supabase-js client */
  server: RpcClient
  now?: () => Date
}

export class DbHost {
  private readonly o: DbHostOptions
  private db: HostDb | null = null
  private engine: SyncEngine | null = null

  constructor(opts: DbHostOptions) {
    this.o = opts
  }

  private get handle(): HostDb {
    if (!this.db) throw new Error('The database is not open')
    return this.db
  }

  /** The open database, for other worker code and the tests (never sent to the page) */
  get database(): DbLike {
    return this.handle
  }

  async open(): Promise<PhoneStatus> {
    if (!this.db) {
      const db = await this.o.open()
      db.exec('PRAGMA foreign_keys = ON')
      migrate(db)
      installSyncTriggers(db)
      this.db = db
      this.engine = new SyncEngine(db, {
        transport: new RpcSyncTransport(this.o.server),
        numberAuthority: false,
        holder: 'phone',
        ...(this.o.now ? { now: this.o.now } : {})
      })
    }
    return this.status()
  }

  status(): PhoneStatus {
    const db = this.handle
    const s = getSyncState(db)
    const user = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(PHONE_USER_KEY) as { value: string } | undefined
    const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n)
    return {
      enabled: s.enabled,
      userId: user?.value ?? null,
      lastPushAt: s.lastPushAt,
      lastPullAt: s.lastPullAt,
      lastError: s.lastError,
      pending: outboxCount(db),
      conflicts: n('SELECT count(*) AS n FROM sync_conflicts WHERE resolved_at IS NULL'),
      items: n('SELECT count(*) AS n FROM tasks'),
      schemaVersion: SYNC_SCHEMA_VERSION
    }
  }

  /**
   * After a sign-in: this copy now belongs to `userId`, and recording + syncing are on. A copy that
   * belongs to another account is wiped first, so one account's board never syncs into another's.
   */
  async signedIn(userId: string): Promise<PhoneStatus> {
    if (!userId) throw new Error('No user id')
    await this.open()
    const current = this.status().userId
    if (current && current !== userId) await this.wipe()
    const db = this.handle
    db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(PHONE_USER_KEY, userId)
    setSyncEnabled(db, true)
    return this.status()
  }

  /** One sync run (push the outbox, pull, re-key items the PC has numbered). */
  async sync(): Promise<PhoneSyncResult> {
    await this.open()
    const result = await this.engine!.sync()
    return { result, status: this.status() }
  }

  /** Sign out = forget everything on this phone (plan section 6); a fresh pull brings it back. */
  async wipe(): Promise<PhoneStatus> {
    if (this.db) {
      this.db.close()
      this.db = null
      this.engine = null
    }
    await this.o.erase()
    return this.open()
  }
}
