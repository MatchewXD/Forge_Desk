// Phone alerts (Forge #315): AlertService. Node-only (uses the DB and fetch).
//
// How it works:
// - scan() looks at the board and records what is new since the last scan: auto-merge runs that
//   fell back to Matt (autoMerge.log), tasks that became blocked, the work queue stopping or going
//   going quiet while todo tasks wait (QUEUE_DEAD_MINUTES while waiting or paused; on a task, past the
//   repository's own liveness limit, Forge #327), and (optional) the evening summary. Each
//   event is queued once (the "seen" markers live in app_settings `alerts.state`), so the app's
//   timer and the queue runner can both scan without repeating an alert.
// - flush() sends everything pending as ONE plain-text message (grouped), unless an alert went out
//   in the last ALERT_GROUP_SECONDS (then the next flush groups it) or it's quiet hours (then it
//   waits until morning). A failed send is retried ALERT_MAX_ATTEMPTS times, then dropped.
// - Both run inside BEGIN IMMEDIATE, so two processes never queue or send the same event twice.
// - Only the task number, title and a short scrubbed reason are ever sent: never notes in full,
//   file contents, diffs or secrets. The ntfy server + topic come from Credential Manager.
import type { DatabaseSync } from 'node:sqlite'
import type { ApiKeyStore } from '../db/watch-keystore.ts'
import type { TaskRepository } from '../db/repository.ts'
import type { AutoMergeEntry } from '../review/policy.ts'
import {
  ALERT_GROUP_SECONDS,
  ALERT_MAX_ATTEMPTS,
  ALERT_TEST_MESSAGE,
  DEFAULT_ALERT_SETTINGS,
  QUEUE_DEAD_MINUTES,
  blockedReason,
  buildAlertMessage,
  cut,
  dayInZone,
  isQuietTime,
  minutesInZone,
  parseClock,
  plainStopReason,
  scrubAlertText,
  taskLabel,
  alertClickUrl,
  validatePhoneAppUrl,
  validateServer,
  validateTopic,
  type AlertConfig,
  type AlertEvent,
  type AlertKind,
  type AlertSendResult,
  type AlertSettings,
  type AlertsOverview
} from './model.ts'

export const ALERTS_SETTINGS_KEY = 'alerts.settings'
export const ALERTS_STATE_KEY = 'alerts.state'
export const ALERTS_CREDENTIAL_TARGET = 'ForgeDesk/NtfyAlerts'

/** Posts one message. Returns the HTTP status (0 = couldn't connect). Replaced by a fake in tests. */
export type AlertSender = (req: { url: string; body: string; title: string; tags: string; click?: string }) => Promise<{ status: number }>

/** The real sender: POST <server>/<topic> with a plain-text body (ntfy's publish API). */
export const ntfySender: AlertSender = async (req) => {
  const res = await fetch(req.url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: req.title, Tags: req.tags, ...(req.click ? { Click: req.click } : {}) },
    body: req.body,
    signal: AbortSignal.timeout(15_000)
  })
  return { status: res.status }
}

interface AlertState {
  initialized: boolean
  knownBlocked: number[]
  /** Items in Review at the last scan (Forge #358); missing = not tracked yet (the next scan just records) */
  knownReview?: number[]
  lastAutoMergeEntryId: number
  /** Merge-queue entries already looked at once finished (Forge #325): the floor id + later ones */
  lastMergeQueueId?: number
  seenMergeQueue?: number[]
  /** queue_state.started_at of the session whose stop / death was already alerted */
  queueStoppedFor: string | null
  queueDeadFor: string | null
  /** The same per project lane (Forge #310), keyed by project id */
  laneStoppedFor?: Record<string, string | null>
  laneDeadFor?: Record<string, string | null>
  summaryDay: string | null
  pending: AlertEvent[]
  lastSentAt: string | null
  lastError: string | null
}

const EMPTY_STATE: AlertState = {
  initialized: false,
  knownBlocked: [],
  lastAutoMergeEntryId: 0,
  queueStoppedFor: null,
  queueDeadFor: null,
  summaryDay: null,
  pending: [],
  lastSentAt: null,
  lastError: null
}

export interface AlertServiceOptions {
  db: DatabaseSync
  tasks: TaskRepository
  /** The auto-merge log, newest first (AutoMergeStore.log) */
  autoMergeLog?: () => AutoMergeEntry[]
  /** Where the server + topic live (Credential Manager in the app; a memory store in tests) */
  store: ApiKeyStore
  sender?: AlertSender
  now?: () => Date
}

