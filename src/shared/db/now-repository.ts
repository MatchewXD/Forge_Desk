import type { DatabaseSync } from 'node:sqlite'
import { TIMER_LEVELS, type Task } from './model.ts'
import { TaskError, TaskRepository } from './repository.ts'
import { TimeRepository } from './time.ts'
import { UpNextRepository } from './up-next-repository.ts'
import type { UpNextItem } from './up-next.ts'
import {
  NOW_AUTO_TIMER_KEY,
  NOW_SESSION_KEY,
  NOW_SUMMARY_KEY,
  NOW_UNDO_KEY,
  sessionActiveSeconds,
  type NowSessionData,
  type NowState,
  type NowSummary,
  type NowUndo
} from './now.ts'

/**
 * The "Now" page (Forge #181): Up Next's first item as one card, Done → Next, Skip, Back, and work
 * sessions (plan mode → Get started → work mode → summary). All rules live here so the app and the
 * MCP server (`complete_current`) behave the same. State is in `app_settings` (keys in now.ts):
 * - A session starts with start() and ends when the list runs out (reason "finished") or with
 *   stop() ("stopped"); either way a summary is kept until dismissSummary().
 * - While a session runs and isn't paused, the item that becomes Now gets the timer (if the
 *   auto-timer setting is on, the default, and the level can be timed). Done stops it. Pause stops
 *   the timer and keeps the place; resume starts it again.
 * - Without a session (plan mode) Done → Next / Skip / Back still work, but no timer starts.
 * - Back undoes the last Done (reopens the item, puts it back as Now) or Skip (moves it back to Now).
 *   A recurring item's logged occurrence stays logged; Back only puts it back as Now.
 */
export class NowRepository {
  private readonly db: DatabaseSync
  private readonly tasks: TaskRepository
  private readonly upNext: UpNextRepository
  private readonly time: TimeRepository

  constructor(db: DatabaseSync) {
    this.db = db
    this.tasks = new TaskRepository(db)
    this.upNext = new UpNextRepository(db)
    this.time = new TimeRepository(db)
  }

  /** Read-only view of the page's state. */
  state(now: Date = new Date()): NowState {
    const { items } = this.upNext.get()
    const s = this.session()
    return {
      current: items[0] ?? null,
      next: items[1] ?? null,
      remaining: items.length,
      session: s
        ? { startedAt: s.startedAt, paused: s.pausedAt !== null, activeSeconds: sessionActiveSeconds(s, now.toISOString()), done: s.done }
        : null,
      autoTimer: this.autoTimer(),
      undo: this.getJson<NowUndo>(NOW_UNDO_KEY),
      summary: this.getJson<NowSummary>(NOW_SUMMARY_KEY)
    }
  }

  /**
   * Catch up with changes made elsewhere (the tree's checkbox, MCP complete_task, reordering) while a
   * session runs: if Now changed, count the old one as done if it was completed, move the timer to the
   * new Now (only if the timer was on the old one or nothing runs), or end the session if the list
   * ran out. No-op without a session. Returns the state.
   */
  sync(now: Date = new Date()): NowState {
    this.tx(() => {
      const s = this.session()
      if (!s) return
      const head = this.upNext.get().items[0] ?? null
      if ((head?.id ?? null) === s.currentId) return
      const iso = now.toISOString()
      const running = this.time.getRunning(now)
      const runningOnOld = running?.entry.taskId != null && running.entry.taskId === s.currentId
      if (s.currentId != null && this.completedSince(s.currentId, s.startedAt) && !s.done.some((d) => d.id === s.currentId)) {
        const t = this.tasks.getTask(s.currentId)
        if (t) s.done.push({ id: t.id, title: t.title, at: iso })
        if (runningOnOld) this.time.stopTimer(now)
      }
      if (!head) {
        if (runningOnOld) this.time.stopTimer(now)
        this.endSession(s, 'finished', now)
        return
      }
      s.currentId = head.id
      if (!s.pausedAt && this.autoTimer() && (runningOnOld || !this.time.getRunning(now))) this.startTimerOn(head, now)
      this.saveSession(s)
    })
    return this.state(now)
  }

