// /work-queue runner helper: the cheap, deterministic half of the work queue.
// The Claude Code session (see tools/claude-code/work-queue.md) calls it between tasks; every
// command prints ONE line of JSON on stdout and exits 0 (1 + {"error"} on a bad call).
//
//   node scripts/queue.ts start --hours 4 [--shutdown] [--force] [--lane <project or repo>]
//                                                      begin a session (default 4h, max 16);
//                                                      --shutdown = shut the PC down when it's done
//   node scripts/queue.ts wait  [--max-seconds 540]    block until a task is ready, time is up, or
//                                                      max-seconds passes (fits Claude Code's 10-min
//                                                      Bash limit); polls + heartbeats every 30s
//   node scripts/queue.ts done <taskId>                after a task: update streak, say what's next
//   node scripts/queue.ts stop [reason]                end the session
//   node scripts/queue.ts status                       print the queue status
//   node scripts/queue.ts brief                        print the /next-task procedure (for task subagents)
//   node scripts/queue.ts automerge <taskId>           run the auto-merge pipeline on a task in Review
//                                                      (normally started by `done` in the background)
//   node scripts/queue.ts worktree add <branch> --repo <repo> [--base <branch>]
//                                                      make a task worktree INSIDE the repo, at
//                                                      <repo>/.worktrees/<branch slug> (Forge #350)
//   node scripts/queue.ts worktree clean [--repo <repo>]
//                                                      remove worktrees whose branch is merged and
//                                                      that are clean, delete those branches
//
// Worktrees (Forge #350): a task worktree lives inside its own repo (`<repo>/.worktrees/…`, ignored
// via .gitignore or .git/info/exclude), never next to it. When a session stops (`stop`, or `wait` /
// `done` reaching the end), the worktrees of merged branches in the repos it works on are removed and
// those branches deleted; one with uncommitted work is kept and noted on its task. The JSON gets
// `worktrees` when something was removed or kept.
//
// Auto-merge (Forge #207): when `done` sees the task in Review and auto-merge is on, it starts
// `automerge <id>` as a hidden background process (its output goes to auto-merge-logs/ next to the
// DB) and records it in app_settings; `wait` hands out no task while it runs, so the next task is
// built on the freshly merged main. FORGE_DESK_AUTOMERGE_INLINE=1 runs it inside `done` instead
// (tests). FORGE_DESK_REVIEWER_CMD replaces the reviewer command (see review/automerge.ts).
//
// Lanes (Forge #310): `--lane <project title, repo folder or repo path>` on every command runs a lane
// that only takes that project's tasks (one runner per repo; a second start for the same project
// refuses). Without --lane it is the main lane: every project no running lane owns. `wait` claims
// its task atomically (todo -> in_progress in one write transaction), never hands out a task in a repo
// another lane is working in, and skips repos with a running auto-merge (merges in different repos
// run in parallel, one at a time per repo). `status` lists every lane under `lanes`.
//
// Phone sync (Forge #304, docs/SYNC_PLAN.md section 9): when Settings › Sync is set up, `wait` pulls
// about every 5 minutes (same lease as the app, at most 60 s per try), so an item queued from the phone
// is picked up even with the Forge Desk window closed. Not set up = one file check, nothing else.
//
// `npm run queue:wait` = `node scripts/queue.ts wait`. Uses the same DB as the app
// (FORGE_DESK_DB to override). FORGE_DESK_QUEUE_POLL_SECONDS overrides the poll interval (tests).
//
// "Shut down when done": when a session with the switch on stops at its time limit (never mid-task),
// `wait`/`done` run `shutdown /s /t 300 /c "Forge Desk work queue finished"` (cancel: `shutdown /a`)
// and print `shutdownAt`. FORGE_DESK_SHUTDOWN_CMD (a JSON array, e.g. ["node","stub.js"]) replaces
// the `shutdown` program, with the same arguments appended; the tests use it so nothing shuts down.
//
// "Out of work" notices (Forge #219): `wait` shows one desktop notification ("Queue empty - Claude Code
// needs more work") when the queue goes idle with nothing to hand out, and `wait`/`done`/`stop` show
// one ("Queue stopped: <reason>") when the session stops. Once per transition (queueNoticeDue), not on
// every poll; a paused queue or a running auto-merge is not "out of work". Shown through
// ~/.claude/notify.ps1; FORGE_DESK_NOTIFY_CMD (JSON array, message appended; "off" = none) replaces it
// (see scripts/notify.ts). The JSON gets `notified: <message>` when one was shown.
//
// Phone alerts (Forge #315): `wait` (every poll), `done`, `stop` and `automerge` also run the phone
// alerts' scan + flush (src/shared/alerts): an auto-merge that waits for Matt, a task set to blocked,
// the queue stopping or going quiet. Nothing is sent unless an ntfy topic is saved in Settings ›
// Notifications. FORGE_DESK_ALERTS=off skips it; FORGE_DESK_ALERTS_CRED_TARGET replaces the
// Credential Manager name (tests).
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  QUEUE_SHUTDOWN_DELAY_SECONDS,
  QUEUE_TIME_LIMIT_REASON,
  TaskRepository,
  TaskError,
  formatQueueTime,
  normalizeRepoPath,
  openDatabase,
  defaultDbPath,
  type QueuePick
} from '../src/shared/db/index.ts'
import {
  AutoMergePipeline,
  AutoMergeStore,
  MergeQueue,
  ReviewService,
  addTaskWorktree,
  cleanupMergedWorktrees,
  describeCleanup
} from '../src/shared/review/index.ts'
import { WindowsCredentialStore } from '../src/shared/db/watch-keystore.ts'
import { ALERTS_CREDENTIAL_TARGET, AlertService } from '../src/shared/alerts/index.ts'
import { QUEUE_EMPTY_MESSAGE, notify, queueStoppedMessage } from './notify.ts'
import { SYNC_REFRESH_TOKEN_TARGET, SyncService } from '../src/shared/sync/index.ts'

