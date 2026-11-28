// The merge queue (Forge #325): clicking Merge on the Review page adds the task here and returns at
// once; merges run in the background, one at a time per repo in click order (different repos in
// parallel), and auto-merges from the work queue take their turn in the same queue.
//
// Stored in app_settings `mergeQueue` (JSON), changed only inside BEGIN IMMEDIATE, so the app and
// `queue.ts automerge` processes share it safely. The head of a repo's line (its oldest queued /
// running entry) is the only one that may run there:
// - a manual entry is run by whoever gets to it first: the app's background loop (pump()), or an
//   auto-merge pipeline waiting behind it (acquire()), so nothing waits on a closed app;
// - an auto entry is run by its own pipeline process (ownerPid); if that process is gone, the entry
//   is stopped and the line moves on.
// A running entry whose process died (app closed mid-merge) is checked on the next look: merged
// (the branch is in the base) or stopped "interrupted"; the rest of the queue then resumes.
// A stopped merge (conflict, failing check, refusal) never stops the queue: the next one runs.
import type { DbLike } from '../db/db-like.ts'
import { TaskError, normalizeRepoPath, type TaskRepository } from '../db/repository.ts'
import { baseBranch, isAncestor, gitOut } from './git.ts'
import type { MergeQueueEntry, MergeQueueSource, MergeQueueView, MergeResult } from './model.ts'
import type { ReviewService } from './service.ts'
import { AUTO_MERGE_STALE_SECONDS } from './policy.ts'
import { processAlive } from './automerge.ts'

export const MERGE_QUEUE_KEY = 'mergeQueue'
/** Finished entries kept for the list (newest). */
export const MERGE_QUEUE_KEEP_FINISHED = 30

interface Stored {
  nextId: number
  entries: MergeQueueEntry[]
}

export interface MergeQueueOptions {
  db: DbLike
  tasks: TaskRepository
  review: ReviewService
  pid?: number
  now?: () => Date
  /** Process liveness (tests replace it) */
  alive?: (pid: number) => boolean
  /** Called after every change (the app tells the renderer) */
  onChange?: () => void
  /** Called when a manual entry stops (alerts) or finishes */
  onFinished?: (e: MergeQueueEntry) => void
  sleep?: (ms: number) => Promise<void>
}

const isActive = (e: MergeQueueEntry): boolean => e.status === 'queued' || e.status === 'running'

/** Keep stored results small: each run's output cut to its last 4,000 characters. */
function trimResult(r: MergeResult): MergeResult {
  return { ...r, runs: r.runs.map((x) => ({ ...x, output: x.output.length > 4000 ? `…${x.output.slice(-4000)}` : x.output })) }
}

export class MergeQueue {
  private readonly o: Required<Omit<MergeQueueOptions, 'onChange' | 'onFinished'>> & Pick<MergeQueueOptions, 'onChange' | 'onFinished'>
  /** Repos this process is running a merge in right now */
  private readonly runningHere = new Set<string>()

  constructor(opts: MergeQueueOptions) {
    this.o = {
      pid: process.pid,
      now: () => new Date(),
      alive: processAlive,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ...opts
    }
  }

  // ----- storage -----

  private read(): Stored {
    const row = this.o.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(MERGE_QUEUE_KEY) as { value: string } | undefined
    if (!row) return { nextId: 1, entries: [] }
    try {
      const v = JSON.parse(row.value) as Stored
      return { nextId: v.nextId ?? 1, entries: Array.isArray(v.entries) ? v.entries : [] }
    } catch {
      return { nextId: 1, entries: [] }
    }
  }

  private write(s: Stored): void {
    const finished = s.entries.filter((e) => !isActive(e))
    const drop = new Set(finished.slice(0, Math.max(0, finished.length - MERGE_QUEUE_KEEP_FINISHED)).map((e) => e.id))
    const kept = { nextId: s.nextId, entries: s.entries.filter((e) => !drop.has(e.id)) }
    this.o.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(MERGE_QUEUE_KEY, JSON.stringify(kept))
  }

  /** Read-modify-write in one write transaction (other processes share the queue). */
  private change<T>(fn: (s: Stored) => T): T {
    const db = this.o.db
    const own = !db.isTransaction
    if (own) db.exec('BEGIN IMMEDIATE')
    try {
      const s = this.read()
      const out = fn(s)
      this.write(s)
      if (own) db.exec('COMMIT')
      this.o.onChange?.()
      return out
    } catch (err) {
      if (own) db.exec('ROLLBACK')
      throw err
    }
  }

  // ----- reading -----

  /** Every entry (oldest first) plus the active count. */
  view(): MergeQueueView {
    const entries = this.read().entries
    return { entries, active: entries.filter(isActive).length }
  }

  /** The newest entry for a task (for its Review card), or null. */
  forTask(taskId: number): MergeQueueEntry | null {
    return [...this.read().entries].reverse().find((e) => e.taskId === taskId) ?? null
  }

  /** One entry by id (its current state), or null. */
  get(id: number): MergeQueueEntry | null {
    return this.read().entries.find((e) => e.id === id) ?? null
  }

