// Test of the sync groundwork (Forge #299, docs/SYNC_PLAN.md section 13 item 1) against temp
// databases (no network, no Supabase):
//   npm run test:sync
// Covers: migration 24 on a pre-sync database (uids backfilled, unique, notes still append-only),
// every table/column classified in sync/tables.ts, uids on new rows, nothing recorded while sync is
// off (behaviour as today), the outbox for app- and MCP-style writes (insert / changed columns only /
// local-only columns ignored / delete), cascades, a second connection (another process) noticing the
// switch, no echo while applying pulled changes, trigger re-install when the column map changes, and
// the hybrid logical clock.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { IdeaRepository, TaskRepository, TimeRepository, UpNextRepository, openDatabase } from '../src/shared/db/index.ts'
import { migrationSql } from '../src/shared/db/schema.ts'
import {
  HlcClock,
  LOCAL_TABLES,
  SYNCED_TABLES,
  compareHlc,
  formatHlc,
  getSyncState,
  hlcReceive,
  hlcTick,
  listOutbox,
  outboxCount,
  parseHlc,
  setSyncEnabled,
  syncedColumnNames,
  triggersVersion,
  withSyncApplying
} from '../src/shared/sync/index.ts'

const root = mkdtempSync(join(tmpdir(), 'forge-sync-'))
let passed = 0
const test = (name: string, fn: () => void): void => {
  fn()
  passed++
  console.log(`  ok  ${name}`)
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const count = (db: DatabaseSync, sql: string, ...p: (string | number)[]): number => (db.prepare(sql).get(...p) as { n: number }).n

const open: DatabaseSync[] = []
try {
  console.log('sync-smoke')

  test('migration 24 on a pre-sync database: uids backfilled and unique, notes stay append-only', () => {
    const file = join(root, 'old.db')
    const old = new DatabaseSync(file)
    for (let i = 1; i <= 23; i++) old.exec(migrationSql(i))
    old.exec('PRAGMA user_version = 23')
    old.exec(
      "INSERT INTO tasks (id, level, title, created_at, updated_at) VALUES (1, 'vision', 'V', '2026-01-01', '2026-01-01'), (2, 'project', 'P', '2026-01-01', '2026-01-01')"
    )
    old.exec('UPDATE tasks SET parent_id = 1 WHERE id = 2')
    old.exec("INSERT INTO task_notes (task_id, created_at, author, text) VALUES (1, '2026-01-01', 'me', 'first note')")
    old.close()
    const db = openDatabase(file)
    for (const t of SYNCED_TABLES) {
      assert.equal(count(db, `SELECT count(*) AS n FROM ${t.name} WHERE uid IS NULL`), 0, `${t.name}: no row without a uid`)
    }
    const uids = (db.prepare('SELECT uid FROM tasks UNION ALL SELECT uid FROM task_notes UNION ALL SELECT uid FROM work_types').all() as { uid: string }[]).map((r) => r.uid)
    assert.ok(uids.length >= 3 + 7)
    assert.ok(uids.every((u) => UUID_RE.test(u)), 'random v4 UUIDs')
    assert.equal(new Set(uids).size, uids.length, 'unique')
    assert.throws(() => db.exec("UPDATE task_notes SET text = 'edited'"), /append-only/)
    assert.throws(() => db.exec('UPDATE task_notes SET uid = NULL'), /append-only/, 'a uid, once set, stays')
    assert.throws(() => db.exec("UPDATE tasks SET uid = (SELECT uid FROM tasks WHERE id = 1) WHERE id = 2"), /UNIQUE/)
    const st = getSyncState(db)
    assert.equal(st.enabled, false, 'sync starts switched off')
    assert.match(st.deviceId, UUID_RE)
    assert.equal(st.triggersVersion, triggersVersion())
    assert.equal(outboxCount(db), 0, 'the backfill itself is not a change to push')
    db.close()
  })

  const file = join(root, 'forge-desk.db')
  const db = openDatabase(file)
  open.push(db)
  const repo = new TaskRepository(db)

  test('every table and every column of a synced table is classified (synced or local-only)', () => {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(
      (r) => r.name
    )
    const synced = new Set(SYNCED_TABLES.map((t) => t.name))
    const unclassified = tables.filter((t) => !synced.has(t) && !LOCAL_TABLES.includes(t))
    assert.deepEqual(unclassified, [], 'a new table must be listed in SYNCED_TABLES or LOCAL_TABLES (src/shared/sync/tables.ts)')
    assert.deepEqual([...synced].filter((t) => LOCAL_TABLES.includes(t)), [], 'never both')
    for (const t of SYNCED_TABLES) {
      const cols = (db.prepare('SELECT name FROM pragma_table_info(?)').all(t.name) as { name: string }[]).map((c) => c.name)
      const known = new Set([...syncedColumnNames(t), ...t.localOnly])
      assert.deepEqual(cols.filter((c) => !known.has(c)), [], `${t.name}: classify every column in tables.ts`)
      assert.deepEqual([...known].filter((c) => !cols.includes(c)), [], `${t.name}: no stale names in tables.ts`)
      for (const c of t.columns) if (c.ref) assert.ok(c.as && SYNCED_TABLES.some((x) => x.name === c.ref), `${t.name}.${c.name} refers to a synced table`)
    }
    // The secrets and local-only data from the plan stay local.
    for (const t of ['app_settings', 'queue_state', 'assets', 'email_messages', 'watch_videos', 'idea_images', 'video_stats']) assert.ok(LOCAL_TABLES.includes(t), t)
    assert.ok(SYNCED_TABLES.find((t) => t.name === 'tasks')!.localOnly.includes('repo_path'), 'repo_path never syncs')
  })

  let vision = 0
  let project = 0
  test('sync off (the default): new rows get a uid, nothing is recorded, behaviour as today', () => {
    const v = repo.createTask({ title: 'Vision' })
    const p = repo.createTask({ parentId: v.id, title: 'Project', repoPath: join(root, 'repo') })
    repo.updateTask(p.id, { title: 'Project renamed' })
    repo.addNote(p.id, 'a note')
    vision = v.id
    project = p.id
    const uid = (db.prepare('SELECT uid FROM tasks WHERE id = ?').get(p.id) as { uid: string }).uid
    assert.match(uid, UUID_RE)
    assert.match((db.prepare('SELECT uid FROM task_notes WHERE task_id = ?').get(p.id) as { uid: string }).uid, UUID_RE)
    assert.equal(outboxCount(db), 0)
    assert.equal(repo.getTask(p.id)!.title, 'Project renamed')
    assert.equal(repo.listNotes(p.id).length, 1)
  })

  const outbox = () => listOutbox(db).map((e) => `${e.table} ${e.op}${e.columns ? ` ${e.columns.join(',')}` : ''}`)
  const clear = (): void => void db.exec('DELETE FROM sync_outbox')

  test('sync on: inserts record every synced column, updates only what changed, local-only columns nothing', () => {
    setSyncEnabled(db, true)
    const m = repo.createTask({ parentId: project, title: 'Milestone' })
    const t = repo.createTask({ parentId: m.id, title: 'Task', priority: 'high' })
    const ins = listOutbox(db)
    assert.equal(ins.length, 2)
    assert.equal(ins[0].op, 'insert')
    assert.equal(ins[0].uid, (db.prepare('SELECT uid FROM tasks WHERE id = ?').get(m.id) as { uid: string }).uid, 'the outbox carries the new uid')
    assert.deepEqual(ins[0].columns, SYNCED_TABLES.find((x) => x.name === 'tasks')!.columns.map((c) => c.name))
    assert.ok(!ins[0].columns!.includes('repo_path') && !ins[0].columns!.includes('id'))
    assert.ok(ins[0].hlc && compareHlc(ins[0].hlc, ins[1].hlc) <= 0, 'stamps never go back (ties: outbox order)')
    clear()
    repo.updateTask(t.id, { title: 'Task 2' })
    const upd = listOutbox(db)
    assert.equal(upd.length, 1)
    assert.equal(upd[0].op, 'update')
    assert.ok(upd[0].columns!.includes('title'))
    assert.deepEqual(upd[0].columns!.filter((c) => c !== 'title' && c !== 'updated_at'), [], 'only the changed columns')
    clear()
    repo.updateTask(project, { repoPath: join(root, 'other') })
    assert.ok(!outbox().some((e) => e.includes('repo_path')), 'repo_path never reaches the outbox')
    assert.deepEqual(outbox().filter((e) => !e.endsWith('updated_at')), [])
    clear()
    repo.updateTask(t.id, { title: 'Task 2' }) // no change at all
    assert.deepEqual(outbox().filter((e) => !e.startsWith('tasks update updated_at')), [])
    clear()
  })

  test('the other synced tables: notes, completions, time, Up Next, ideas + tags', () => {
    const m = repo.createTask({ parentId: project, title: 'M2' })
    const t = repo.createTask({ parentId: m.id, title: 'Daily', recurrence: 'daily' })
    clear()
    repo.addNote(t.id, 'note')
    repo.completeTask(t.id) // recurring: logs an occurrence and rolls the deadline
    const time = new TimeRepository(db)
    time.start({ taskId: t.id })
    new UpNextRepository(db).add(t.id)
    new IdeaRepository(db).createIdea({ title: 'Idea', tags: ['phone', 'sync'] })
    const tables = new Set(listOutbox(db).map((e) => `${e.table} ${e.op}`))
    for (const k of ['task_notes insert', 'task_completions insert', 'tasks update', 'time_entries insert', 'up_next insert', 'ideas insert', 'idea_tags insert']) {
      assert.ok(tables.has(k), `${k} recorded (got ${[...tables].join('; ')})`)
    }
    const tag = listOutbox(db).find((e) => e.table === 'idea_tags')!
    assert.match(tag.uid, UUID_RE, 'WITHOUT ROWID idea_tags get a uid too')
    clear()
  })

  test('deleting an item records it and everything the cascade removed (children, notes, completions)', () => {
    const m = repo.createTask({ parentId: project, title: 'To delete' })
    const t = repo.createTask({ parentId: m.id, title: 'Child', recurrence: 'daily' })
    repo.addNote(t.id, 'child note')
    repo.completeTask(t.id)
    const uids = (db.prepare('SELECT uid FROM tasks WHERE id IN (?, ?)').all(m.id, t.id) as { uid: string }[]).map((r) => r.uid)
    clear()
    repo.deleteTask(m.id)
    const deletes = listOutbox(db).filter((e) => e.op === 'delete')
    for (const u of uids) assert.ok(deletes.some((e) => e.table === 'tasks' && e.uid === u), 'each task')
    assert.ok(deletes.some((e) => e.table === 'task_notes'), 'its note')
    assert.ok(deletes.some((e) => e.table === 'task_completions'), 'its completion log')
    assert.ok(deletes.every((e) => e.columns === null))
    clear()
  })

  test('another process (the MCP server / queue.ts) records its writes too, and notices the switch', () => {
    const other = openDatabase(file)
    const r2 = new TaskRepository(other)
    r2.createTask({ parentId: project, title: 'From the MCP server' })
    assert.deepEqual(outbox(), [`tasks insert ${SYNCED_TABLES.find((x) => x.name === 'tasks')!.columns.map((c) => c.name).join(',')}`])
    clear()
    setSyncEnabled(db, false)
    r2.createTask({ parentId: project, title: 'While off' })
    assert.equal(outboxCount(db), 0)
    setSyncEnabled(db, true)
    r2.updateTask(project, { title: 'P3' })
    assert.equal(outboxCount(db), 1)
    clear()
    other.close()
  })

  test('an older Forge Desk / a plain connection (no sync code at all) can still write, and is recorded', () => {
    const plain = new DatabaseSync(file)
    open.push(plain)
    plain.exec('PRAGMA busy_timeout = 5000')
    plain.prepare("INSERT INTO tasks (parent_id, level, title, created_at, updated_at) VALUES (?, 'milestone', 'From an old app', 'x', 'x')").run(project)
    plain.prepare("UPDATE tasks SET title = 'Old app rename' WHERE id = ?").run(vision)
    plain.close()
    assert.deepEqual(listOutbox(db).map((e) => `${e.table} ${e.op}`), ['tasks insert', 'tasks update'])
    assert.match((db.prepare("SELECT uid FROM tasks WHERE title = 'From an old app'").get() as { uid: string }).uid, UUID_RE)
    clear()
  })

  test('no echo: changes applied inside withSyncApplying() are not recorded', () => {
    withSyncApplying(db, () => {
      repo.createTask({ parentId: project, title: 'Pulled from the phone' })
      repo.updateTask(vision, { title: 'Renamed on the phone' })
    })
    assert.equal(outboxCount(db), 0)
    repo.updateTask(vision, { title: 'Renamed here' })
    assert.equal(outboxCount(db), 1, 'recording is back on afterwards')
    clear()
    assert.throws(() => withSyncApplying(db, () => { throw new Error('boom') }), /boom/)
    repo.updateTask(vision, { title: 'Again' })
    assert.equal(outboxCount(db), 1, 'and after an error')
    assert.equal((db.prepare('SELECT applying FROM sync_state').get() as { applying: number }).applying, 0)
    clear()
  })

  test('notes: the engine may move a note to its item’s new id while applying, never change its text', () => {
    const a = repo.createTask({ parentId: project, title: 'Note holder A' })
    const b = repo.createTask({ parentId: project, title: 'Note holder B' })
    const note = repo.addNote(a.id, 'stays as written')
    assert.throws(() => db.prepare('UPDATE task_notes SET task_id = ? WHERE id = ?').run(b.id, note.id), /append-only/)
    withSyncApplying(db, () => db.prepare('UPDATE task_notes SET task_id = ? WHERE id = ?').run(b.id, note.id))
    assert.deepEqual(repo.listNotes(b.id).map((n) => n.text), ['stays as written'])
    assert.throws(() => withSyncApplying(db, () => db.prepare("UPDATE task_notes SET text = 'x' WHERE id = ?").run(note.id)), /append-only/)
    clear()
  })

  test('triggers are re-installed when the column map changes (stored version differs)', () => {
    db.exec("UPDATE sync_state SET triggers_version = 'old'")
    db.exec('DROP TRIGGER sync_upd_tasks')
    const again = openDatabase(file)
    assert.equal(getSyncState(again).triggersVersion, triggersVersion())
    const n = count(again, "SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'sync_%'")
    assert.equal(n, SYNCED_TABLES.length * 3)
    again.close()
    repo.updateTask(vision, { title: 'After reinstall' })
    assert.equal(outboxCount(db), 1)
    clear()
  })

  test('hybrid logical clock: monotonic, never behind what it has seen, ordered', () => {
    const a = hlcTick(null, 1000, 'dev')
    const b = hlcTick(a, 1000, 'dev')
    const c = hlcTick(b, 900, 'dev') // wall clock went backwards
    assert.deepEqual([b.ms, b.counter, c.ms, c.counter], [1000, 1, 1000, 2])
    assert.ok(compareHlc(a, b) < 0 && compareHlc(b, c) < 0)
    const remote = { ms: 5000, counter: 3, node: 'phone' }
    const r = hlcReceive(c, remote, 2000, 'dev')
    assert.deepEqual([r.ms, r.counter, r.node], [5000, 4, 'dev'], 'a phone clock ahead of ours pulls ours forward')
    assert.ok(compareHlc(r, remote) > 0)
    assert.deepEqual(parseHlc(formatHlc(r)), r)
    assert.equal(parseHlc('nonsense'), null)
    let wall = 10_000
    const clock = new HlcClock('pc', null, () => wall)
    const s1 = clock.now()
    wall = 9_000
    const s2 = clock.now()
    clock.observe(formatHlc({ ms: 50_000, counter: 0, node: 'phone' }))
    const s3 = clock.now()
    assert.ok(compareHlc(s1, s2) < 0 && compareHlc(s2, s3) < 0)
    assert.ok(s3.startsWith('0000000050000.'))
    // Outbox stamps carry this device's id.
    repo.updateTask(vision, { title: 'Stamped' })
    const stamp = parseHlc(listOutbox(db)[0].hlc)!
    assert.equal(stamp.node, getSyncState(db).deviceId)
    assert.equal(stamp.counter, 0)
    assert.ok(Math.abs(stamp.ms - Date.now()) < 60_000, 'wall-clock ms')
    clear()
  })

  db.close()
  console.log(`sync-smoke: ${passed} passed`)
} finally {
  for (const d of open) {
    try {
      d.close()
    } catch {
      // already closed
    }
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
