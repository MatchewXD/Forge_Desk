// End-to-end test of the /work-queue runner script (scripts/queue.ts), the way the Claude Code
// session drives it, against throwaway git repos and a temp DB:
//   npm run test:queue
// Covers: empty queue, a task queued while waiting, priority across two projects, a dirty repo,
// a repo outside the session folder, the /next-task brief (incl. the [setup] rule), pause/resume,
// 3 blocked in a row, the time limit, and "shut down when done" (against a stub shutdown command:
// FORGE_DESK_SHUTDOWN_CMD is set for every runner call, so the real `shutdown` never runs), the
// "out of work" notices (Forge #219) against a stub notify command (FORGE_DESK_NOTIFY_CMD), and the
// Stop hook's "is Claude Code really done?" decision on sample transcripts; work-queue lanes (Forge #310):
// lane names, the lane filter, one runner per repo, a two-process claim race, per-repo auto-merge,
// pause per lane / all, lane notices, shutdown waiting for every lane, and the start-lanes dry run.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { TaskRepository, openDatabase } from '../src/shared/db/index.ts'
import { AutoMergeStore } from '../src/shared/review/index.ts'
import {
  APP_USER_MODEL_ID,
  START_MENU_SHORTCUT_NAME,
  appUserModelIdFor,
  isStrayDevShortcut,
  startMenuShortcutRepair,
  windowAppDetails
} from '../src/shared/update/app-identity.ts'
import { QUEUE_EMPTY_MESSAGE, readTranscriptFacts, stopHookShouldNotify } from './notify.ts'

const run = promisify(execFile)
const QUEUE = resolve(import.meta.dirname, 'queue.ts')
const root = mkdtempSync(join(tmpdir(), 'forge-queue-'))
const session = join(root, 'Coding') // the folder /work-queue is started from
const outside = join(root, 'Elsewhere')
const dbPath = join(root, 'queue.db')
// Stub `shutdown`: appends its arguments as one JSON line to shutdown.log (or fails, for the error case).
const shutdownStub = join(root, 'shutdown-stub.mjs')
const shutdownLog = join(root, 'shutdown.log')
writeFileSync(
  shutdownStub,
  `import { appendFileSync } from 'node:fs'
if (process.env.FORGE_TEST_SHUTDOWN_FAIL) { console.error('Access is denied.'); process.exit(1) }
appendFileSync(${JSON.stringify(shutdownLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')
`
)
// Stub notify (Forge #219): appends its arguments to notify.log, so no real toast pops up.
const notifyStub = join(root, 'notify-stub.mjs')
const notifyLog = join(root, 'notify.log')
writeFileSync(
  notifyStub,
  `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(notifyLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')
`
)
const env: NodeJS.ProcessEnv = {
  ...process.env,
  FORGE_DESK_DB: dbPath,
  FORGE_DESK_QUEUE_POLL_SECONDS: '1',
  FORGE_DESK_SHUTDOWN_CMD: JSON.stringify([process.execPath, shutdownStub]),
  FORGE_DESK_NOTIFY_CMD: JSON.stringify([process.execPath, notifyStub]),
  // Auto-merge (Forge #207): run it inside `done` and never call Claude (a stub reviewer that says CONCERN).
  FORGE_DESK_AUTOMERGE_INLINE: '1',
  FORGE_DESK_REVIEWER_CMD: JSON.stringify([process.execPath, '-e', "console.log('VERDICT: CONCERN')"])
}
const shutdownCalls = (): string[][] =>
  existsSync(shutdownLog) ? readFileSync(shutdownLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []

/** Messages the stub notify command was given, in order. */
const notices = (): string[] =>
  existsSync(notifyLog) ? readFileSync(notifyLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => (JSON.parse(l) as string[]).at(-1)!) : []

const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' })
function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'README.md'), '# test\n')
  git(dir, 'add', '-A')
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init')
  return dir
}
/** Run the runner like the session does; errors exit 1 but still print one JSON line. */
async function q(...a: string[]): Promise<any> {
  let stdout: string
  try {
    stdout = (await run(process.execPath, [QUEUE, ...a], { cwd: session, env })).stdout
  } catch (err) {
    stdout = (err as { stdout?: string }).stdout ?? ''
    if (!stdout.includes('"error"')) throw err
  }
  return JSON.parse(stdout.trim().split('\n').pop()!)
}

