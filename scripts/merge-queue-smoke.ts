// Test of the merge queue (Forge #325) against throwaway git repos and a temp database. Part of
// `npm run test:review`. Covers: Merge returns at once (queued, nothing merged yet), two clicks run in
// order (one at a time per repo), different repos in parallel, a failing merge (checks fail) stops
// with its reason and the next one runs, cancelling a queued merge, a duplicate refused, a restart
// mid-merge (checked: merged → merged, not merged → stopped "interrupted") with the rest resuming, an
// auto-merge pipeline taking its turn behind a manual merge (and running it itself), a queued auto
// entry whose process died, progress steps, the "merge stopped" phone alert (once), and (Forge #330)
// no writes / change events while idle, a stale entry with a reused pid recovered; (Forge #339) a merge
// that stops at once on a conflict is already "Stopped: conflict in <file>" when the click returns,
// stays on the card until dismissed, is announced once, and a second Merge offers the resolve action.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskRepository, openDatabase } from '../src/shared/db/index.ts'
import { MergeQueue, ReviewService, mergeQueueLabel } from '../src/shared/review/index.ts'
import { mergeConflictGate, mergeEntryShown, mergeFinishedNotice, mergeQueueFinishedSince } from '../src/shared/review/model.ts'
import { AlertService } from '../src/shared/alerts/index.ts'
import { MemoryKeyStore } from '../src/shared/db/index.ts'

Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })

const root = mkdtempSync(join(tmpdir(), 'forge-merge-queue-'))
const g = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
const write = (dir: string, file: string, text: string): void => writeFileSync(join(dir, file), text)
let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

/** A repo whose check takes `delayMs` and fails when a BREAK file exists. */
function makeRepo(name: string, delayMs = 0): string {
  const dir = join(root, 'Coding', name)
  mkdirSync(dir, { recursive: true })
  g(dir, 'init', '-q', '-b', 'main')
  g(dir, 'config', 'core.autocrlf', 'false')
  write(dir, 'CLAUDE.md', `# ${name}\n\n**Verification commands:** \`node check.mjs\`\n`)
  write(
    dir,
    'check.mjs',
    `import { existsSync } from 'node:fs'\nawait new Promise((r) => setTimeout(r, ${delayMs}))\nif (existsSync('BREAK')) { console.error('check failed: BREAK exists'); process.exit(1) }\nconsole.log('ok')\n`
  )
  write(dir, 'package.json', `{\n  "name": "${name}",\n  "version": "0.1.0"\n}\n`)
  g(dir, 'add', '-A')
  g(dir, 'commit', '-q', '-m', 'init')
  return dir
}
function branch(dir: string, name: string, file: string): string {
  g(dir, 'switch', '-q', '-c', name, 'main')
  write(dir, file, `${name}\n`)
  g(dir, 'add', '-A')
  g(dir, 'commit', '-q', '-m', `work on ${name}`)
  const tip = g(dir, 'rev-parse', '--short', 'HEAD')
  g(dir, 'switch', '-q', 'main')
  return tip
}

const db = openDatabase(join(root, 'queue.db'))
const repo = new TaskRepository(db)
const review = new ReviewService(repo)
const a = makeRepo('alpha', 300)
const b = makeRepo('beta', 300)
const v = repo.createTask({ title: 'V' })
const pa = repo.createTask({ parentId: v.id, title: 'Alpha', repoPath: a })
const pb = repo.createTask({ parentId: v.id, title: 'Beta', repoPath: b })
const ma = repo.createTask({ parentId: pa.id, title: 'mA' })
const mb = repo.createTask({ parentId: pb.id, title: 'mB' })
const inReview = (parent: number, dir: string, title: string, file: string) => {
  const name = `claude/task-${title.toLowerCase().replace(/\W+/g, '-')}`
  const tip = branch(dir, name, file)
  const t = repo.createTask({ parentId: parent, title, assignee: 'claude-code' })
  repo.addNote(t.id, `## Done: ${title}\n**Repo:** \`${dir}\` · **Branch:** \`${name}\` · **Commit:** \`${tip}\`\n`, 'claude-code')
  repo.updateTask(t.id, { status: 'review' })
  return { id: t.id, tip, name }
}
let changes = 0
const finished: string[] = []
const q = new MergeQueue({ db, tasks: repo, review, onChange: () => changes++, onFinished: (e) => finished.push(`${e.taskId}:${e.status}`) })
const mainLog = (dir: string): string[] => g(dir, 'log', '--format=%s', 'main').split('\n')

