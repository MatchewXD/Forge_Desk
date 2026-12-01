// Phone alerts (Forge #315): AlertService against a temp database, a fake clock, an in-memory
// "Credential Manager" and a fake HTTP sender. Never contacts ntfy or any other server.
//   npm run test:alerts
// Covers: nothing sent until a topic is saved; topic/server validation; the Send test button;
// exactly one alert per event (auto-merge waiting for Matt, a task set to blocked, the queue
// stopping / hitting its blocked streak / dying), none for an auto-fixed run; grouping within a
// minute; quiet hours delay to the morning; per-kind switches; the evening summary (off by
// default); no secrets / links / code in a body; the 200-character cap; failed sends retried
// then dropped; two services (app + queue runner) on one DB never send an event twice.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryKeyStore, TaskRepository, openDatabase } from '../src/shared/db/index.ts'
import { AutoMergeStore } from '../src/shared/review/index.ts'
import {
  ALERT_MAX_CHARS,
  ALERT_TEST_MESSAGE,
  AlertService,
  blockedReason,
  buildAlertMessage,
  isQuietTime,
  plainStopReason,
  scrubAlertText,
  suggestTopicName,
  validateServer,
  validateTopic,
  alertClickUrl,
  validatePhoneAppUrl,
  type AlertSender
} from '../src/shared/alerts/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-alerts-'))
const TOPIC = 'forge-desk-secrettopic7x9k2m'
const SECRET = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'

let clock = new Date('2026-11-27T20:00:00Z') // 12:00 PM Pacific
const now = (): Date => new Date(clock.getTime())
const advance = (seconds: number): void => {
  clock = new Date(clock.getTime() + seconds * 1000)
}

const sent: { url: string; body: string; title: string; click?: string }[] = []
let failNext = 0
const sender: AlertSender = async (req) => {
  if (failNext > 0) {
    failNext--
    throw new Error(`connect ECONNREFUSED ${req.url}`)
  }
  sent.push({ url: req.url, body: req.body, title: req.title, ...(req.click ? { click: req.click } : {}) })
  return { status: 200 }
}
const take = (): string[] => sent.splice(0).map((s) => s.body)