const db = openDatabase(dbPath)
const repo = new TaskRepository(db)
try {
  const repoA = makeRepo(join(session, 'alpha'))
  const repoB = makeRepo(join(session, 'beta'))
  const repoOut = makeRepo(join(outside, 'gamma'))
  const v = repo.createTask({ title: 'V' })
  const pA = repo.createTask({ parentId: v.id, title: 'Alpha', repoPath: repoA })
  const pB = repo.createTask({ parentId: v.id, title: 'Beta', repoPath: repoB })
  const pOut = repo.createTask({ parentId: v.id, title: 'Gamma', repoPath: repoOut })
  const mA = repo.createTask({ parentId: pA.id, title: 'mA' })
  const mB = repo.createTask({ parentId: pB.id, title: 'mB' })
  const mOut = repo.createTask({ parentId: pOut.id, title: 'mOut' })
  const todo = (parentId: number, title: string, priority: 'low' | 'medium' | 'high' | 'urgent' = 'medium') =>
    repo.createTask({ parentId, title, assignee: 'claude-code', priority })

  // Start
  assert.match((await q('start', '--hours', '17')).error, /at most 16/)
  const started = await q('start', '--hours', '1')
  assert.equal(started.event, 'started')
  assert.match((await q('start')).error, /already idle/) // one runner at a time

  // Empty queue: wait returns keep-waiting after max-seconds, status idle
  let w = await q('wait', '--max-seconds', '2')
  assert.equal(w.event, 'keep-waiting')
  assert.equal(w.status, 'idle')

  // Task queued WHILE waiting: wait returns it within a poll or two
  const pending = q('wait', '--max-seconds', '20')
  await new Promise((r) => setTimeout(r, 1500))
  const t1 = todo(mA.id, 'queued while waiting')
  const t0 = Date.now()
  w = await pending
  assert.equal(w.event, 'task')
  assert.equal(w.taskId, t1.id)
  assert.equal(w.project, 'Alpha')
  assert.equal(w.repo.toLowerCase(), repoA.replace(/\\/g, '/').toLowerCase())
  assert.ok(Date.now() - t0 < 5000, 'picked up within a few seconds')
  assert.equal(repo.getQueueStatus().status, 'running')
  assert.equal(repo.getQueueStatus().currentTaskId, t1.id)
  repo.updateTask(t1.id, { status: 'review' }) // (the subagent's job)
  let d = await q('done', String(t1.id))
  assert.deepEqual([d.taskStatus, d.next, d.blockedStreak], ['review', 'wait', 0])
  assert.equal(repo.getQueueStatus().status, 'idle')
  // No hand-back report naming a branch, so auto-merge has nothing to merge (Forge #207).
  assert.deepEqual(d.autoMerge, { started: false, reason: 'no branch in the hand-back report' })

  // One at a time: while an auto-merge pipeline runs, `wait` hands out no task (the next one must be
  // built on the freshly merged main), then picks it up once the pipeline is gone.
  {
    const am = new AutoMergeStore(db, repo)
    am.setRunning({ taskId: t1.id, repoPath: repoA, pid: process.pid, startedAt: new Date().toISOString(), logPath: null })
    const waiting = todo(mA.id, 'queued during an auto-merge')
    const busy = await q('wait', '--max-seconds', '2')
    assert.deepEqual([busy.event, busy.status], ['keep-waiting', `auto-merging #${t1.id}`])
    am.setRunning(null)
    const picked = await q('wait', '--max-seconds', '5')
    assert.deepEqual([picked.event, picked.taskId], ['task', waiting.id])
    repo.updateTask(waiting.id, { status: 'review' })
    const dw = await q('done', String(waiting.id))
    assert.equal(dw.autoMerge.started, false)
  }

  // Dirty repo: its higher-priority task is blocked with a note; the next task is picked instead
  writeFileSync(join(repoB, 'wip.txt'), 'uncommitted\n')
  const dirtyTask = todo(mB.id, 'in dirty repo', 'urgent')
  const cleanTask = todo(mA.id, 'in clean repo', 'low')
  w = await q('wait', '--max-seconds', '5')
  assert.equal(w.event, 'task')
  assert.equal(w.taskId, cleanTask.id)
  assert.equal(w.skipped.length, 1)
  assert.equal(w.skipped[0].taskId, dirtyTask.id)
  assert.match(w.skipped[0].reason, /uncommitted changes \(wip\.txt\)/)
  assert.equal(repo.getTask(dirtyTask.id)!.status, 'blocked')
  assert.match(repo.listNotes(dirtyTask.id)[0].text, /^Blocked by \/work-queue: .*uncommitted changes/)
  assert.equal(repo.listNotes(dirtyTask.id)[0].author, 'claude-code')
  repo.updateTask(cleanTask.id, { status: 'review' })
  d = await q('done', String(cleanTask.id))
  assert.equal(d.blockedStreak, 0) // a success resets the streak

  // A run that ends without handing back (still todo/in_progress) is blocked by `done`,
  // so `wait` doesn't hand out the same task again
  const stuck = todo(mA.id, 'subagent gave up', 'urgent')
  w = await q('wait', '--max-seconds', '5')
  assert.equal(w.taskId, stuck.id)
  d = await q('done', String(stuck.id))
  assert.deepEqual([d.taskStatus, d.blockedStreak, d.next], ['blocked', 1, 'wait'])
  assert.match(repo.listNotes(stuck.id).at(-1)!.text, /ended without handing back \(status was still in_progress\)/)
  w = await q('wait', '--max-seconds', '2')
  assert.equal(w.event, 'keep-waiting') // not handed out again
  const ok = todo(mA.id, 'fine one', 'low')
  w = await q('wait', '--max-seconds', '5')
  repo.updateTask(ok.id, { status: 'review' })
  assert.equal((await q('done', String(ok.id))).blockedStreak, 0)

  // `brief` prints the /next-task procedure for subagents
  const { stdout: brief } = await run(process.execPath, [QUEUE, 'brief'], { cwd: session, env })
  assert.match(brief, /^---\r?\ndescription: Pick up the top Forge Desk item/)
  assert.match(brief, /# \/next-task/)
  // ...including the [setup] exception: a repo with no CLAUDE.md blocks normal tasks, but a task
  // titled "[setup] ..." runs there to create it (discover commands, read-only checks, commit only CLAUDE.md)
  assert.match(brief, /title starts with `\[setup\]`/)
  assert.match(brief, /missing CLAUDE\.md does \*\*not\*\* block it/)
  assert.match(brief, /Don't guess build\/test commands/)
  assert.match(brief, /only \*\*read-only\*\* checks/)
  assert.match(brief, /commit \*\*only that\s+file\*\*/)
  assert.match(brief, /has no CLAUDE\.md, so I\s+don't know its build and test commands/) // normal rule kept
  // Forge #298: keep task branches current, never stack on unmerged work, auto-fix tasks reuse the branch.
  assert.match(brief, /Merge the latest base branch into the task branch/)
  assert.match(brief, /run \*\*every verification command again\*\*/)
  assert.match(brief, /apply what they ask/)
  assert.match(brief, /never on another task's unmerged branch/)
  assert.match(brief, /Fix and re-hand-back #N/)
  const workQueueCmd = readFileSync(resolve(import.meta.dirname, '../tools/claude-code/work-queue.md'), 'utf8')
  assert.match(workQueueCmd, /title starts with `\[setup\]` may run in a repo with no CLAUDE\.md/)
  // and the runner hands a [setup] task out in a repo that has no CLAUDE.md (alpha has none)
  assert.ok(!existsSync(join(repoA, 'CLAUDE.md')))
  const setupTask = todo(mA.id, '[setup] Write CLAUDE.md', 'urgent')
  w = await q('wait', '--max-seconds', '5')
  assert.deepEqual([w.event, w.taskId, w.skipped.length], ['task', setupTask.id, 0])
  repo.updateTask(setupTask.id, { status: 'review' })
  assert.equal((await q('done', String(setupTask.id))).blockedStreak, 0)

  // Pause: a ready task is NOT picked up while paused; resume picks it up
  repo.setQueuePaused(true)
  const afterPause = todo(mA.id, 'after pause', 'high')
  w = await q('wait', '--max-seconds', '3')
  assert.equal(w.event, 'keep-waiting')
  assert.equal(w.status, 'paused')
  assert.equal(repo.getQueueStatus().status, 'paused')
  assert.equal(repo.getTask(afterPause.id)!.status, 'todo')
  repo.setQueuePaused(false)
  w = await q('wait', '--max-seconds', '5')
  assert.equal(w.taskId, afterPause.id)
  repo.updateTask(afterPause.id, { status: 'review' })
  await q('done', String(afterPause.id))

  // 3 blocked in a row => stop: outside-folder repo, dirty repo, then a task the "subagent" blocks
  const outTask = todo(mOut.id, 'outside the session folder', 'urgent')
  const dirty2 = todo(mB.id, 'dirty again', 'high')
  const lastOne = todo(mA.id, 'ends blocked', 'medium')
  w = await q('wait', '--max-seconds', '5')
  assert.equal(w.event, 'task')
  assert.equal(w.taskId, lastOne.id)
  assert.deepEqual(w.skipped.map((s: any) => s.taskId), [outTask.id, dirty2.id])
  assert.match(w.skipped[0].reason, /outside the work-queue session's folder/)
  repo.updateTask(lastOne.id, { status: 'blocked' })
  d = await q('done', String(lastOne.id))
  assert.deepEqual([d.blockedStreak, d.next], [3, 'stop'])
  assert.match(d.reason, /3 tasks in a row ended blocked/)
  let st = await q('status')
  assert.equal(st.status, 'stopped')
  assert.equal(st.alive, false)
  w = await q('wait', '--max-seconds', '2')
  assert.equal(w.event, 'stopped') // a stopped queue never hands out work

  // Time limit: a ~1s session stops by itself, even with work available
  rmSync(join(repoB, 'wip.txt'))
  repo.updateTask(dirty2.id, { status: 'todo' })
  await q('start', '--hours', String(1 / 3600))
  await new Promise((r) => setTimeout(r, 1200))
  w = await q('wait', '--max-seconds', '5')
  assert.deepEqual([w.event, w.reason], ['stopped', 'time limit reached'])
  assert.equal(repo.getTask(dirty2.id)!.status, 'todo') // not picked up after the limit
  st = await q('status')
  assert.equal(st.stoppedReason, 'time limit reached')
  assert.equal(st.shutdownWhenDone, false) // off by default...
  assert.equal(st.shutdownAt, null)
  assert.deepEqual(shutdownCalls(), []) // ...so the time limit didn't shut anything down

  // ---- "Shut down the PC when done" ----
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const SHUTDOWN_ARGS = ['/s', '/t', '300', '/c', 'Forge Desk work queue finished']
  repo.updateTask(dirty2.id, { status: 'blocked' }) // out of the way
  const minutesFromNow = (iso: string): number => (Date.parse(iso) - Date.now()) / 60000

  // Time limit reached while a task is running: nothing happens mid-task; `done` shuts down after it
  const lateTask = todo(mA.id, 'runs past the time limit', 'urgent')
  const s0 = await q('start', '--hours', String(3 / 3600), '--shutdown')
  assert.deepEqual([s0.event, s0.shutdownWhenDone], ['started', true])
  w = await q('wait', '--max-seconds', '5')
  assert.equal(w.taskId, lateTask.id)
  await sleep(3200) // the limit passes while the "subagent" works
  assert.equal(repo.getQueueStatus().status, 'running')
  assert.equal(repo.queueShutdownDue(), false) // never mid-task
  assert.deepEqual(shutdownCalls(), [])
  repo.updateTask(lateTask.id, { status: 'review' })
  d = await q('done', String(lateTask.id))
  assert.deepEqual([d.next, d.reason], ['stop', 'time limit reached'])
  assert.ok(d.shutdownAt && Math.abs(minutesFromNow(d.shutdownAt) - 5) < 0.5, 'about 5 minutes from now')
  assert.deepEqual(shutdownCalls(), [SHUTDOWN_ARGS])
  st = await q('status')
  assert.deepEqual([st.status, st.shutdownWhenDone, st.shutdownAt, st.lastTaskId], ['stopped', true, d.shutdownAt, lateTask.id])
  const shutNote = repo.listNotes(lateTask.id).at(-1)!
  assert.equal(shutNote.author, 'claude-code')
  assert.match(shutNote.text, /^Work queue finished \(time limit reached\)\. Shutting down this PC at \d{1,2}:\d{2} [AP]M.*`shutdown \/a`/)
  // the session's next `wait` (or a second `done`) doesn't schedule it twice
  w = await q('wait', '--max-seconds', '2')
  assert.equal(w.event, 'stopped')
  assert.equal(w.shutdownAt, undefined)
  assert.equal(shutdownCalls().length, 1)

  // Time limit reached while waiting (queue empty): `wait` shuts down; no task this session, no note
  rmSync(shutdownLog)
  await q('start', '--hours', String(1 / 3600), '--shutdown')
  await sleep(1200)
  w = await q('wait', '--max-seconds', '5')
  assert.deepEqual([w.event, w.reason], ['stopped', 'time limit reached'])
  assert.ok(w.shutdownAt)
  assert.deepEqual(shutdownCalls(), [SHUTDOWN_ARGS])
  assert.equal((await q('status')).lastTaskId, null)

  // Switched on during the run (the badge / MCP switch), then stopped for another reason: no shutdown
  rmSync(shutdownLog)
  await q('start', '--hours', '1')
  assert.equal(repo.setQueueShutdownWhenDone(true).shutdownWhenDone, true)
  await q('stop', 'stopped by Matt')
  w = await q('wait', '--max-seconds', '2')
  assert.equal(w.event, 'stopped')
  assert.equal(w.shutdownAt, undefined)
  assert.deepEqual(shutdownCalls(), [])
  assert.throws(() => repo.setQueueShutdownWhenDone(true), /work queue is stopped/)
  // ...or switched on and off again before the limit: no shutdown
  await q('start', '--hours', String(1 / 3600), '--shutdown')
  repo.setQueueShutdownWhenDone(false)
  await sleep(1200)
  w = await q('wait', '--max-seconds', '5')
  assert.deepEqual([w.reason, w.shutdownAt], ['time limit reached', undefined])
  assert.deepEqual(shutdownCalls(), [])

  // The shutdown command fails: reported, not recorded as scheduled
  await q('start', '--hours', String(1 / 3600), '--shutdown')
  await sleep(1200)
  env.FORGE_TEST_SHUTDOWN_FAIL = '1'
  w = await q('wait', '--max-seconds', '5')
  delete env.FORGE_TEST_SHUTDOWN_FAIL
  assert.match(w.shutdownError, /couldn't schedule the shutdown: Access is denied\./)
  assert.equal((await q('status')).shutdownAt, null)

  // Every `start` resets the switch (Forge #188): a plain start after a "shutdown" session is off,
  // with nothing scheduled, and reaching its time limit shuts nothing down.
  rmSync(shutdownLog, { force: true })
  await q('start', '--hours', String(1 / 3600), '--shutdown')
  assert.equal((await q('status')).shutdownWhenDone, true)
  const plain = await q('start', '--hours', String(1 / 3600), '--force')
  assert.equal(plain.shutdownWhenDone, false, 'start without --shutdown turns it off')
  st = await q('status')
  assert.deepEqual([st.shutdownWhenDone, st.shutdownAt], [false, null])
  await sleep(1200)
  w = await q('wait', '--max-seconds', '5')
  assert.deepEqual([w.reason, w.shutdownAt], ['time limit reached', undefined])
  assert.deepEqual(shutdownCalls(), [])
  // A fresh database starts with it off.
  const fresh = openDatabase(join(root, 'fresh.db'))
  const freshStatus = new TaskRepository(fresh).getQueueStatus()
  assert.deepEqual([freshStatus.shutdownWhenDone, freshStatus.shutdownAt], [false, null])
  fresh.close()

  // ---- "Out of work" notices (Forge #219) ----
  // Once per idle transition: the first wait with nothing to do notifies, further polls / waits don't;
  // after a task is picked up and done, running dry again notifies again. Paused or auto-merging is
  // not "out of work". Stopping notifies once per session.
  {
    rmSync(notifyLog, { force: true })
    await q('start', '--hours', '1', '--force')
    let n = await q('wait', '--max-seconds', '3') // polls ~3 times, one notice
    assert.deepEqual([n.event, n.status, n.notified], ['keep-waiting', 'idle', QUEUE_EMPTY_MESSAGE])
    assert.deepEqual(notices(), [QUEUE_EMPTY_MESSAGE])
    n = await q('wait', '--max-seconds', '2')
    assert.equal(n.notified, undefined)
    assert.deepEqual(notices(), [QUEUE_EMPTY_MESSAGE], 'still idle: no second notice')
    const job = todo(mA.id, 'one more job', 'urgent')
    n = await q('wait', '--max-seconds', '5')
    assert.deepEqual([n.event, n.taskId], ['task', job.id])
    repo.updateTask(job.id, { status: 'review' })
    d = await q('done', String(job.id))
    assert.equal(d.notified, undefined)
    n = await q('wait', '--max-seconds', '2')
    assert.equal(n.notified, QUEUE_EMPTY_MESSAGE)
    assert.deepEqual(notices(), [QUEUE_EMPTY_MESSAGE, QUEUE_EMPTY_MESSAGE], 'idle again after a task: one more notice')
    // paused / auto-merging: no "queue empty"
    rmSync(notifyLog)
    await q('start', '--hours', '1', '--force')
    repo.setQueuePaused(true)
    n = await q('wait', '--max-seconds', '2')
    assert.deepEqual([n.status, n.notified], ['paused', undefined])
    repo.setQueuePaused(false)
    const am = new AutoMergeStore(db, repo)
    am.setRunning({ taskId: job.id, repoPath: repoA, pid: process.pid, startedAt: new Date().toISOString(), logPath: null })
    n = await q('wait', '--max-seconds', '2')
    assert.deepEqual([n.status, n.notified], [`auto-merging #${job.id}`, undefined])
    am.setRunning(null)
    assert.deepEqual(notices(), [])
    // stopped: one notice with the reason, not repeated by later waits
    n = await q('stop', 'stopped by Matt')
    assert.equal(n.notified, 'Queue stopped: stopped by Matt')
    n = await q('wait', '--max-seconds', '2')
    assert.deepEqual([n.event, n.notified], ['stopped', undefined])
    assert.deepEqual(notices(), ['Queue stopped: stopped by Matt'])
    // the time limit, seen by `wait`
    await q('start', '--hours', String(1 / 3600))
    await sleep(1200)
    n = await q('wait', '--max-seconds', '5')
    assert.deepEqual([n.reason, n.notified], ['time limit reached', 'Queue stopped: time limit reached'])
    // "off" turns notices off
    await q('start', '--hours', '1', '--force')
    const prevNotify = env.FORGE_DESK_NOTIFY_CMD
    env.FORGE_DESK_NOTIFY_CMD = 'off'
    n = await q('wait', '--max-seconds', '2')
    env.FORGE_DESK_NOTIFY_CMD = prevNotify
    assert.equal(n.notified, undefined)
    assert.equal(notices().length, 2)
    await q('stop', 'test over')
  }

  // Stop hook decision (scripts/stop-hook.ts): silent while background work runs or while this is a
  // /work-queue dispatcher whose runner is alive / stopped; a normal finished turn notifies.
  {
    const line = (o: unknown): string => JSON.stringify(o)
    const user = (content: unknown): string => line({ type: 'user', message: { role: 'user', content } })
    const asst = (content: unknown): string => line({ type: 'assistant', message: { role: 'assistant', content } })
    const result = (id: string, text: string): string => user([{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }])
    const plain = [user('fix the bug'), asst([{ type: 'text', text: 'Done.' }])].join('\n')
    let f = readTranscriptFacts(plain)
    assert.deepEqual(f, { workQueue: false, pendingBackground: [] })
    assert.equal(stopHookShouldNotify(f, null), true)
    const bgAgent = [
      user('do it'),
      asst([{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: {} }]),
      result('toolu_A', 'Async agent launched successfully.\nagentId: x'),
      asst([{ type: 'text', text: 'Waiting for the agent.' }])
    ]
    f = readTranscriptFacts(bgAgent.join('\n'))
    assert.deepEqual(f.pendingBackground, ['toolu_A'])
    assert.equal(stopHookShouldNotify(f, null), false, 'a background subagent is still working')
    const reported = [
      ...bgAgent,
      user('<task-notification>\n<task-id>x</task-id>\n<tool-use-id>toolu_A</tool-use-id>\n<result>ok</result>\n</task-notification>'),
      asst([{ type: 'text', text: 'All done.' }])
    ]
    f = readTranscriptFacts(reported.join('\n'))
    assert.equal(stopHookShouldNotify(f, null), true, 'the agent reported back: the turn is really over')
    // Claude Code also logs the notification as a queue-operation entry (no user message yet)
    const queued = [
      ...bgAgent,
      line({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification>\n<tool-use-id>toolu_A</tool-use-id>\n</task-notification>' })
    ]
    assert.deepEqual(readTranscriptFacts(queued.join('\n')).pendingBackground, [])
    const bgShell = [user('x'), result('toolu_B', 'Command running in background with ID: b1')]
    assert.deepEqual(readTranscriptFacts(bgShell.join('\n')).pendingBackground, ['toolu_B'])
    const wq = [
      user('<command-name>/work-queue</command-name>\n<command-args>4</command-args>'),
      result('toolu_S', '{"event":"started","endsAt":"2026-11-22T18:26:41.124Z","hours":4,"shutdownWhenDone":false}'),
      asst([{ type: 'text', text: 'Queue running.' }])
    ].join('\n')
    f = readTranscriptFacts(wq)
    assert.equal(f.workQueue, true)
    assert.equal(stopHookShouldNotify(f, { alive: true, status: 'idle' }), false, 'runner alive: it notifies itself')
    assert.equal(stopHookShouldNotify(f, { alive: false, status: 'stopped' }), false, 'runner already said "Queue stopped"')
    assert.equal(stopHookShouldNotify(f, { alive: false, status: 'idle' }), true, 'runner died without stopping: notify')
    // a /work-queue whose start failed (another runner was alive) is a normal session
    const failedStart = [user('<command-name>/work-queue</command-name>'), result('toolu_S', '{"error":"A work queue is already idle"}')].join('\n')
    assert.equal(stopHookShouldNotify(readTranscriptFacts(failedStart), { alive: true, status: 'idle' }), true)
  }

  // The default shortcuts never turn it on (Forge #188): `npm run install:shortcuts` passes no
  // -Shutdown, the Forge Start shortcut it writes has none, and launch.ps1 without -Shutdown runs a
  // plain "/work-queue 16". Only an explicit -Shutdown adds it.
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8'))
  assert.doesNotMatch(pkg.scripts['install:shortcuts'], /shutdown/i)
  if (process.platform === 'win32') {
    const shortcuts = resolve(import.meta.dirname, '..', 'tools', 'shortcuts')
    const ps = (file: string, ...a: string[]): string =>
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(shortcuts, file), ...a], {
        encoding: 'utf8',
        env
      })
    const lnkArgs = (desktop: string): string =>
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', `(New-Object -ComObject WScript.Shell).CreateShortcut('${join(desktop, 'Forge Start.lnk')}').Arguments`],
        { encoding: 'utf8' }
      ).trim()
    const deskDefault = join(root, 'desktop-default')
    const deskShutdown = join(root, 'desktop-shutdown')
    mkdirSync(deskDefault)
    mkdirSync(deskShutdown)
    // Forge #218: one "Forge Start" shortcut replaces Forge Workday / Forge Weekend. Installing
    // removes exactly those two old .lnk files and leaves everything else on the desktop alone.
    for (const f of ['Forge Workday.lnk', 'Forge Weekend.lnk', 'Forge Weekend old.lnk', 'notes.txt']) {
      writeFileSync(join(deskDefault, f), '')
    }
    ps('install-shortcuts.ps1', '-Desktop', deskDefault)
    ps('install-shortcuts.ps1', '-Desktop', deskShutdown, '-Shutdown')
    assert.deepEqual(readdirSync(deskDefault).sort(), ['Forge Start.lnk', 'Forge Weekend old.lnk', 'notes.txt'])
    assert.deepEqual(readdirSync(deskShutdown), ['Forge Start.lnk'])
    const startDefault = lnkArgs(deskDefault)
    assert.match(startDefault, /launch\.ps1" -Hours 16 /)
    assert.doesNotMatch(startDefault, /-Mode/, 'Forge Start needs no -Mode')
    assert.doesNotMatch(startDefault, /shutdown/i, 'the default Forge Start shortcut has no -Shutdown')
    assert.match(lnkArgs(deskShutdown), / -Shutdown$/)
    const lnkIcon = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `(New-Object -ComObject WScript.Shell).CreateShortcut('${join(deskDefault, 'Forge Start.lnk')}').IconLocation`],
      { encoding: 'utf8' }
    ).trim()
    assert.match(lnkIcon, /\\start\.ico,0$/)
    assert.ok(existsSync(join(shortcuts, 'start.ico')), 'start.ico exists')
    assert.ok(!existsSync(join(shortcuts, 'workday.ico')) && !existsSync(join(shortcuts, 'weekend.ico')), 'old icons removed')

    // launch.ps1 -DryRun with stub claude / wt on PATH (nothing is started; queue status reads the temp DB)
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'claude.cmd'), '@echo off\r\n')
    writeFileSync(join(bin, 'wt.exe'), '')
    const launchEnv = { ...env, PATH: `${bin};${env.PATH ?? env.Path ?? ''}`, Path: `${bin};${env.PATH ?? env.Path ?? ''}` }
    const dry = (...a: string[]): string => {
      try {
        return execFileSync(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(shortcuts, 'launch.ps1'), '-WorkDir', session, '-DryRun', ...a],
          { encoding: 'utf8', env: launchEnv }
        )
      } catch (err) {
        // exit 1 only lists problems (e.g. no Claude desktop app on this PC); the output is still there
        return String((err as { stdout?: string }).stdout ?? '')
      }
    }
    const runDefault = dry()
    assert.match(runDefault, /would run: wt\.exe .*"\/work-queue 16"/)
    assert.doesNotMatch(runDefault, /shutdown/i)
    assert.match(dry('-Shutdown'), /would run: wt\.exe .*"\/work-queue 16 shutdown"/)
    // Old shortcuts' -Mode Workday / -Mode Weekend still work, and both start the queue now (#218).
    assert.match(dry('-Mode', 'Workday'), /would run: wt\.exe .*"\/work-queue 16"/)
    assert.match(dry('-Mode', 'Weekend'), /would run: wt\.exe .*"\/work-queue 16"/)

    // Forge #217: finding Forge Desk. A Start-menu entry listed as "Electron" with our AppID is
    // found by AppID; else by name; else "Forge Desk.exe" from the registered install folder
    // (electron-builder's Software\<guid> InstallLocation, or Software\com.forgedesk.app), else
    // %LOCALAPPDATA%\Programs\Forge Desk; only then is it reported as not installed. Fake Start
    // menu list (JSON), a throwaway HKCU key as the registry root, and a temp LOCALAPPDATA.
    const startApps = join(root, 'start-apps.json')
    const regRoot = `HKCU:\\Software\\ForgeDeskLaunchTest-${process.pid}`
    const fakeLocal = join(root, 'localappdata')
    const customDir = join(root, 'Program Files', 'Forge_Desk', 'Forge Desk')
    const forgeLine = (out: string): string => out.split(/\r?\n/).find((l) => /Forge Desk/.test(l)) ?? ''
    const findForge = (apps: { Name: string; AppID: string }[]): string => {
      writeFileSync(startApps, JSON.stringify(apps))
      try {
        return execFileSync(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(shortcuts, 'launch.ps1'), '-WorkDir', session, '-DryRun'],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...launchEnv,
              FORGE_DESK_TEST_START_APPS: startApps,
              FORGE_DESK_TEST_REG_ROOT: regRoot,
              FORGE_DESK_TEST_IGNORE_RUNNING: '1',
              LOCALAPPDATA: fakeLocal
            }
          }
        )
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string }
        return `${e.stdout ?? ''}\n${e.stderr ?? ''}`
      }
    }
    const regPs = (script: string): void => {
      execFileSync('powershell.exe', ['-NoProfile', '-Command', `$ErrorActionPreference='Stop'; ${script}`], { encoding: 'utf8' })
    }
    try {
      mkdirSync(fakeLocal, { recursive: true })
      assert.match(
        forgeLine(findForge([{ Name: 'Electron', AppID: 'com.forgedesk.app' }])),
        /would start Forge Desk \(shell:AppsFolder\\com\.forgedesk\.app\)/,
        'found by AppID even when Windows lists it as "Electron"'
      )
      assert.match(
        forgeLine(findForge([{ Name: 'Forge Desk', AppID: 'Some.Other.Id' }])),
        /would start Forge Desk \(shell:AppsFolder\\Some\.Other\.Id\)/,
        'found by name'
      )
      // Not in the Start menu: electron-builder's uninstall entry + Software\<guid> InstallLocation.
      mkdirSync(customDir, { recursive: true })
      writeFileSync(join(customDir, 'Forge Desk.exe'), '')
      const guid = '00000000-test-forge-desk-launch'
      regPs(
        `New-Item -Force -Path '${regRoot}\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}' | Out-Null; ` +
          `Set-ItemProperty -Path '${regRoot}\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}' -Name DisplayName -Value 'Forge Desk 0.7.0'; ` +
          `New-Item -Force -Path '${regRoot}\\${guid}' | Out-Null; ` +
          `Set-ItemProperty -Path '${regRoot}\\${guid}' -Name InstallLocation -Value '${customDir}'`
      )
      const fromRegistry = forgeLine(findForge([]))
      assert.ok(fromRegistry.includes(`would start Forge Desk (${join(customDir, 'Forge Desk.exe')})`), fromRegistry)
      // Software\com.forgedesk.app InstallLocation works too.
      regPs(`Remove-Item -Recurse -Force -Path '${regRoot}'`)
      const appIdDir = join(root, 'appid-install')
      mkdirSync(appIdDir)
      writeFileSync(join(appIdDir, 'Forge Desk.exe'), '')
      regPs(
        `New-Item -Force -Path '${regRoot}\\com.forgedesk.app' | Out-Null; ` +
          `Set-ItemProperty -Path '${regRoot}\\com.forgedesk.app' -Name InstallLocation -Value '${appIdDir}'`
      )
      assert.ok(forgeLine(findForge([])).includes(`(${join(appIdDir, 'Forge Desk.exe')})`))
      regPs(`Remove-Item -Recurse -Force -Path '${regRoot}'`)
      // Nothing registered: the default per-user folder.
      const defaultDir = join(fakeLocal, 'Programs', 'Forge Desk')
      mkdirSync(defaultDir, { recursive: true })
      writeFileSync(join(defaultDir, 'Forge Desk.exe'), '')
      assert.ok(forgeLine(findForge([])).includes(`(${join(defaultDir, 'Forge Desk.exe')})`))
      // Nowhere: only now is it a problem (the message box, without -DryRun).
      rmSync(defaultDir, { recursive: true, force: true })
      assert.match(findForge([]), /Forge Desk isn't installed/)
      assert.doesNotMatch(findForge([{ Name: 'Electron', AppID: 'com.forgedesk.app' }]), /Forge Desk isn't installed/)
    } finally {
      try {
        regPs(`if (Test-Path '${regRoot}') { Remove-Item -Recurse -Force -Path '${regRoot}' }`)
      } catch {
        /* best effort */
      }
    }
  }

  // ---- Lanes (Forge #310): one runner per project, several at once ----
  // Own DB and repos, so nothing left over from the tests above is picked up.
  {
    const lanesDb = join(root, 'lanes.db')
    const lenv: NodeJS.ProcessEnv = { ...env, FORGE_DESK_DB: lanesDb }
    const ql = async (...a: string[]): Promise<any> => {
      let stdout: string
      try {
        stdout = (await run(process.execPath, [QUEUE, ...a], { cwd: session, env: lenv })).stdout
      } catch (err) {
        stdout = (err as { stdout?: string }).stdout ?? ''
        if (!stdout.includes('"error"')) throw err
      }
      return JSON.parse(stdout.trim().split('\n').pop()!)
    }
    const ldb = openDatabase(lanesDb)
    const lr = new TaskRepository(ldb)
    try {
      const repoD = makeRepo(join(session, 'delta'))
      const repoE = makeRepo(join(session, 'epsilon'))
      const lv = lr.createTask({ title: 'V' })
      const pD = lr.createTask({ parentId: lv.id, title: 'Magus Ascendant', repoPath: repoD })
      const pE = lr.createTask({ parentId: lv.id, title: 'Forge Desk', repoPath: repoE })
      const pE2 = lr.createTask({ parentId: lv.id, title: 'Forge Desk Docs', repoPath: join(session, 'zeta') })
      const mD = lr.createTask({ parentId: pD.id, title: 'mD' })
      const mE = lr.createTask({ parentId: pE.id, title: 'mE' })
      const ltodo = (parentId: number, title: string, priority: 'low' | 'medium' | 'high' | 'urgent' = 'medium') =>
        lr.createTask({ parentId, title, assignee: 'claude-code', priority })

      // A lane is named by title, repo folder or repo path; unknown and ambiguous names are refused.
      assert.equal(lr.resolveQueueLane('Magus Ascendant').id, pD.id)
      assert.equal(lr.resolveQueueLane('magus').id, pD.id, 'a unique part of the title')
      assert.equal(lr.resolveQueueLane('delta').id, pD.id, 'the repo folder')
      assert.equal(lr.resolveQueueLane(repoD.replace(/\\/g, '/').toUpperCase()).id, pD.id, 'the repo path, any form')
      assert.equal(lr.resolveQueueLane('Forge Desk').id, pE.id, 'an exact title wins over a longer one')
      assert.throws(() => lr.resolveQueueLane('Forge'), /matches several projects/)
      assert.throws(() => lr.resolveQueueLane('Nope'), /No open project/)
      assert.match((await ql('start', '--lane', 'Nope')).error, /No open project/)

      // Old single-runner status still works: a fresh DB's main lane, with the lane list.
      const fresh = lr.getQueueStatus()
      assert.deepEqual([fresh.status, fresh.alive, fresh.projectId], ['stopped', false, null])
      assert.equal(fresh.lanes!.length, 1, 'only the main lane before any lane ran')

      // Start a lane for Magus Ascendant: a second runner for the same project (= repo) refuses;
      // the main lane starts independently.
      const sD = await ql('start', '--hours', '1', '--lane', 'Magus Ascendant')
      assert.deepEqual([sD.event, sD.lane, sD.laneProject], ['started', pD.id, 'Magus Ascendant'])
      assert.ok(sD.runnerId, 'a runner id')
      assert.match((await ql('start', '--hours', '1', '--lane', 'delta')).error, /lane for “Magus Ascendant”.*only one runner per repo/)
      assert.equal((await ql('start', '--hours', '1')).event, 'started')

      // Status lists every lane; the top-level fields stay the main lane's.
      const st = await ql('status')
      assert.equal(st.projectId, null)
      assert.deepEqual(st.lanes.map((l: any) => [l.projectId, l.projectTitle, l.status]), [
        [null, null, 'idle'],
        [pD.id, 'Magus Ascendant', 'idle']
      ])
      assert.equal((await ql('status', '--lane', 'Magus Ascendant')).projectId, pD.id)

      // Lane filter: the lane takes only its project's tasks; the main lane leaves the lane's project
      // alone, even for a higher-priority task.
      const tD = ltodo(mD.id, 'magus task', 'urgent')
      const tE = ltodo(mE.id, 'forge desk task', 'low')
      let lw = await ql('wait', '--max-seconds', '5')
      assert.deepEqual([lw.event, lw.taskId], ['task', tE.id], 'main lane: not the lane-owned urgent task')
      assert.equal(lr.getTask(tE.id)!.status, 'in_progress', 'claimed: todo -> in_progress')
      lw = await ql('wait', '--max-seconds', '5', '--lane', 'Magus Ascendant')
      assert.deepEqual([lw.event, lw.taskId, lw.laneProject], ['task', tD.id, 'Magus Ascendant'])
      const both = lr.getQueueStatus().lanes!
      assert.deepEqual(both.map((l) => [l.projectId, l.status, l.currentTaskId]), [
        [null, 'running', tE.id],
        [pD.id, 'running', tD.id]
      ], 'two runners working at once, in different repos')
      lr.updateTask(tD.id, { status: 'review' })
      let ld = await ql('done', String(tD.id), '--lane', 'Magus Ascendant')
      assert.deepEqual([ld.taskStatus, ld.next, ld.lane], ['review', 'wait', pD.id])
      assert.equal(lr.getQueueStatus().currentTaskId, tE.id, "the lane's done leaves the main lane alone")
      lr.updateTask(tE.id, { status: 'review' })
      ld = await ql('done', String(tE.id))
      assert.equal(ld.taskStatus, 'review')

      // Per-repo lock: a lane never gets a task in a repo another runner is working in. The lane
      // stops, the main lane takes a Magus task (no lane owns it now), then the lane restarts: its
      // next Magus task waits until the main lane is done in that repo.
      await ql('stop', 'test', '--lane', 'Magus Ascendant')
      const tD2 = ltodo(mD.id, 'magus two', 'high')
      const tD3 = ltodo(mD.id, 'magus three', 'low')
      lw = await ql('wait', '--max-seconds', '5')
      assert.deepEqual([lw.event, lw.taskId], ['task', tD2.id], 'the main lane takes it while no lane owns the project')
      assert.equal((await ql('start', '--hours', '1', '--lane', 'Magus Ascendant')).event, 'started')
      lw = await ql('wait', '--max-seconds', '2', '--lane', 'Magus Ascendant')
      assert.equal(lw.event, 'keep-waiting', 'the main lane is working in that repo')
      assert.equal(lr.getTask(tD3.id)!.status, 'todo')
      lr.updateTask(tD2.id, { status: 'review' })
      await ql('done', String(tD2.id))
      lw = await ql('wait', '--max-seconds', '5', '--lane', 'Magus Ascendant')
      assert.deepEqual([lw.event, lw.taskId], ['task', tD3.id])
      lr.updateTask(tD3.id, { status: 'review' })
      await ql('done', String(tD3.id), '--lane', 'Magus Ascendant')

      // Auto-merge one at a time per repo, different repos in parallel: a merge in Magus's repo holds
      // only the Magus lane; the main lane still gets Forge Desk work; two repos' markers coexist.
      const am = new AutoMergeStore(ldb, lr)
      am.setRunning({ taskId: tD3.id, repoPath: repoD, pid: process.pid, startedAt: new Date().toISOString(), logPath: null })
      am.setRunning({ taskId: tE.id, repoPath: join(session, 'other'), pid: process.ppid, startedAt: new Date().toISOString(), logPath: null })
      assert.equal(am.runningAll().length, 2, 'markers for two repos')
      assert.equal(am.runningIn(repoD)?.taskId, tD3.id)
      const tD4 = ltodo(mD.id, 'magus during merge', 'urgent')
      const tE2 = ltodo(mE.id, 'forge during merge', 'low')
      lw = await ql('wait', '--max-seconds', '2', '--lane', 'Magus Ascendant')
      assert.deepEqual([lw.event, lw.status], ['keep-waiting', `auto-merging #${tD3.id}`])
      lw = await ql('wait', '--max-seconds', '5')
      assert.deepEqual([lw.event, lw.taskId], ['task', tE2.id], 'another repo goes on during the merge')
      lr.updateTask(tE2.id, { status: 'review' })
      await ql('done', String(tE2.id))
      am.clearRunning(process.pid)
      assert.deepEqual(am.runningAll().map((r) => r.taskId), [tE.id], 'clearing one run keeps the other')
      lw = await ql('wait', '--max-seconds', '5', '--lane', 'Magus Ascendant')
      assert.deepEqual([lw.event, lw.taskId], ['task', tD4.id])
      lr.updateTask(tD4.id, { status: 'review' })
      await ql('done', String(tD4.id), '--lane', 'Magus Ascendant')
      am.setRunning(null)
      // An older build's single-object marker is still read.
      ldb.prepare("INSERT INTO app_settings (key, value) VALUES ('autoMerge.running', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify({ taskId: 1, repoPath: repoD, pid: process.pid, startedAt: new Date().toISOString(), logPath: null }))
      assert.equal(am.running()?.taskId, 1)
      am.setRunning(null)

      // Pause: one lane, or every lane (MCP set_queue_paused without a lane).
      lr.setQueuePaused(true, new Date(), pD.id)
      assert.deepEqual(lr.getQueueStatus().lanes!.map((l) => l.paused), [false, true])
      lr.setQueuePaused(true, new Date(), 'all')
      assert.deepEqual(lr.getQueueStatus().lanes!.map((l) => l.status), ['paused', 'paused'])
      lr.setQueuePaused(false, new Date(), 'all')
      assert.deepEqual(lr.getQueueStatus().lanes!.map((l) => l.status), ['idle', 'idle'])

      // A lane's notices name it; stopping a lane leaves the others running.
      const ls = await ql('stop', 'stopped by Matt', '--lane', 'Magus Ascendant')
      assert.equal(ls.notified, 'Queue stopped (Magus Ascendant): stopped by Matt')
      assert.deepEqual(lr.getQueueStatus().lanes!.map((l) => [l.projectId, l.status]), [[null, 'idle'], [pD.id, 'stopped']])

      // Shutdown when done waits for every lane: a lane at its time limit with the switch on doesn't
      // shut down while another lane is alive.
      lr.queueStart(1, { lane: pE.id, shutdownWhenDone: true })
      lr.queueStop('time limit reached', new Date(), pE.id)
      assert.equal(lr.queueShutdownDue(pE.id), false, 'the main lane is still alive')
      lr.queueStop('test', new Date(), null)
      assert.equal(lr.queueShutdownDue(pE.id), true, 'nobody else running')

      // Race: two runner processes claiming from the same queue at once never get the same task.
      const mRace = lr.createTask({ parentId: pE.id, title: 'race' })
      const raceIds = Array.from({ length: 12 }, (_, i) => ltodo(mRace.id, `race ${i}`).id)
      const claimer = join(root, 'claimer.ts')
      writeFileSync(
        claimer,
        `import { TaskRepository, openDatabase } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../src/shared/db/index.ts')).href)}
const db = openDatabase(process.env.FORGE_DESK_DB)
const repo = new TaskRepository(db)
const got = []
for (;;) { const p = repo.queueClaim(); if (!p) break; got.push(p.task.id) }
db.close()
console.log(JSON.stringify(got))
`
      )
      const [a, b] = await Promise.all([1, 2].map(() => run(process.execPath, [claimer], { env: lenv })))
      const ga: number[] = JSON.parse(a.stdout)
      const gb: number[] = JSON.parse(b.stdout)
      assert.deepEqual([...ga, ...gb].sort((x, y) => x - y), raceIds, 'every task claimed exactly once')
      assert.equal(ga.filter((id) => gb.includes(id)).length, 0, 'no task claimed twice')
      for (const id of raceIds) assert.equal(lr.getTask(id)!.status, 'in_progress')

      // "Start all lanes" helper (dry run): one Windows Terminal tab per lane; an alive lane is skipped.
      await ql('start', '--hours', '1', '--lane', 'epsilon')
      const dry = JSON.parse(
        (await run(process.execPath, [resolve(import.meta.dirname, 'start-lanes.ts'), 'Magus Ascendant', 'epsilon', '--hours', '8', '--dry-run'], { env: lenv })).stdout
      )
      assert.equal(dry.event, 'dry-run')
      assert.deepEqual(dry.launches[0].command, [
        'wt', '-w', '0', 'new-tab', '--title', 'Magus Ascendant lane', '-d', 'E:\\Coding',
        'claude', '--remote-control', 'Magus Ascendant lane', '--permission-mode', 'acceptEdits', '/work-queue 8 Magus Ascendant'
      ])
      assert.match(dry.launches[1].skipped, /Forge Desk is already running/)
      assert.match(
        JSON.parse((await run(process.execPath, [resolve(import.meta.dirname, 'start-lanes.ts'), 'Nope', '--dry-run'], { env: lenv }).catch((e) => e)).stdout).error,
        /No open project/
      )

      // The command docs: /work-queue takes a lane, and the subagent accepts the runner's claim.
      const wq = readFileSync(resolve(import.meta.dirname, '../tools/claude-code/work-queue.md'), 'utf8')
      assert.match(wq, /--lane "<lane>"/)
      assert.match(wq, /treat\s+(>\s+)?`in_progress` as the expected status/)
      assert.match(readFileSync(resolve(import.meta.dirname, '../tools/claude-code/next-task.md'), 'utf8'), /`in_progress` when the \/work-queue runner\s+handed it to you/)
      void pE2
    } finally {
      ldb.close()
    }
  }

  // Forge #217: dev runs use their own AppUserModelID, and only a shortcut that starts the stock
  // electron.exe with the installed app's AUMID counts as a stray to remove.
  assert.equal(appUserModelIdFor(true), APP_USER_MODEL_ID)
  assert.equal(APP_USER_MODEL_ID, 'com.forgedesk.app')
  assert.notEqual(appUserModelIdFor(false), APP_USER_MODEL_ID)
  const builderYml = readFileSync(resolve(import.meta.dirname, '..', 'electron-builder.yml'), 'utf8')
  assert.match(builderYml, new RegExp(`^appId: ${APP_USER_MODEL_ID.replace(/\./g, '\\.')}\\b`, 'm'), 'appId matches the AUMID')
  assert.equal(
    isStrayDevShortcut({ target: 'E:\\Coding\\Forge_Desk\\node_modules\\electron\\dist\\electron.exe', appUserModelId: 'com.forgedesk.app' }),
    true
  )
  assert.equal(isStrayDevShortcut({ target: 'E:\\Program Files\\Forge_Desk\\Forge Desk\\Forge Desk.exe', appUserModelId: 'com.forgedesk.app' }), false)
  assert.equal(isStrayDevShortcut({ target: 'C:\\x\\electron.exe', appUserModelId: 'com.other.app' }), false)
  assert.equal(isStrayDevShortcut({ target: 'C:\\x\\electron.exe' }), false)

  // Forge #222: Electron's toast rewrote Programs\Forge Desk.lnk without an icon (blank taskbar icon).
  {
    const exe = 'E:\\Program Files\\Forge_Desk\\Forge Desk\\Forge Desk.exe'
    assert.equal(START_MENU_SHORTCUT_NAME, 'Forge Desk.lnk')
    // Missing → created with our AUMID and the exe's icon.
    const created = startMenuShortcutRepair(null, exe)
    assert.equal(created?.operation, 'create')
    assert.deepEqual(created?.options, {
      target: exe,
      cwd: 'E:\\Program Files\\Forge_Desk\\Forge Desk',
      description: 'Forge Desk',
      icon: exe,
      iconIndex: 0,
      appUserModelId: APP_USER_MODEL_ID
    })
    // The shortcut Electron's toast left on Matt's PC (as shell.readShortcutLink read it): icon only.
    const toastLnk = {
      target: exe,
      cwd: 'E:\\Program Files\\Forge_Desk\\Forge Desk',
      args: '',
      description: 'Forge Desk',
      icon: '',
      iconIndex: 0,
      appUserModelId: 'com.forgedesk.app',
      toastActivatorClsid: '{F9C6C6CC-FE9E-48B2-82D1-D3ECB17AAF62}'
    }
    assert.deepEqual(startMenuShortcutRepair(toastLnk, exe), {
      operation: 'update',
      reason: 'no icon',
      options: { target: exe, icon: exe, iconIndex: 0 }
    })
    // Same exe in another spelling (slashes / case) still counts as ours.
    assert.equal(startMenuShortcutRepair(toastLnk, exe.replace(/\\/g, '/').toUpperCase())?.operation, 'update')
    // A healthy installer shortcut is left alone.
    assert.equal(startMenuShortcutRepair({ ...toastLnk, icon: exe }, exe), null)
    // An icon file that no longer exists, and a wrong AUMID, are repaired.
    const gone = startMenuShortcutRepair({ ...toastLnk, icon: 'C:\\old\\Forge Desk.exe' }, exe, (p) => p === exe)
    assert.equal(gone?.reason, 'icon file missing')
    assert.deepEqual(gone?.options, { target: exe, icon: exe, iconIndex: 0 })
    const aumid = startMenuShortcutRepair({ ...toastLnk, icon: exe, appUserModelId: 'com.forgedesk.app.dev' }, exe)
    assert.deepEqual(aumid, { operation: 'update', reason: 'wrong AppUserModelID', options: { target: exe, appUserModelId: APP_USER_MODEL_ID } })
    assert.equal(startMenuShortcutRepair({ ...toastLnk, appUserModelId: undefined }, exe)?.reason, 'no icon, wrong AppUserModelID')
    // A shortcut with that name that starts something else (another install) is not ours to touch.
    assert.equal(startMenuShortcutRepair({ ...toastLnk, target: 'C:\\Other\\Forge Desk.exe' }, exe), null)
    assert.equal(startMenuShortcutRepair({ ...toastLnk, target: undefined }, exe), null)
    // The window's taskbar identity points at the exe's own icon.
    assert.deepEqual(windowAppDetails(exe), {
      appId: APP_USER_MODEL_ID,
      appIconPath: exe,
      appIconIndex: 0,
      relaunchCommand: `"${exe}"`,
      relaunchDisplayName: 'Forge Desk'
    })
  }

  console.log('queue-smoke: all checks passed')
} finally {
  db.close()
  rmSync(root, { recursive: true, force: true })
}