export interface ScanResult {
  queued: AlertEvent[]
}

export interface FlushResult {
  sent: string | null
  /** Why nothing was sent (when nothing was) */
  waiting?: 'nothing' | 'quiet' | 'grouping' | 'off' | 'not set up' | 'failed'
  error?: string
}

export class AlertService {
  private readonly o: Required<Omit<AlertServiceOptions, 'autoMergeLog'>> & { autoMergeLog: () => AutoMergeEntry[] }

  constructor(opts: AlertServiceOptions) {
    this.o = {
      db: opts.db,
      tasks: opts.tasks,
      autoMergeLog: opts.autoMergeLog ?? (() => []),
      store: opts.store,
      sender: opts.sender ?? ntfySender,
      now: opts.now ?? (() => new Date())
    }
  }

  // ---------- app_settings ----------

  private get(key: string): string | null {
    const r = this.o.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
    return r ? r.value : null
  }

  private set(key: string, value: string): void {
    this.o.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }

  settings(): AlertSettings {
    let saved: Partial<AlertSettings> = {}
    try {
      saved = JSON.parse(this.get(ALERTS_SETTINGS_KEY) ?? '{}') as Partial<AlertSettings>
    } catch {
      saved = {}
    }
    return { ...DEFAULT_ALERT_SETTINGS, ...saved, kinds: { ...DEFAULT_ALERT_SETTINGS.kinds, ...(saved.kinds ?? {}) } }
  }