  /** Get started: begin a work session on the current list; Now gets the timer (auto-timer on). */
  start(now: Date = new Date()): NowState {
    this.tx(() => {
      const head = this.requireCurrent()
      if (this.session()) throw new TaskError('A session is already running')
      this.setJson(NOW_SUMMARY_KEY, null)
      this.saveSession({ startedAt: now.toISOString(), pausedAt: null, pausedSeconds: 0, currentId: head.id, done: [] })
      if (this.autoTimer()) this.startTimerOn(head, now)
    })
    return this.state(now)
  }

  /**
   * Done → Next: complete Now (cascade to its sub-items if asked), stop its timer, and show the next
   * one (its timer starts in a running session). Ends the session when the list runs out.
   */
  completeCurrent(opts: { cascade?: boolean } = {}, now: Date = new Date()): { completed: Task; state: NowState } {
    let completed!: Task
    this.tx(() => {
      const head = this.requireCurrent()
      const running = this.time.getRunning(now)
      if (running?.entry.taskId === head.id) this.time.stopTimer(now)
      completed = this.tasks.completeTask(head.id, { cascade: opts.cascade })
      // A recurring item stays open (it rolls forward) but leaves the list; make sure it is gone.
      if (this.upNext.has(head.id)) this.upNext.remove(head.id)
      this.setJson<NowUndo>(NOW_UNDO_KEY, { kind: 'done', id: head.id, title: head.title })
      const s = this.session()
      if (s) {
        s.done.push({ id: head.id, title: head.title, at: now.toISOString() })
        this.advance(s, now)
      }
    })
    return { completed, state: this.state(now) }
  }

  /** Skip for now: move Now to the end of the list; the next one becomes Now. */
  skip(now: Date = new Date()): NowState {
    this.tx(() => {
      const head = this.requireCurrent()
      const items = this.upNext.get().items
      if (items.length < 2) throw new TaskError('Nothing else is planned, so there is nothing to skip to')
      const s = this.session()
      // In a session the timer follows Now; without one, a timer Matt started himself is left alone.
      if (s && this.time.getRunning(now)?.entry.taskId === head.id) this.time.stopTimer(now)
      this.upNext.add(head.id) // to the end
      this.setJson<NowUndo>(NOW_UNDO_KEY, { kind: 'skip', id: head.id, title: head.title })
      if (s) this.advance(s, now)
    })
    return this.state(now)
  }

  /** Back: undo the last Done (reopen it) or Skip, making that item Now again. */
  back(now: Date = new Date()): NowState {
    this.tx(() => {
      const undo = this.getJson<NowUndo>(NOW_UNDO_KEY)
      if (!undo) throw new TaskError('Nothing to undo')
      const t = this.tasks.getTask(undo.id)
      if (!t) {
        this.setJson(NOW_UNDO_KEY, null)
        throw new TaskError(`“${undo.title}” no longer exists`)
      }
      if (undo.kind === 'done' && t.status === 'done') this.tasks.reopenTask(t.id)
      const running = this.time.getRunning(now)
      const s = this.session()
      if (s && running?.entry.taskId != null && running.entry.taskId === s.currentId) this.time.stopTimer(now)
      this.upNext.add(t.id, 0)
      this.setJson(NOW_UNDO_KEY, null)
      if (s) {
        if (undo.kind === 'done') {
          const i = s.done.map((d) => d.id).lastIndexOf(t.id)
          if (i >= 0) s.done.splice(i, 1)
        }
        this.advance(s, now)
      } else if (undo.kind === 'done') {
        // Back right after the last Done ended the session: reopen it where it was.
        const summary = this.getJson<NowSummary>(NOW_SUMMARY_KEY)
        if (summary && summary.reason === 'finished' && summary.done.at(-1)?.id === t.id) {
          this.setJson(NOW_SUMMARY_KEY, null)
          const resumed: NowSessionData = {
            startedAt: summary.startedAt,
            pausedAt: null,
            // keep the active time: the gap since it ended counts as a pause
            pausedSeconds: Math.max(0, Math.round((now.getTime() - Date.parse(summary.startedAt)) / 1000) - summary.seconds),
            currentId: null,
            done: summary.done.slice(0, -1)
          }
          this.advance(resumed, now)
        }
      }
    })
    return this.state(now)
  }

