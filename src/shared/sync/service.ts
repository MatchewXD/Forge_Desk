// Settings › Sync on the PC (Forge #303, docs/SYNC_PLAN.md section 13 task 4): the connection (Project
// URL + publishable key, in sync-config.json next to the DB; not secret), sign-in (the refresh token
// only in Windows Credential Manager, the access token only in memory), the first upload, Sync now,
// Re-upload everything, sign out, and when the main process's timer should sync. Node-only.
//
// With sync not set up nothing changes: no config file, sync_state.enabled stays 0, the triggers record
// nothing, and tick() never syncs.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DbLike } from '../db/db-like.ts'
import { RpcSyncTransport, SyncEngine, type RpcClient, type SyncTransport } from './engine.ts'
import { getSyncState, listConflicts, outboxCount, setSyncEnabled } from './state.ts'
import { SYNCED_TABLES } from './tables.ts'
import { SupabaseError, SupabaseRest, type AuthSession } from './supabase-rest.ts'
import {
  FIRST_UPLOAD_WARNING,
  SYNC_DEBOUNCE_MS,
  SYNC_INTERVAL_MS,
  SYNC_RETRY_MS,
  keyHint,
  validateSyncConfig,
  type FirstUploadSummary,
  type SyncConfig,
  type SyncOverview,
  type SyncRunSummary
} from './model.ts'

/** Where the refresh token lives (WindowsCredentialStore in the app, a memory store in tests). */
export interface TokenStore {
  get(): Promise<string | null>
  set(value: string): Promise<void>
  delete(): Promise<void>
}

/** Sign-in + transport for one connection. The default is SupabaseRest; tests pass a fake. */
export interface SyncBackend {
  signIn(email: string, password: string): Promise<AuthSession>
  /** A session from a stored refresh token (throws SupabaseError 'expired' when it's no longer valid) */
  restore(refreshToken: string): Promise<AuthSession>
  signOut(): Promise<void>
  transport(): SyncTransport
  /** The signed-in RPC client itself (the phone's Review tab, Forge #358); missing on test fakes */
  client?(): RpcClient
}

export type SyncBackendFactory = (config: SyncConfig, onSession: (s: AuthSession | null) => void) => SyncBackend

/** The real backend: SupabaseRest over fetch. */
export function supabaseBackend(fetchFn?: ConstructorParameters<typeof SupabaseRest>[0]['fetch']): SyncBackendFactory {
  return (config, onSession) => {
    const client = new SupabaseRest({ url: config.url, publishableKey: config.publishableKey, fetch: fetchFn, onSession })
    return {
      signIn: (email, password) => client.signInWithPassword(email, password),
      restore: (token) => client.refresh(token),
      signOut: () => client.signOut(),
      transport: () => new RpcSyncTransport(client),
      client: () => client
    }
  }
}

interface StoredConfig extends SyncConfig {
  email: string | null
  userId: string | null
  firstUploadAt: string | null
}

const TABLE_LABEL: Record<string, string> = {
  tasks: 'Items (visions … micro-tasks)',
  task_completions: 'Completion log',
  task_notes: 'Notes',
  time_entries: 'Time entries',
  work_types: 'Work types',
  time_categories: 'Time categories',
  up_next: 'Up Next',
  countdowns: 'Countdowns',
  ideas: 'Ideas',
  idea_tags: 'Idea tags'
}

export interface SyncServiceOptions {
  db: DbLike
  /** Folder of sync-config.json (the DB's folder) */
  dir: string
  store: TokenStore
  backend?: SyncBackendFactory
  now?: () => Date
  /** Lease holder name (default `app:<pid>`) */
  holder?: string
}

export class SyncService {
  private readonly o: Required<SyncServiceOptions>
  private backend: SyncBackend | null = null
  private backendFor: string | null = null
  private session: AuthSession | null = null
  /** Cached "a refresh token is stored" (null = not checked yet) */
  private hasToken: boolean | null = null
  private running = false
  private lastRun: SyncRunSummary | null = null
  private lastAttemptAt: number | null = null
  private tokenWrite: Promise<void> = Promise.resolve()
  /** The workspace id for the Review tab's RPCs (Forge #358), per connection */
  private workspace: { for: string; id: string } | null = null

