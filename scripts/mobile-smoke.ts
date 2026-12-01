// Test of the phone app shell (Forge #305, docs/SYNC_PLAN.md section 13 task 7): the sqlite-wasm
// adapter and the shared migrations / repositories / sync engine running on sqlite-wasm under Node
// (the same WASM build the phone runs, in memory instead of OPFS), the worker <-> page bridge over a
// real MessageChannel, DbHost syncing against the PGlite "Supabase" (scripts/supabase-pglite.ts)
// together with a PC on node:sqlite, the sync timer rules, the connection check, and the PWA pieces
// (manifest, icons, the generated service worker run against fake caches). No network, no browser,
// no Supabase project. `npm run test:mobile`.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { MessageChannel } from 'node:worker_threads'
import vm from 'node:vm'
import type { DatabaseSync } from 'node:sqlite'
import sqlite3InitModule from '@sqlite.org/sqlite-wasm'
import { TaskRepository, openDatabase } from '../src/shared/db/index.ts'
import { migrate } from '../src/shared/db/schema.ts'
import { RpcSyncTransport, SyncEngine, outboxCount, setSyncEnabled } from '../src/shared/sync/index.ts'
import { installSyncTriggers } from '../src/shared/sync/triggers.ts'
import { wrapWasmDb, WASM_PRAGMAS, type WasmDb } from '../src/mobile/db/wasm-db.ts'
import { DbHost, HOST_METHODS, PHONE_USER_KEY, hostMethods, type ItemDetail, type PhoneStatus, type PhoneSyncResult, type ReviewTaskLocal } from '../src/mobile/db/host.ts'
import { ago, changeLabel, filesSummary, loadReview, pcStatus, recentResults, reviewLink, sendCommand, shownCommand, workspaceId, type ReviewServer } from '../src/mobile/app/review.ts'
import { commandView, diffLines, latestReviewerVerdict, newCommandId, phoneDiffs, reviewButtons, splitDiff } from '../src/shared/review/remote-model.ts'
import type { Note, RunningTimer, Task, TaskNode, TimeEntryWithPath, TodayView } from '../src/shared/db/model.ts'
import { TimeRepository } from '../src/shared/db/time.ts'
import { DAY_JOB_SETTINGS_KEY } from '../src/shared/db/day-job.ts'
import { entriesByDay, entryForm, entrySpan, entryTimes, fromLocalInput, recentItems, searchItems, sinceSeconds, timerItems, toLocalInput } from '../src/mobile/app/time.ts'
import type { PhoneTimeView } from '../src/mobile/db/host.ts'
import { clock, detailForm, detailPatch, elapsedSeconds, isDayJobRefusal, isEmptyPatch, noteAuthor, tracked } from '../src/mobile/app/detail.ts'
import { addDays, toLocalDateString } from '../src/shared/db/dates.ts'
import {
  PHONE_ID_FLOOR,
  defaultExpanded,
  dueFromChoice,
  dueLabel,
  groupByDate,
  itemNumber,
  longDay,
  openDescendants,
  parentOptions,
  percent,
  pickParent,
  quickAddInput,
  todayCount,
  treeRows
} from '../src/mobile/app/board.ts'
import { connectHost, serveHost, type PortLike } from '../src/mobile/db/protocol.ts'
import { FOREGROUND_MIN_GAP_MS, initialSyncLoop, syncChip, syncDue, syncLoopReduce, type SyncLoopState } from '../src/mobile/app/sync-loop.ts'
import { resolveConfig } from '../src/mobile/app/config.ts'
import { friendly } from '../src/mobile/app/session.ts'
import { ICONS, THEME, precacheList, serviceWorkerSource, webManifest } from '../src/mobile/pwa.ts'
import { IMMUTABLE, NO_CACHE, SPA_REWRITE, SUPABASE_ANY, contentSecurityPolicy, metaContentSecurityPolicy, supabaseOrigin, vercelConfig } from '../src/mobile/deploy.ts'
import { SYNC_DEBOUNCE_MS, SYNC_INTERVAL_MS, SYNC_RETRY_MS } from '../src/shared/sync/model.ts'
import { createFakeSupabase } from './supabase-pglite.ts'
import { loadWatchLater, openUrl, savedLabel, sendWatched } from '../src/mobile/app/watch-later.ts'
import { durationLabel, failedWatchLater, pendingWatchLater, remoteWatchLaterItem, visibleWatchLater, type RemoteWatchLaterItem } from '../src/shared/db/watch-later-remote-model.ts'
import type { WatchLaterItem } from '../src/shared/db/model.ts'
import { APK_TAG_PREFIX, deepLinkHash, latestApk, notificationId, reviewAlerts, versionCode, type GithubRelease } from '../src/mobile/app/native.ts'
import { apkFileName, findJdk, findSdk, installSteps, keystorePath, keytoolArgs, localProperties, releaseTag } from './android-build.ts'
import type { RemoteReviewItem } from '../src/shared/review/remote-model.ts'

const MATT = '33333333-3333-4333-8333-333333333333'
const OTHER = '44444444-4444-4444-8444-444444444444'
const root = mkdtempSync(join(tmpdir(), 'forge-mobile-'))
const sqlite3 = await sqlite3InitModule()
const server = await createFakeSupabase()
const opened: { close(): void }[] = []
let passed = 0
const test = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}
const wasmDb = (): WasmDb => {
  const db = wrapWasmDb(sqlite3, new sqlite3.oo1.DB(':memory:', 'c'))
  db.exec(WASM_PRAGMAS)
  return db
}
/** What the PC does on open, on sqlite-wasm. */
const migrated = (): WasmDb => {
  const db = wasmDb()
  migrate(db)
  installSyncTriggers(db)
  opened.push(db)
  return db
}
const strip = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v, (k, x) => (/At$|^uid$/.test(k) ? undefined : x)))