  /** Change switches / quiet hours / summary time. `configured` is set only by saveConfig / removeConfig. */
  saveSettings(patch: Partial<Omit<AlertSettings, 'configured'>>): AlertSettings {
    const cur = this.settings()
    const next: AlertSettings = {
      ...cur,
      ...patch,
      configured: cur.configured,
      kinds: { ...cur.kinds, ...(patch.kinds ?? {}) }
    }
    for (const [k, v] of [
      ['quiet hours start', next.quietStart],
      ['quiet hours end', next.quietEnd],
      ['summary time', next.summaryTime]
    ] as const) {
      if (parseClock(v) === null) throw new Error(`The ${k} must be a time like 23:00`)
    }
    next.phoneAppUrl = (next.phoneAppUrl ?? '').trim().replace(/\/+$/, '')
    const bad = validatePhoneAppUrl(next.phoneAppUrl)
    if (bad) throw new Error(bad)
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: next.timeZone })
    } catch {
      throw new Error('Unknown time zone')
    }
    this.set(ALERTS_SETTINGS_KEY, JSON.stringify(next))
    return next
  }

  private writeConfigured(on: boolean): void {
    const cur = this.settings()
    this.set(ALERTS_SETTINGS_KEY, JSON.stringify({ ...cur, configured: on }))
  }

  private state(): AlertState {
    try {
      return { ...EMPTY_STATE, ...(JSON.parse(this.get(ALERTS_STATE_KEY) ?? '{}') as Partial<AlertState>) }
    } catch {
      return { ...EMPTY_STATE }
    }
  }

  private saveState(s: AlertState): void {
    this.set(ALERTS_STATE_KEY, JSON.stringify(s))
  }

  /** Run fn in a write transaction (unless one is already open), so two processes don't race. */
  private locked<T>(fn: () => T): T {
    const db = this.o.db
    if (db.isTransaction) return fn()
    db.exec('BEGIN IMMEDIATE')
    try {
      const r = fn()
      db.exec('COMMIT')
      return r
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw err
    }
  }

  // ---------- server + topic (Credential Manager) ----------

  private async loadConfig(): Promise<AlertConfig | null> {
    const raw = await this.o.store.get()
    if (!raw) return null
    try {
      const c = JSON.parse(raw) as AlertConfig
      return c.server && c.topic ? c : null
    } catch {
      return null
    }
  }

  async saveConfig(config: AlertConfig): Promise<AlertsOverview> {
    const server = config.server.trim().replace(/\/+$/, '')
    const topic = config.topic.trim()
    const problem = validateServer(server) ?? validateTopic(topic)
    if (problem) throw new Error(problem)
    await this.o.store.set(JSON.stringify({ server, topic }))
    this.writeConfigured(true)
    return this.overview()
  }

  async removeConfig(): Promise<AlertsOverview> {
    await this.o.store.delete()
    this.writeConfigured(false)
    this.locked(() => this.saveState({ ...this.state(), pending: [] }))
    return this.overview()
  }

  async overview(): Promise<AlertsOverview> {
    const settings = this.settings()
    const s = this.state()
    let topicHint: string | null = null
    let server: string | null = null
    if (settings.configured) {
      try {
        const c = await this.loadConfig()
        topicHint = c ? c.topic.slice(-4) : null
        server = c ? c.server : null
      } catch {
        topicHint = null
      }
    }
    return {
      settings,
      topicHint,
      server,
      pending: s.pending.length,
      lastSentAt: s.lastSentAt,
      lastError: s.lastError,
      quietNow: isQuietTime(this.o.now(), settings)
    }
  }

  // ---------- sending ----------

  private async post(config: AlertConfig, body: string, click: string | null = null): Promise<AlertSendResult> {
    try {
      const { status } = await this.o.sender({
        url: `${config.server.replace(/\/+$/, '')}/${encodeURIComponent(config.topic)}`,
        body,
        title: 'Forge Desk',
        tags: 'warning',
        ...(click ? { click } : {})
      })
      if (status >= 200 && status < 300) return { ok: true }
      if (status === 429) return { ok: false, error: 'the ntfy server says too many messages; try again later' }
      return { ok: false, error: `the ntfy server answered ${status}` }
    } catch (err) {
      const name = (err as { name?: string }).name
      // Never echo the error text: it may contain the URL, i.e. the topic.
      return { ok: false, error: name === 'TimeoutError' ? 'the ntfy server did not answer in time' : 'couldn’t reach the ntfy server (offline?)' }
    }
  }

  /**
   * The Settings page's "Send test" button: sends a test message now (quiet hours don't apply).
   * With `config`, tests those values before they're saved; else the saved ones.
   */
  async sendTest(config?: AlertConfig): Promise<AlertSendResult> {
    let c: AlertConfig | null
    if (config) {
      const server = config.server.trim().replace(/\/+$/, '')
      const topic = config.topic.trim()
      const problem = validateServer(server) ?? validateTopic(topic)
      if (problem) return { ok: false, error: problem }
      c = { server, topic }
    } else {
      c = await this.loadConfig()
    }
    if (!c) return { ok: false, error: 'No ntfy topic saved yet' }
    return this.post(c, ALERT_TEST_MESSAGE)
  }

  // ---------- detecting events ----------

  /** Look for new events and queue them (each once). Cheap: DB reads only. */
  scan(): ScanResult {
    return this.locked(() => {
      const now = this.o.now()
      const settings = this.settings()
      const s = this.state()
      const tasks = this.o.tasks
      const queued: AlertEvent[] = []
      const on = (kind: AlertKind): boolean => settings.enabled && settings.configured && settings.kinds[kind]
      const uidOf = (id: number): string | null =>
        (this.o.db.prepare('SELECT uid FROM tasks WHERE id = ?').get(id) as { uid: string | null } | undefined)?.uid ?? null
      const add = (kind: AlertKind, text: string, taskId?: number): void => {
        if (!on(kind)) return
        const e: AlertEvent = { kind, text: cut(text, 160), at: now.toISOString(), taskUid: taskId == null ? null : uidOf(taskId) }
        queued.push(e)
        s.pending.push(e)
      }

      const blocked = (this.o.db.prepare("SELECT id FROM tasks WHERE status = 'blocked' ORDER BY id").all() as { id: number }[]).map((r) => r.id)
      const inReview = (this.o.db.prepare("SELECT id FROM tasks WHERE status = 'review' ORDER BY id").all() as { id: number }[]).map((r) => r.id)
      const log = this.o.autoMergeLog()
      const maxEntry = log.reduce((m, e) => Math.max(m, e.id), 0)
      const q = tasks.getQueueStatus(now)
      const mergeQueue = this.mergeQueueEntries()
      const maxQueued = mergeQueue.reduce((m, e) => Math.max(m, e.id), 0)

      if (!s.initialized) {
        // First scan ever: remember what is already there, so turning alerts on doesn't replay history.
        this.saveState({
          ...s,
          initialized: true,
          knownBlocked: blocked,
          knownReview: inReview,
          lastAutoMergeEntryId: maxEntry,
          lastMergeQueueId: maxQueued,
          queueStoppedFor: q.status === 'stopped' ? q.startedAt : null,
          queueDeadFor: null,
          laneStoppedFor: Object.fromEntries(
            (q.lanes ?? []).filter((l) => l.projectId != null && l.status === 'stopped').map((l) => [String(l.projectId), l.startedAt])
          ),
          laneDeadFor: {},
          summaryDay: null
        })
        return { queued }
      }

      // 1. Auto-merge stopped and the task waits for Matt (not when an auto-fix task took it over).
      for (const e of [...log].reverse()) {
        if (e.id <= s.lastAutoMergeEntryId) continue
        if (e.outcome !== 'manual' || e.autoFixTaskId || e.undoneAt) continue
        const t = tasks.getTask(e.taskId)
        if (t && t.status !== 'review') continue // already dealt with
        const reasons = e.shortReasons?.length ? e.shortReasons.map(plainStopReason) : e.reasons.slice(0, 1).map((r) => cut(scrubAlertText(r), 60))
        const plain = [...new Set(reasons)].join(', ') || 'see the task'
        add('waiting', `${taskLabel(e.taskId, t?.title ?? e.taskTitle)} waiting: ${plain}`, e.taskId)
      }
      s.lastAutoMergeEntryId = Math.max(s.lastAutoMergeEntryId, maxEntry)

      // 1b. A Review-page merge from the merge queue stopped (Forge #325): one alert each. Auto-merge
      // stops are covered by 1. Only finished entries are passed, so a running one is seen later.
      const floor = s.lastMergeQueueId ?? 0
      const seen = new Set(s.seenMergeQueue ?? [])
      for (const e of mergeQueue) {
        if (e.id <= floor || seen.has(e.id) || e.status === 'queued' || e.status === 'running') continue
        seen.add(e.id)
        if (e.source !== 'manual' || e.status !== 'stopped') continue
        const t = tasks.getTask(e.taskId)
        add('waiting', `${taskLabel(e.taskId, t?.title ?? e.taskTitle)} merge stopped: ${cut(scrubAlertText(e.message ?? 'see the Review page'), 90)}`, e.taskId)
      }
      s.seenMergeQueue = [...seen].sort((a, b) => a - b).slice(-100)

      // 2. Tasks that became blocked since the last scan.
      const known = new Set(s.knownBlocked)
      for (const id of blocked) {
        if (known.has(id)) continue
        const t = tasks.getTask(id)
        if (!t) continue
        const notes = tasks.listNotes(id)
        add('blocked', `${taskLabel(id, t.title)} blocked: ${blockedReason(notes.at(-1)?.text)}`, id)
      }
      s.knownBlocked = blocked

      // 2b. Items that arrived in Review since the last scan (Forge #358; off by default).
      if (s.knownReview) {
        const knownR = new Set(s.knownReview)
        for (const id of inReview) {
          if (knownR.has(id)) continue
          const t = tasks.getTask(id)
          if (t) add('review', `${taskLabel(id, t.title)} is ready for review`, id)
        }
      }
      s.knownReview = inReview

      // 3. The work queue stopped (time limit, blocked streak, Matt, …) or died: every lane (Forge #310;
      // the main lane keeps its old state fields, project lanes are keyed by project id).
      const laneStopped = { ...(s.laneStoppedFor ?? {}) }
      const laneDead = { ...(s.laneDeadFor ?? {}) }
      for (const l of q.lanes ?? [q]) {
        const key = l.projectId == null ? null : String(l.projectId)
        const name = l.projectId == null ? 'Work queue' : `Work queue (${cut(scrubAlertText(l.projectTitle ?? `#${l.projectId}`), 40)})`
        const stoppedFor = key == null ? s.queueStoppedFor : laneStopped[key] ?? null
        const deadFor = key == null ? s.queueDeadFor : laneDead[key] ?? null
        if (l.status === 'stopped' && l.startedAt && stoppedFor !== l.startedAt) {
          if (key == null) s.queueStoppedFor = l.startedAt
          else laneStopped[key] = l.startedAt
          add('queue', `${name} stopped: ${cut(scrubAlertText(l.stoppedReason ?? 'stopped'), 90)}`)
        }
        // Dead = the repository's own liveness for a runner on a task (its subagent can't heartbeat, so a
        // long task is normal: QUEUE_STALE_RUNNING_SECONDS), QUEUE_DEAD_MINUTES of silence while waiting
        // or paused (Forge #327: no false alarm during a task longer than 20 min).
        const quiet = l.heartbeatAgeSeconds !== null && l.heartbeatAgeSeconds > QUEUE_DEAD_MINUTES * 60
        const dead = l.status === 'running' ? !l.alive : quiet
        if (l.status !== 'stopped' && l.startedAt && l.heartbeatAgeSeconds !== null && dead && deadFor !== l.startedAt) {
          const waiting = this.todoQueueCount()
          if (waiting > 0) {
            if (key == null) s.queueDeadFor = l.startedAt
            else laneDead[key] = l.startedAt
            const mins = Math.round(l.heartbeatAgeSeconds / 60)
            add('queue', `${name} not responding (no heartbeat for ${mins} min), ${waiting} task${waiting === 1 ? '' : 's'} waiting: restart /work-queue`)
          }
        }
      }
      s.laneStoppedFor = laneStopped
      s.laneDeadFor = laneDead

      // 4. Evening summary (off by default), once a day after summaryTime.
      const day = dayInZone(now, settings.timeZone)
      const at = parseClock(settings.summaryTime) ?? 18 * 60
      if (s.summaryDay !== day && minutesInZone(now, settings.timeZone) >= at) {
        s.summaryDay = day
        const merged = log.filter((e) => e.outcome === 'merged' && !e.undoneAt && dayInZone(new Date(e.createdAt), settings.timeZone) === day).length
        const review = (this.o.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'review'").get() as { n: number }).n
        const blockedN = blocked.length
        add('summary', `Today: ${merged} merged, ${review} waiting for you in Review${blockedN ? `, ${blockedN} blocked` : ''}`)
      }

      this.saveState(s)
      return { queued }
    })
  }

  /** The merge queue's entries (app_settings `mergeQueue`, Forge #325), oldest first; [] when none. */
  private mergeQueueEntries(): { id: number; taskId: number; taskTitle: string; source: string; status: string; message: string | null }[] {
    const row = this.o.db.prepare("SELECT value FROM app_settings WHERE key = 'mergeQueue'").get() as { value: string } | undefined
    if (!row) return []
    try {
      const v = JSON.parse(row.value) as { entries?: unknown }
      return Array.isArray(v.entries) ? (v.entries as never) : []
    } catch {
      return []
    }
  }

  private todoQueueCount(): number {
    // Something the queue would hand out (nextQueueTask), then roughly how many todo claude-code items wait.
    if (!this.o.tasks.nextQueueTask()) return 0
    // Only what a runner could hand out: todo claude-code items under open projects with a repo path.
    let n = 0
    for (const p of this.o.tasks.listTasks({ level: 'project' })) {
      if (!p.repoPath || p.status === 'done') continue
      n += this.o.tasks.listTasks({ underId: p.id, assignee: 'claude-code', status: 'todo' }).length
    }
    return Math.max(1, n)
  }

  /**
   * Send what is pending as one message, unless it's quiet hours or an alert just went out (the
   * next flush groups the rest). Never throws.
   */
  async flush(): Promise<FlushResult> {
    try {
      const now = this.o.now()
      const settings = this.settings()
      const claim = this.locked((): { events: AlertEvent[] } | FlushResult => {
        const s = this.state()
        if (!s.pending.length) return { sent: null, waiting: 'nothing' }
        if (!settings.enabled || !settings.configured) {
          this.saveState({ ...s, pending: [] })
          return { sent: null, waiting: settings.enabled ? 'not set up' : 'off' }
        }
        if (isQuietTime(now, settings)) return { sent: null, waiting: 'quiet' }
        if (s.lastSentAt && now.getTime() - Date.parse(s.lastSentAt) < ALERT_GROUP_SECONDS * 1000) {
          return { sent: null, waiting: 'grouping' }
        }
        // Claim them: another process flushing now sees nothing pending.
        this.saveState({ ...s, pending: [], lastSentAt: now.toISOString() })
        return { events: s.pending }
      })
      if (!('events' in claim)) return claim
      const events = claim.events
      const body = buildAlertMessage(events)
      const config = await this.loadConfig().catch(() => null)
      const click = alertClickUrl(settings.phoneAppUrl ?? '', events)
      const result: AlertSendResult = config ? await this.post(config, body, click) : { ok: false, error: 'No ntfy topic saved' }
      this.locked(() => {
        const s = this.state()
        if (result.ok) {
          this.saveState({ ...s, lastError: null })
        } else {
          const retry = config
            ? events.map((e) => ({ ...e, attempts: (e.attempts ?? 0) + 1 })).filter((e) => e.attempts < ALERT_MAX_ATTEMPTS)
            : []
          this.saveState({ ...s, pending: [...retry, ...s.pending], lastError: result.error ?? 'failed' })
        }
      })
      return result.ok ? { sent: body } : { sent: null, waiting: 'failed', error: result.error }
    } catch (err) {
      return { sent: null, waiting: 'failed', error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** scan() then flush(); never throws (the queue runner and the app's timer call this). */
  async tick(): Promise<FlushResult> {
    try {
      this.scan()
    } catch {
      // A failed scan (e.g. the DB is busy) is retried on the next tick.
    }
    return this.flush()
  }
}