  constructor(opts: SyncServiceOptions) {
    this.o = { backend: supabaseBackend(), now: () => new Date(), holder: `app:${process.pid}`, ...opts }
  }

  get configPath(): string {
    return join(this.o.dir, 'sync-config.json')
  }

  // ----- connection -----

  private readConfig(): StoredConfig | null {
    if (!existsSync(this.configPath)) return null
    try {
      const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<StoredConfig>
      const c = validateSyncConfig(raw)
      return { ...c, email: raw.email ?? null, userId: raw.userId ?? null, firstUploadAt: raw.firstUploadAt ?? null }
    } catch {
      return null
    }
  }

  private writeConfig(c: StoredConfig | null): void {
    if (!c) {
      rmSync(this.configPath, { force: true })
      return
    }
    mkdirSync(dirname(this.configPath), { recursive: true })
    const tmp = `${this.configPath}.tmp`
    writeFileSync(tmp, JSON.stringify(c, null, 2))
    renameSync(tmp, this.configPath)
  }

  private backendOf(c: StoredConfig): SyncBackend {
    const id = `${c.url}|${c.publishableKey}`
    if (!this.backend || this.backendFor !== id) {
      this.backend = this.o.backend(c, (s) => this.sessionChanged(s))
      this.backendFor = id
    }
    return this.backend
  }

  /** Keep Credential Manager in step with the session (Supabase rotates the refresh token). */
  private sessionChanged(s: AuthSession | null): void {
    const prev = this.session?.refreshToken
    this.session = s
    if (s && s.refreshToken !== prev) {
      this.hasToken = true
      this.tokenWrite = this.tokenWrite.then(() => this.o.store.set(s.refreshToken)).catch(() => undefined)
    }
  }

  /** Save the Project URL + publishable key. Changing the project while signed in is refused (sign out first). */
  saveConfig(input: Partial<SyncConfig>): SyncConfig {
    const c = validateSyncConfig(input)
    const old = this.readConfig()
    if (old && (old.url !== c.url || old.publishableKey !== c.publishableKey) && (this.session || old.email)) {
      throw new Error('Sign out of sync first, then change the project.')
    }
    this.writeConfig({ ...c, email: old?.email ?? null, userId: old?.userId ?? null, firstUploadAt: old?.url === c.url ? (old?.firstUploadAt ?? null) : null })
    return c
  }

  // ----- status -----

  private async tokenStored(): Promise<boolean> {
    if (this.hasToken === null) {
      try {
        this.hasToken = (await this.o.store.get()) !== null
      } catch {
        this.hasToken = false
      }
    }
    return this.hasToken
  }

  async overview(): Promise<SyncOverview> {
    const c = this.readConfig()
    const st = getSyncState(this.o.db)
    const conflicts = listConflicts(this.o.db)
    const signedIn = !!c && !!c.email && (this.session !== null || (await this.tokenStored()))
    return {
      config: c ? { url: c.url, keyHint: keyHint(c.publishableKey) } : null,
      signedIn,
      email: c?.email ?? null,
      enabled: st.enabled,
      firstUploadAt: c?.firstUploadAt ?? null,
      lastPushAt: st.lastPushAt,
      lastPullAt: st.lastPullAt,
      lastError: st.enabled ? st.lastError : null,
      serverSchemaVersion: st.serverSchemaVersion,
      pending: outboxCount(this.o.db),
      openConflicts: conflicts.filter((x) => !x.resolvedAt).length,
      conflicts: conflicts.slice(0, 50).map((x) => ({ id: x.id, at: x.at, table: x.table, kind: x.kind, note: x.note, resolvedAt: x.resolvedAt })),
      running: this.running,
      lastRun: this.lastRun
    }
  }

  // ----- sign in / out -----

  async signIn(email: string, password: string): Promise<SyncOverview> {
    const c = this.readConfig()
    if (!c) throw new Error('Save the Project URL and publishable key first.')
    const e = email.trim()
    if (!/^[^@\s]+@[^@\s]+$/.test(e)) throw new Error('Enter the email address of your Supabase user.')
    if (!password) throw new Error('Enter the password.')
    if (c.email && c.email.toLowerCase() !== e.toLowerCase() && c.firstUploadAt) {
      throw new Error(`This PC already syncs as ${c.email}. Remove the connection first to use another account.`)
    }
    const s = await this.backendOf(c).signIn(e, password)
    await this.tokenWrite
    this.writeConfig({ ...c, email: s.email ?? e, userId: s.userId })
    return this.overview()
  }