try {
  // ---------- pure helpers ----------
  assert.equal(validateTopic('short'), 'Use a long random topic name (12+ characters): anyone who knows it can read your alerts')
  assert.match(validateTopic('has spaces in it!') ?? '', /letters, digits/)
  assert.equal(validateTopic(TOPIC), null)
  assert.equal(validateServer('https://ntfy.sh'), null)
  assert.equal(validateServer('http://localhost:8080'), null)
  assert.ok(validateServer('http://ntfy.sh'))
  assert.ok(validateServer('https://ntfy.sh/?x=1'))
  const t1 = suggestTopicName()
  const t2 = suggestTopicName()
  assert.match(t1, /^forge-desk-[a-z2-9]{20}$/)
  assert.notEqual(t1, t2)
  assert.equal(validateTopic(t1), null)
  assert.equal(plainStopReason('money'), 'safety check said money')
  assert.equal(plainStopReason('delete-data'), 'safety check said deleting data')
  assert.equal(plainStopReason('manual policy'), 'manual merge policy')
  const scrubbed = scrubAlertText(`key: ${SECRET} see https://ntfy.sh/${TOPIC}?auth=abc and \`\`\`diff\n+const x = 1\n\`\`\``)
  assert.ok(!scrubbed.includes(SECRET) && !scrubbed.includes(TOPIC) && !scrubbed.includes('const x'), scrubbed)
  assert.equal(blockedReason('Blocked by /work-queue: the repo `E:/x` has uncommitted changes (a.ts). Commit them.'), 'the repo E:/x has uncommitted changes (a.ts)')
  const many = Array.from({ length: 20 }, (_, i) => ({ kind: 'blocked' as const, text: `#${i} Some long task title here blocked: reason`, at: clock.toISOString() }))
  assert.ok(buildAlertMessage(many).length <= ALERT_MAX_CHARS)
  assert.match(buildAlertMessage(many), /^20 alerts: /)
  const pac = { quietHours: true, quietStart: '23:00', quietEnd: '07:00', timeZone: 'America/Los_Angeles' }
  assert.equal(isQuietTime(new Date('2026-11-28T07:30:00Z'), pac), true) // 11:30 PM PST
  assert.equal(isQuietTime(new Date('2026-11-28T14:59:00Z'), pac), true) // 6:59 AM
  assert.equal(isQuietTime(new Date('2026-11-28T15:00:00Z'), pac), false) // 7:00 AM
  assert.equal(isQuietTime(new Date('2026-11-27T20:00:00Z'), pac), false) // noon
  assert.equal(isQuietTime(new Date('2026-11-28T07:30:00Z'), { ...pac, quietHours: false }), false)

  // ---------- service ----------
  const dbPath = join(dir, 'alerts.db')
  const db = openDatabase(dbPath)
  const repo = new TaskRepository(db)
  const autoMerge = new AutoMergeStore(db, repo)
  const store = new MemoryKeyStore()
  const alerts = new AlertService({ db, tasks: repo, autoMergeLog: () => autoMerge.log(), store, sender, now })

  const vision = repo.createTask({ title: 'Together Forge' })
  const project = repo.createTask({ parentId: vision.id, title: 'Forge Desk', repoPath: join(dir, 'repo') })
  const milestone = repo.createTask({ parentId: project.id, title: 'Work queue' })
  const task = (title: string, extra: Record<string, unknown> = {}) =>
    repo.createTask({ parentId: milestone.id, title, assignee: 'claude-code', ...extra })
  const block = (id: number, note: string): void => {
    repo.addNote(id, note, 'claude-code')
    repo.updateTask(id, { status: 'blocked' })
  }

  // Already blocked before alerts ever ran: never replayed.
  const old = task('Old blocked thing')
  block(old.id, 'Blocked: long ago.')

  // Not set up: nothing is sent, nothing piles up.
  await alerts.tick()
  const early = task('Blocked before setup')
  block(early.id, 'Blocked: before setup.')
  assert.equal((await alerts.tick()).waiting, 'nothing')
  assert.equal(sent.length, 0)

  // Send test without a topic → a clear error; bad topic refused; a good one saved in the store only.
  assert.deepEqual(await alerts.sendTest(), { ok: false, error: 'No ntfy topic saved yet' })
  await assert.rejects(alerts.saveConfig({ server: 'https://ntfy.sh', topic: 'abc' }), /12\+ characters/)
  await assert.rejects(alerts.saveConfig({ server: 'ftp://ntfy.sh', topic: TOPIC }), /https/)
  // Test of unsaved values works before saving.
  assert.deepEqual(await alerts.sendTest({ server: 'https://ntfy.sh/', topic: TOPIC }), { ok: true })
  assert.deepEqual(sent.splice(0), [{ url: `https://ntfy.sh/${TOPIC}`, body: ALERT_TEST_MESSAGE, title: 'Forge Desk' }])
  const ov = await alerts.saveConfig({ server: 'https://ntfy.sh/', topic: ` ${TOPIC} ` })
  assert.equal(ov.settings.configured, true)
  assert.equal(ov.topicHint, TOPIC.slice(-4))
  assert.equal(JSON.stringify(ov).includes(TOPIC), false, 'the overview never carries the topic')
  assert.deepEqual(JSON.parse((await store.get())!), { server: 'https://ntfy.sh', topic: TOPIC })
  const appRows = db.prepare('SELECT key, value FROM app_settings').all() as { key: string; value: string }[]
  assert.equal(appRows.some((r) => r.value.includes(TOPIC)), false, 'the topic is never in the DB')
  // Test button with the saved topic.
  assert.deepEqual(await alerts.sendTest(), { ok: true })
  assert.deepEqual(take(), [ALERT_TEST_MESSAGE])
  // Test errors never echo the topic / URL.
  failNext = 1
  const failed = await alerts.sendTest()
  assert.equal(failed.ok, false)
  assert.ok(!failed.error!.includes(TOPIC) && !failed.error!.includes('ntfy.sh/'), failed.error ?? '')
  // Test sends ignore quiet hours.
  const noon = clock
  clock = new Date('2026-11-28T08:00:00Z') // midnight Pacific
  assert.deepEqual(await alerts.sendTest(), { ok: true })
  assert.equal(take().length, 1)
  clock = noon

  // ---------- a task set to blocked: exactly one alert, no secrets ----------
  const b1 = task('Aim bar')
  block(b1.id, `Blocked: the key ${SECRET} leaked at https://example.com/x?token=${SECRET} in \`src/a.ts\`.\n\n\`\`\`\ncode here\n\`\`\``)
  let r = await alerts.tick()
  assert.equal(r.sent, `#${b1.id} Aim bar blocked: the key [hidden] leaked at [link] in src/a.ts`)
  for (const body of [r.sent!]) {
    assert.ok(!body.includes(SECRET) && !body.includes('example.com') && !body.includes('code here'))
    assert.ok(body.length <= ALERT_MAX_CHARS)
  }
  assert.equal(take().length, 1)
  advance(120)
  assert.equal((await alerts.tick()).waiting, 'nothing', 'no repeat for the same blocked task')
  assert.equal(sent.length, 0)
  // Old and pre-setup blocks were never sent.
  // Unblocked and blocked again = a new event.
  repo.updateTask(b1.id, { status: 'todo' })
  await alerts.tick()
  block(b1.id, 'Blocked: again.')
  assert.equal((await alerts.tick()).sent, `#${b1.id} Aim bar blocked: again`)
  take()

  // ---------- grouping: events within a minute of the last alert go out together ----------
  advance(10)
  const g1 = task('First')
  const g2 = task('Second')
  block(g1.id, 'Blocked: one.')
  assert.equal((await alerts.tick()).waiting, 'grouping')
  advance(20)
  block(g2.id, 'Blocked: two.')
  assert.equal((await alerts.tick()).waiting, 'grouping')
  assert.equal(sent.length, 0)
  advance(40)
  r = await alerts.tick()
  assert.equal(r.sent, `2 alerts: #${g1.id} First blocked: one; #${g2.id} Second blocked: two`)
  assert.equal(take().length, 1)

  // ---------- auto-merge waiting for Matt ----------
  advance(120)
  const w = task('Aim bar polish', { status: 'review' })
  const entryBase = {
    taskId: w.id,
    taskTitle: w.title,
    projectTitle: 'Forge Desk',
    repoPath: join(dir, 'repo'),
    branch: 'claude/task-x',
    baseBranch: 'main',
    summary: 'x',
    reviewerVerdict: 'PASS' as const,
    reviewerNoteId: null,
    hadMigration: false,
    backupPath: null,
    mergeCommit: null,
    version: null,
    build: null
  }
  autoMerge.addEntry({ ...entryBase, outcome: 'manual', reasons: ['touches money data or code (src/money/x.ts)'], shortReasons: ['money'] }, now())
  r = await alerts.tick()
  assert.equal(r.sent, `#${w.id} Aim bar polish waiting: safety check said money`)
  assert.ok(!r.sent!.includes('src/money'))
  take()
  advance(120)
  assert.equal((await alerts.tick()).waiting, 'nothing')
  // An auto-fixed fallback doesn't wait for Matt: no alert. A merged run: no alert.
  autoMerge.addEntry({ ...entryBase, outcome: 'manual', reasons: ['reviewer concern'], shortReasons: ['reviewer concern'], autoFixTaskId: 999 }, now())
  autoMerge.addEntry({ ...entryBase, outcome: 'merged', reasons: [] }, now())
  assert.equal((await alerts.tick()).waiting, 'nothing')
  assert.equal(sent.length, 0)
  // An older entry without short reasons falls back to its first reason, scrubbed.
  autoMerge.addEntry({ ...entryBase, outcome: 'manual', reasons: [`the merge policy for Forge Desk is manual ${SECRET}`] }, now())
  r = await alerts.tick()
  assert.ok(r.sent!.startsWith(`#${w.id} Aim bar polish waiting: the merge policy for Forge Desk is manual`), r.sent!)
  assert.ok(!r.sent!.includes(SECRET))
  take()

  // ---------- the work queue: stop, blocked streak, death ----------
  advance(120)
  repo.queueStart(4, { now: now() })
  await alerts.tick()
  repo.queueStop('3 tasks in a row ended blocked', now())
  r = await alerts.tick()
  assert.equal(r.sent, 'Work queue stopped: 3 tasks in a row ended blocked')
  take()
  advance(120)
  assert.equal((await alerts.tick()).waiting, 'nothing', 'one alert per stop')
  // A new session that stops again alerts again.
  advance(1)
  repo.queueStart(4, { now: now() })
  advance(60)
  repo.queueStop('time limit reached', now())
  assert.equal((await alerts.tick()).sent, 'Work queue stopped: time limit reached')
  take()
  // Dies: no heartbeat for 20+ min while a todo task waits. Not at 19 min; once at 21.
  advance(120)
  repo.queueStart(4, { now: now() })
  const waiting = task('Waiting for the queue')
  advance(19 * 60)
  assert.equal((await alerts.tick()).waiting, 'nothing')
  advance(2 * 60)
  r = await alerts.tick()
  assert.match(r.sent ?? '', /^Work queue not responding \(no heartbeat for 21 min\), \d+ tasks? waiting: restart \/work-queue$/)
  take()
  advance(30 * 60)
  assert.equal((await alerts.tick()).waiting, 'nothing', 'one alert per dead session')
  // Forge #327: a runner on a long task can't heartbeat (its subagent works): no alarm at 25 min or
  // 3 h while todo work waits; only once the repository calls it dead (past 4 h on a task).
  {
    advance(120)
    repo.queueStart(4, { now: now(), force: true })
    const long = task('A long task')
    task('Waiting behind the long task')
    repo.queueBegin(long.id, now())
    advance(25 * 60)
    assert.equal((await alerts.tick()).waiting, 'nothing', 'busy on a 25-minute task is not dead')
    advance(3 * 3600)
    assert.equal((await alerts.tick()).waiting, 'nothing', 'still within the 4 h running limit')
    advance(40 * 60)
    r = await alerts.tick()
    assert.match(r.sent ?? '', /^Work queue not responding \(no heartbeat for \d+ min\), \d+ tasks? waiting: restart \/work-queue$/)
    take()
    repo.queueEnd(long.id, now())
    repo.updateTask(long.id, { status: 'done' })
  }
  // Not dead when nothing waits.
  repo.updateTask(waiting.id, { status: 'done' })
  for (const t of repo.listTasks({ status: 'todo' })) repo.updateTask(t.id, { status: 'done' })
  repo.queueStart(4, { now: now(), force: true })
  advance(25 * 60)
  assert.equal((await alerts.tick()).waiting, 'nothing')
  repo.queueStop('stopped by the session', now())
  // A project lane (Forge #310) alerts on its own, named, once per session; the main lane's state is separate.
  {
    advance(120)
    const lv = repo.createTask({ title: 'Lane vision' })
    const lp = repo.createTask({ parentId: lv.id, title: 'Magus Ascendant', repoPath: 'E:\Coding\LaneRepo' })
    repo.queueStart(4, { now: now(), lane: lp.id })
    await alerts.tick()
    advance(60)
    repo.queueStop('time limit reached', now(), lp.id)
    r = await alerts.tick()
    assert.equal(r.sent, 'Work queue (Magus Ascendant) stopped: time limit reached')
    take()
    advance(120)
    assert.equal((await alerts.tick()).waiting, 'nothing', 'one alert per lane stop')
    repo.deleteTask(lv.id)
  }
  await alerts.tick()
  take()

  // ---------- quiet hours: queued at night, sent once in the morning ----------
  clock = new Date('2026-11-28T07:30:00Z') // 11:30 PM Pacific
  const q1 = task('Night owl')
  block(q1.id, 'Blocked: at night.')
  assert.equal((await alerts.tick()).waiting, 'quiet')
  advance(3 * 3600) // 2:30 AM
  assert.equal((await alerts.tick()).waiting, 'quiet')
  assert.equal(sent.length, 0)
  assert.equal((await alerts.overview()).pending, 1)
  clock = new Date('2026-11-28T15:05:00Z') // 7:05 AM
  r = await alerts.tick()
  assert.equal(r.sent, `#${q1.id} Night owl blocked: at night`)
  assert.equal(take().length, 1)
  assert.equal((await alerts.tick()).waiting, 'nothing')

  // ---------- per-kind switches and the master switch ----------
  advance(120)
  alerts.saveSettings({ kinds: { blocked: false } as never })
  assert.equal(alerts.settings().kinds.waiting, true, 'other kinds keep their value')
  const off = task('Switched off')
  block(off.id, 'Blocked: nobody hears.')
  assert.equal((await alerts.tick()).waiting, 'nothing')
  alerts.saveSettings({ kinds: { ...alerts.settings().kinds, blocked: true } })
  assert.equal((await alerts.tick()).waiting, 'nothing', 'a block seen while off is not replayed')
  alerts.saveSettings({ enabled: false })
  const off2 = task('Master off')
  block(off2.id, 'Blocked: off.')
  assert.equal((await alerts.tick()).waiting, 'nothing')
  alerts.saveSettings({ enabled: true })
  assert.throws(() => alerts.saveSettings({ quietStart: '25:00' }), /time like/)
  assert.equal(sent.length, 0)

  // ---------- evening summary: off by default, once a day ----------
  clock = new Date('2026-11-29T02:30:00Z') // 6:30 PM Pacific, Nov 28
  assert.equal(alerts.settings().kinds.summary, false)
  assert.equal((await alerts.tick()).waiting, 'nothing')
  clock = new Date('2026-11-30T02:10:00Z') // 6:10 PM, Nov 29
  alerts.saveSettings({ kinds: { ...alerts.settings().kinds, summary: true } })
  autoMerge.addEntry({ ...entryBase, outcome: 'merged', reasons: [] }, now())
  r = await alerts.tick()
  assert.match(r.sent ?? '', /^Today: 1 merged, \d+ waiting for you in Review, \d+ blocked$/)
  take()
  advance(3600)
  assert.equal((await alerts.tick()).waiting, 'nothing', 'one summary a day')

  // ---------- failed sends: retried, then dropped after 3 attempts ----------
  advance(120)
  const f = task('Flaky network')
  failNext = 1
  block(f.id, 'Blocked: net.')
  r = await alerts.tick()
  assert.equal(r.waiting, 'failed')
  assert.ok(!r.error!.includes(TOPIC))
  assert.equal((await alerts.overview()).pending, 1)
  advance(61)
  assert.equal((await alerts.tick()).sent, `#${f.id} Flaky network blocked: net`)
  take()
  advance(120)
  const f2 = task('Never delivered')
  block(f2.id, 'Blocked: down.')
  failNext = 3
  for (let i = 0; i < 3; i++) {
    assert.equal((await alerts.tick()).waiting, 'failed')
    advance(61)
  }
  assert.equal((await alerts.overview()).pending, 0)
  assert.ok((await alerts.overview()).lastError)
  assert.equal(sent.length, 0)

  // ---------- Forge #358: "ready for review" (off by default) + a link to the phone's Review tab ----------
  advance(120)
  const rv1 = task('Phone review one')
  repo.updateTask(rv1.id, { status: 'review' })
  await alerts.tick()
  assert.equal(sent.length, 0, 'review alerts are off by default')
  alerts.saveSettings({ kinds: { ...alerts.settings().kinds, review: true } })
  assert.throws(() => alerts.saveSettings({ phoneAppUrl: 'http://example.com' }), /https/)
  assert.throws(() => alerts.saveSettings({ phoneAppUrl: 'https://example.com/?t=1' }), /plain address/)
  assert.equal(alerts.saveSettings({ phoneAppUrl: ' https://forge-desk.example.app/ ' }).phoneAppUrl, 'https://forge-desk.example.app')
  advance(120)
  const rv2 = task('Phone review two')
  repo.updateTask(rv2.id, { status: 'review' })
  await alerts.tick()
  const uid2 = (db.prepare('SELECT uid FROM tasks WHERE id = ?').get(rv2.id) as { uid: string }).uid
  assert.deepEqual(
    sent.splice(0).map((x) => [x.body, x.click]),
    [[`#${rv2.id} Phone review two is ready for review`, `https://forge-desk.example.app/#review/${uid2}`]],
    'one alert for the new one (the earlier one is not replayed), opening it on the phone; the body has no link'
  )
  assert.equal(alertClickUrl('', [{ kind: 'review', text: 'x', at: '', taskUid: uid2 }]), null)
  assert.equal(alertClickUrl('https://a.example', [{ kind: 'queue', text: 'x', at: '' }]), null, 'no task, no link')
  assert.equal(
    alertClickUrl('https://a.example', [
      { kind: 'review', text: 'x', at: '', taskUid: uid2 },
      { kind: 'blocked', text: 'y', at: '', taskUid: '00000000-0000-4000-8000-000000000001' }
    ]),
    'https://a.example/#review'
  )
  // Forge #359: the Android app's own scheme opens the app instead of the web app.
  assert.equal(validatePhoneAppUrl('forgedesk://app'), null)
  assert.ok(validatePhoneAppUrl('forgedesk://app/?x=1'), 'no query on the app link')
  assert.ok(validatePhoneAppUrl('ftp://a.example'), 'other schemes refused')
  assert.equal(alertClickUrl('forgedesk://app', [{ kind: 'waiting', text: 'x', at: '', taskUid: uid2 }]), `forgedesk://app/#review/${uid2}`)
  alerts.saveSettings({ kinds: { ...alerts.settings().kinds, review: false }, phoneAppUrl: '' })

  // ---------- two processes (the app and the queue runner) on one DB: still one alert ----------
  advance(120)
  const db2 = openDatabase(dbPath)
  const repo2 = new TaskRepository(db2)
  const alerts2 = new AlertService({ db: db2, tasks: repo2, autoMergeLog: () => new AutoMergeStore(db2, repo2).log(), store, sender, now })
  const both = task('Seen by both')
  block(both.id, 'Blocked: twice?')
  const [a, b] = await Promise.all([alerts.tick(), alerts2.tick()])
  assert.equal([a.sent, b.sent].filter(Boolean).length, 1)
  assert.equal(take().length, 1)
  db2.close()

  // ---------- Remove forgets the topic; nothing is sent afterwards ----------
  advance(120)
  const gone = await alerts.removeConfig()
  assert.equal(gone.settings.configured, false)
  assert.equal(await store.get(), null)
  const after = task('After removal')
  block(after.id, 'Blocked: silent.')
  await alerts.tick()
  assert.equal(sent.length, 0)

  db.close()
  console.log('alerts smoke test passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
