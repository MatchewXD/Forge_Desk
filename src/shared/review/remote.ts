// The PC side of the phone's Review tab (Forge #358). Node-only.
//
// - publish(): the items in Review, with what git knows about their branches (files with +/- counts, a
//   capped diff per file, the reviewer verdict, the merge-queue state), go to Supabase as one snapshot
//   (review_publish). No repo paths: the phone gets the project's name.
// - tick(): heartbeat + claim the phone's new commands (review_poll hands each out once), run each
//   through ReviewActions (the very code behind the PC's Review buttons: no second merge
//   implementation), and report back (review_command_update): Queued → Merging on PC → Merged / Failed.
//   A command is run at most once here too: its id is recorded before it runs (app_settings
//   `reviewRemote.state`). A Merge for an item already in the merge queue follows that merge instead
//   of adding another.
import { createHash } from 'node:crypto'
import type { DbLike } from '../db/db-like.ts'
import type { TaskRepository } from '../db/repository.ts'
import type { RpcClient } from '../sync/engine.ts'
import type { ReviewActions } from './actions.ts'
import type { MergeQueue } from './merge-queue.ts'
import type { MergeQueueEntry, ReviewItem } from './model.ts'
import type { ReviewService } from './service.ts'
import { diffText } from './git.ts'
import {
  REMOTE_SNAPSHOT_MAX,
  commandFromMerge,
  latestReviewerVerdict,
  phoneDiffs,
  remoteMerge,
  type RemoteCommand,
  type RemoteCommandStatus,
  type RemoteReviewItem
} from './remote-model.ts'

export const REVIEW_REMOTE_STATE_KEY = 'reviewRemote.state'
/** Re-publish at least this often even when nothing changed locally (the base branch may have moved). */
export const REVIEW_REMOTE_REFRESH_MS = 10 * 60_000
/** Command ids remembered as handled */
const HANDLED_KEPT = 300

/** A signed-in connection to the sync project (SyncService.remote()), or null when sync is off. */
export type RemoteConnect = () => Promise<{ client: RpcClient; workspace: string } | null>

export interface ReviewRemoteOptions {
  db: DbLike
  tasks: TaskRepository
  review: ReviewService
  queue: MergeQueue
  actions: ReviewActions
  connect: RemoteConnect
  now?: () => Date
}

interface Tracked {
  commandId: string
  taskId: number
  entryId: number
  /** What was last reported (status + result), so only changes are sent */
  reported: string
}

interface RemoteState {
  handled: string[]
  tracked: Tracked[]
  /** Fingerprint + time of the last published snapshot */
  publishedHash: string | null
  publishedAt: string | null
}

export interface ReviewRemoteTick {
  connected: boolean
  claimed: number
  /** Results reported back this tick */
  reported: { commandId: string; status: RemoteCommandStatus; result: string }[]
  published: boolean
  error: string | null
}

export class ReviewRemote {
  private readonly o: Required<ReviewRemoteOptions>
  private running = false

  constructor(o: ReviewRemoteOptions) {
    this.o = { now: () => new Date(), ...o }
  }

  // ----- local state -----

  private state(): RemoteState {
    const row = this.o.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(REVIEW_REMOTE_STATE_KEY) as { value: string } | undefined
    const empty: RemoteState = { handled: [], tracked: [], publishedHash: null, publishedAt: null }
    if (!row) return empty
    try {
      return { ...empty, ...(JSON.parse(row.value) as Partial<RemoteState>) }
    } catch {
      return empty
    }
  }

  private save(s: RemoteState): void {
    s.handled = s.handled.slice(-HANDLED_KEPT)
    this.o.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(REVIEW_REMOTE_STATE_KEY, JSON.stringify(s))
  }

  private taskIdByUid(uid: string): number | null {
    const r = this.o.db.prepare('SELECT id FROM tasks WHERE uid = ?').get(uid) as { id: number } | undefined
    return r ? Number(r.id) : null
  }

  private uidOf(taskId: number): string | null {
    const r = this.o.db.prepare('SELECT uid FROM tasks WHERE id = ?').get(taskId) as { uid: string | null } | undefined
    return r?.uid ?? null
  }

  // ----- the snapshot -----