const MAX_BLOCKED_IN_A_ROW = 3
const args = process.argv.slice(2)
const cmd = args[0]
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const print = (o: unknown): void => console.log(JSON.stringify(o))
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const dbPath = defaultDbPath()
const db = openDatabase(dbPath)
const repo = new TaskRepository(db)
const autoMerge = new AutoMergeStore(db, repo)
const credPrefix = process.env.FORGE_DESK_CRED_PREFIX
const sync = new SyncService({
  db,
  dir: dbPath === ':memory:' ? tmpdir() : dirname(dbPath),
  store: new WindowsCredentialStore(credPrefix ? `${credPrefix}/Sync refresh token` : SYNC_REFRESH_TOKEN_TARGET, 'Forge Desk sync sign-in (Supabase refresh token)'),
  holder: `queue:${process.pid}`
})
/** Pull from the phone sync about every 5 minutes (Forge #304). Never throws; prints nothing. */
async function syncTick(): Promise<void> {
  if (dbPath === ':memory:') return
  try {
    await sync.syncIfStale({ maxAgeMs: QUEUE_SYNC_MINUTES * 60_000, timeoutMs: 60_000 })
  } catch {
    // offline / not signed in: the queue just works from local data
  }
}
const QUEUE_SYNC_MINUTES = Number(process.env.FORGE_DESK_QUEUE_SYNC_MINUTES ?? 5)
const alerts =
  process.env.FORGE_DESK_ALERTS === 'off'
    ? null
    : new AlertService({
        db,
        tasks: repo,
        autoMergeLog: () => autoMerge.log(),
        store: new WindowsCredentialStore(process.env.FORGE_DESK_ALERTS_CRED_TARGET || ALERTS_CREDENTIAL_TARGET, 'ntfy server and topic for Forge Desk phone alerts')
      })

/** Phone alerts: queue what's new and send it (grouped, quiet hours respected). Never throws. */
async function alertTick(): Promise<void> {
  try {
    await alerts?.tick()
  } catch {
    // an alert is never worth failing the runner for
  }
}

/** The lane this call is for (Forge #310): the project named by --lane, else null = the main lane. */
const laneArg = flag('lane')
const laneProject = ((): ReturnType<TaskRepository['resolveQueueLane']> | null => {
  if (laneArg === undefined) return null
  try {
    return repo.resolveQueueLane(laneArg)
  } catch (err) {
    print({ error: err instanceof Error ? err.message : String(err) })
    db.close()
    process.exit(1)
  }
})()
const lane = laneProject?.id ?? null
/** Fields that say which lane a printed event belongs to (none for the main lane, as before). */
const laneFields = laneProject ? { lane: laneProject.id, laneProject: laneProject.title, laneRepo: laneProject.repoPath } : {}

function pipeline(log?: (line: string) => void): AutoMergePipeline {
  const review = new ReviewService(repo)
  // Forge #325: the merge step takes its turn in the merge queue the Review page uses.
  const mergeQueue = new MergeQueue({ db, tasks: repo, review })
  return new AutoMergePipeline({ store: autoMerge, review, tasks: repo, dbPath, log, mergeQueue })
}