  /** Sign out: forget the tokens and switch sync off. The local board is untouched. */
  async signOut(): Promise<SyncOverview> {
    const c = this.readConfig()
    if (c) {
      try {
        await this.backendOf(c).signOut()
      } catch {
        // offline
      }
      this.writeConfig({ ...c, email: null, userId: null })
    }
    this.session = null
    await this.tokenWrite
    await this.o.store.delete()
    this.hasToken = false
    setSyncEnabled(this.o.db, false)
    return this.overview()
  }

  /** Forget the connection completely (signs out first). */
  async removeConfig(): Promise<SyncOverview> {
    await this.signOut()
    this.writeConfig(null)
    this.backend = null
    this.backendFor = null
    return this.overview()
  }

  private async ensureSession(c: StoredConfig): Promise<boolean> {
    if (this.session) return true
    const token = await this.o.store.get()
    if (!token) {
      this.hasToken = false
      return false
    }
    try {
      await this.backendOf(c).restore(token)
      return this.session !== null
    } catch (err) {
      if (err instanceof SupabaseError && err.kind === 'expired') {
        await this.o.store.delete()
        this.hasToken = false
        this.writeConfig({ ...c, email: null, userId: null })
        return false
      }
      throw err
    }
  }

  // ----- first upload / sync -----

  /** What the first upload will send, per table, with the "descriptions sync" warning. */
  firstUploadSummary(): FirstUploadSummary {
    const tables = SYNCED_TABLES.map((t) => ({
      table: t.name,
      label: TABLE_LABEL[t.name] ?? t.name,
      rows: (this.o.db.prepare(`SELECT count(*) AS n FROM ${t.name}`).get() as { n: number }).n
    }))
    return { tables, total: tables.reduce((n, t) => n + t.rows, 0), warning: FIRST_UPLOAD_WARNING }
  }

  private engine(c: StoredConfig): SyncEngine {
    return new SyncEngine(this.o.db, { transport: this.backendOf(c).transport(), numberAuthority: true, holder: this.o.holder, now: this.o.now })
  }

  private requireSignedIn(): StoredConfig {
    const c = this.readConfig()
    if (!c) throw new Error('Sync isn’t set up.')
    if (!c.email) throw new Error('Sign in first.')
    return c
  }

  /** Switch sync on, queue every board row and sync. Only after sign-in; once. */
  async firstUpload(): Promise<SyncRunSummary> {
    const c = this.requireSignedIn()
    if (!(await this.ensureSession(c))) throw new Error('The sign-in has expired: sign in again.')
    setSyncEnabled(this.o.db, true)
    this.engine(c).uploadAll()
    this.writeConfig({ ...c, firstUploadAt: this.o.now().toISOString() })
    return this.syncNow()
  }

  /** "Re-upload everything" (e.g. to a fresh project): queue every row again and sync. */
  async reuploadAll(): Promise<SyncRunSummary> {
    const c = this.requireSignedIn()
    if (!c.firstUploadAt) throw new Error('Do the first upload first.')
    setSyncEnabled(this.o.db, true)
    this.engine(c).uploadAll()
    return this.syncNow()
  }

  /** One sync run now (Sync now button, the timer). Never throws: problems are in the summary. */
  async syncNow(): Promise<SyncRunSummary> {
    const at = this.o.now()
    const done = (s: Omit<SyncRunSummary, 'at'>): SyncRunSummary => {
      this.lastRun = { ...s, at: at.toISOString() }
      return this.lastRun
    }
    const skip = (reason: string): SyncRunSummary => done({ status: 'skipped', reason, pushed: 0, pulled: 0, conflicts: 0 })
    if (this.running) return skip('a sync is already running')
    const c = this.readConfig()
    if (!c) return skip('sync isn’t set up')
    if (!c.email) return skip('not signed in')
    if (!getSyncState(this.o.db).enabled) return skip('the first upload hasn’t been done')
    this.running = true
    this.lastAttemptAt = at.getTime()
    try {
      if (!(await this.ensureSession(c))) return skip('the sign-in has expired: sign in again under Settings › Sync')
      const r = await this.engine(c).sync()
      return done({ status: r.status, reason: r.reason, pushed: r.pushed, pulled: r.pulled, conflicts: r.conflicts })
    } catch (err) {
      return done({ status: 'error', reason: (err as Error).message, pushed: 0, pulled: 0, conflicts: 0 })
    } finally {
      this.running = false
    }
  }