  /** One item for the phone (git work: status + diff). */
  private remoteItem(item: ReviewItem, entries: MergeQueueEntry[]): RemoteReviewItem | null {
    const uid = this.uidOf(item.task.id)
    if (!uid) return null
    const s = this.o.review.status(item.task.id)
    let diffs: RemoteReviewItem['diffs'] = []
    let trimmed = false
    let counts = new Map<string, { added: number | null; removed: number | null }>()
    if (!s.error && s.repoPath && s.baseBranch && s.branch && s.files.length) {
      try {
        const d = phoneDiffs(diffText(s.repoPath, s.baseBranch, s.branch))
        diffs = d.diffs
        trimmed = d.trimmed
        counts = d.counts
      } catch {
        trimmed = true
      }
    }
    const notes = this.o.tasks.listNotes(item.task.id)
    const last = [...entries].reverse().find((e) => e.taskId === item.task.id) ?? null
    return {
      taskUid: uid,
      number: item.task.id,
      title: item.task.title,
      project: item.project?.title ?? null,
      path: item.path,
      branch: item.branch,
      baseBranch: s.baseBranch,
      tip: s.tip,
      ahead: s.ahead,
      behind: s.behind,
      files: s.files.map((f) => {
        const path = f.path.includes(' → ') ? f.path.split(' → ').at(-1)! : f.path
        const c = counts.get(path)
        return { status: f.status, path: f.path, added: c ? c.added : null, removed: c ? c.removed : null }
      }),
      diffs,
      diffTrimmed: trimmed,
      verdict: latestReviewerVerdict(notes),
      mergeState: s.mergeState ? { kind: s.mergeState.kind, text: s.mergeState.text } : null,
      merge: remoteMerge(last, entries),
      attention: item.report?.attention ?? [],
      // Repo paths stay on the PC (Forge #358): never in the error text either.
      error: s.error ? scrubPaths(s.error, s.repoPath) : null,
      sortAt: item.sortAt
    }
  }

  /** Every item in Review, as the phone sees it (newest first). Kept under REMOTE_SNAPSHOT_MAX. */
  snapshot(): RemoteReviewItem[] {
    const entries = this.o.queue.view().entries
    const items: RemoteReviewItem[] = []
    let size = 2
    for (const it of this.o.review.listItems()) {
      let r = this.remoteItem(it, entries)
      if (!r) continue
      let n = JSON.stringify(r).length
      if (size + n > REMOTE_SNAPSHOT_MAX) {
        r = { ...r, diffs: [], diffTrimmed: true }
        n = JSON.stringify(r).length
      }
      size += n + 1
      items.push(r)
    }
    return items
  }

  /**
   * What the snapshot depends on, from the DB only (cheap, no git): items in Review, their last
   * update and newest note, and their merge-queue entries. Publish when it changes.
   */
  fingerprint(): string {
    const entries = this.o.queue.view().entries
    const parts = this.o.tasks.listTasks({ status: 'review' }).map((t) => {
      const note = this.o.db.prepare('SELECT max(id) AS n FROM task_notes WHERE task_id = ?').get(t.id) as { n: number | null }
      const e = [...entries].reverse().find((x) => x.taskId === t.id)
      return [t.id, t.updatedAt, note.n ?? 0, e ? `${e.id}:${e.status}:${e.step ?? ''}:${e.dismissedAt ?? ''}` : ''].join('|')
    })
    return createHash('sha256').update(parts.sort().join('\n')).digest('hex').slice(0, 32)
  }

  // ----- commands -----

  private async rpc<T>(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await client.rpc(fn, args)
    if (error) throw new Error(`${fn}: ${error.message}`)
    return data as T
  }

  /** Run one command through the Review page's code. Returns what to report, and the merge to follow. */
  async execute(cmd: RemoteCommand): Promise<{ status: RemoteCommandStatus; result: string; entry: MergeQueueEntry | null }> {
    const fail = (result: string) => ({ status: 'failed' as const, result, entry: null })
    const taskId = this.taskIdByUid(cmd.task_uid)
    if (taskId == null) return fail('That item isn’t on the PC yet: wait for the next sync and try again.')
    const task = this.o.tasks.getTask(taskId)
    if (!task) return fail('That item isn’t on the PC any more.')
    try {
      if (cmd.kind === 'send_back') {
        if (task.status !== 'review') return fail(`#${taskId} isn’t in Review any more (it’s ${task.status}).`)
        this.o.actions.sendBack(taskId, cmd.note ?? '')
        return { status: 'done', result: 'Sent back: the note was added and the task is back in the queue.', entry: null }
      }
      // Merge / Retry merge. Already in the merge queue (a second tap, or clicked on the PC): follow it.
      const all = this.o.queue.view().entries
      const open = [...all].reverse().find((e) => e.taskId === taskId && (e.status === 'queued' || e.status === 'running'))
      if (open) return { ...commandFromMerge(open, all), entry: open }
      if (task.status !== 'review') return fail(`#${taskId} isn’t in Review any more (it’s ${task.status}).`)
      const plan = this.o.review.planMerge(taskId)
      if (plan.blockers.length) return fail(`Not merged: ${plan.blockers.map((b) => scrubPaths(b, plan.repoPath)).join('; ')}`)
      const entry = await this.o.actions.merge(taskId, plan.tip)
      return { ...commandFromMerge(entry, this.o.queue.view().entries), entry }
    } catch (err) {
      return fail(scrubPaths((err as Error).message, null))
    }
  }

