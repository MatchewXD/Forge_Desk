// /work-queue runner helper: the cheap, deterministic half of the work queue.
// The Claude Code session (see tools/claude-code/work-queue.md) calls it between tasks; every
// command prints ONE line of JSON on stdout and exits 0 (1 + {"error"} on a bad call).
//
//   node scripts/queue.ts start --hours 4 [--shutdown] [--force]
//                                                      begin a session (default 4h, max 16);
//                                                      --shutdown = shut the PC down when it's done
//   node scripts/queue.ts wait  [--max-seconds 540]    block until a task is ready, time is up, or
//                                                      max-seconds passes (fits Claude Code's 10-min
//                                                      Bash limit); polls + heartbeats every 30s
//   node scripts/queue.ts done <taskId>                after a task: update streak, say what's next
//   node scripts/queue.ts stop [reason]                end the session
//   node scripts/queue.ts status                       print the queue status
//   node scripts/queue.ts brief                        print the /next-task procedure (for task subagents)
//
// `npm run queue:wait` = `node scripts/queue.ts wait`. Uses the same DB as the app
// (FORGE_DESK_DB to override). FORGE_DESK_QUEUE_POLL_SECONDS overrides the poll interval (tests).
//
// "Shut down when done": when a session with the switch on stops at its time limit (never mid-task),
// `wait`/`done` run `shutdown /s /t 300 /c "Forge Desk work queue finished"` (cancel: `shutdown /a`)
// and print `shutdownAt`. FORGE_DESK_SHUTDOWN_CMD (a JSON array, e.g. ["node","stub.js"]) replaces
// the `shutdown` program, with the same arguments appended; the tests use it so nothing shuts down.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  QUEUE_SHUTDOWN_DELAY_SECONDS,
  QUEUE_TIME_LIMIT_REASON,
  TaskRepository,
  TaskError,
  formatQueueTime,
  normalizeRepoPath,
  openDatabase,
  type QueuePick
} from '../src/shared/db/index.ts'

const MAX_BLOCKED_IN_A_ROW = 3
const args = process.argv.slice(2)
const cmd = args[0]
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const print = (o: unknown): void => console.log(JSON.stringify(o))
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const db = openDatabase()
const repo = new TaskRepository(db)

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
function shutdownIfDue(): { shutdownAt?: string; shutdownError?: string } {
  if (!repo.queueShutdownDue()) return {}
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
      'To cancel, run `shutdown /a` within 5 minutes.'
  )
  return { shutdownAt: at.toISOString() }
}

function blockPick(pick: QueuePick, reason: string): number {
  repo.queueBegin(pick.task.id)
  repo.addNote(pick.task.id, `Blocked by /work-queue: ${reason}. Nothing was started. Fix that, then set this back to todo.`, 'claude-code')
  repo.updateTask(pick.task.id, { status: 'blocked' })
  return repo.queueEnd(pick.task.id).queue.blockedStreak
}

async function wait(): Promise<void> {
  const maxSeconds = Number(flag('max-seconds') ?? 540)
  const pollSeconds = Number(flag('poll') ?? process.env.FORGE_DESK_QUEUE_POLL_SECONDS ?? 30)
  const started = Date.now()
  const skipped: { taskId: number; title: string; reason: string }[] = []
  for (;;) {
    const q = repo.queueHeartbeat()
    if (q.status === 'stopped') return print({ event: 'stopped', reason: q.stoppedReason, skipped, ...shutdownIfDue() })
    if (q.endsAt && Date.now() >= Date.parse(q.endsAt)) {
      repo.queueStop(QUEUE_TIME_LIMIT_REASON)
      return print({ event: 'stopped', reason: QUEUE_TIME_LIMIT_REASON, skipped, ...shutdownIfDue() })
    }
    if (!q.paused) {
      const pick = repo.nextQueueTask()
      if (pick) {
        const problem = repoProblem(pick, process.cwd())
        if (problem) {
          const streak = blockPick(pick, problem.reason)
          skipped.push({ taskId: pick.task.id, title: pick.task.title, reason: problem.reason })
          if (streak >= MAX_BLOCKED_IN_A_ROW) {
            const reason = `${MAX_BLOCKED_IN_A_ROW} tasks in a row ended blocked`
            repo.queueStop(reason)
            return print({ event: 'stopped', reason, skipped })
          }
          continue // look for the next task right away
        }
        repo.queueBegin(pick.task.id)
        const root = execFileSync('git', ['-C', pick.repoPath, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
        return print({
          event: 'task',
          taskId: pick.task.id,
          title: pick.task.title,
          priority: pick.task.priority,
          projectId: pick.project.id,
          project: pick.project.title,
          repo: root,
          skipped
        })
      }
    }
    if ((Date.now() - started) / 1000 + pollSeconds > maxSeconds) {
      return print({ event: 'keep-waiting', status: q.paused ? 'paused' : 'idle', endsAt: q.endsAt, skipped })
    }
    await sleep(pollSeconds * 1000)
  }
}

try {
  switch (cmd) {
    case 'start': {
      const hours = Number(flag('hours') ?? 4)
      const shutdownWhenDone = args.includes('--shutdown')
      const q = repo.queueStart(hours, { force: args.includes('--force'), shutdownWhenDone })
      print({ event: 'started', endsAt: q.endsAt, hours, shutdownWhenDone })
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
      const { taskStatus, queue } = repo.queueEnd(id)
      let next: 'wait' | 'stop' = 'wait'
      let reason: string | null = null
      if (queue.status === 'stopped') [next, reason] = ['stop', queue.stoppedReason]
      else if (queue.blockedStreak >= MAX_BLOCKED_IN_A_ROW) [next, reason] = ['stop', `${MAX_BLOCKED_IN_A_ROW} tasks in a row ended blocked`]
      else if (queue.endsAt && Date.now() >= Date.parse(queue.endsAt)) [next, reason] = ['stop', QUEUE_TIME_LIMIT_REASON]
      if (next === 'stop' && queue.status !== 'stopped') repo.queueStop(reason!)
      // The task has finished (queueEnd cleared it), so a time-limit stop may shut the PC down now.
      const shutdown = next === 'stop' ? shutdownIfDue() : {}
      print({ event: 'done', taskId: id, taskStatus, blockedStreak: queue.blockedStreak, next, reason, ...shutdown })
      break
    }
    case 'stop': {
      const q = repo.queueStop(args.slice(1).join(' ') || 'stopped by the session')
      print({ event: 'stopped', reason: q.stoppedReason })
      break
    }
    case 'status':
      print(repo.getQueueStatus())
      break
    case 'brief':
      // The /next-task procedure for task subagents, via the same pre-approved command as the rest
      // of the runner (so they needn't read ~/.claude, which is outside the session's folder).
      process.stdout.write(readFileSync(resolve(import.meta.dirname, '../tools/claude-code/next-task.md'), 'utf8'))
      break
    default:
      throw new TaskError('usage: queue start [--hours N] [--shutdown] [--force]|wait|done <id>|stop [reason]|status|brief')
  }
} catch (err) {
  print({ error: err instanceof Error ? err.message : String(err) })
  process.exitCode = 1
} finally {
  db.close()
}