  /** Pause: stop the timer, keep the place. */
  pause(now: Date = new Date()): NowState {
    this.tx(() => {
      const s = this.requireSession()
      if (s.pausedAt) return
      const running = this.time.getRunning(now)
      // The day-job timer only stops by hand (Forge #198).
      if (running && !running.dayJob) this.time.stopTimer(now)
      s.pausedAt = now.toISOString()
      this.saveSession(s)
    })
    return this.state(now)
  }

  /** Resume a paused session; Now gets the timer again (auto-timer on). */
  resume(now: Date = new Date()): NowState {
    this.tx(() => {
      const s = this.requireSession()
      if (!s.pausedAt) return
      s.pausedSeconds += Math.max(0, Math.round((now.getTime() - Date.parse(s.pausedAt)) / 1000))
      s.pausedAt = null
      s.currentId = null // so advance() starts the timer on whatever is Now
      this.advance(s, now)
    })
    return this.state(now)
  }

  /** Stop session: end it now (unfinished items stay in Up Next) and keep the summary. */
  stop(now: Date = new Date()): NowState {
    this.tx(() => {
      const s = this.requireSession()
      const running = this.time.getRunning(now)
      if (running?.entry.taskId != null && running.entry.taskId === s.currentId) this.time.stopTimer(now)
      this.endSession(s, 'stopped', now)
    })
    return this.state(now)
  }

  dismissSummary(): NowState {
    this.setJson(NOW_SUMMARY_KEY, null)
    return this.state()
  }

  setAutoTimer(on: boolean): NowState {
    this.setSetting(NOW_AUTO_TIMER_KEY, on ? '1' : '0')
    return this.state()
  }

  autoTimer(): boolean {
    return this.getSetting(NOW_AUTO_TIMER_KEY) !== '0'
  }

  // ---------- helpers ----------

  /** After Now changed inside a session: start the new Now's timer, or end the session if empty. */
  private advance(s: NowSessionData, now: Date): void {
    const head = this.upNext.get().items[0] ?? null
    if (!head) {
      this.endSession(s, 'finished', now)
      return
    }
    if (!s.pausedAt && head.id !== s.currentId && this.autoTimer()) this.startTimerOn(head, now)
    s.currentId = head.id
    this.saveSession(s)
  }

  private endSession(s: NowSessionData, reason: NowSummary['reason'], now: Date): void {
    const iso = now.toISOString()
    this.setJson<NowSummary>(NOW_SUMMARY_KEY, {
      startedAt: s.startedAt,
      endedAt: iso,
      seconds: sessionActiveSeconds(s, iso),
      done: s.done,
      reason
    })
    this.setJson(NOW_SESSION_KEY, null)
  }

  private startTimerOn(item: UpNextItem, now: Date): void {
    if (!TIMER_LEVELS.includes(item.level)) return // visions can't be timed
    // A running day-job timer keeps running (Forge #198): it only stops by hand.
    if (this.time.getRunning(now)?.dayJob) return
    this.time.startTimer(item.id, { now })
  }

  /** Done now, or (recurring) an occurrence logged since `sinceIso`. */
  private completedSince(id: number, sinceIso: string): boolean {
    const t = this.tasks.getTask(id)
    if (!t) return false
    if (t.status === 'done') return true
    return this.db.prepare('SELECT 1 FROM task_completions WHERE task_id = ? AND completed_at >= ?').get(id, sinceIso) !== undefined
  }

  private requireCurrent(): UpNextItem {
    const head = this.upNext.get().items[0]
    if (!head) throw new TaskError('Nothing is planned: Up Next is empty')
    return head
  }

  private requireSession(): NowSessionData {
    const s = this.session()
    if (!s) throw new TaskError('No session is running')
    return s
  }

  private session(): NowSessionData | null {
    return this.getJson<NowSessionData>(NOW_SESSION_KEY)
  }

  private saveSession(s: NowSessionData): void {
    this.setJson(NOW_SESSION_KEY, s)
  }

  private getJson<T>(key: string): T | null {
    const v = this.getSetting(key)
    if (!v) return null
    try {
      return JSON.parse(v) as T
    } catch {
      return null
    }
  }

  private setJson<T>(key: string, value: T | null): void {
    this.setSetting(key, value === null ? null : JSON.stringify(value))
  }

  private getSetting(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
    return r?.value ?? null
  }

  private setSetting(key: string, value: string | null): void {
    if (value === null) {
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
    } else {
      this.db
        .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, value)
    }
  }

  private tx(fn: () => void): void {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
}