  active(repoPath?: string): MergeQueueEntry[] {
    return this.read().entries.filter((e) => isActive(e) && (!repoPath || normalizeRepoPath(e.repoPath) === normalizeRepoPath(repoPath)))
  }

  // ----- changing -----

  /**
   * Add a merge (returns at once; it runs in the background). Refused when the task already has one
   * queued or running, or has no repo / branch.
   */
  enqueue(taskId: number, tip: string, source: MergeQueueSource = 'manual', ownerPid: number | null = null): MergeQueueEntry {
    const item = this.o.review.item(taskId)
    if (!item.repoPath) throw new TaskError(`#${taskId} has no repo to merge in`)
    if (!item.branch) throw new TaskError(`#${taskId} has no branch to merge`)
    return this.change((s) => {
      const dup = s.entries.find((e) => e.taskId === taskId && isActive(e))
      if (dup) throw new TaskError(`#${taskId} is already in the merge queue`)
      const e: MergeQueueEntry = {
        id: s.nextId++,
        taskId,
        taskTitle: item.task.title,
        repoPath: item.repoPath!,
        tip,
        source,
        status: 'queued',
        addedAt: this.o.now().toISOString(),
        startedAt: null,
        finishedAt: null,
        ownerPid,
        step: null,
        message: null,
        result: null
      }
      s.entries.push(e)
      return e
    })
  }

  /** Cancel a merge that hasn't started yet. */
  cancel(id: number): MergeQueueEntry {
    return this.change((s) => {
      const e = s.entries.find((x) => x.id === id)
      if (!e) throw new TaskError(`Merge ${id} not found`)
      if (e.status !== 'queued') throw new TaskError(e.status === 'running' ? 'That merge has already started' : 'That merge is already finished')
      Object.assign(e, { status: 'cancelled', finishedAt: this.o.now().toISOString(), message: 'Cancelled before it started' })
      return e
    })
  }

  /**
   * Hide a finished entry's result on its card (Forge #339: a stopped merge stays on the card until
   * Matt dismisses it or merges again). The Merge queue panel still lists it.
   */
  dismiss(id: number): MergeQueueEntry {
    return this.change((s) => {
      const e = s.entries.find((x) => x.id === id)
      if (!e) throw new TaskError(`Merge ${id} not found`)
      if (isActive(e)) throw new TaskError('That merge hasn’t finished yet')
      e.dismissedAt = this.o.now().toISOString()
      return { ...e }
    })
  }

  private finish(id: number, fields: Partial<MergeQueueEntry>): MergeQueueEntry | null {
    const e = this.change((s) => {
      const x = s.entries.find((y) => y.id === id)
      if (!x) return null
      Object.assign(x, { finishedAt: this.o.now().toISOString(), ownerPid: null, step: null }, fields)
      return { ...x }
    })
    if (e) this.o.onFinished?.(e)
    return e
  }

  private setStep(id: number, step: string): void {
    // Only write (and announce) a real change (Forge #330).
    const cur = this.read().entries.find((y) => y.id === id)
    if (!cur || cur.status !== 'running' || cur.step === step) return
    this.change((s) => {
      const x = s.entries.find((y) => y.id === id)
      if (x && x.status === 'running') x.step = step
    })
  }

  /**
   * Look at every repo's line and settle what is stuck: a running entry whose process is gone is
   * checked (merged or interrupted); a queued auto entry whose pipeline is gone is stopped. Returns
   * how many it settled. Called on start and before every pick.
   */
  recover(): number {
    // Nothing to settle (the usual case, every 5 s): no write, no change event (Forge #330).
    if (!this.read().entries.some((e) => this.gone(e))) return 0
    let n = 0
    const settled: MergeQueueEntry[] = []
    this.change((s) => {
      for (const e of s.entries) {
        if (!this.gone(e)) continue
        if (e.status === 'running') {
          const merged = this.branchMerged(e)
          Object.assign(e, {
            status: merged ? 'merged' : 'stopped',
            finishedAt: this.o.now().toISOString(),
            ownerPid: null,
            step: null,
            message: merged
              ? 'Merged (finished before the app closed)'
              : 'Interrupted (the app or the merge process closed mid-merge); nothing was changed on the base branch. Merge it again.'
          })
        } else {
          Object.assign(e, { status: 'stopped', finishedAt: this.o.now().toISOString(), ownerPid: null, message: 'The auto-merge process ended before its turn' })
        }
        settled.push({ ...e })
        n++
      }
    })
    for (const e of settled) this.o.onFinished?.(e)
    return n
  }

  /**
   * Another process's entry that can't finish any more: running (or a queued auto entry) whose process
   * is gone, or that has been at it longer than AUTO_MERGE_STALE_SECONDS (a reused pid must not block
   * a repo forever; Forge #330).
   */
  private gone(e: MergeQueueEntry): boolean {
    if (e.ownerPid === this.o.pid) return false
    const since = Date.parse((e.status === 'running' ? e.startedAt : e.addedAt) ?? '')
    const stale = Number.isFinite(since) && (this.o.now().getTime() - since) / 1000 > AUTO_MERGE_STALE_SECONDS
    if (e.status === 'running') return !(e.ownerPid && this.o.alive(e.ownerPid)) || stale
    if (e.status === 'queued' && e.source === 'auto' && e.ownerPid) return !this.o.alive(e.ownerPid) || stale
    return false
  }

