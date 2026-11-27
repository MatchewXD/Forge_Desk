// Test of the sync engine (Forge #301) with two devices: a "PC" and a "phone", each its own SQLite file
// (the real repositories and migrations), syncing through the real RpcSyncTransport against one
// PGlite "Supabase" (scripts/supabase-pglite.ts). No network. Part of `npm run test:sync`.
// Covers: sync off / lease / schema gate, first upload, pulling a whole board onto a fresh phone
// (#numbers kept, seeded work types adopted, no echo), number authority (the PC numbers a phone-made
// item, the phone re-keys it), field-level merge, same-field conflicts (logged, server version
// applied), delete wins, one running timer, duplicate completions, offline and back.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { IdeaRepository, TaskRepository, TimeRepository, openDatabase, type DbLike, type SqlValue } from '../src/shared/db/index.ts'
import {
  RpcSyncTransport,
  SYNC_SCHEMA_VERSION,
  SyncEngine,
  getSyncState,
  listConflicts,
  outboxCount,
  setSyncEnabled,
  type SyncTransport
} from '../src/shared/sync/index.ts'
import { createFakeSupabase } from './supabase-pglite.ts'

const MATT = '33333333-3333-4333-8333-333333333333'
const root = mkdtempSync(join(tmpdir(), 'forge-sync-engine-'))
const server = await createFakeSupabase()
const opened: DatabaseSync[] = []
let passed = 0
const test = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}
const pause = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms))
/**
 * The engine gets only the DbLike members (Forge #302), through a deliberately narrow wrapper like the
 * phone's sqlite-wasm adapter: anything else it touched would throw here.
 */
const narrow = (raw: DatabaseSync): DbLike =>
  Object.freeze({
    exec: (sql: string) => raw.exec(sql),
    prepare: (sql: string) => {
      const st = raw.prepare(sql)
      return Object.freeze({
        run: (...p: SqlValue[]) => st.run(...p),
        get: (...p: SqlValue[]) => st.get(...p),
        all: (...p: SqlValue[]) => st.all(...p)
      })
    },
    get isTransaction() {
      return raw.isTransaction
    }
  })
const device = (name: string, numberAuthority: boolean) => {
  const db = openDatabase(join(root, `${name}.db`))
  opened.push(db)
  const client = server.client(MATT)
  const engine = new SyncEngine(narrow(db), { transport: new RpcSyncTransport(client), numberAuthority, holder: name })
  return { db, client, engine, tasks: new TaskRepository(db), time: new TimeRepository(db) }
}
const ok = async (e: SyncEngine) => {
  const r = await e.sync()
  assert.equal(r.status, 'ok', JSON.stringify(r))
  return r
}
const byTitle = (db: DatabaseSync, title: string) => db.prepare('SELECT * FROM tasks WHERE title = ?').get(title) as { id: number; uid: string; title: string; status: string; parent_id: number | null } | undefined