  /**
   * One round: heartbeat, claim + run new commands, report merges that moved on, publish the snapshot
   * when it changed (or `forcePublish`). Never throws; one round at a time.
   */
  async tick(opts: { forcePublish?: boolean } = {}): Promise<ReviewRemoteTick> {
    const out: ReviewRemoteTick = { connected: false, claimed: 0, reported: [], published: false, error: null }
    if (this.running) return out
    this.running = true
    try {
      const conn = await this.o.connect()
      if (!conn) return out
      out.connected = true
      const { client, workspace: ws } = conn
      const report = async (commandId: string, status: RemoteCommandStatus, result: string) => {
        await this.rpc(client, 'review_command_update', { ws, cmd_id: commandId, cmd_status: status, cmd_result: result })
        out.reported.push({ commandId, status, result })
      }

      // 1. New commands (each handed out once by the server; and run at most once here).
      const claimed = await this.rpc<RemoteCommand[]>(client, 'review_poll', { ws, lim: 10 })
      out.claimed = claimed.length
      for (const cmd of claimed) {
        const s = this.state()
        if (s.handled.includes(cmd.id)) continue
        s.handled.push(cmd.id)
        this.save(s)
        const r = await this.execute(cmd)
        if (r.entry && (r.status === 'accepted' || r.status === 'running')) {
          const s2 = this.state()
          s2.tracked.push({ commandId: cmd.id, taskId: r.entry.taskId, entryId: r.entry.id, reported: `${r.status}|${r.result}` })
          this.save(s2)
        }
        await report(cmd.id, r.status, r.result)
        opts = { ...opts, forcePublish: true }
      }

      // 2. Merges the phone asked for: report every step until they finish.
      const s = this.state()
      if (s.tracked.length) {
        const all = this.o.queue.view().entries
        const keep: Tracked[] = []
        for (const t of s.tracked) {
          const e = all.find((x) => x.id === t.entryId)
          const now = e ? commandFromMerge(e, all) : { status: 'failed' as const, result: 'The merge left the PC’s merge queue' }
          const key = `${now.status}|${now.result}`
          if (key !== t.reported) {
            await report(t.commandId, now.status, now.result)
            t.reported = key
            opts = { ...opts, forcePublish: true }
          }
          if (now.status === 'accepted' || now.status === 'running') keep.push(t)
        }
        const latest = this.state()
        this.save({ ...latest, tracked: keep })
      }

      // 3. The snapshot, when it changed (or every REVIEW_REMOTE_REFRESH_MS).
      const fp = this.fingerprint()
      const st = this.state()
      const age = st.publishedAt ? this.o.now().getTime() - Date.parse(st.publishedAt) : Infinity
      if (opts.forcePublish || fp !== st.publishedHash || age >= REVIEW_REMOTE_REFRESH_MS) {
        await this.rpc(client, 'review_publish', { ws, items: this.snapshot() })
        this.save({ ...this.state(), publishedHash: fp, publishedAt: this.o.now().toISOString() })
        out.published = true
      }
      return out
    } catch (err) {
      out.error = (err as Error).message
      return out
    } finally {
      this.running = false
    }
  }
}

/** Never send a repo path to the phone: replace it (and any drive path) with "the repo". */
export function scrubPaths(text: string, repoPath: string | null): string {
  let t = text
  if (repoPath) t = t.split(repoPath).join('the repo')
  return t.replace(/\b[A-Za-z]:[\\/][^\s'"`,;)]*/g, '<path>').replace(/(?<![\w.])\/(?:home|Users|mnt|e|c|d)\/[^\s'"`,;)]*/g, '<path>')
}