  private branchMerged(e: MergeQueueEntry): boolean {
    try {
      const base = baseBranch(e.repoPath)
      const branch = this.o.review.item(e.taskId).branch
      if (!base || !branch) return false
      const tip = gitOut(e.repoPath, ['rev-parse', `refs/heads/${branch}`])
      return isAncestor(e.repoPath, tip, base)
    } catch {
      return false
    }
  }

  /** The head of each repo's line (its oldest active entry). */
  private heads(entries: MergeQueueEntry[]): Map<string, MergeQueueEntry> {
    const heads = new Map<string, MergeQueueEntry>()
    for (const e of entries) {
      if (!isActive(e)) continue
      const k = normalizeRepoPath(e.repoPath)
      if (!heads.has(k)) heads.set(k, e)
    }
    return heads
  }

  /** Claim the head entry `id` for this process (queued → running). False if it isn't the head any more. */
  private claim(id: number): boolean {
    return this.change((s) => {
      const e = s.entries.find((x) => x.id === id)
      if (!e || e.status !== 'queued') return false
      if (this.heads(s.entries).get(normalizeRepoPath(e.repoPath))?.id !== id) return false
      Object.assign(e, { status: 'running', startedAt: this.o.now().toISOString(), ownerPid: this.o.pid, step: 'starting' })
      return true
    })
  }

  /** Run one claimed manual entry to its end (never throws). */
  private async runManual(e: MergeQueueEntry): Promise<MergeQueueEntry | null> {
    const key = normalizeRepoPath(e.repoPath)
    this.runningHere.add(key)
    try {
      const r = await this.o.review.merge(e.taskId, e.tip, { queued: true, onProgress: (step) => this.setStep(e.id, step) })
      return this.finish(e.id, {
        status: r.outcome === 'merged' ? 'merged' : 'stopped',
        message: r.message,
        result: trimResult(r)
      })
    } catch (err) {
      return this.finish(e.id, { status: 'stopped', message: (err as Error).message })
    } finally {
      this.runningHere.delete(key)
    }
  }

  /**
   * Start every manual entry that is at the head of its repo's line and not already running here
   * (the app calls this after every enqueue and every few seconds). Repos run in parallel; returns
   * the runs it started (await them in tests).
   */
  pump(): Promise<MergeQueueEntry | null>[] {
    this.recover()
    const started: Promise<MergeQueueEntry | null>[] = []
    for (const [key, head] of this.heads(this.read().entries)) {
      if (head.status !== 'queued' || head.source !== 'manual' || this.runningHere.has(key)) continue
      if (!this.claim(head.id)) continue
      started.push(this.runManual({ ...head }))
    }
    return started
  }

  /**
   * For the auto-merge pipeline: add its merge to the queue and wait for its turn. Manual merges
   * ahead of it in the same repo are run right here (so it never waits on a closed app); a merge
   * running in another process is waited for. Returns the entry, now `running` for this process;
   * call `done()` with the result.
   */
  async acquire(taskId: number, tip: string, opts: { pollMs?: number; timeoutMs?: number } = {}): Promise<MergeQueueEntry> {
    const mine = this.enqueue(taskId, tip, 'auto', this.o.pid)
    const key = normalizeRepoPath(mine.repoPath)
    const started = Date.now()
    for (;;) {
      this.recover()
      const entries = this.read().entries
      const self = entries.find((e) => e.id === mine.id)
      if (!self || self.status === 'cancelled' || self.status === 'stopped') {
        throw new TaskError(`The merge of #${taskId} left the queue (${self?.status ?? 'removed'})`)
      }
      const head = this.heads(entries).get(key)
      if (head?.id === mine.id) {
        if (this.claim(mine.id)) return { ...mine, status: 'running' }
      } else if (head && head.status === 'queued' && head.source === 'manual') {
        if (this.claim(head.id)) await this.runManual({ ...head })
        continue
      }
      if (opts.timeoutMs && Date.now() - started > opts.timeoutMs) {
        this.finish(mine.id, { status: 'stopped', message: 'Waited too long for its turn in the merge queue' })
        throw new TaskError('Waited too long for a turn in the merge queue')
      }
      await this.o.sleep(opts.pollMs ?? 2000)
    }
  }

  /** The pipeline's merge finished (or didn't run): record it. */
  done(id: number, r: MergeResult | null, message?: string): MergeQueueEntry | null {
    if (!r) return this.finish(id, { status: 'stopped', message: message ?? 'Didn’t run' })
    return this.finish(id, { status: r.outcome === 'merged' ? 'merged' : 'stopped', message: r.message, result: trimResult(r) })
  }

  /** Update what a running entry of this process is doing (the pipeline's progress). */
  progress(id: number, step: string): void {
    this.setStep(id, step)
  }
}