try {
  console.log('sync-engine-smoke')
  const pc = device('pc', true)
  const phone = device('phone', false)

  // The PC's board before sync is switched on.
  const vision = pc.tasks.createTask({ title: 'Together Forge' })
  const project = pc.tasks.createTask({ parentId: vision.id, title: 'Forge Desk', repoPath: join(root, 'repo') })
  const milestone = pc.tasks.createTask({ parentId: project.id, title: 'Phone app' })
  const task = pc.tasks.createTask({ parentId: milestone.id, title: 'Sync engine', priority: 'high' })
  pc.tasks.addNote(task.id, 'Written on the PC')

  await test('sync off: nothing happens; the lease keeps a second syncer out', async () => {
    assert.equal((await pc.engine.sync()).status, 'skipped')
    assert.equal(pc.client.calls.length, 0, 'no network while off')
    setSyncEnabled(pc.db, true)
    setSyncEnabled(phone.db, true)
    const other = new SyncEngine(pc.db, { transport: new RpcSyncTransport(pc.client), numberAuthority: true, holder: 'mcp' })
    assert.ok(pc.engine.acquireLease())
    assert.equal(other.acquireLease(), false)
    assert.equal((await other.sync()).reason, 'another process is syncing')
    pc.engine.releaseLease()
    const expired = new SyncEngine(pc.db, {
      transport: new RpcSyncTransport(pc.client),
      numberAuthority: true,
      holder: 'old',
      now: () => new Date(Date.now() - 10 * 60_000)
    })
    assert.ok(expired.acquireLease())
    assert.ok(other.acquireLease(), 'an expired lease can be taken over')
    other.releaseLease()
  })

  await test('schema gate: an older server blocks (working locally), a newer one syncs with a notice', async () => {
    const gate = (v: number): SyncTransport => {
      const real = new RpcSyncTransport(pc.client)
      return { ensureWorkspace: () => real.ensureWorkspace(), schemaVersion: async () => v, push: (w, c) => real.push(w, c), pull: (w, s, l) => real.pull(w, s, l) }
    }
    const r = await new SyncEngine(pc.db, { transport: gate(SYNC_SCHEMA_VERSION - 1), numberAuthority: true }).sync()
    assert.equal(r.status, 'blocked')
    assert.match(getSyncState(pc.db).lastError ?? '', /supabase db push/)
    const n = await new SyncEngine(pc.db, { transport: gate(SYNC_SCHEMA_VERSION + 1), numberAuthority: true }).sync()
    assert.equal(n.status, 'ok')
    assert.equal(n.serverNewer, true)
    assert.match(getSyncState(pc.db).lastError ?? '', /update Forge Desk/)
  })

  await test('first upload from the PC, then a fresh phone pulls the whole board', async () => {
    const queued = pc.engine.uploadAll()
    assert.ok(queued >= 5 + 7, 'tasks, note and the seeded work types')
    const r = await ok(pc.engine)
    assert.ok(r.pushed >= queued)
    assert.equal(outboxCount(pc.db), 0)
    const p = await ok(phone.engine)
    assert.ok(p.pulled >= queued)
    for (const t of [vision, project, milestone, task]) {
      const there = byTitle(phone.db, t.title)!
      assert.equal(there.id, t.id, `#${t.id} keeps its number on the phone`)
      assert.equal(there.uid, (pc.db.prepare('SELECT uid FROM tasks WHERE id = ?').get(t.id) as { uid: string }).uid)
    }
    assert.equal(byTitle(phone.db, 'Sync engine')!.parent_id, milestone.id)
    assert.deepEqual(phone.tasks.listNotes(task.id).map((n) => n.text), ['Written on the PC'])
    assert.equal(phone.db.prepare('SELECT repo_path FROM tasks WHERE id = ?').get(project.id)!.repo_path, null, 'repo_path stayed on the PC')
    const names = (phone.db.prepare('SELECT name FROM work_types').all() as { name: string }[]).length
    assert.equal(names, 7, 'the phone’s own seeded work types were adopted, not duplicated')
    assert.equal(outboxCount(phone.db), 0, 'applying pulled rows records nothing (no echo)')
    assert.equal((await ok(phone.engine)).pushed, 0)
  })

  await test('number authority: an item made on the phone gets its #number from the PC, and the phone re-keys it', async () => {
    const made = phone.tasks.createTask({ parentId: milestone.id, title: 'Made on the phone' })
    assert.ok(made.id >= 1_000_000_000, 'phone-made items start far above any #number')
    phone.tasks.addNote(made.id, 'Phone note')
    // A local-only table pointing at it (here the queue state) must follow the re-key too.
    phone.db.prepare('UPDATE queue_state SET current_task_id = ?, last_task_id = ? WHERE id = 1').run(made.id, made.id)
    await ok(phone.engine)
    await ok(pc.engine) // pulls it, numbers it, pushes the number
    const onPc = byTitle(pc.db, 'Made on the phone')!
    assert.ok(onPc.id < 1_000_000_000)
    const serverRow = (await server.pg.query<{ number: number }>('select number from public.tasks where uid = $1', [onPc.uid])).rows[0]
    assert.equal(Number(serverRow.number), onPc.id)
    await ok(phone.engine)
    const onPhone = byTitle(phone.db, 'Made on the phone')!
    assert.equal(onPhone.id, onPc.id, 'same #number on both devices')
    assert.deepEqual(phone.tasks.listNotes(onPhone.id).map((n) => n.text), ['Phone note'], 'its note moved with it')
    const q = phone.db.prepare('SELECT current_task_id AS c, last_task_id AS l FROM queue_state').get() as { c: number; l: number }
    assert.deepEqual([q.c, q.l], [onPc.id, onPc.id], 'local-only references moved too')
    phone.db.prepare('UPDATE queue_state SET current_task_id = NULL, last_task_id = NULL WHERE id = 1').run()
    assert.equal(outboxCount(phone.db), 0)
  })

  await test('different fields edited on both devices: both edits survive everywhere', async () => {
    phone.tasks.updateTask(task.id, { title: 'Sync engine (phone title)' })
    pc.tasks.updateTask(task.id, { status: 'in_progress' })
    await ok(phone.engine)
    await ok(pc.engine)
    await ok(phone.engine)
    for (const d of [pc, phone]) {
      const t = d.tasks.getTask(task.id)!
      assert.deepEqual([t.title, t.status], ['Sync engine (phone title)', 'in_progress'])
    }
  })

  await test('the same field on both: the later edit wins; the loser is in the conflicts log', async () => {
    phone.tasks.updateTask(task.id, { description: 'older (phone)' })
    await pause(10)
    pc.tasks.updateTask(task.id, { description: 'newer (PC)' })
    await ok(pc.engine)
    const r = await ok(phone.engine)
    assert.ok(r.conflicts >= 1)
    assert.equal(phone.tasks.getTask(task.id)!.description, 'newer (PC)', 'the server’s version is applied back')
    const c = listConflicts(phone.db)[0]
    assert.equal(c.kind, 'lost-fields')
    assert.match(JSON.stringify(c.lost), /older \(phone\)/)
  })

  await test('delete wins: an edit of an item deleted on the PC is refused and the phone removes it', async () => {
    const doomed = pc.tasks.createTask({ parentId: milestone.id, title: 'Doomed' })
    await ok(pc.engine)
    await ok(phone.engine)
    phone.tasks.updateTask(doomed.id, { title: 'Doomed but edited on the phone' })
    pc.tasks.deleteTask(doomed.id)
    await ok(pc.engine)
    await ok(phone.engine)
    assert.equal(phone.tasks.getTask(doomed.id), null)
    assert.ok(listConflicts(phone.db).some((c) => c.kind === 'deleted-elsewhere' && JSON.stringify(c.lost).includes('edited on the phone')))
  })

  await test('one running timer: the earlier one is stopped at the later one’s start, on both devices', async () => {
    pc.time.start({ taskId: task.id }, new Date('2026-11-27T09:00:00Z'))
    await pause()
    phone.time.start({ taskId: milestone.id }, new Date('2026-11-27T09:30:00Z'))
    await ok(pc.engine)
    await ok(phone.engine)
    await ok(pc.engine)
    for (const d of [pc, phone]) {
      const running = d.db.prepare('SELECT started_at FROM time_entries WHERE ended_at IS NULL').all() as { started_at: string }[]
      assert.equal(running.length, 1)
      assert.equal(running[0].started_at, '2026-11-27T09:30:00.000Z')
      const stopped = d.db.prepare("SELECT ended_at FROM time_entries WHERE started_at = '2026-11-27T09:00:00.000Z'").get() as { ended_at: string }
      assert.equal(stopped.ended_at, '2026-11-27T09:30:00.000Z')
    }
  })

  await test('the same recurring occurrence completed on both: logged once', async () => {
    const daily = pc.tasks.createTask({ parentId: milestone.id, title: 'Daily check', recurrence: 'daily', deadline: '2026-11-27' })
    await ok(pc.engine)
    await ok(phone.engine)
    pc.tasks.completeTask(daily.id)
    phone.tasks.completeTask(daily.id)
    await ok(pc.engine)
    await ok(phone.engine)
    await ok(pc.engine)
    for (const d of [pc, phone]) {
      assert.equal((d.db.prepare('SELECT count(*) AS n FROM task_completions WHERE task_id = ?').get(daily.id) as { n: number }).n, 1)
    }
  })

  await test('offline: the run fails softly, the outbox is kept and goes out once back online', async () => {
    phone.tasks.updateTask(task.id, { priority: 'urgent' })
    phone.client.offline = true
    const r = await phone.engine.sync()
    assert.equal(r.status, 'error')
    assert.match(r.reason ?? '', /offline/)
    assert.equal(outboxCount(phone.db), 1)
    assert.match(getSyncState(phone.db).lastError ?? '', /offline/)
    phone.client.offline = false
    await ok(phone.engine)
    assert.equal(outboxCount(phone.db), 0)
    await ok(pc.engine)
    assert.equal(pc.tasks.getTask(task.id)!.priority, 'urgent')
    assert.equal(getSyncState(phone.db).lastError, null)
    assert.equal(getSyncState(phone.db).leaseHolder, null, 'the lease is released')
  })

  await test('time entries without an import key are never "adopted" by each other (review fix)', async () => {
    for (const d of [pc, phone]) d.time.stopTimer()
    await ok(pc.engine)
    await ok(phone.engine)
    await ok(pc.engine)
    // Both devices start a timer (no Clockify keys, import_key NULL) before hearing of the other's.
    pc.time.start({ taskId: task.id, note: 'PC work' }, new Date('2026-11-28T08:00:00Z'))
    phone.time.start({ taskId: milestone.id, note: 'Phone work' }, new Date('2026-11-28T08:20:00Z'))
    await ok(phone.engine)
    await ok(pc.engine) // the server stopped the PC's entry; the PC pulls both
    await ok(phone.engine)
    for (const d of [pc, phone]) {
      const rows = d.db
        .prepare("SELECT note, started_at, ended_at FROM time_entries WHERE started_at >= '2026-11-28' ORDER BY started_at")
        .all() as { note: string; started_at: string; ended_at: string | null }[]
      assert.deepEqual(
        rows.map((r) => [r.note, r.started_at, r.ended_at]),
        [
          ['PC work', '2026-11-28T08:00:00.000Z', '2026-11-28T08:20:00.000Z'],
          ['Phone work', '2026-11-28T08:20:00.000Z', null]
        ],
        'both entries kept, nothing overwritten'
      )
    }
  })

  await test('a row that fails to apply is logged, retried on the next sync and resolved', async () => {
    phone.db.exec("CREATE TRIGGER block_countdowns BEFORE INSERT ON countdowns BEGIN SELECT RAISE(ABORT, 'temporarily broken'); END")
    pc.db.prepare("INSERT INTO countdowns (title, root_id, created_at, updated_at) VALUES ('Go Public', ?, 'x', 'x')").run(project.id)
    await ok(pc.engine)
    const r = await ok(phone.engine)
    assert.ok(r.conflicts >= 1)
    const failed = listConflicts(phone.db).find((c) => c.kind === 'apply-failed' && c.table === 'countdowns')!
    assert.equal(failed.resolvedAt, null)
    assert.equal((phone.db.prepare('SELECT count(*) AS n FROM countdowns').get() as { n: number }).n, 0)
    phone.db.exec('DROP TRIGGER block_countdowns')
    await ok(phone.engine) // nothing new on the server, but the failed row is retried
    assert.equal((phone.db.prepare('SELECT title FROM countdowns').get() as { title: string }).title, 'Go Public')
    assert.ok(listConflicts(phone.db).find((c) => c.id === failed.id)!.resolvedAt)
  })

  await test('only the PC uploads everything; a #number already taken on the PC gets a new number', async () => {
    assert.throws(() => phone.engine.uploadAll(), /Only the PC/)
    // The server says #9999 for an item the PC doesn't have yet, but the PC's #9999 is another item.
    const local = pc.tasks.createTask({ parentId: milestone.id, title: 'PC item' })
    pc.db.exec(`UPDATE tasks SET id = 9999 WHERE id = ${local.id}`)
    phone.tasks.createTask({ parentId: milestone.id, title: 'Claims 9999' })
    await ok(phone.engine)
    await server.pg.query("update public.tasks set number = 9999 where title = 'Claims 9999'")
    await ok(pc.engine)
    const there = byTitle(pc.db, 'Claims 9999')!
    assert.notEqual(there.id, 9999)
    assert.ok(listConflicts(pc.db).some((c) => c.kind === 'number-taken'))
    const n = (await server.pg.query<{ number: number }>("select number from public.tasks where title = 'Claims 9999'")).rows[0]
    assert.equal(Number(n.number), there.id, 'the PC pushed the new number')
  })

  await test('ideas and their tags (WITHOUT ROWID): a tag synced, a tag removed; sync keeps going', async () => {
    const ideasPc = new IdeaRepository(pc.db)
    const ideasPhone = new IdeaRepository(phone.db)
    const idea = ideasPc.createIdea({ title: 'Phone widget', tags: ['phone', 'later'] })
    await ok(pc.engine)
    const r = await ok(phone.engine)
    assert.equal(r.conflicts, 0)
    const onPhone = ideasPhone.search({ text: 'Phone widget' }).ideas[0]
    assert.ok(onPhone)
    assert.deepEqual([...onPhone.tags].sort(), ['later', 'phone'])
    ideasPc.updateIdea(idea.id, { removeTags: ['later'] })
    ideasPhone.updateIdea(onPhone.id, { addTags: ['from-phone'] })
    await ok(pc.engine)
    await ok(phone.engine)
    await ok(pc.engine)
    for (const ideas of [ideasPc, ideasPhone]) {
      const i = ideas.search({ text: 'Phone widget' }).ideas[0]
      assert.deepEqual([...i.tags].sort(), ['from-phone', 'phone'])
    }
    assert.ok(!listConflicts(phone.db).some((c) => c.table === 'idea_tags' && !c.resolvedAt), 'no stuck tag rows')
    assert.ok(!listConflicts(pc.db).some((c) => c.table === 'idea_tags' && !c.resolvedAt))
  })

  await test('a tombstone that can’t be applied is logged and retried, not a stuck pull', async () => {
    const gone = pc.tasks.createTask({ parentId: milestone.id, title: 'Delete me' })
    await ok(pc.engine)
    await ok(phone.engine)
    phone.db.exec("CREATE TRIGGER block_delete BEFORE DELETE ON tasks WHEN OLD.title = 'Delete me' BEGIN SELECT RAISE(ABORT, 'blocked'); END")
    pc.tasks.deleteTask(gone.id)
    await ok(pc.engine)
    const r = await ok(phone.engine)
    assert.ok(r.conflicts >= 1, 'logged, and the run still finished')
    assert.ok(phone.tasks.getTask(gone.id))
    phone.db.exec('DROP TRIGGER block_delete')
    await ok(phone.engine)
    assert.equal(phone.tasks.getTask(gone.id), null, 'applied on the retry')
  })

  console.log(`sync-engine-smoke: ${passed} passed`)
} finally {
  for (const d of opened) {
    try {
      d.close()
    } catch {
      // closed
    }
  }
  await server.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