function autoMergeLogPath(taskId: number): string {
  const dir = join(dbPath === ':memory:' ? tmpdir() : dirname(dbPath), 'auto-merge-logs')
  mkdirSync(dir, { recursive: true })
  return join(dir, `task-${taskId}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
}

/**
 * After a task: start the auto-merge pipeline if it applies. Returns what to print, and whether a
 * background run was started (then that run, not `done`, may shut the PC down when it finishes).
 */
async function startAutoMerge(taskId: number): Promise<{ autoMerge: unknown; background: boolean }> {
  const p = pipeline()
  const why = p.wants(taskId)
  if (why) return { autoMerge: { started: false, reason: why }, background: false }
  if (process.env.FORGE_DESK_AUTOMERGE_INLINE === '1') {
    const r = await p.run(taskId)
    return { autoMerge: summarize(r), background: false }
  }
  const logPath = autoMergeLogPath(taskId)
  const fd = openSync(logPath, 'a')
  const child = spawn(process.execPath, [import.meta.filename, 'automerge', String(taskId)], {
    cwd: process.cwd(),
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
    env: process.env
  })
  child.unref()
  const repoPath = new ReviewService(repo).item(taskId).repoPath ?? ''
  autoMerge.setRunning({ taskId, repoPath, pid: child.pid ?? 0, startedAt: new Date().toISOString(), logPath })
  return { autoMerge: { started: true, background: true, logPath }, background: true }
}

function summarize(r: Awaited<ReturnType<AutoMergePipeline['run']>>): unknown {
  if (r.outcome === 'skipped') return { started: false, reason: r.reason }
  const e = r.entry
  return { outcome: r.outcome, entryId: e.id, reasons: e.reasons, mergeCommit: e.mergeCommit, version: e.version, reviewer: e.reviewerVerdict }
}

/** Check the pick's repo before any work starts. Returns null if it's fine, else why not. */
function repoProblem(pick: QueuePick, sessionDir: string): { reason: string; root?: string } | null {
  const path = pick.repoPath
  if (!existsSync(path)) return { reason: `the repo path \`${path}\` doesn't exist on this PC` }
  let root: string
  try {
    root = execFileSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  } catch {
    return { reason: `\`${path}\` is not a git repo` }
  }
  if (normalizeRepoPath(root) !== normalizeRepoPath(path)) {
    return { reason: `\`${path}\` is inside the git repo \`${root}\`, not the root of one; set the project's Repo path to the repo root` }
  }
  const session = normalizeRepoPath(sessionDir)
  const inside = normalizeRepoPath(root) === session || normalizeRepoPath(root).startsWith(session.endsWith('/') ? session : `${session}/`)
  if (!inside) {
    return { reason: `the repo \`${root}\` is outside the work-queue session's folder (\`${sessionDir}\`), where Claude Code can't edit files without asking; start /work-queue from a folder that contains it (e.g. E:\\Coding)` }
  }
  const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
  if (dirty) {
    const files = dirty.split('\n').map((l) => l.slice(3)).slice(0, 10)
    return { reason: `the repo \`${root}\` has uncommitted changes (${files.join(', ')}${dirty.split('\n').length > 10 ? ', …' : ''}); commit or stash them` }
  }
  return null
}

/**
 * If the session just ended at its time limit with "shut down when done" on (and no task running),
 * schedule the Windows shutdown and record it. Returns the fields to add to the printed JSON.
 */