try {
  console.log('merge-queue-smoke')
  const t1 = inReview(ma.id, a, 'One', 'one.txt')
  const t2 = inReview(ma.id, a, 'Two', 'two.txt')
  const t3 = inReview(mb.id, b, 'Three', 'three.txt')

  await test('Merge returns at once: queued, nothing merged yet; a duplicate is refused', () => {
    const before = g(a, 'rev-parse', 'main')
    const t0 = Date.now()
    const e1 = q.enqueue(t1.id, t1.tip)
    assert.ok(Date.now() - t0 < 500, 'enqueue is quick')
    assert.deepEqual([e1.status, e1.source], ['queued', 'manual'])
    assert.equal(g(a, 'rev-parse', 'main'), before, 'nothing merged by enqueue')
    assert.throws(() => q.enqueue(t1.id, t1.tip), /already in the merge queue/)
    const e2 = q.enqueue(t2.id, t2.tip)
    q.enqueue(t3.id, t3.tip)
    assert.equal(mergeQueueLabel(e1, q.view().entries), 'Queued (1st)')
    assert.equal(mergeQueueLabel(e2, q.view().entries), 'Queued (2nd)')
    assert.equal(q.view().active, 3)
    assert.ok(changes >= 3, 'every change is announced')
  })

  await test('one at a time per repo, in click order; different repos in parallel; progress steps', async () => {
    const runs = q.pump()
    assert.equal(runs.length, 2, 'alpha #1 and beta #3 start together; alpha #2 waits')
    const view = q.view().entries
    assert.equal(view.find((e) => e.taskId === t1.id)!.status, 'running')
    assert.equal(view.find((e) => e.taskId === t2.id)!.status, 'queued')
    assert.equal(view.find((e) => e.taskId === t3.id)!.status, 'running')
    assert.equal(q.pump().length, 0, 'pumping again starts nothing new while they run')
    const steps = new Set<string>()
    const watch = setInterval(() => {
      for (const e of q.view().entries) if (e.step) steps.add(e.step)
    }, 20)
    await Promise.all(runs)
    clearInterval(watch)
    assert.ok([...steps].some((s) => s === 'running node check.mjs'), [...steps].join(', '))
    await Promise.all(q.pump()) // now #2
    assert.deepEqual(q.view().entries.map((e) => [e.taskId, e.status]), [
      [t1.id, 'merged'],
      [t2.id, 'merged'],
      [t3.id, 'merged']
    ])
    const order = mainLog(a).filter((m) => m.startsWith('Merge claude/'))
    assert.deepEqual(order, [`Merge claude/task-two (Forge #${t2.id}: Two)`, `Merge claude/task-one (Forge #${t1.id}: One)`], 'one merged before two')
    assert.equal(repo.getTask(t1.id)!.status, 'done')
    assert.equal(mergeQueueLabel(q.forTask(t1.id)!, q.view().entries), 'Merged ✓')
    assert.ok(q.forTask(t1.id)!.result?.mergeCommit)
  })

  await test('a failing merge stops with its reason and the next one runs; cancel a queued one', async () => {
    const bad = inReview(ma.id, a, 'Breaks', 'BREAK')
    const good = inReview(ma.id, a, 'After', 'after.txt')
    const later = inReview(ma.id, a, 'Cancel me', 'cancel.txt')
    q.enqueue(bad.id, bad.tip)
    q.enqueue(good.id, good.tip)
    const c = q.enqueue(later.id, later.tip)
    assert.equal(q.cancel(c.id).status, 'cancelled')
    assert.throws(() => q.cancel(c.id), /already finished/)
    await Promise.all(q.pump())
    const e = q.forTask(bad.id)!
    assert.equal(e.status, 'stopped')
    assert.match(mergeQueueLabel(e, q.view().entries), /^Stopped: node check\.mjs failed/)
    assert.equal(repo.getTask(bad.id)!.status, 'review', 'stays in Review')
    await Promise.all(q.pump())
    assert.equal(q.forTask(good.id)!.status, 'merged', 'the next one ran')
    assert.equal(q.forTask(later.id)!.status, 'cancelled')
    assert.equal(repo.getTask(later.id)!.status, 'review')
  })

  await test('Forge #330: an idle pump writes nothing and announces nothing; a stale entry with a reused pid is recovered', async () => {
    const value = (): string => (db.prepare("SELECT value FROM app_settings WHERE key = 'mergeQueue'").get() as { value: string }).value
    const before = value()
    const c0 = changes
    for (let i = 0; i < 5; i++) assert.equal(q.pump().length, 0)
    assert.equal(changes, c0, 'no change event while nothing happens')
    assert.equal(value(), before, 'no write while nothing happens')
    // A "running" entry whose pid is alive (reused by an unrelated process) but started 4 h ago.
    const s1 = inReview(mb.id, b, 'Stale pid', 'stale.txt')
    const e = q.enqueue(s1.id, s1.tip)
    const raw = JSON.parse(value())
    for (const x of raw.entries) if (x.id === e.id) Object.assign(x, { status: 'running', ownerPid: 31337, startedAt: new Date(Date.now() - 4 * 3600_000).toISOString() })
    db.prepare("UPDATE app_settings SET value = ? WHERE key = 'mergeQueue'").run(JSON.stringify(raw))
    const other = new MergeQueue({ db, tasks: repo, review, pid: 888, alive: () => true })
    assert.equal(other.recover(), 1, 'too old to still be running')
    assert.equal(other.forTask(s1.id)!.status, 'stopped')
    assert.equal(other.recover(), 0)
  })

  await test('the queue survives a restart: a mid-run merge is checked, the rest resume', async () => {
    const x = inReview(mb.id, b, 'Was running', 'x.txt')
    const y = inReview(mb.id, b, 'Was merged', 'y.txt')
    const z = inReview(mb.id, b, 'Waiting', 'z.txt')
    // A previous app (pid 4242, now gone) was running x (not merged) and y (already merged), z waited.
    const ex = q.enqueue(x.id, x.tip)
    const ey = q.enqueue(y.id, y.tip)
    q.enqueue(z.id, z.tip)
    g(b, 'merge', '-q', '--no-ff', '-m', 'merged by hand', y.name)
    const raw = JSON.parse((db.prepare("SELECT value FROM app_settings WHERE key = 'mergeQueue'").get() as { value: string }).value)
    for (const e of raw.entries) if (e.id === ex.id || e.id === ey.id) Object.assign(e, { status: 'running', ownerPid: 4242, startedAt: new Date().toISOString() })
    db.prepare("UPDATE app_settings SET value = ? WHERE key = 'mergeQueue'").run(JSON.stringify(raw))

    const restarted = new MergeQueue({ db, tasks: repo, review, pid: 777, alive: (pid) => pid === 777 })
    assert.equal(restarted.recover(), 2)
    assert.equal(restarted.forTask(x.id)!.status, 'stopped')
    assert.match(restarted.forTask(x.id)!.message ?? '', /Interrupted/)
    assert.equal(restarted.forTask(y.id)!.status, 'merged')
    await Promise.all(restarted.pump())
    assert.equal(restarted.forTask(z.id)!.status, 'merged', 'the rest resumed')
  })

  await test('auto-merge shares the queue: it waits behind a manual merge and runs it itself; a dead pipeline frees the line', async () => {
    const manual = inReview(ma.id, a, 'Manual first', 'm1.txt')
    const auto = inReview(ma.id, a, 'Auto second', 'a2.txt')
    q.enqueue(manual.id, manual.tip)
    // The pipeline (another process: its own MergeQueue) acquires: the manual merge ahead runs first.
    // (a live process: this test's own pid, so the app's queue sees it alive)
    const pipelineQ = new MergeQueue({ db, tasks: repo, review, sleep: () => new Promise((r) => setTimeout(r, 10)) })
    const mine = await pipelineQ.acquire(auto.id, auto.tip, { pollMs: 10 })
    assert.equal(pipelineQ.forTask(manual.id)!.status, 'merged', 'the manual merge ahead ran first')
    assert.deepEqual([mine.status, mine.source], ['running', 'auto'])
    // While the pipeline holds the repo, the app's pump starts nothing there.
    const third = inReview(ma.id, a, 'Manual third', 'm3.txt')
    q.enqueue(third.id, third.tip)
    assert.equal(q.pump().length, 0, 'waits for the running auto merge')
    const m = await review.merge(auto.id, auto.tip, { auto: true, queued: true })
    assert.equal(m.outcome, 'merged')
    pipelineQ.done(mine.id, m)
    await Promise.all(q.pump())
    assert.equal(q.forTask(third.id)!.status, 'merged', 'then the next manual merge')
    const order = mainLog(a).filter((s) => /Manual first|Auto second|Manual third/.test(s))
    assert.deepEqual(order.reverse().map((s) => s.replace(/.*: /, '').replace(')', '')), ['Manual first', 'Auto second', 'Manual third'])

    // A queued auto entry whose pipeline died stops; the line moves on.
    const ghost = inReview(mb.id, b, 'Ghost auto', 'g.txt')
    const after = inReview(mb.id, b, 'After ghost', 'ag.txt')
    const gq = new MergeQueue({ db, tasks: repo, review, pid: 5555 })
    gq.enqueue(ghost.id, ghost.tip, 'auto', 5555)
    q.enqueue(after.id, after.tip)
    // (the pipeline's pid 5555 counts as alive here; the real check would depend on what runs on the PC)
    const liveQ = new MergeQueue({ db, tasks: repo, review, alive: () => true })
    assert.equal(liveQ.pump().length, 0, 'waits while the pipeline is alive')
    const appQ = new MergeQueue({ db, tasks: repo, review, alive: (pid) => pid !== 5555 })
    await Promise.all(appQ.pump())
    assert.match(appQ.forTask(ghost.id)!.message ?? '', /auto-merge process ended/)
    assert.equal(appQ.forTask(after.id)!.status, 'merged')
  })

  await test('Forge #339: a merge that stops at once on a conflict is visible, announced once, and Merge again offers the resolve action', async () => {
    // main and the branch both change the same file.
    write(a, 'shared.txt', 'base\n')
    g(a, 'add', '-A')
    g(a, 'commit', '-q', '-m', 'shared base')
    const c = inReview(ma.id, a, 'Conflicting', 'shared.txt')
    write(a, 'shared.txt', 'main side\n')
    g(a, 'commit', '-q', '-am', 'main side')
    const before = g(a, 'rev-parse', 'main')
    const e = q.enqueue(c.id, c.tip)
    const notices = { seenActive: new Set<number>(), watched: new Set<number>(), announced: new Set<number>() }
    const runs = q.pump()
    // What the app's Merge click answers with (one tick after the pump): already stopped, not "Queued (1st)".
    await new Promise((r) => setImmediate(r))
    assert.equal(q.get(e.id)!.status, 'stopped', 'a conflict stops before the click returns')
    await Promise.all(runs)
    assert.equal(g(a, 'rev-parse', 'main'), before, 'main untouched')
    assert.equal(repo.getTask(c.id)!.status, 'review')
    const stopped = q.forTask(c.id)!
    assert.equal(stopped.result?.outcome, 'conflict')
    assert.equal(mergeQueueLabel(stopped, q.view().entries), 'Stopped: conflict in shared.txt')
    assert.match(stopped.message ?? '', /^Conflict in shared\.txt\. The merge was aborted; main is unchanged\.$/)
    assert.ok(mergeEntryShown(stopped), 'the card shows it')
    assert.deepEqual(mergeFinishedNotice(stopped), { kind: 'error', text: `Merge of #${c.id} Conflicting stopped: conflict in shared.txt.` })
    // The sidebar announces it once (the dialog watched it), never twice.
    notices.watched.add(e.id)
    assert.deepEqual(mergeQueueFinishedSince(q.view().entries, notices).map((x) => x.id), [e.id])
    assert.deepEqual(mergeQueueFinishedSince(q.view().entries, notices), [])
    // Old results seen on a first load are not announced.
    const fresh = { seenActive: new Set<number>(), watched: new Set<number>(), announced: new Set<number>() }
    assert.deepEqual(mergeQueueFinishedSince(q.view().entries, fresh), [], 'nothing old is announced')
    // Merge again: the dialog shows the conflict and offers "Ask Claude Code to resolve".
    assert.deepEqual(mergeConflictGate(stopped, c.tip), { files: ['shared.txt'], lastStopped: true })
    assert.deepEqual(mergeConflictGate(stopped, review.status(c.id).tip), { files: ['shared.txt'], lastStopped: true })
    assert.equal(mergeConflictGate(stopped, 'abcdef0123'), null, 'the branch moved (fixed): merge normally')
    assert.deepEqual(mergeConflictGate(null, c.tip, ['x.ts']), { files: ['x.ts'], lastStopped: false }, 'predicted conflicts too')
    const fix = review.requestConflictFix(c.id, stopped.result!.conflicts)
    assert.match(fix.title, /^Resolve merge conflicts: #\d+ Conflicting$/)
    // Dismiss: off the card (the panel keeps it), and no longer gates a new Merge.
    assert.throws(() => q.dismiss(999_999), /not found/)
    assert.ok(q.dismiss(e.id).dismissedAt)
    assert.equal(mergeEntryShown(q.forTask(c.id)), false)
    assert.equal(mergeConflictGate(q.forTask(c.id), c.tip), null)
    assert.ok(q.view().entries.some((x) => x.id === e.id), 'still listed in the Merge queue panel')
    const pending = inReview(mb.id, b, 'Not finished', 'nf.txt')
    const pe = q.enqueue(pending.id, pending.tip)
    assert.throws(() => q.dismiss(pe.id), /hasn’t finished/)
    // Seen queued, then finished: announced as well.
    const seen = { seenActive: new Set<number>(), watched: new Set<number>(), announced: new Set<number>() }
    mergeQueueFinishedSince(q.view().entries, seen)
    await Promise.all(q.pump())
    assert.equal(q.forTask(pending.id)!.status, 'merged')
    assert.deepEqual(mergeQueueFinishedSince(q.view().entries, seen).map((x) => x.id), [pe.id])
  })

  await test('a stopped Review-page merge sends one phone alert', async () => {
    const sent: string[] = []
    const store = new MemoryKeyStore()
    // A fixed weekday noon (Pacific), so quiet hours never hold the alert back.
    let clock = new Date('2026-11-25T20:00:00Z').getTime()
    const alerts = new AlertService({
      db,
      tasks: repo,
      autoMergeLog: () => [],
      store,
      now: () => new Date(clock),
      sender: async (req) => {
        sent.push(req.body)
        return { status: 200 }
      }
    })
    await alerts.saveConfig({ server: 'https://ntfy.sh', topic: 'forge-desk-test-topic-0123456789' })
    await alerts.tick() // first scan: remembers what is there
    const bad = inReview(mb.id, b, 'Alert me', 'BREAK')
    q.enqueue(bad.id, bad.tip)
    await Promise.all(q.pump())
    assert.equal(q.forTask(bad.id)!.status, 'stopped')
    const r = await alerts.tick()
    assert.match(String(r.sent ?? sent.at(-1) ?? ''), new RegExp(`#${bad.id} Alert me merge stopped: node check\\.mjs failed`))
    const again = await alerts.tick()
    assert.equal(again.sent ?? null, null, 'only once')
  })

  console.log(`merge-queue-smoke: ${passed} passed`)
} finally {
  db.close()
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // a worktree file may still be locked on Windows; the temp folder is cleaned up later
  }
}
