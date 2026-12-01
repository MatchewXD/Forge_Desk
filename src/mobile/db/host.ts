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
import { TaskRepository } from '../../shared/db/repository.ts'
import { TimeRepository } from '../../shared/db/time.ts'
import { toLocalDateString } from '../../shared/db/dates.ts'
import {
  TIMER_LEVELS,
  type Completion,
  type Note,
  type Priority,
  type RunningTimer,
  type Status,
  type Task,
  type TaskNode,
  type TimeEntryWithPath,
  type TodayView,
  type UpdateTaskInput
} from '../../shared/db/model.ts'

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

/** Quick add (Forge #306): just what the phone's quick-add sheet sets; everything else takes the defaults. */
export interface QuickAddInput {
  parentId: number
  title: string
  deadline?: string | null
  priority?: Priority
}

/** Item detail (Forge #307): the item with its progress and tracked time, its path, notes and completion log. */
export interface ItemDetail {
  task: TaskNode
  ancestors: Task[]
  notes: Note[]
  completions: Completion[]
  /** The item can have a timer (not visions) */
  canTime: boolean
  /** The running timer is on this item */
  timing: boolean
}

/** The phone's Review tab (Forge #358): an item's local copy (description, notes newest first). */
export interface ReviewTaskLocal {
  id: number
  title: string
  status: Status
  description: string
  notes: Note[]
}

/** The phone's Time tab (Forge #360): today's and this week's totals, the running timer, this week's entries. */
export interface PhoneTimeView {
  /** Local dates (YYYY-MM-DD); the week starts on Monday, like the PC's reports */
  today: string
  weekStart: string
  /** Totals up to `at` (a running timer counts up to then) */
  todaySeconds: number
  weekSeconds: number
  /** ISO instant the totals were computed at (the page adds the running timer's time since) */
  at: string
  running: RunningTimer | null
  /** This week's entries, newest first */
  entries: TimeEntryWithPath[]
}

/** What the Time tab may change on an entry (Forge #360): its start and end, nothing else. */
export interface EntryTimes {
  startedAt?: string
  endedAt?: string
}

/** What the phone's detail screen may change (Forge #307); anything else in a patch is refused. */
export interface ItemPatch {
  title?: string
  description?: string
  status?: Status
  priority?: Priority
  deadline?: string | null
}
export const ITEM_PATCH_FIELDS = ['title', 'description', 'status', 'priority', 'deadline'] as const

/** The DbHost methods the page may call through the worker bridge (protocol.ts). */
export const HOST_METHODS = [
  'open',
  'status',
  'signedIn',
  'sync',
  'wipe',
  'today',
  'tree',
  'quickAdd',
  'complete',
  'reopen',
  'detail',
  'update',
  'addNote',
  'timer',
  'startTimer',
  'stopTimer',
  'timeView',
  'editEntry',
  'reviewTask'
] as const
export type HostMethod = (typeof HOST_METHODS)[number]

/**
 * The bridge's method table for a host: only HOST_METHODS, so nothing else (e.g. `database`) is
 * reachable. `host` is looked up on each call (the worker builds the table before the host exists).
 */