function shutdownIfDue(forLane: number | null = lane): { shutdownAt?: string; shutdownError?: string } {
  if (!repo.queueShutdownDue(forLane)) return {}
  const override = process.env.FORGE_DESK_SHUTDOWN_CMD
  const [program, ...pre] = override ? (JSON.parse(override) as string[]) : ['shutdown']
  const args = [...pre, '/s', '/t', String(QUEUE_SHUTDOWN_DELAY_SECONDS), '/c', 'Forge Desk work queue finished']
  const at = new Date(Date.now() + QUEUE_SHUTDOWN_DELAY_SECONDS * 1000)
  try {
    execFileSync(program, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    const e = err as { stderr?: Buffer; message?: string }
    return { shutdownError: `couldn't schedule the shutdown: ${(e.stderr?.toString().trim() || e.message) ?? 'unknown error'}` }
  }
  const time = formatQueueTime(at.toISOString(), 'en-US')
  repo.queueShutdownScheduled(
    at,
    `Work queue finished (time limit reached). Shutting down this PC at ${time}, as asked ("shut down when done"). ` +
      'To cancel, run `shutdown /a` within 5 minutes.',
    new Date(),
    forLane
  )
  return { shutdownAt: at.toISOString() }
}

/**
 * A session stopped (Forge #350): in every repo this lane works on, remove the worktrees whose branch
 * is merged and that are clean, and delete those branches. A merged worktree with uncommitted work is
 * kept and noted on its task (branch `claude/task-<id>-…`). Never throws. Returns the fields to print.
 */
function cleanupWorktrees(): { worktrees?: { repo: string; removed: string[]; kept: string[]; branchesDeleted: string[] }[] } {
  if (process.env.FORGE_DESK_WORKTREE_CLEANUP === 'off') return {}
  const repos = laneProject
    ? [laneProject.repoPath!]
    : repo.listTasks({ level: 'project' }).map((p) => p.repoPath).filter((p): p is string => !!p)
  const seen = new Set<string>()
  const report: { repo: string; removed: string[]; kept: string[]; branchesDeleted: string[] }[] = []
  for (const path of repos) {
    const key = normalizeRepoPath(path)
    if (seen.has(key) || !existsSync(path)) continue
    seen.add(key)
    try {
      const c = cleanupMergedWorktrees(path)
      for (const k of c.kept) {
        const id = Number(/^claude\/task-(\d+)-/.exec(k.branch)?.[1])
        const task = Number.isInteger(id) ? repo.getTask(id) : null
        if (task) {
          repo.addNote(id, `Work queue stopped: ${describeCleanup({ removed: [], kept: [k], branchesDeleted: [] })} Remove it by hand once that work is saved.`, 'claude-code')
        }
      }
      if (c.removed.length || c.kept.length || c.branchesDeleted.length) {
        report.push({ repo: path, removed: c.removed.map((w) => w.path), kept: c.kept.map((w) => w.path), branchesDeleted: c.branchesDeleted })
      }
    } catch {
      // not a git repo any more, git missing, …: never worth failing the runner for
    }
  }
  return report.length ? { worktrees: report } : {}
}

/** Show the "queue stopped" notice once per session. Returns the fields to add to the printed JSON. */
function stoppedNotice(reason: string | null): { notified?: string } {
  if (!repo.queueNoticeDue('stopped', lane)) return {}
  const message = withLane(queueStoppedMessage(reason))
  return notify(message) ? { notified: message } : {}
}

/** Show the "queue empty" notice once per idle stretch (until the next task is picked up). */
function idleNotice(): { notified?: string } {
  if (!repo.queueNoticeDue('idle', lane)) return {}
  const message = withLane(QUEUE_EMPTY_MESSAGE)
  return notify(message) ? { notified: message } : {}
}

/** A notice from a project lane names it ("Queue stopped (Magus Ascendant): ..."). */
function withLane(message: string): string {
  return laneProject ? message.replace(/^Queue (\w+)/, `Queue $1 (${laneProject.title})`) : message
}

/** A claimed task whose repo can't be worked on: block it with a note and end it for the lane. */
function blockPick(pick: QueuePick, reason: string): number {
  repo.addNote(pick.task.id, `Blocked by /work-queue: ${reason}. Nothing was started. Fix that, then set this back to todo.`, 'claude-code')
  repo.updateTask(pick.task.id, { status: 'blocked' })
  return repo.queueEnd(pick.task.id, new Date(), lane).queue.blockedStreak
}

async function wait(): Promise<void> {
  const maxSeconds = Number(flag('max-seconds') ?? 540)
  const pollSeconds = Number(flag('poll') ?? process.env.FORGE_DESK_QUEUE_POLL_SECONDS ?? 30)
  const started = Date.now()
  const skipped: { taskId: number; title: string; reason: string }[] = []
  const notice: { notified?: string } = {}
  for (;;) {
    await syncTick()
    const q = repo.queueHeartbeat(new Date(), lane)
    if (q.status === 'stopped') {
      return print({ event: 'stopped', reason: q.stoppedReason, skipped, ...cleanupWorktrees(), ...shutdownIfDue(), ...stoppedNotice(q.stoppedReason) })
    }
    if (q.endsAt && Date.now() >= Date.parse(q.endsAt)) {
      repo.queueStop(QUEUE_TIME_LIMIT_REASON, new Date(), lane)
      return print({ event: 'stopped', reason: QUEUE_TIME_LIMIT_REASON, skipped, ...cleanupWorktrees(), ...shutdownIfDue(), ...stoppedNotice(QUEUE_TIME_LIMIT_REASON) })
    }
    // One at a time per repo: while an auto-merge runs in a repo, its next task waits for the freshly
    // merged main (other repos go on). A lane only waits for a merge in its own repo.
    const merges = autoMerge.runningAll()
    const merging = laneProject
      ? merges.find((m) => normalizeRepoPath(m.repoPath) === normalizeRepoPath(laneProject.repoPath!)) ?? null
      : merges[0] ?? null
    if (!q.paused) {
      const pick = repo.queueClaim({ lane, skipRepos: merges.map((m) => m.repoPath) })
      if (pick) {
        const problem = repoProblem(pick, process.cwd())
        if (problem) {
          const streak = blockPick(pick, problem.reason)
          skipped.push({ taskId: pick.task.id, title: pick.task.title, reason: problem.reason })
          if (streak >= MAX_BLOCKED_IN_A_ROW) {
            const reason = `${MAX_BLOCKED_IN_A_ROW} tasks in a row ended blocked`
            repo.queueStop(reason, new Date(), lane)
            return print({ event: 'stopped', reason, skipped, ...cleanupWorktrees(), ...stoppedNotice(reason) })
          }
          continue // look for the next task right away
        }
        const root = execFileSync('git', ['-C', pick.repoPath, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
        return print({
          event: 'task',
          taskId: pick.task.id,
          title: pick.task.title,
          priority: pick.task.priority,
          projectId: pick.project.id,
          project: pick.project.title,
          repo: root,
          ...laneFields,
          skipped
        })
      }
    }
    // Nothing to hand out (not paused, no auto-merge running): Claude Code is out of work.
    if (!q.paused && !merging) Object.assign(notice, idleNotice())
    if ((Date.now() - started) / 1000 + pollSeconds > maxSeconds) {
      return print({
        event: 'keep-waiting',
        status: q.paused ? 'paused' : merging ? `auto-merging #${merging.taskId}` : 'idle',
        endsAt: q.endsAt,
        ...laneFields,
        skipped,
        ...notice
      })
    }
    await alertTick()
    await sleep(pollSeconds * 1000)
  }
}

try {
  switch (cmd) {
    case 'start': {
      const hours = Number(flag('hours') ?? 4)
      const shutdownWhenDone = args.includes('--shutdown')
      const q = repo.queueStart(hours, { force: args.includes('--force'), shutdownWhenDone, lane })
      print({ event: 'started', endsAt: q.endsAt, hours, shutdownWhenDone, runnerId: q.runnerId, ...laneFields })
      break
    }
    case 'wait':
      await wait()
      break
    case 'done': {
      const id = Number(args[1])
      if (!Number.isInteger(id)) throw new TaskError('usage: queue done <taskId>')
      // A subagent that ended without handing back (crashed, was denied tools, …) leaves the task
      // todo/in_progress. Block it, or the next `wait` would hand out the same task forever.
      const left = repo.getTask(id)
      if (left && (left.status === 'todo' || left.status === 'in_progress')) {
        repo.addNote(
          id,
          `Blocked by /work-queue: the task run ended without handing back (status was still ${left.status}), ` +
            'so there is no report. Check the work-queue session for what went wrong (often a missing ' +
            'permission), then set this back to todo.',
          'claude-code'
        )
        repo.updateTask(id, { status: 'blocked' })
      }
      const { taskStatus, queue } = repo.queueEnd(id, new Date(), lane)
      let next: 'wait' | 'stop' = 'wait'
      let reason: string | null = null
      if (queue.status === 'stopped') [next, reason] = ['stop', queue.stoppedReason]
      else if (queue.blockedStreak >= MAX_BLOCKED_IN_A_ROW) [next, reason] = ['stop', `${MAX_BLOCKED_IN_A_ROW} tasks in a row ended blocked`]
      else if (queue.endsAt && Date.now() >= Date.parse(queue.endsAt)) [next, reason] = ['stop', QUEUE_TIME_LIMIT_REASON]
      if (next === 'stop' && queue.status !== 'stopped') repo.queueStop(reason!, new Date(), lane)
      const am = await startAutoMerge(id)
      // The task has finished (queueEnd cleared it), so a time-limit stop may shut the PC down now,
      // unless an auto-merge is still running in the background (it checks when it finishes).
      const shutdown = next === 'stop' && !am.background ? shutdownIfDue() : {}
      const finalStatus = repo.getTask(id)?.status ?? taskStatus
      const notice = next === 'stop' ? stoppedNotice(reason) : {}
      // A background auto-merge cleans up after its own merge; the rest is swept now.
      const swept = next === 'stop' ? cleanupWorktrees() : {}
      print({ event: 'done', taskId: id, taskStatus: finalStatus, blockedStreak: queue.blockedStreak, next, reason, autoMerge: am.autoMerge, ...laneFields, ...swept, ...shutdown, ...notice })
      break
    }
    case 'stop': {
      const words = args.slice(1)
      const li = words.indexOf('--lane')
      if (li >= 0) words.splice(li, 2)
      const q = repo.queueStop(words.join(' ') || 'stopped by the session', new Date(), lane)
      print({ event: 'stopped', reason: q.stoppedReason, ...laneFields, ...cleanupWorktrees(), ...stoppedNotice(q.stoppedReason) })
      break
    }
    case 'worktree': {
      // Forge #350: task worktrees live inside their repo (<repo>/.worktrees/<branch slug>).
      const sub = args[1]
      const repoArg = flag('repo')
      if (sub === 'add') {
        const branch = args[2]
        if (!branch || branch.startsWith('--') || !repoArg) throw new TaskError('usage: queue worktree add <branch> --repo <repo> [--base <branch>]')
        print({ event: 'worktree', ...addTaskWorktree(repoArg, branch, flag('base')) })
      } else if (sub === 'clean') {
        if (repoArg) {
          const c = cleanupMergedWorktrees(repoArg)
          print({ event: 'worktree-clean', repo: repoArg, removed: c.removed, kept: c.kept, branchesDeleted: c.branchesDeleted })
        } else print({ event: 'worktree-clean', ...cleanupWorktrees() })
      } else throw new TaskError('usage: queue worktree add <branch> --repo <repo> [--base <branch>] | worktree clean [--repo <repo>]')
      break
    }
    case 'status':
      print({ ...repo.getQueueStatus(new Date(), lane), autoMerge: { ...autoMerge.settings(), runningAll: autoMerge.runningAll() } })
      break
    case 'automerge': {
      const id = Number(args[1])
      if (!Number.isInteger(id)) throw new TaskError('usage: queue automerge <taskId>')
      const log = (line: string): void => console.error(`[${new Date().toISOString()}] ${line}`)
      const p = pipeline(log)
      const amRepo = new ReviewService(repo).item(id).repoPath ?? ''
      // One auto-merge at a time per repo (Forge #310); different repos may run in parallel.
      const other = amRepo ? autoMerge.runningIn(amRepo) : null
      if (other && other.pid !== process.pid) {
        throw new TaskError(`Auto-merge is already running in ${amRepo} (#${other.taskId}, pid ${other.pid}); try again when it finishes`)
      }
      autoMerge.setRunning({
        taskId: id,
        repoPath: amRepo,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        logPath: null
      })
      try {
        const r = await p.run(id)
        print({ event: 'automerge', taskId: id, ...(summarize(r) as object) })
      } finally {
        autoMerge.clearRunning(process.pid)
      }
      // A session (any lane) that stopped at its time limit while this ran may shut the PC down now.
      for (const l of repo.queueLaneStatuses()) {
        const shutdown = shutdownIfDue(l.projectId)
        if (shutdown.shutdownAt || shutdown.shutdownError) {
          print(shutdown)
          break
        }
      }
      break
    }
    case 'brief':
      // The /next-task procedure for task subagents, via the same pre-approved command as the rest
      // of the runner (so they needn't read ~/.claude, which is outside the session's folder).
      process.stdout.write(
        readFileSync(resolve(import.meta.dirname, '../tools/claude-code/next-task.md'), 'utf8').replaceAll(
          '{{FORGE_DESK}}',
          resolve(import.meta.dirname, '..').replace(/\\/g, '/')
        )
      )
      break
    default:
      throw new TaskError('usage: queue start [--hours N] [--shutdown] [--force]|wait|done <id>|stop [reason]|status|brief|automerge <id>|worktree add <branch> --repo <repo>|worktree clean [--repo <repo>]  (each with optional --lane <project or repo>)')
  }
  if (cmd === 'wait' || cmd === 'done' || cmd === 'stop' || cmd === 'automerge') await alertTick()
} catch (err) {
  print({ error: err instanceof Error ? err.message : String(err) })
  process.exitCode = 1
} finally {
  db.close()
}