try {
  console.log('mobile-smoke')

  await test('sqlite-wasm adapter: the DbLike calls behave like node:sqlite', () => {
    const db = wasmDb()
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, s TEXT UNIQUE, n REAL, b BLOB, big INTEGER)')
    const ins = db.prepare('INSERT INTO t (s, n, b, big) VALUES (?, ?, ?, ?)')
    const r1 = ins.run('a', 1.5, new Uint8Array([1, 2, 3]), 9007199254740993n)
    assert.deepEqual([Number(r1.changes), r1.lastInsertRowid], [1, 1])
    const r2 = ins.run('b', null, null, 7)
    assert.equal(r2.lastInsertRowid, 2)
    const a = db.prepare('SELECT * FROM t WHERE s = ?').get('a')!
    assert.equal(a.n, 1.5)
    assert.deepEqual(Array.from(a.b as Uint8Array), [1, 2, 3], 'blobs come back as bytes')
    assert.equal(a.big, 9007199254740993n, 'integers beyond 2^53 stay exact (bigint)')
    assert.equal(db.prepare('SELECT * FROM t WHERE s = ?').get('missing'), undefined)
    assert.deepEqual(db.prepare('SELECT s FROM t ORDER BY id').all().map((x) => x.s), ['a', 'b'])
    assert.equal(Number(db.prepare('UPDATE t SET n = 2 WHERE id > ?').run(0).changes), 2)
    assert.throws(() => ins.run('a', 0, null, 0), /UNIQUE constraint failed/, 'the engine matches this text to adopt seeded rows')
    // A failed statement is reset: the cached statement works again right away.
    assert.equal(Number(ins.run('c', 0, null, 0).changes), 1)
    assert.equal(db.isTransaction, false)
    db.exec('BEGIN')
    assert.equal(db.isTransaction, true)
    db.exec('ROLLBACK')
    assert.equal(db.isTransaction, false)
    // prepare() inside a loop (as the repositories do) reuses one statement; many distinct ones still work.
    for (let i = 0; i < 2000; i++) db.prepare('SELECT count(*) AS n FROM t').get()
    for (let i = 0; i < 400; i++) assert.equal(db.prepare(`SELECT ${i} AS v`).get()!.v, i)
    db.close()
  })

  await test('the shared migrations give the same schema on sqlite-wasm as on node:sqlite', () => {
    const phone = migrated()
    const pc = openDatabase(join(root, 'schema-pc.db'))
    opened.push(pc)
    const schema = (d: { prepare(s: string): { all(): Record<string, unknown>[] } }) =>
      d.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => `${r.type} ${r.name} ${r.sql}`)
    assert.deepEqual(schema(phone), schema(pc))
    assert.equal(phone.prepare('PRAGMA user_version').get()!.user_version, pc.prepare('PRAGMA user_version').get()!.user_version)
    assert.equal(phone.prepare('PRAGMA foreign_key_check').all().length, 0)
    assert.equal((phone.prepare('SELECT count(*) AS n FROM work_types').get() as { n: number }).n, 7, 'seeds ran')
  })

  await test('the shared repository rules give the same results on sqlite-wasm as on node:sqlite', () => {
    const run = (db: DatabaseSync | WasmDb) => {
      const r = new TaskRepository(db as never)
      const v = r.createTask({ title: 'Vision' })
      const p = r.createTask({ parentId: v.id, title: 'Project' })
      const m = r.createTask({ parentId: p.id, title: 'Milestone', dailyMinimum: 1 })
      const t = r.createTask({ parentId: m.id, title: 'Task', deadline: '2026-11-20' })
      const daily = r.createTask({ parentId: m.id, title: 'Daily', recurrence: 'daily' })
      r.createTask({ parentId: t.id, title: 'Micro' })
      r.completeTask(t.id, { cascade: true })
      r.completeTask(m.id)
      r.reopenTask(t.id) // reopens the done milestone too
      const rolled = r.completeTask(daily.id)
      r.addNote(t.id, 'Note on the phone')
      assert.throws(() => db.prepare('UPDATE task_notes SET text = ?').run('changed'), /append-only|not allowed|cannot|abort/i)
      return { tree: r.getTree({ view: 'all' }), today: r.getToday('2026-11-27'), rolled: [rolled.status, rolled.deadline], notes: r.listNotes(t.id).map((n) => n.text) }
    }
    const pc = openDatabase(join(root, 'rules-pc.db'))
    opened.push(pc)
    const a = run(pc)
    const b = run(migrated())
    assert.deepEqual(strip(b), strip(a))
    assert.equal(a.rolled[0], 'todo', 'a recurring task rolls over instead of staying done')
  })

  // ----- the worker bridge + DbHost against the PGlite "Supabase", with a PC on node:sqlite -----
  const pcDb = openDatabase(join(root, 'pc.db'))
  opened.push(pcDb)
  const pcTasks = new TaskRepository(pcDb)
  const pcEngine = new SyncEngine(pcDb, { transport: new RpcSyncTransport(server.client(MATT)), numberAuthority: true, holder: 'pc' })
  const pcSync = async () => assert.equal((await pcEngine.sync()).status, 'ok')

  let current: WasmDb | null = null
  let erased = 0
  const { port1, port2 } = new MessageChannel()
  let signedInAs: string | null = MATT
  const clients = new Map([MATT, OTHER].map((u) => [u, server.client(u)]))
  const asPort = (p: typeof port1): PortLike => p as unknown as PortLike
  const host = new DbHost({
    open: () => (current = wasmDb()),
    erase: async () => {
      erased++
    },
    server: serveHost(asPort(port1), hostMethods(() => host))
  })
  // The page side: only the methods above, through messages; the server through "its" supabase-js.
  const page = connectHost(asPort(port2), () => (signedInAs ? clients.get(signedInAs)! : null))
  const phoneTasks = () => new TaskRepository(host.database)
  const phoneSync = () => page.call<PhoneSyncResult>('sync')

  await test('bridge: the page calls the worker; unknown and private methods are refused', async () => {
    const s = await page.call<PhoneStatus>('open')
    assert.deepEqual([s.enabled, s.userId, s.items, s.pending], [false, null, 0, 0])
    await assert.rejects(page.call('database'), /Unknown method/)
    await assert.rejects(page.call('nope'), /Unknown method/)
    const r = await phoneSync()
    assert.equal(r.result.status, 'skipped', 'not signed in on this phone yet: nothing is synced')
  })

  await test('first sign-in: the phone pulls the whole board the PC uploaded (#numbers kept, repo paths stay on the PC)', async () => {
    const v = pcTasks.createTask({ title: 'Together Forge' })
    const p = pcTasks.createTask({ parentId: v.id, title: 'Forge Desk', repoPath: join(root, 'repo') })
    const m = pcTasks.createTask({ parentId: p.id, title: 'Phone app' })
    const t = pcTasks.createTask({ parentId: m.id, title: 'Mobile shell' })
    pcTasks.addNote(t.id, 'Written on the PC')
    setSyncEnabled(pcDb, true)
    pcEngine.uploadAll()
    await pcSync()
    const s = await page.call<PhoneStatus>('signedIn', MATT)
    assert.deepEqual([s.enabled, s.userId], [true, MATT])
    const r = await phoneSync()
    assert.equal(r.result.status, 'ok', JSON.stringify(r.result))
    assert.ok(r.result.pulled >= 5)
    assert.equal(r.status.items, 4)
    assert.equal(r.status.pending, 0, 'pulled rows are not echoed back')
    assert.ok(r.status.lastPullAt)
    const there = phoneTasks().getTask(t.id)!
    assert.equal(there.title, 'Mobile shell', 'same #number on the phone')
    assert.equal(phoneTasks().getTask(p.id)!.repoPath, null)
    assert.deepEqual(phoneTasks().listNotes(t.id).map((n) => n.text), ['Written on the PC'])
  })

  await test('a change on the phone: queued, pushed, numbered by the PC, re-keyed on the phone', async () => {
    const m = phoneTasks().getTree({ view: 'all' })[0].children[0].children[0]
    const made = phoneTasks().createTask({ parentId: m.id, title: 'Made on the phone' })
    assert.ok(made.id >= 1_000_000_000, 'phone-made items wait for their #number')
    phoneTasks().addNote(made.id, 'Phone note')
    const pending = (await page.call<PhoneStatus>('status')).pending
    assert.ok(pending >= 2, 'the item and its note wait in the outbox')
    assert.equal((await phoneSync()).result.pushed, pending)
    await pcSync()
    const onPc = pcDb.prepare('SELECT id FROM tasks WHERE title = ?').get('Made on the phone') as { id: number }
    assert.ok(onPc.id < 1_000_000_000)
    const r = await phoneSync()
    assert.equal(r.status.pending, 0)
    assert.equal(phoneTasks().getTask(onPc.id)!.title, 'Made on the phone', 're-keyed to the PC’s #number')
    assert.deepEqual(phoneTasks().listNotes(onPc.id).map((n) => n.text), ['Phone note'])
  })

  await test('an edit on the PC reaches the phone; the phone’s edit reaches the PC', async () => {
    const id = (pcDb.prepare('SELECT id FROM tasks WHERE title = ?').get('Mobile shell') as { id: number }).id
    pcTasks.updateTask(id, { status: 'in_progress' })
    await pcSync()
    await phoneSync()
    assert.equal(phoneTasks().getTask(id)!.status, 'in_progress')
    phoneTasks().completeTask(id)
    await phoneSync()
    await pcSync()
    assert.equal(pcTasks.getTask(id)!.status, 'done')
  })

  await test('offline or signed out: the run fails, changes wait, the next run sends them', async () => {
    const vid = phoneTasks().getTree({ view: 'all' })[0].id
    phoneTasks().updateTask(vid, { description: 'Edited offline' })
    clients.get(MATT)!.offline = true
    let r = await phoneSync()
    assert.equal(r.result.status, 'error')
    assert.match(r.status.lastError ?? '', /offline/i)
    assert.equal(r.status.pending, 1)
    signedInAs = null
    r = await phoneSync()
    assert.equal(r.result.status, 'error')
    assert.match(r.status.lastError ?? '', /Signed out/)
    signedInAs = MATT
    clients.get(MATT)!.offline = false
    r = await phoneSync()
    assert.equal(r.result.status, 'ok')
    assert.deepEqual([r.status.pending, r.status.lastError], [0, null])
    await pcSync()
    assert.equal(pcTasks.getTask(vid)!.description, 'Edited offline')
  })

  await test('another account signing in wipes this phone first; sign-out wipes everything', async () => {
    const before = erased
    let s = await page.call<PhoneStatus>('signedIn', MATT)
    assert.equal(erased, before, 'same account: nothing wiped')
    assert.ok(s.items > 0)
    signedInAs = OTHER
    s = await page.call<PhoneStatus>('signedIn', OTHER)
    assert.equal(erased, before + 1)
    assert.deepEqual([s.items, s.userId, s.enabled, s.pending], [0, OTHER, true, 0])
    const r = await phoneSync()
    assert.equal(r.result.status, 'ok')
    assert.equal(r.status.items, 0, 'the other account sees nothing of Matt’s board (RLS)')
    s = await page.call<PhoneStatus>('wipe')
    assert.deepEqual([s.items, s.userId, s.enabled, s.lastPullAt], [0, null, false, null])
    assert.equal(current!.prepare('SELECT value FROM app_settings WHERE key = ?').get(PHONE_USER_KEY), undefined)
    signedInAs = MATT
    await page.call('signedIn', MATT)
    const back = await phoneSync()
    assert.equal(back.status.items, 5, 'signing in again brings the board back')
    assert.equal(outboxCount(pcDb), 0)
  })
  // ----- the board screens (Forge #306): Today, tree, quick add, complete / reopen -----
  const today = toLocalDateString()
  const findIn = (forest: TaskNode[], title: string): TaskNode | undefined => {
    for (const n of forest) {
      if (n.title === title) return n
      const c = findIn(n.children, title)
      if (c) return c
    }
    return undefined
  }

  await test('board: Today, the tree and quick add through the worker bridge (the shared rules, offline)', async () => {
    assert.deepEqual(
      [...HOST_METHODS].sort(),
      ['addNote', 'complete', 'detail', 'editEntry', 'open', 'quickAdd', 'reopen', 'reviewTask', 'signedIn', 'startTimer', 'status', 'stopTimer', 'sync', 'timeView', 'timer', 'today', 'tree', 'update', 'wipe']
    )
    clients.get(MATT)!.offline = true
    const before = (await page.call<PhoneStatus>('status')).pending
    const all = await page.call<TaskNode[]>('tree', 'all')
    const milestone = findIn(all, 'Phone app')!
    assert.equal(milestone.level, 'milestone')
    const a = await page.call<Task>('quickAdd', { parentId: milestone.id, title: '  Due today on the phone ', deadline: today })
    assert.deepEqual([a.title, a.level, a.deadline, a.status, a.assignee], ['Due today on the phone', 'task', today, 'todo', 'me'])
    assert.ok(a.id >= PHONE_ID_FLOOR, 'no #number until the PC numbers it')
    const late = await page.call<Task>('quickAdd', { parentId: milestone.id, title: 'Was due yesterday', deadline: addDays(today, -1), priority: 'high' })
    await page.call<Task>('quickAdd', { parentId: milestone.id, title: 'Due in three days', deadline: addDays(today, 3) })
    await page.call<Task>('quickAdd', { parentId: milestone.id, title: 'No date' })
    const v = await page.call<TodayView>('today', today)
    assert.deepEqual(v.dueToday.map((t) => t.title), ['Due today on the phone'])
    assert.deepEqual(v.dueToday[0].path, ['Together Forge', 'Forge Desk', 'Phone app'])
    assert.deepEqual([v.overdue.map((t) => t.title), v.overdue[0].priority], [['Was due yesterday'], 'high'])
    assert.deepEqual(v.upcoming.map((t) => t.title), ['Due in three days'])
    assert.equal(todayCount(v), 3, 'items without a date stay off Today')
    const active = await page.call<TaskNode[]>('tree', 'active')
    assert.equal(findIn(active, 'Mobile shell'), undefined, 'done items are hidden in the active tree')
    assert.ok(findIn(await page.call<TaskNode[]>('tree', 'all'), 'Mobile shell'), 'and shown with Show done')
    assert.ok(findIn(active, 'No date'))
    await assert.rejects(page.call('quickAdd', { parentId: milestone.id, title: '   ' }), /Title is required/)
    const micro = await page.call<Task>('quickAdd', { parentId: late.id, title: 'A micro-task' })
    assert.equal(micro.level, 'microtask')
    await assert.rejects(page.call('quickAdd', { parentId: micro.id, title: 'Too deep' }), /cannot have children/)
    assert.equal((await page.call<PhoneStatus>('status')).pending - before, 5, 'every quick add waits in the outbox while offline')
  })

  await test('board: complete and reopen (cascade, done ancestors, recurring, daily minimums) offline, then reaching the PC', async () => {
    let v = await page.call<TodayView>('today', today)
    const item = v.dueToday[0]
    let done = await page.call<Task>('complete', item.id)
    assert.deepEqual([done.status, typeof done.completedAt], ['done', 'string'])
    v = await page.call<TodayView>('today', today)
    assert.equal(v.dueToday.length, 0, 'done items leave Today')
    assert.equal((await page.call<Task>('reopen', item.id)).status, 'todo')
    assert.equal((await page.call<TodayView>('today', today)).dueToday.length, 1, 'Undo puts it back')
    // Cascade: completing a task with an open micro-task closes both; reopening the micro-task reopens its task.
    const tree = await page.call<TaskNode[]>('tree', 'active')
    const late = findIn(tree, 'Was due yesterday')!
    assert.equal(openDescendants(late), 1)
    await page.call<Task>('complete', late.id, true)
    const micro = findIn(await page.call<TaskNode[]>('tree', 'all'), 'A micro-task')!
    assert.equal(micro.status, 'done', 'cascade closes open sub-items')
    assert.equal((await page.call<Task>('reopen', micro.id)).status, 'todo')
    assert.equal(phoneTasks().getTask(late.id)!.status, 'todo', 'reopening reopens its done ancestors')
    assert.equal((await page.call<Task>('reopen', micro.id)).status, 'todo', 'reopening an open item changes nothing')
    // Recurring: completing logs the occurrence and rolls the deadline forward; it never stays done.
    const milestone = findIn(tree, 'Phone app')!
    const daily = phoneTasks().createTask({ parentId: milestone.id, title: 'Water the plants', recurrence: 'daily', deadline: today })
    done = await page.call<Task>('complete', daily.id)
    assert.deepEqual([done.status, done.deadline], ['todo', addDays(today, 1)])
    assert.equal(phoneTasks().listCompletions(daily.id).length, 1)
    // A daily-minimum goal: "Today's 2", ticking one off and back.
    const goal = phoneTasks().createTask({ parentId: milestone.id, title: 'Write chapters', dailyMinimum: 2 })
    for (const t of ['Ch 1', 'Ch 2', 'Ch 3']) phoneTasks().createTask({ parentId: goal.id, title: t })
    v = await page.call<TodayView>('today', today)
    const g = v.goals.find((x) => x.goal.id === goal.id)!
    assert.deepEqual([g.todayItems.map((t) => t.title), g.doneToday, g.remaining], [['Ch 1', 'Ch 2'], 0, 3])
    await page.call<Task>('complete', g.todayItems[0].id)
    const g2 = (await page.call<TodayView>('today', today)).goals.find((x) => x.goal.id === goal.id)!
    assert.deepEqual([g2.doneToday, g2.todayItems.map((t) => `${t.title}:${t.status}`)], [1, ['Ch 1:done', 'Ch 2:todo']])
    await page.call<Task>('reopen', g.todayItems[0].id)
    assert.equal((await page.call<TodayView>('today', today)).goals.find((x) => x.goal.id === goal.id)!.doneToday, 0)
    await page.call<Task>('complete', item.id)
    // Back online: everything goes out, the PC numbers the new items and has the same states.
    clients.get(MATT)!.offline = false
    let r = await phoneSync()
    assert.equal(r.result.status, 'ok', JSON.stringify(r.result))
    await pcSync()
    r = await phoneSync()
    assert.equal(r.status.pending, 0)
    const onPc = (title: string) =>
      pcDb.prepare('SELECT id, status, deadline FROM tasks WHERE title = ?').get(title) as { id: number; status: string; deadline: string | null }
    assert.equal(onPc('Due today on the phone').status, 'done')
    assert.deepEqual([onPc('Was due yesterday').status, onPc('A micro-task').status], ['todo', 'todo'])
    assert.equal(onPc('Water the plants').deadline, addDays(today, 1))
    assert.equal(pcTasks.listCompletions(onPc('Water the plants').id).length, 1)
    const renumbered = findIn(await page.call<TaskNode[]>('tree', 'all'), 'Due today on the phone')!
    assert.equal(renumbered.id, onPc('Due today on the phone').id, 'the phone shows the PC’s #number after the next sync')
    assert.ok(renumbered.id < PHONE_ID_FLOOR)
  })

  await test('board helpers: due labels, tree rows, the quick-add parent list and input', () => {
    const d = '2026-11-27' // a Friday
    assert.deepEqual(
      ['2026-11-27', '2026-11-28', '2026-11-26', '2026-11-24', '2026-12-01', '2026-12-04', '2027-01-15'].map((x) => dueLabel(x, d)),
      [
        { label: 'Today', tone: 'today' },
        { label: 'Tomorrow', tone: 'soon' },
        { label: 'Yesterday', tone: 'overdue' },
        { label: '3 d overdue', tone: 'overdue' },
        { label: 'Tue', tone: 'soon' },
        { label: 'Dec 4', tone: 'later' },
        { label: 'Jan 15 2027', tone: 'later' }
      ]
    )
    assert.equal(longDay(d), 'Friday, November 27')
    assert.deepEqual([itemNumber(42), itemNumber(PHONE_ID_FLOOR + 3)], ['#42', 'new'])
    assert.deepEqual([percent(0.333), percent(1.2), percent(-1)], [33, 100, 0])
    assert.deepEqual(
      groupByDate([{ deadline: 'a' }, { deadline: 'a' }, { deadline: 'b' }, { deadline: null }]).map((g) => [g.date, g.items.length]),
      [
        ['a', 2],
        ['b', 1]
      ]
    )
    const node = (id: number, level: TaskNode['level'], title: string, children: TaskNode[] = [], status: TaskNode['status'] = 'todo'): TaskNode =>
      ({ id, level, title, status, children, progress: 0, leafCount: 1, leafDone: 0, parentId: null }) as unknown as TaskNode
    const forest = [
      node(1, 'vision', 'V', [node(2, 'project', 'P', [node(3, 'milestone', 'M', [node(4, 'task', 'T', [node(5, 'microtask', 'm')]), node(6, 'task', 'Done', [], 'done')])])]),
      node(7, 'vision', 'Empty')
    ]
    const open = defaultExpanded(forest)
    assert.deepEqual([...open].sort(), [1, 2, 7])
    assert.deepEqual(
      treeRows(forest, open).map((r) => [r.node.title, r.depth, r.hasChildren, r.expanded]),
      [
        ['V', 0, true, true],
        ['P', 1, true, true],
        ['M', 2, true, false],
        ['Empty', 0, false, false]
      ]
    )
    assert.deepEqual(treeRows(forest, new Set([1, 2, 3])).map((r) => r.node.title), ['V', 'P', 'M', 'T', 'Done', 'Empty'])
    assert.equal(openDescendants(forest[0]), 4, 'done items are not counted')
    const opts = parentOptions(forest)
    assert.deepEqual(
      opts.map((o) => [o.id, o.label, o.childLevel]),
      [
        [2, 'P', 'milestone'],
        [3, 'P › M', 'task'],
        [4, 'P › M › T', 'microtask']
      ],
      'no visions, micro-tasks or done items'
    )
    assert.deepEqual([pickParent(opts, 4, 2), pickParent(opts, 99, 2), pickParent(opts, null, 99), pickParent([], null, null)], [4, 2, 3, null])
    assert.deepEqual(
      [dueFromChoice('none', d), dueFromChoice('today', d), dueFromChoice('tomorrow', d), dueFromChoice('date', d, '2026-12-25'), dueFromChoice('date', d, '')],
      [null, d, '2026-11-28', '2026-12-25', null]
    )
    assert.deepEqual(quickAddInput('  Buy milk ', 3, null), { ok: true, input: { parentId: 3, title: 'Buy milk', deadline: null } })
    assert.deepEqual(quickAddInput(' ', 3, null), { ok: false, error: 'Type a title first.' })
    assert.deepEqual(quickAddInput('x', null, null), { ok: false, error: 'Pick where it goes.' })
  })

  // ----- item detail, notes, timer (Forge #307) -----
  await test('detail: fields, notes and the timer through the worker bridge, offline, then reaching the PC', async () => {
    clients.get(MATT)!.offline = true
    const before = (await page.call<PhoneStatus>('status')).pending
    const tree = await page.call<TaskNode[]>('tree', 'all')
    const item = findIn(tree, 'No date')!
    const other = findIn(tree, 'Was due yesterday')!
    const vision = tree[0]
    let d = await page.call<ItemDetail>('detail', item.id)
    assert.deepEqual(
      [d.task.title, d.ancestors.map((a) => a.title), d.notes.length, d.canTime, d.timing],
      ['No date', ['Together Forge', 'Forge Desk', 'Phone app'], 0, true, false]
    )
    assert.equal((await page.call<ItemDetail>('detail', vision.id)).canTime, false, 'no timer on a vision')
    await assert.rejects(page.call('detail', 987654321), /not found/)
    // Fields: only what the detail screen edits, with the shared rules.
    const deadline = addDays(today, 2)
    const t = await page.call<Task>('update', item.id, { title: 'Edited on the phone', description: 'Line 1\nLine 2', priority: 'urgent', status: 'in_progress', deadline })
    assert.deepEqual([t.title, t.description, t.priority, t.status, t.deadline], ['Edited on the phone', 'Line 1\nLine 2', 'urgent', 'in_progress', deadline])
    await assert.rejects(page.call('update', item.id, { assignee: 'claude-code' }), /can't change assignee/)
    await assert.rejects(page.call('update', item.id, { repoPath: 'C:\\x' }), /can't change repoPath/)
    await assert.rejects(page.call('update', item.id, { title: '  ' }), /required/i)
    await assert.rejects(page.call('update', item.id, { status: 'nope' }), /status/i)
    assert.equal((await page.call<Task>('update', item.id, { deadline: null })).deadline, null, 'clearing the deadline')
    await page.call<Task>('update', item.id, { deadline })
    // Notes: append, oldest first, author me.
    const n = await page.call<Note>('addNote', item.id, '  Thought of this on the bus  ')
    assert.deepEqual([n.text, n.author], ['Thought of this on the bus', 'me'])
    await page.call<Note>('addNote', item.id, 'Second note')
    await assert.rejects(page.call('addNote', item.id, '   '), /Note text is required/)
    d = await page.call<ItemDetail>('detail', item.id)
    assert.deepEqual(d.notes.map((x) => x.text), ['Thought of this on the bus', 'Second note'])
    // Timer: one at a time; switching stops the first one; a vision is refused.
    assert.equal(await page.call<RunningTimer | null>('timer'), null)
    const r1 = await page.call<RunningTimer>('startTimer', other.id)
    assert.deepEqual([r1.entry.taskId, r1.entry.endedAt, r1.task?.title], [other.id, null, 'Was due yesterday'])
    assert.equal((await page.call<RunningTimer>('startTimer', other.id)).entry.id, r1.entry.id, 'starting the running item again changes nothing')
    const r2 = await page.call<RunningTimer>('startTimer', item.id)
    assert.equal(r2.entry.taskId, item.id)
    assert.notEqual(new TimeRepository(host.database).getEntry(r1.entry.id)!.endedAt, null, 'the first timer stopped')
    assert.equal((await page.call<ItemDetail>('detail', item.id)).timing, true)
    assert.equal((await page.call<ItemDetail>('detail', other.id)).timing, false)
    await assert.rejects(page.call('startTimer', vision.id), /vision|timer/i)
    const stopped = await page.call<TimeEntryWithPath>('stopTimer')
    assert.deepEqual([stopped.id, typeof stopped.endedAt], [r2.entry.id, 'string'])
    assert.equal(await page.call('timer'), null)
    assert.equal(await page.call('stopTimer'), null, 'stopping with nothing running is harmless')
    // The day-job timer only stops by hand (Forge #198): starting another is refused until the page asks.
    host.database.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(DAY_JOB_SETTINGS_KEY, JSON.stringify({ enabled: true, taskId: other.id }))
    await page.call<RunningTimer>('startTimer', other.id)
    const refused = await page.call('startTimer', item.id).then(
      () => null,
      (e: Error) => e.message
    )
    assert.ok(refused && isDayJobRefusal(refused), String(refused))
    assert.equal((await page.call<RunningTimer>('timer')).entry.taskId, other.id, 'still the day job')
    assert.equal((await page.call<RunningTimer>('startTimer', item.id, true)).entry.taskId, item.id, 'replaced after asking')
    await page.call('stopTimer')
    host.database.prepare('DELETE FROM app_settings WHERE key = ?').run(DAY_JOB_SETTINGS_KEY)
    assert.ok((await page.call<PhoneStatus>('status')).pending > before, 'every change waits in the outbox while offline')
    // Back online: the PC has the fields, the notes and the time.
    clients.get(MATT)!.offline = false
    assert.equal((await phoneSync()).result.status, 'ok')
    await pcSync()
    assert.equal((await phoneSync()).status.pending, 0)
    const pc = pcTasks.getTaskDetail(item.id)
    assert.deepEqual(
      [pc.task.title, pc.task.description, pc.task.priority, pc.task.status, pc.task.deadline],
      ['Edited on the phone', 'Line 1\nLine 2', 'urgent', 'in_progress', deadline]
    )
    assert.deepEqual(pc.notes.map((x) => [x.text, x.author]), [
      ['Thought of this on the bus', 'me'],
      ['Second note', 'me']
    ])
    const pcTime = new TimeRepository(pcDb)
    assert.equal(pcTime.listEntries({ taskId: item.id }).length, 2)
    assert.equal(pcTime.listEntries({ taskId: other.id }).length, 2)
    assert.equal(pcTime.getRunning(), null)
    // A timer started on the PC shows on the phone (the running-timer bar) and stops from there.
    pcTime.startTimer(other.id)
    await pcSync()
    await phoneSync()
    assert.equal((await page.call<RunningTimer>('timer')).entry.taskId, other.id)
    assert.equal((await page.call<ItemDetail>('detail', other.id)).timing, true)
    await page.call('stopTimer')
    await phoneSync()
    await pcSync()
    assert.equal(pcTime.getRunning(), null, 'stopped on the phone = stopped on the PC')
    // A note added on the PC (e.g. Claude Code's hand-back) reaches the phone's detail.
    pcTasks.addNote(item.id, 'Hand-back from Claude Code', 'claude-code')
    await pcSync()
    await phoneSync()
    d = await page.call<ItemDetail>('detail', item.id)
    assert.deepEqual(d.notes.map((x) => noteAuthor(x)), ['You', 'You', 'Claude Code'])
    assert.ok(d.task.trackedSeconds >= 0)
  })

  // ----- the Time tab (Forge #360) -----
  await test('time tab: totals, this week’s entries, editing start / end through the worker bridge, offline, then reaching the PC', async () => {
    clients.get(MATT)!.offline = true
    const tree = await page.call<TaskNode[]>('tree', 'all')
    const item = findIn(tree, 'Was due yesterday')!
    const time = new TimeRepository(host.database)
    const before = await page.call<PhoneTimeView>('timeView', today)
    assert.equal(before.today, today)
    assert.ok(before.weekStart <= today)
    assert.equal(before.running, null)
    // A finished hour today (added like the PC's manual entry), then a running timer.
    const end = new Date(Date.now() - 60 * 60_000)
    const start = new Date(end.getTime() - 60 * 60_000)
    const manual = time.addEntry({ taskId: item.id, startedAt: start.toISOString(), endedAt: end.toISOString() })
    await page.call<RunningTimer>('startTimer', item.id)
    const v = await page.call<PhoneTimeView>('timeView', today)
    const sameDay = toLocalDateString(start) === today
    if (sameDay) assert.ok(v.todaySeconds >= before.todaySeconds + 3600, 'today counts the new hour')
    assert.ok(v.weekSeconds >= v.todaySeconds)
    assert.equal(v.running?.entry.taskId, item.id)
    assert.equal(v.entries[0].endedAt, null, 'newest first: the running timer')
    if (start.toISOString() >= new Date(v.weekStart + 'T00:00').toISOString()) assert.ok(v.entries.some((e) => e.id === manual.id))
    assert.equal(typeof v.at, 'string')
    // Editing: start and end only; the shared rules refuse the rest.
    const newStart = new Date(start.getTime() - 15 * 60_000).toISOString()
    const edited = await page.call<TimeEntryWithPath>('editEntry', manual.id, { startedAt: newStart })
    assert.deepEqual([edited.startedAt, edited.endedAt, edited.seconds], [newStart, manual.endedAt, 75 * 60])
    const newEnd = new Date(end.getTime() + 5 * 60_000).toISOString()
    assert.equal((await page.call<TimeEntryWithPath>('editEntry', manual.id, { endedAt: newEnd })).seconds, 80 * 60)
    await assert.rejects(page.call('editEntry', manual.id, { taskId: 1 }), /can't change taskId/)
    await assert.rejects(page.call('editEntry', manual.id, { note: 'x' }), /can't change note/)
    await assert.rejects(page.call('editEntry', manual.id, {}), /Nothing to change/)
    await assert.rejects(page.call('editEntry', manual.id, { endedAt: new Date(start.getTime() - 60 * 60_000).toISOString() }), /before|after|end/i)
    await assert.rejects(page.call('editEntry', v.running!.entry.id, { endedAt: newEnd }), /Stop the running timer/)
    const runStart = new Date(Date.now() - 10 * 60_000).toISOString()
    assert.equal((await page.call<TimeEntryWithPath>('editEntry', v.running!.entry.id, { startedAt: runStart })).startedAt, runStart, 'the running timer’s start can be backdated')
    await assert.rejects(page.call('editEntry', v.running!.entry.id, { startedAt: new Date(Date.now() + 3_600_000).toISOString() }), /future/)
    await assert.rejects(page.call('editEntry', 987654321, { startedAt: newStart }), /not found/)
    await page.call('stopTimer')
    // Back online: the PC has the edited times.
    clients.get(MATT)!.offline = false
    await phoneSync()
    await pcSync()
    const pcEntries = new TimeRepository(pcDb).listEntries({ taskId: item.id })
    assert.ok(pcEntries.some((e) => e.startedAt === newStart && e.endedAt === newEnd), 'the edited entry reached the PC')
    assert.ok(pcEntries.some((e) => e.startedAt === runStart && e.endedAt !== null), 'the backdated, stopped timer reached the PC')
    assert.equal(new TimeRepository(pcDb).getRunning(), null)
  })

  await test('time helpers: the item picker, entries by day, the start / end form', () => {
    const node = (id: number, level: TaskNode['level'], title: string, children: TaskNode[] = [], status: TaskNode['status'] = 'todo'): TaskNode =>
      ({ id, level, title, status, children }) as unknown as TaskNode
    const forest = [node(1, 'vision', 'V', [node(2, 'project', 'Forge Desk', [node(3, 'milestone', 'Phone app', [node(4, 'task', 'Time tab'), node(5, 'task', 'Old', [], 'done')])])])]
    const items = timerItems(forest)
    assert.deepEqual(
      items,
      [
        { id: 2, title: 'Forge Desk', path: '' },
        { id: 3, title: 'Phone app', path: 'Forge Desk' },
        { id: 4, title: 'Time tab', path: 'Forge Desk › Phone app' }
      ],
      'no visions, no done items'
    )
    assert.deepEqual(searchItems(items, 'phone TIME').map((i) => i.id), [4], 'every word, title or path, any case')
    assert.deepEqual(searchItems(items, '').map((i) => i.id), [2, 3, 4])
    assert.equal(searchItems(items, '', 2).length, 2)
    const entry = (id: number, taskId: number | null, startedAt: string, endedAt: string | null, seconds: number) =>
      ({ id, taskId, startedAt, endedAt, seconds }) as unknown as TimeEntryWithPath
    const d1 = new Date(2026, 10, 30, 9, 5).toISOString()
    const d1b = new Date(2026, 10, 30, 13, 0).toISOString()
    const d0 = new Date(2026, 10, 29, 22, 0).toISOString()
    const es = [entry(3, 4, d1b, null, 60), entry(2, 99, d1, new Date(2026, 10, 30, 10, 30).toISOString(), 5100), entry(1, 4, d0, new Date(2026, 10, 29, 23, 0).toISOString(), 3600)]
    assert.deepEqual(recentItems(es, items).map((i) => i.id), [4], 'each once, only open items')
    assert.deepEqual(
      entriesByDay(es).map((d) => [d.date, d.seconds, d.entries.map((e) => e.id)]),
      [
        ['2026-11-30', 5160, [3, 2]],
        ['2026-11-29', 3600, [1]]
      ]
    )
    assert.equal(entrySpan(es[1]), '9:05 – 10:30')
    assert.equal(entrySpan(es[0]), '13:00 – now')
    assert.equal(sinceSeconds('2026-11-30T10:00:00.000Z', Date.parse('2026-11-30T10:00:42.900Z')), 42)
    assert.equal(sinceSeconds('2026-11-30T10:00:00.000Z', Date.parse('2026-11-30T09:00:00.000Z')), 0)
    assert.equal(toLocalInput(d1), '2026-11-30T09:05')
    assert.equal(fromLocalInput('2026-11-30T09:05'), d1)
    assert.deepEqual([fromLocalInput(''), fromLocalInput('2026-02-30T09:00'), fromLocalInput('nope')], [null, null, null])
    // The form: only what changed (an untouched field keeps its seconds), end after start.
    const withSecs = entry(9, 4, new Date(2026, 10, 30, 9, 5, 37).toISOString(), new Date(2026, 10, 30, 10, 0, 12).toISOString(), 0)
    const f = entryForm(withSecs)
    assert.deepEqual(f, { start: '2026-11-30T09:05', end: '2026-11-30T10:00' })
    assert.deepEqual(entryTimes(withSecs, f), { ok: true, times: {} })
    assert.deepEqual(entryTimes(withSecs, { ...f, start: '2026-11-30T08:45' }), { ok: true, times: { startedAt: new Date(2026, 10, 30, 8, 45).toISOString() } })
    assert.deepEqual(entryTimes(withSecs, { ...f, end: '2026-11-30T11:00' }), { ok: true, times: { endedAt: new Date(2026, 10, 30, 11, 0).toISOString() } })
    assert.deepEqual(entryTimes(withSecs, { ...f, end: '2026-11-30T09:00' }), { ok: false, error: 'The end is before the start.' })
    assert.deepEqual(entryTimes(withSecs, { ...f, start: '' }), { ok: false, error: 'Pick a start time.' })
    assert.deepEqual(entryTimes(withSecs, { ...f, end: '' }), { ok: false, error: 'Pick an end time.' })
    const runningEntry = entry(10, 4, new Date(2026, 10, 30, 9, 0).toISOString(), null, 0)
    assert.equal(entryForm(runningEntry).end, '')
    assert.deepEqual(entryTimes(runningEntry, { start: '2026-11-30T08:30', end: 'ignored' }), { ok: true, times: { startedAt: new Date(2026, 10, 30, 8, 30).toISOString() } })
  })

  await test('detail helpers: the patch of what changed, clocks, note authors', () => {
    const t = { title: 'A', description: '', status: 'todo', priority: 'medium', deadline: null } as const
    const f = detailForm(t)
    assert.deepEqual(f, { title: 'A', description: '', status: 'todo', priority: 'medium', deadline: '' })
    const same = detailPatch(t, f)
    assert.ok(same.ok && isEmptyPatch(same.patch), 'nothing changed = nothing to save')
    assert.deepEqual(detailPatch(t, { ...f, title: ' B ', deadline: '2026-12-01', status: 'done' }), {
      ok: true,
      patch: { title: 'B', status: 'done', deadline: '2026-12-01' }
    })
    assert.deepEqual(detailPatch({ ...t, deadline: '2026-12-01' }, { ...f, deadline: '' }), { ok: true, patch: { deadline: null } })
    assert.deepEqual(detailPatch(t, { ...f, description: 'x', priority: 'high' }), { ok: true, patch: { description: 'x', priority: 'high' } })
    assert.deepEqual(detailPatch(t, { ...f, title: '  ' }), { ok: false, error: 'The title can’t be empty.' })
    assert.deepEqual(detailPatch(t, { ...f, deadline: '2026-02-30' }), { ok: false, error: 'Pick a valid date.' })
    assert.deepEqual([clock(7), clock(754), clock(3723), clock(-5)], ['0:07', '12:34', '1:02:03', '0:00'])
    assert.deepEqual([tracked(0), tracked(45 * 60 + 59), tracked(2 * 3600 + 5 * 60)], ['0m', '45m', '2h 05m'])
    assert.equal(elapsedSeconds('2026-11-28T10:00:00.000Z', Date.parse('2026-11-28T10:01:05.500Z')), 65)
    assert.equal(elapsedSeconds('2026-11-28T10:00:00.000Z', Date.parse('2026-11-28T09:00:00.000Z')), 0, 'a clock behind never shows negative')
    assert.deepEqual([noteAuthor({ author: 'me' }), noteAuthor({ author: 'claude-code' }), noteAuthor({ author: 'claude' })], ['You', 'Claude Code', 'Claude'])
    assert.equal(isDayJobRefusal('Something else'), false)
  })

  await test('review tab: the PC’s snapshot read, Merge / Send back sent once per tap, the result seen live; local description + notes', async () => {
    clients.get(MATT)!.offline = false
    const phoneServer = clients.get(MATT)! as ReviewServer
    const pcClient = server.client(MATT)
    const shell = pcDb.prepare("SELECT id, uid FROM tasks WHERE title = 'Mobile shell'").get() as { id: number; uid: string }
    pcTasks.updateTask(shell.id, { description: 'Build the shell' })
    pcTasks.addNote(shell.id, '## Done: Mobile shell\n**Branch:** `claude/task-1-shell`')
    await pcSync()
    await phoneSync()
    const ws = await workspaceId(phoneServer)
    // Before the PC ever connected.
    assert.deepEqual((await loadReview(phoneServer)).items, [])
    assert.equal(pcStatus(null, Date.now()).online, false)
    const item = {
      taskUid: shell.uid, number: shell.id, title: 'Mobile shell', project: 'Forge Desk', path: ['Phone app'], branch: 'claude/task-1-shell', baseBranch: 'main', tip: 'abc1234',
      ahead: 1, behind: 0, files: [{ status: 'M', path: 'a.ts', added: 2, removed: 1 }], diffs: [{ path: 'a.ts', text: '@@ -1 +1,2 @@\n-old\n+new\n+more', trimmed: false }],
      diffTrimmed: false, verdict: { verdict: 'PASS', summary: 'Fine', text: 'ok', at: '2026-11-30T00:00:00Z' }, mergeState: { kind: 'ready', text: 'Ready to merge' }, merge: null,
      attention: [], error: null, sortAt: '2026-11-30T00:00:00Z'
    }
    assert.equal((await pcClient.rpc('review_publish', { ws, items: [item] })).error, null)
    let st = await loadReview(phoneServer)
    assert.deepEqual(st.items.map((i) => [i.number, i.title, i.files[0].added]), [[shell.id, 'Mobile shell', 2]])
    assert.equal(pcStatus(st.pcSeenAt, Date.now()).online, true)
    assert.match(pcStatus(st.pcSeenAt, Date.now() + 5 * 60_000).label, /PC offline\? Last seen 5 min ago\. Forge Desk must be running/)
    assert.deepEqual(reviewButtons(st.items[0], null), { merge: true, retry: false, sendBack: true })
    // Merge: one id per tap; sending it again (a retry after a dropped connection) is the same command.
    const id = newCommandId()
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const c1 = await sendCommand(phoneServer, ws, { id, kind: 'merge', taskUid: shell.uid })
    const c2 = await sendCommand(phoneServer, ws, { id, kind: 'merge', taskUid: shell.uid })
    const c3 = await sendCommand(phoneServer, ws, { kind: 'merge', taskUid: shell.uid })
    assert.deepEqual([c1.id, c2.id, c3.id], [id, id, id], 'a double tap is one merge')
    await assert.rejects(sendCommand(phoneServer, ws, { kind: 'send_back', taskUid: shell.uid, note: ' ' }), /Say what needs changing/)
    st = await loadReview(phoneServer)
    const mine = shownCommand(st.commands, shell.uid, Date.now())!
    assert.equal(mine.id, id)
    assert.deepEqual(reviewButtons(st.items[0], mine), { merge: false, retry: false, sendBack: false }, 'no second merge while one is on its way')
    const t0 = Date.parse(mine.created_at)
    assert.deepEqual(commandView(mine, t0 + 5_000), { label: 'Queued: waiting for the PC', tone: 'wait', final: false, offline: false })
    const late = commandView(mine, t0 + 61_000)
    assert.equal(late.offline, true)
    assert.match(late.label, /PC offline\? Forge Desk must be running/)
    // The PC takes it, merges, reports back: Queued → Merging on PC → Merged.
    assert.equal(((await pcClient.rpc('review_poll', { ws })).data as unknown[]).length, 1)
    await pcClient.rpc('review_command_update', { ws, cmd_id: id, cmd_status: 'running', cmd_result: 'Merging… (running npm test)' })
    assert.equal(commandView(shownCommand((await loadReview(phoneServer)).commands, shell.uid, Date.now())!, Date.now()).label, 'Merging on PC: (running npm test)')
    await pcClient.rpc('review_command_update', { ws, cmd_id: id, cmd_status: 'done', cmd_result: 'Merged as abc1234, version 0.40.0' })
    await pcClient.rpc('review_publish', { ws, items: [] })
    st = await loadReview(phoneServer)
    const done = commandView(shownCommand(st.commands, shell.uid, Date.now())!, Date.now())
    assert.deepEqual([done.label, done.tone, done.final], ['Merged as abc1234, version 0.40.0', 'ok', true])
    assert.deepEqual(recentResults(st, Date.now()).map((c) => c.id), [id], 'the merged item shows under "Recently done"')
    // A failed one shows the reason.
    assert.equal(commandView({ kind: 'merge', status: 'failed', result: 'Stopped: conflict in CLAUDE.md', created_at: new Date().toISOString() }, Date.now()).label, 'Failed: Stopped: conflict in CLAUDE.md')
    // Retry merge only for a stopped merge.
    const stopped = { ...item, merge: { status: 'stopped' as const, label: 'Stopped: conflict in a.ts', reason: 'conflict in a.ts', at: '' } }
    assert.deepEqual(reviewButtons(stopped, null), { merge: false, retry: true, sendBack: true })
    // The description and the notes come from the phone's own synced copy, newest first.
    const local = await page.call<ReviewTaskLocal | null>('reviewTask', shell.uid)
    assert.equal(local!.id, shell.id)
    assert.equal(local!.description, 'Build the shell')
    assert.match(local!.notes[0].text, /^## Done: Mobile shell/)
    assert.equal(local!.notes.at(-1)!.text, 'Written on the PC')
    assert.equal(await page.call('reviewTask', '00000000-0000-4000-8000-00000000dead'), null)
  })

  await test('watch later tab (Forge #361): the PC’s list read, Mark watched sent once per tap and off the list at once, a failure brings it back', async () => {
    const phoneServer = clients.get(MATT)! as ReviewServer
    const pcClient = server.client(MATT)
    const ws = await workspaceId(phoneServer)
    // Before the PC ever published.
    const empty = await loadWatchLater(phoneServer)
    assert.deepEqual([empty.items, empty.pcSeenAt], [[], null])
    const items: RemoteWatchLaterItem[] = [
      { videoId: 'aaaaaaaaaa1', source: 'youtube', title: 'Episode one', channel: 'Based Camp', durationSeconds: 3725, thumbnailUrl: 'https://i.ytimg.com/vi/aaaaaaaaaa1/mqdefault.jpg', url: 'https://www.youtube.com/watch?v=aaaaaaaaaa1', savedAt: '2026-11-28T10:00:00.000Z' },
      { videoId: 'patreon:ep9', source: 'patreon', title: 'Weekend show', channel: 'Based Camp', durationSeconds: null, thumbnailUrl: null, url: 'https://www.patreon.com/posts/9', savedAt: '2026-11-29T10:00:00.000Z' }
    ]
    assert.equal((await pcClient.rpc('watch_later_publish', { ws, items })).error, null)
    let st = await loadWatchLater(phoneServer)
    assert.deepEqual(st.items.map((i) => i.title), ['Episode one', 'Weekend show'], 'Matt’s order kept')
    assert.equal(pcStatus(st.pcSeenAt, Date.now()).online, true)
    // Mark watched: one id per tap; the same tap sent again, or a second tap, is the same command.
    const id = newCommandId()
    const c1 = await sendWatched(phoneServer, ws, 'aaaaaaaaaa1', id)
    const c2 = await sendWatched(phoneServer, ws, 'aaaaaaaaaa1', id)
    const c3 = await sendWatched(phoneServer, ws, 'aaaaaaaaaa1')
    assert.deepEqual([c1.id, c2.id, c3.id, c1.status], [id, id, id, 'queued'])
    st = await loadWatchLater(phoneServer)
    assert.deepEqual(visibleWatchLater(st.items, st.commands).map((i) => i.videoId), ['patreon:ep9'], 'off the list at once, before the PC republishes')
    assert.equal(pendingWatchLater(st.commands).length, 1)
    // The PC takes it and reports back.
    assert.equal(((await pcClient.rpc('watch_later_poll', { ws })).data as unknown[]).length, 1)
    await pcClient.rpc('watch_later_command_update', { ws, cmd_id: id, cmd_status: 'done', cmd_result: 'Marked watched on the PC.' })
    // A failed one (gone from the PC's list) shows why and the video comes back.
    const bad = await sendWatched(phoneServer, ws, 'patreon:ep9')
    await pcClient.rpc('watch_later_poll', { ws })
    await pcClient.rpc('watch_later_command_update', { ws, cmd_id: bad.id, cmd_status: 'failed', cmd_result: 'That video isn’t on Watch later on the PC any more.' })
    st = await loadWatchLater(phoneServer)
    assert.deepEqual(visibleWatchLater(st.items, st.commands).map((i) => i.videoId), ['patreon:ep9'])
    assert.deepEqual(failedWatchLater(st.commands, Date.now()).map((c) => c.result), ['That video isn’t on Watch later on the PC any more.'])
    assert.equal(pendingWatchLater(st.commands).length, 0)
    await assert.rejects(sendWatched(phoneServer, ws, '  '), /which video/)
    // Helpers: the link a tap opens, length and saved labels.
    assert.deepEqual([openUrl(items[0]), openUrl(items[1]), openUrl({ url: 'javascript:alert(1)' }), openUrl({ url: '' })], ['https://www.youtube.com/watch?v=aaaaaaaaaa1', 'https://www.patreon.com/posts/9', null, null])
    assert.deepEqual([durationLabel(3725), durationLabel(65), durationLabel(null), durationLabel(0)], ['1:02:05', '1:05', '', ''])
    assert.match(savedLabel('2026-11-28T20:00:00.000Z'), /^Saved Nov 28$/)
    // Only the list's fields leave the PC: no description, summary, Patreon feed link or other thumbnail hosts.
    const video = {
      videoId: 'bbbbbbbbbb2', source: 'youtube', media: null, twin: null, channelId: 'UCx', channelTitle: 'Chan', title: 'T', description: 'secret-ish description',
      url: 'https://www.youtube.com/watch?v=bbbbbbbbbb2', thumbnailUrl: 'https://evil.example/t.jpg', publishedAt: '', isShort: false, status: 'unwatched', firstSeenAt: '', watchedAt: null,
      summary: { durationSeconds: 600, tldr: 'tl;dr text' }
    } as unknown as WatchLaterItem['video']
    const r = remoteWatchLaterItem({ video, savedAt: 'S', youtube: 'none', youtubeError: null })
    assert.deepEqual(r, { videoId: 'bbbbbbbbbb2', source: 'youtube', title: 'T', channel: 'Chan', durationSeconds: 600, thumbnailUrl: 'https://i.ytimg.com/vi/bbbbbbbbbb2/mqdefault.jpg', url: 'https://www.youtube.com/watch?v=bbbbbbbbbb2', savedAt: 'S' })
    const pat = remoteWatchLaterItem({ video: { ...video, videoId: 'patreon:x', source: 'patreon', url: 'https://www.patreon.com/posts/1', thumbnailUrl: 'https://c10.patreonusercontent.com/x.jpg', summary: null }, savedAt: 'S', youtube: 'none', youtubeError: null })
    assert.deepEqual([pat.source, pat.thumbnailUrl, pat.url, pat.durationSeconds], ['patreon', null, 'https://www.patreon.com/posts/1', null])
  })

  await test('review helpers: diff splitting, +/- counts, trimming, diff lines, labels, links', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts', 'index 1..2 100644', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,2 +1,2 @@', ' keep', '-old', '+new',
      'diff --git a/img.png b/img.png', 'new file mode 100644', 'Binary files /dev/null and b/img.png differ',
      'diff --git a/old.ts b/new.ts', 'similarity index 90%', 'rename from old.ts', 'rename to new.ts', '@@ -1 +1 @@', '-x', '+y', ''
    ].join('\n')
    assert.deepEqual(splitDiff(diff).map((f) => f.path), ['src/a.ts', 'img.png', 'new.ts'])
    const p = phoneDiffs(diff)
    assert.deepEqual(p.counts.get('src/a.ts'), { added: 1, removed: 1 })
    assert.deepEqual(p.counts.get('img.png'), { added: null, removed: null })
    assert.match(p.diffs[0].text, /^@@ -1,2 \+1,2 @@\n keep\n-old\n\+new/)
    assert.equal(p.diffs[1].text, 'Binary file')
    assert.equal(p.trimmed, false)
    const big = `diff --git a/b.ts b/b.ts\n@@ -0,0 +1,500 @@\n${Array.from({ length: 500 }, (_, i) => `+line ${i}`).join('\n')}\n`
    const cut = phoneDiffs(big, 300)
    assert.deepEqual([cut.trimmed, cut.diffs[0].trimmed], [true, true])
    assert.ok(cut.diffs[0].text.length <= 300 && !cut.diffs[0].text.endsWith('\n'))
    assert.equal(cut.counts.get('b.ts')!.added, 500, 'counts come from the whole diff')
    assert.deepEqual(phoneDiffs(big + big.replace(/b\.ts/g, 'c.ts'), 10_000, 8_000).diffs.map((d) => [d.path, d.trimmed]), [['b.ts', false], ['c.ts', true]])
    assert.deepEqual(diffLines('@@ -1 +1 @@\n ctx\n-a\n+b\n\\ No newline at end of file').map((l) => l.kind), ['hunk', 'ctx', 'del', 'add', 'meta'])
    assert.deepEqual([changeLabel({ added: 3, removed: 0 }), changeLabel({ added: null, removed: null })], ['+3 −0', 'binary'])
    assert.equal(filesSummary([{ status: 'M', path: 'a', added: 3, removed: 1 }, { status: 'A', path: 'b', added: null, removed: null }]), '2 files · +3 −1')
    assert.deepEqual([reviewLink('#review/0A1B2C3D-0000-4000-8000-000000000001'), reviewLink('#review'), reviewLink('#today'), reviewLink('')], ['0a1b2c3d-0000-4000-8000-000000000001', '', null, null])
    assert.deepEqual([ago(30_000), ago(5 * 60_000), ago(3 * 3600_000), ago(3 * 86400_000)], ['just now', '5 min ago', '3 h ago', '3 d ago'])
    const v = latestReviewerVerdict([
      { text: '## Reviewer: CONCERN\nSafe to merge? **Not without a look** · Risky delete\n\nThe delete has no WHERE.', createdAt: 'a' },
      { text: 'Just a note', createdAt: 'b' }
    ])
    assert.deepEqual([v?.verdict, v?.summary, v?.text], ['CONCERN', 'Risky delete', 'The delete has no WHERE.'])
    assert.equal(latestReviewerVerdict([{ text: 'nothing', createdAt: 'x' }]), null)
    assert.equal(commandView({ kind: 'send_back', status: 'expired', result: null, created_at: new Date().toISOString() }, Date.now()).tone, 'bad')
  })
  port1.close()
  port2.close()

  await test('sync timer: start, 60 s, 3 s after a change, back-off after a failure, online / foreground / Sync now', () => {
    let s: SyncLoopState = initialSyncLoop()
    assert.equal(syncDue(s, 0), false, 'never while signed out')
    s = syncLoopReduce(s, { type: 'signed-in' })
    assert.equal(syncDue(s, 0), true, 'at start')
    s = syncLoopReduce(s, { type: 'started' })
    assert.equal(syncDue(s, 0), false, 'one run at a time')
    s = syncLoopReduce(s, { type: 'finished', now: 1000, ok: true, pending: 0 })
    assert.equal(syncDue(s, 1000 + SYNC_INTERVAL_MS - 1), false)
    assert.equal(syncDue(s, 1000 + SYNC_INTERVAL_MS), true, 'every 60 s')
    s = syncLoopReduce(s, { type: 'changed', now: 5000 })
    assert.equal(syncDue(s, 5000 + SYNC_DEBOUNCE_MS - 1), false)
    assert.equal(syncDue(s, 5000 + SYNC_DEBOUNCE_MS), true, '3 s after a local change')
    s = syncLoopReduce(syncLoopReduce(s, { type: 'started' }), { type: 'finished', now: 9000, ok: false, pending: 1 })
    assert.equal(syncDue(s, 9000 + SYNC_INTERVAL_MS), false, 'backs off after a failure')
    assert.equal(syncDue(s, 9000 + SYNC_RETRY_MS), true)
    assert.equal(syncDue(syncLoopReduce(s, { type: 'sync-now' }), 9001), true, 'Sync now always runs')
    const off = syncLoopReduce(s, { type: 'online', online: false })
    assert.equal(syncDue(syncLoopReduce(off, { type: 'sync-now' }), 9001), false, 'not while offline')
    assert.equal(syncDue(syncLoopReduce(off, { type: 'online', online: true }), 9001), true, 'back online: right away')
    const hidden = syncLoopReduce(s, { type: 'visible', visible: false, now: 9000 })
    assert.equal(syncDue(hidden, 9000 + SYNC_RETRY_MS * 2), false, 'nothing in the background')
    assert.equal(syncDue(syncLoopReduce(hidden, { type: 'visible', visible: true, now: 9000 + FOREGROUND_MIN_GAP_MS }), 9000 + FOREGROUND_MIN_GAP_MS), true, 'brought to the front')
    assert.equal(syncDue(syncLoopReduce(hidden, { type: 'visible', visible: true, now: 9001 }), 9001), false, '…unless it just ran')
    let ok = syncLoopReduce(syncLoopReduce(s, { type: 'started' }), { type: 'finished', now: 20_000, ok: true, pending: 2 })
    assert.equal(syncDue(ok, 20_000 + SYNC_DEBOUNCE_MS), true, 'changes made during a run go out soon after')
    ok = syncLoopReduce(syncLoopReduce(ok, { type: 'started' }), { type: 'finished', now: 30_000, ok: true, pending: 0 })
    assert.equal(syncDue(ok, 30_000 + SYNC_DEBOUNCE_MS), false)
    assert.equal(syncLoopReduce(ok, { type: 'signed-out' }).signedIn, false)
  })

  await test('status chip', () => {
    const base = { online: true, running: false, pending: 0, conflicts: 0, lastPullAt: '2026-11-27T10:00:00Z', lastError: null }
    const at = Date.parse('2026-11-27T10:05:00Z')
    assert.equal(syncChip({ ...base, online: false, pending: 3 }, at).label, 'Offline · 3 changes waiting')
    assert.equal(syncChip({ ...base, online: false }, at).label, 'Offline')
    assert.equal(syncChip({ ...base, running: true }, at).label, 'Syncing…')
    assert.equal(syncChip({ ...base, lastError: 'x' }, at).tone, 'bad')
    assert.equal(syncChip({ ...base, conflicts: 2 }, at).label, '2 conflicts')
    assert.equal(syncChip({ ...base, pending: 1 }, at).label, '1 change waiting')
    assert.equal(syncChip({ ...base, lastPullAt: null }, at).label, 'Not synced yet')
    assert.equal(syncChip(base, at).label, 'Synced 5 min ago')
  })

  await test('connection: built-in values or the saved ones, publishable keys only', () => {
    const key = 'sb_publishable_abcdefgh1234'
    assert.deepEqual(resolveConfig({ env: { url: 'https://abc.supabase.co/', key }, stored: null }).config, { url: 'https://abc.supabase.co', publishableKey: key })
    const secret = resolveConfig({ env: { url: 'https://abc.supabase.co', key: 'sb_secret_abcdefgh1234' }, stored: null })
    assert.equal(secret.config, null)
    assert.match(secret.error ?? '', /secret key/)
    assert.doesNotMatch(secret.error ?? '', /abcdefgh1234/, 'never echoes the key')
    assert.equal(resolveConfig({ env: {}, stored: JSON.stringify({ url: 'http://abc.supabase.co', publishableKey: key }) }).config, null, 'https only')
    assert.equal(resolveConfig({ env: {}, stored: JSON.stringify({ url: 'https://x.togetherforge.net', publishableKey: key }) }).config, null)
    assert.equal(resolveConfig({ env: {}, stored: '{not json' }).config, null)
    const saved = resolveConfig({ env: {}, stored: JSON.stringify({ url: 'https://abc.supabase.co', publishableKey: key }) })
    assert.deepEqual([saved.config?.url, saved.fromBuild], ['https://abc.supabase.co', false])
    assert.equal(friendly('Invalid login credentials'), 'Wrong email or password.')
    assert.match(friendly('TypeError: Failed to fetch'), /reach the sync server/)
    assert.doesNotMatch(friendly('hunter2 token eyJabc'), /hunter2|eyJ/)
  })

  await test('PWA: manifest, icons and the generated service worker', async () => {
    const m = webManifest()
    assert.equal(m.display, 'standalone')
    assert.equal(m.start_url, './')
    assert.equal(m.theme_color, THEME.background)
    for (const icon of ICONS) {
      const png = readFileSync(resolve(import.meta.dirname, '../src/mobile/public', icon.src))
      assert.equal(png.toString('latin1', 1, 4), 'PNG')
      const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)]
      assert.equal(`${w}x${h}`, icon.sizes, icon.src)
    }
    assert.ok(ICONS.some((i) => i.purpose === 'maskable') && ICONS.some((i) => i.sizes === '192x192'), 'installable on Android')
    const html = readFileSync(resolve(import.meta.dirname, '../src/mobile/index.html'), 'utf8')
    assert.match(html, /rel="manifest" href="\.\/manifest\.webmanifest"/)
    assert.match(html, /name="viewport"/)

    const files = ['index.html', 'sw.js', 'assets/a.js', 'assets/a.js.map', 'assets\\sqlite3.wasm', 'icons/icon-192.png', 'manifest.webmanifest']
    const list = precacheList(files)
    assert.deepEqual(list, ['./', 'assets/a.js', 'assets/sqlite3.wasm', 'icons/icon-192.png', 'index.html', 'manifest.webmanifest'])

    // Run the service worker against fake caches / fetch.
    const SCOPE = 'https://forge.example/app/'
    const store = new Map<string, Map<string, string>>([['forge-desk-old', new Map()]])
    const handlers: Record<string, (e: unknown) => void> = {}
    const fetched: string[] = []
    let skipped = false
    let claimed = false
    const cacheApi = (name: string) => {
      const c = store.get(name) ?? new Map<string, string>()
      store.set(name, c)
      return {
        addAll: async (urls: string[]) => urls.forEach((u) => c.set(u, `cached ${u}`)),
        match: async (req: string | { url: string }) => c.get(typeof req === 'string' ? req : req.url),
        put: async (req: { url: string }, res: { body: string }) => void c.set(req.url, res.body)
      }
    }
    const sandbox = {
      URL,
      Promise,
      self: {
        registration: { scope: SCOPE },
        location: { origin: 'https://forge.example' },
        addEventListener: (t: string, h: (e: unknown) => void) => (handlers[t] = h),
        skipWaiting: () => ((skipped = true), Promise.resolve()),
        clients: { claim: () => ((claimed = true), Promise.resolve()) }
      },
      caches: {
        open: async (n: string) => cacheApi(n),
        keys: async () => Array.from(store.keys()),
        delete: async (n: string) => store.delete(n)
      },
      fetch: async (req: { url: string }) => (fetched.push(req.url), { ok: true, body: `net ${req.url}`, clone: () => ({ body: `net ${req.url}` }) })
    }
    vm.runInNewContext(serviceWorkerSource('1.2.3-x', files), sandbox)
    const wait = async (h: string, extra: Record<string, unknown> = {}) => {
      let p: Promise<unknown> = Promise.resolve()
      let responded: Promise<unknown> | null = null
      handlers[h]({ ...extra, waitUntil: (x: Promise<unknown>) => (p = x), respondWith: (x: Promise<unknown>) => (responded = x) })
      await p
      return responded as Promise<unknown> | null
    }
    await wait('install')
    assert.ok(skipped)
    const cache = store.get('forge-desk-1.2.3-x')!
    assert.ok(cache.has(SCOPE) && cache.has(`${SCOPE}assets/sqlite3.wasm`) && !cache.has(`${SCOPE}sw.js`))
    await wait('activate')
    assert.ok(claimed)
    assert.deepEqual(Array.from(store.keys()), ['forge-desk-1.2.3-x'], 'older builds’ caches removed')
    const req = (url: string, more: Record<string, unknown> = {}) => ({ request: { url, method: 'GET', mode: 'cors', ...more } })
    assert.equal(await wait('fetch', req('https://abc.supabase.co/rest/v1/rpc/sync_pull', { method: 'POST' })), null, 'POSTs untouched')
    assert.equal(await wait('fetch', req('https://abc.supabase.co/rest/v1/sync_meta')), null, 'other origins untouched')
    assert.equal(await wait('fetch', req(`${SCOPE}some/deep/link`, { mode: 'navigate' })), `cached ${SCOPE}`, 'offline navigation gets the app')
    assert.equal(await wait('fetch', req(`${SCOPE}assets/a.js`)), `cached ${SCOPE}assets/a.js`)
    assert.deepEqual(fetched, [])
    const res = (await wait('fetch', req(`${SCOPE}assets/late.js`))) as { body: string }
    assert.equal(res.body, `net ${SCOPE}assets/late.js`)
    assert.ok(cache.has(`${SCOPE}assets/late.js`), 'a missed asset is cached for next time')
  })

  await test('deploy: vercel.json (SPA fallback, cache headers, CSP for one Supabase project)', () => {
    const file = JSON.parse(readFileSync(resolve(import.meta.dirname, '../vercel.json'), 'utf8')) as Record<string, unknown>
    assert.deepEqual(file, vercelConfig(), 'vercel.json matches src/mobile/deploy.ts (regenerate it from vercelConfig())')
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
    assert.equal(file.buildCommand, 'npm run build:mobile')
    assert.ok(pkg.scripts['build:mobile'], 'the build command exists')
    assert.equal(file.outputDirectory, 'dist-mobile')
    assert.match(String(file.installCommand), /ELECTRON_SKIP_BINARY_DOWNLOAD=1/, 'Vercel never downloads Electron')

    // SPA fallback: deep links get the app, build files never do (a missing script is a 404, not HTML).
    const rewrite = new RegExp(`^${SPA_REWRITE.source}$`)
    for (const path of ['/', '/today', '/some/deep/link', '/index.html']) assert.ok(rewrite.test(path), path)
    for (const path of ['/assets/index-abc.js', '/assets/sqlite3.wasm', '/icons/icon-192.png', '/sw.js', '/manifest.webmanifest']) assert.ok(!rewrite.test(path), path)
    assert.equal(SPA_REWRITE.destination, '/index.html')

    // Cache headers: the service worker, page and manifest always revalidate; hashed assets are immutable.
    const headers = file.headers as { source: string; headers: { key: string; value: string }[] }[]
    const get = (source: string, key: string) => headers.find((h) => h.source === source)?.headers.find((x) => x.key === key)?.value
    for (const source of ['/sw.js', '/index.html', '/', '/manifest.webmanifest']) assert.equal(get(source, 'Cache-Control'), NO_CACHE, source)
    assert.equal(get('/assets/(.*)', 'Cache-Control'), IMMUTABLE)
    assert.equal(get('/(.*)', 'Cache-Control'), undefined, 'no catch-all cache rule that would cover sw.js')
    assert.equal(get('/(.*)', 'X-Frame-Options'), 'DENY')

    // CSP: the app itself, sqlite-wasm's compile step and Supabase; nothing inline, no eval, no other host.
    const header = get('/(.*)', 'Content-Security-Policy') ?? ''
    assert.equal(header, contentSecurityPolicy(SUPABASE_ANY))
    const directives = (csp: string) => Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]))
    const h = directives(header)
    assert.deepEqual(h['script-src'], ["'self'", "'wasm-unsafe-eval'"])
    assert.deepEqual(h['connect-src'], ["'self'", 'https://*.supabase.co'])
    assert.deepEqual(h['frame-ancestors'], ["'none'"])
    assert.doesNotMatch(header, /unsafe-inline|'unsafe-eval'|\bhttp:|\*\s|\* ;/)
    for (const [k, v] of Object.entries(h)) assert.ok(k === 'connect-src' || v.every((x) => x.startsWith("'") || x === 'data:' || x === 'blob:' || (k === 'img-src' && x === 'https://i.ytimg.com')), `${k} allows only the app`)
    assert.deepEqual(h['img-src'], ["'self'", 'data:', 'blob:', 'https://i.ytimg.com'], 'Watch later thumbnails (Forge #361): YouTube’s image host only')

    // The build's <meta> CSP: exactly the project in VITE_SUPABASE_URL.
    const meta = metaContentSecurityPolicy('https://abcdefgh.supabase.co/')!
    assert.deepEqual(directives(meta)['connect-src'], ["'self'", 'https://abcdefgh.supabase.co'])
    assert.equal(directives(meta)['frame-ancestors'], undefined, 'a <meta> CSP cannot carry frame-ancestors')
    assert.doesNotMatch(meta, /\*/)
    assert.equal(metaContentSecurityPolicy(undefined), null)
    assert.equal(supabaseOrigin('http://abc.supabase.co'), null, 'https only')
    assert.equal(supabaseOrigin('not a url'), null)
    assert.equal(supabaseOrigin(' https://abc.supabase.co/rest/v1/ '), 'https://abc.supabase.co')

    // index.html has no inline script or style the CSP would block.
    const html = readFileSync(resolve(import.meta.dirname, '../src/mobile/index.html'), 'utf8')
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>|<style|\sstyle="|\son[a-z]+="/i)
  })

  await test('android app (Forge #359): deep links, review notifications, APK updates, the build helpers, its CSP', () => {
    const uid = '0a1b2c3d-0000-4000-8000-000000000001'
    assert.equal(deepLinkHash(`forgedesk://review/${uid}`), `#review/${uid}`)
    assert.equal(deepLinkHash('forgedesk://review'), '#review')
    assert.equal(deepLinkHash(`forgedesk://app/#review/${uid}`), `#review/${uid}`, 'the alert link with Phone app address forgedesk://app')
    assert.equal(deepLinkHash(`https://forge-desk.vercel.app/#review/${uid}`), null, 'only our scheme')
    assert.equal(deepLinkHash('forgedesk://somewhere/else'), null)
    assert.equal(deepLinkHash('not a url'), null)

    const item = (n: number, merge: RemoteReviewItem['merge'] = null): RemoteReviewItem =>
      ({ taskUid: `00000000-0000-4000-8000-00000000000${n}`, number: n, title: `Item ${n}`, merge }) as RemoteReviewItem
    const first = reviewAlerts([item(1)], null)
    assert.deepEqual(first.show, [], 'the first look on a phone records what is there and shows nothing')
    const next = reviewAlerts([item(1), item(2)], first.seen)
    assert.deepEqual(next.show.map((a) => [a.title, a.body]), [['Ready for review', '#2 Item 2']], 'only the new item')
    assert.deepEqual(reviewAlerts([item(1), item(2)], next.seen).show, [], 'never twice')
    const stopped = { status: 'stopped', label: 'Stopped: conflict', reason: 'conflict in a.ts', at: '2026-12-01T00:00:00Z' } as RemoteReviewItem['merge']
    const stop = reviewAlerts([item(1), item(2, stopped)], next.seen)
    assert.deepEqual(stop.show.map((a) => [a.title, a.body, a.taskUid]), [['Merge stopped', '#2 Item 2: conflict in a.ts', item(2).taskUid]])
    const again = reviewAlerts([item(1), item(2, { ...stopped!, at: '2026-12-01T01:00:00Z' })], stop.seen)
    assert.equal(again.show.length, 1, 'a later stop (Retry merge failed again) alerts again')
    const gone = reviewAlerts([item(1)], again.seen)
    assert.equal(reviewAlerts([item(1), item(2)], gone.seen).show.length, 1, 'an item back in Review after a send-back alerts again')
    assert.ok(notificationId('review:x') > 0 && notificationId('review:x') <= 0x7fffffff && notificationId('review:x') === notificationId('review:x'))
    assert.notEqual(notificationId('review:x'), notificationId('review:y'))

    const rel = (v: string, extra: Partial<GithubRelease> = {}): GithubRelease => ({
      tag_name: `${APK_TAG_PREFIX}${v}`,
      html_url: `https://github.com/x/releases/${v}`,
      assets: [{ name: `Forge-Desk-${v}.apk`, browser_download_url: `https://github.com/x/${v}.apk` }],
      ...extra
    })
    const releases = [rel('0.41.0'), rel('0.43.0', { prerelease: true }), rel('0.42.0'), rel('0.44.0', { assets: [] }), { tag_name: 'v9.0.0', html_url: 'x', assets: [] }, rel('0.45.0', { draft: true })]
    assert.deepEqual(latestApk(releases, '0.40.0'), { version: '0.42.0', url: 'https://github.com/x/0.42.0.apk', page: 'https://github.com/x/releases/0.42.0' })
    assert.equal(latestApk(releases, '0.42.0'), null, 'nothing newer')
    assert.equal(latestApk([], '0.40.0'), null)
    assert.equal(latestApk([rel('0.41.0', { assets: [{ name: 'a.apk', browser_download_url: 'http://insecure/a.apk' }] })], '0.40.0'), null, 'https downloads only')
    assert.deepEqual([versionCode('0.40.0'), versionCode('1.2.3'), versionCode('x')], [40_000, 1_002_003, null])
    const gradle = readFileSync(resolve(import.meta.dirname, '../android/app/build.gradle'), 'utf8')
    assert.match(gradle, /semver\[0\]\.toInteger\(\) \* 1000000 \+ semver\[1\]\.toInteger\(\) \* 1000 \+ semver\[2\]\.toInteger\(\)/, 'build.gradle computes the same versionCode')
    assert.doesNotMatch(gradle, /storePassword\s+['"]/, 'no password in build.gradle')

    // Build helpers: where the tools and the key are, without touching the real PC.
    const has = (paths: string[]) => (p: string) => paths.includes(p)
    const studio = join('C:/PF', 'Android', 'Android Studio', 'jbr')
    assert.equal(findJdk({ ProgramFiles: 'C:/PF' }, has([join(studio, 'bin', 'java.exe'), join(studio, 'bin', 'keytool.exe')])), studio, 'the JDK inside Android Studio')
    assert.equal(findJdk({ JAVA_HOME: 'C:/jdk', ProgramFiles: 'C:/PF' }, has([join('C:/jdk', 'bin', 'java.exe')])), null, 'a JDK needs keytool too')
    assert.equal(findSdk({ LOCALAPPDATA: 'C:/L' }, has([join('C:/L', 'Android', 'Sdk', 'platforms')])), join('C:/L', 'Android', 'Sdk'))
    assert.equal(findSdk({ ANDROID_HOME: 'D:/sdk' }, has([])), null)
    assert.deepEqual(installSteps({ jdk: false, sdk: false }), [])
    assert.match(installSteps({ jdk: true, sdk: true }).join('\n'), /Android Studio/)
    assert.equal(keystorePath({ APPDATA: 'C:/AD' }), join('C:/AD', 'ForgeDesk', 'android-signing', 'forge-desk-release.p12'), 'outside the repo')
    assert.equal(keystorePath({ FORGE_ANDROID_KEYSTORE: 'X:/k.p12', APPDATA: 'C:/AD' }), 'X:/k.p12')
    const kt = keytoolArgs('k.p12', 'PW_VAR')
    assert.deepEqual([kt[kt.indexOf('-storepass:env') + 1], kt[kt.indexOf('-keypass:env') + 1]], ['PW_VAR', 'PW_VAR'], 'the password only through the environment')
    assert.equal(localProperties('C:\\Users\\m\\Sdk'), 'sdk.dir=C\\:\\\\Users\\\\m\\\\Sdk\n')
    assert.deepEqual([apkFileName('0.41.0'), releaseTag('0.41.0')], ['Forge-Desk-0.41.0.apk', 'android-v0.41.0'])
    const ignore = readFileSync(resolve(import.meta.dirname, '../.gitignore'), 'utf8')
    for (const pat of ['*.jks', '*.keystore', '*.p12', 'android-signing/']) assert.ok(ignore.split(/\r?\n/).includes(pat), `.gitignore has ${pat}`)

    // The APK's build (--mode android) may also ask GitHub for releases; the web build may not.
    const directives = (csp: string) => Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]))
    assert.deepEqual(directives(metaContentSecurityPolicy('https://abcdefgh.supabase.co', { android: true })!)['connect-src'], ["'self'", 'https://abcdefgh.supabase.co', 'https://api.github.com'])
    assert.deepEqual(directives(metaContentSecurityPolicy('https://abcdefgh.supabase.co')!)['connect-src'], ["'self'", 'https://abcdefgh.supabase.co'])
    const manifest = readFileSync(resolve(import.meta.dirname, '../android/app/src/main/AndroidManifest.xml'), 'utf8')
    assert.match(manifest, /android:scheme="forgedesk"/)
    assert.match(manifest, /android:allowBackup="false"/, 'the session is never in an Android cloud backup')
  })

  console.log(`mobile-smoke: ${passed} passed`)
} finally {
  for (const d of opened) {
    try {
      d.close()
    } catch {
      /* already closed */
    }
  }
  await server.close()
  rmSync(root, { recursive: true, force: true })
}