export function hostMethods(host: () => DbHost): Record<HostMethod, (...args: never[]) => unknown> {
  const out = {} as Record<HostMethod, (...args: never[]) => unknown>
  for (const m of HOST_METHODS) {
    out[m] = (...args: never[]) => {
      const h = host()
      return (h[m] as (...a: never[]) => unknown).apply(h, args)
    }
  }
  return out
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
  private repo: TaskRepository | null = null
  private timeRepo: TimeRepository | null = null

  constructor(opts: DbHostOptions) {
    this.o = opts
  }

  private get handle(): HostDb {
    if (!this.db) throw new Error('The database is not open')
    return this.db
  }

  private get tasks(): TaskRepository {
    return (this.repo ??= new TaskRepository(this.handle))
  }

  private get time(): TimeRepository {
    return (this.timeRepo ??= new TimeRepository(this.handle))
  }

  private now(): Date {
    return this.o.now ? this.o.now() : new Date()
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

  // ---------- board screens (Forge #306): every rule is the shared TaskRepository's ----------

  /** The Today screen: daily-minimum goals, overdue, due today, the next 7 days (the PC's getToday). */
  today(date?: string): TodayView {
    return this.tasks.getToday(date)
  }

  /** The task tree with rolled-up progress; 'active' hides done items (like the PC's Tasks page). */
  tree(view: 'active' | 'all' = 'active'): TaskNode[] {
    return this.tasks.getTree({ view })
  }

  /** Quick add: a new item under `parentId` (its level follows the parent's). Works offline: it syncs later. */
  quickAdd(input: QuickAddInput): Task {
    return this.tasks.createTask({
      parentId: input.parentId,
      title: input.title,
      deadline: input.deadline ?? null,
      ...(input.priority ? { priority: input.priority } : {})
    })
  }

  /** Mark done (a recurring task logs the occurrence and moves to the next one). `cascade` also closes open sub-items. */
  complete(id: number, cascade = false): Task {
    return this.tasks.completeTask(id, { cascade })
  }

  /** Back to todo, reopening its done ancestors (the shared rule). */
  reopen(id: number): Task {
    return this.tasks.reopenTask(id)
  }

  // ---------- item detail, notes, timer (Forge #307): the shared TaskRepository / TimeRepository ----------

  /** One item for the detail screen. */
  detail(id: number): ItemDetail {
    const d = this.tasks.getTaskDetail(id)
    const running = this.time.getRunning(this.now())
    return {
      ...d,
      canTime: TIMER_LEVELS.includes(d.task.level),
      timing: running !== null && running.entry.taskId === id
    }
  }

  /** Edit title / description / status / priority / deadline (the shared rules: done = complete, etc.). */
  update(id: number, patch: ItemPatch): Task {
    const clean: UpdateTaskInput = {}
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (v === undefined) continue
      if (!(ITEM_PATCH_FIELDS as readonly string[]).includes(k)) throw new Error(`The phone can't change ${k}`)
      ;(clean as Record<string, unknown>)[k] = v
    }
    return this.tasks.updateTask(id, clean)
  }

  /** Append a note (author: me). Notes are append-only everywhere. */
  addNote(id: number, text: string): Note {
    return this.tasks.addNote(id, text, 'me')
  }

  /** The running timer (on any item, also one started on the PC), or null. */
  timer(): RunningTimer | null {
    return this.time.getRunning(this.now())
  }

  /**
   * Start the timer on an item, stopping any other one (the shared one-timer rule). A running day-job
   * timer is only replaced with `stopDayJob` (the page asks first, like the PC).
   */
  startTimer(id: number, stopDayJob = false): RunningTimer {
    return this.time.startTimer(id, { now: this.now(), stopDayJob })
  }

  /** Stop the running timer; returns the finished entry (null if none ran). */
  stopTimer(): TimeEntryWithPath | null {
    return this.time.stopTimer(this.now())
  }

  // ---------- Time tab (Forge #360): the shared TimeRepository ----------

  /** Today's and this week's totals (Monday through `today`), the running timer and this week's entries. */
  timeView(today: string = toLocalDateString(this.now())): PhoneTimeView {
    const now = this.now()
    const week = this.time.getWeekTime(today, now)
    return {
      today,
      weekStart: week.weekStart,
      todaySeconds: week.todaySeconds,
      weekSeconds: week.totalSeconds,
      at: now.toISOString(),
      running: this.time.getRunning(now),
      entries: this.time.listEntries({ from: week.weekStart, to: today }, now)
    }
  }

  /**
   * Fix an entry's start and/or end (ISO instants). Only those two fields; the shared rules apply
   * (start before end, not in the future, the running timer has no end to set).
   */
  editEntry(id: number, times: EntryTimes): TimeEntryWithPath {
    const patch: EntryTimes = {}
    for (const [k, v] of Object.entries(times ?? {})) {
      if (v === undefined) continue
      if (k !== 'startedAt' && k !== 'endedAt') throw new Error(`The phone can't change ${k}`)
      patch[k] = v
    }
    if (patch.startedAt === undefined && patch.endedAt === undefined) throw new Error('Nothing to change')
    return this.time.updateEntry(id, patch, this.now())
  }

  // ---------- Review tab (Forge #358) ----------

  /** An item in Review by its uid, as synced here: description and notes (newest first); null = not pulled yet. */
  reviewTask(uid: string): ReviewTaskLocal | null {
    const row = this.handle.prepare('SELECT id FROM tasks WHERE uid = ?').get(uid) as { id: number | bigint } | undefined
    if (!row) return null
    const t = this.tasks.getTask(Number(row.id))
    if (!t) return null
    return { id: t.id, title: t.title, status: t.status, description: t.description, notes: [...this.tasks.listNotes(t.id)].reverse() }
  }

  /** Sign out = forget everything on this phone (plan section 6); a fresh pull brings it back. */
  async wipe(): Promise<PhoneStatus> {
    if (this.db) {
      this.db.close()
      this.db = null
      this.engine = null
      this.repo = null
      this.timeRepo = null
    }
    await this.o.erase()
    return this.open()
  }
}