  /**
   * Should the main process's timer sync now? Signed in and switched on, nothing running, and: never
   * synced this session, or SYNC_INTERVAL_MS since the last try, or local changes waiting for
   * SYNC_DEBOUNCE_MS. After a failure it waits SYNC_RETRY_MS (Sync now still works).
   */
  due(now: Date = this.o.now()): boolean {
    if (this.running) return false
    const c = this.readConfig()
    if (!c || !c.email || !c.firstUploadAt || !getSyncState(this.o.db).enabled) return false
    if (this.lastAttemptAt == null) return true
    const since = now.getTime() - this.lastAttemptAt
    if (this.lastRun && (this.lastRun.status === 'error' || this.lastRun.status === 'blocked')) return since >= SYNC_RETRY_MS
    if (since >= SYNC_INTERVAL_MS) return true
    return outboxCount(this.o.db) > 0 && since >= SYNC_DEBOUNCE_MS
  }

  /**
   * The signed-in RPC client + workspace for the phone's Review tab (Forge #358), or null when sync
   * isn't set up, signed in and switched on. Throws when the server can't be reached.
   */
  async remote(): Promise<{ client: RpcClient; workspace: string } | null> {
    if (!existsSync(this.configPath)) return null
    const c = this.readConfig()
    if (!c || !c.email || !c.firstUploadAt || !getSyncState(this.o.db).enabled) return null
    if (!(await this.ensureSession(c))) return null
    const b = this.backendOf(c)
    if (!b.client) return null
    const client = b.client()
    const key = `${c.url}|${c.userId ?? c.email}`
    if (this.workspace?.for !== key) {
      const { data, error } = await client.rpc('ensure_workspace', {})
      if (error || typeof data !== 'string') throw new Error(`ensure_workspace: ${error?.message ?? 'no workspace'}`)
      this.workspace = { for: key, id: data }
    }
    return { client, workspace: this.workspace.id }
  }

  /**
   * For processes that aren't the app (MCP server, queue.ts; Forge #304, SYNC_PLAN sections 8-9): one
   * sync if the last pull is older than `maxAgeMs`, nobody else holds the lease and this process
   * didn't just try; waits at most `timeoutMs` (then answers from local data; the run finishes in the
   * background). Returns null without any I/O beyond a file check when sync isn't set up.
   */
  async syncIfStale(o: { maxAgeMs: number; timeoutMs: number }): Promise<SyncRunSummary | null> {
    if (!existsSync(this.configPath)) return null
    const c = this.readConfig()
    if (!c || !c.email || !c.firstUploadAt) return null
    const st = getSyncState(this.o.db)
    if (!st.enabled || this.running) return null
    const now = this.o.now().getTime()
    if (st.lastPullAt && now - Date.parse(st.lastPullAt) < o.maxAgeMs) return null
    // After a failed / slow try, don't retry on every call (a good run moves lastPullAt instead).
    if (this.lastRun && this.lastRun.status !== 'ok' && this.lastAttemptAt != null && now - this.lastAttemptAt < o.maxAgeMs) return null
    if (st.leaseHolder && st.leaseHolder !== this.o.holder && st.leaseUntil && Date.parse(st.leaseUntil) > now) return null
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<SyncRunSummary>((resolve) => {
      timer = setTimeout(
        () => resolve({ status: 'skipped', reason: `no answer within ${o.timeoutMs / 1000} s; answering from local data`, pushed: 0, pulled: 0, conflicts: 0, at: new Date(now).toISOString() }),
        o.timeoutMs
      )
      ;(timer as { unref?: () => void }).unref?.()
    })
    try {
      return await Promise.race([this.syncNow(), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  /** The timer: sync when due (see due()). Returns the run, or null when it wasn't time. */
  async tick(now: Date = this.o.now()): Promise<SyncRunSummary | null> {
    return this.due(now) ? this.syncNow() : null
  }
}
