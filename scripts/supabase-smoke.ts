// Test of the Supabase side of sync (Forge #300, docs/SYNC_PLAN.md) on PGlite: Postgres compiled to
// WASM, in this process. No network, no Supabase project:
//   npm run test:supabase
// The harness gives PGlite what every Supabase project has (the anon / authenticated roles and a stub
// auth.uid() reading request.jwt.claim.sub), applies supabase/migrations/*.sql in order, and then
// acts as two signed-in users. Covers: mirror tables match src/shared/sync/tables.ts, grants (anon gets
// nothing, nobody writes tables directly), workspaces + RLS isolation, push/pull with server_seq,
// field-level merge with HLC clocks and clock groups, delete wins, references to deleted rows,
// level / cycle checks, one running timer, append-only notes and completions, duplicate completions.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { SERVER_META_COLUMNS, SYNCED_TABLES, SYNC_SCHEMA_VERSION, serverColumnNames } from '../src/shared/sync/tables.ts'

const MIGRATIONS = resolve(import.meta.dirname, '../supabase/migrations')
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

let passed = 0
const test = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const pg = new PGlite()
// What Supabase provides before any of our migrations run.
await pg.exec(`
  create role anon nologin;
  create role authenticated nologin;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
`)
for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) {
  await pg.exec(readFileSync(join(MIGRATIONS, f), 'utf8'))
}

type Row = Record<string, unknown>
interface PushResult {
  uid: string
  table: string
  status: 'accepted' | 'partial' | 'duplicate' | 'rejected'
  reason?: string
  lost?: unknown
  current?: Row
}

/** Run as a signed-in user (role authenticated, auth.uid() = user), or as anon (user null). */
async function as<T>(user: string | null, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`set request.jwt.claim.sub = '${user ?? ''}'; set role ${user ? 'authenticated' : 'anon'};`)
  try {
    return await fn()
  } finally {
    await pg.exec(`reset role; set request.jwt.claim.sub = '';`)
  }
}
const q = async <T = Row>(sql: string, params: unknown[] = []): Promise<T[]> => (await pg.query<T>(sql, params)).rows
const one = async <T = Row>(sql: string, params: unknown[] = []): Promise<T> => (await q<T>(sql, params))[0]

let uidN = 0
const uid = (): string => `00000000-0000-4000-8000-${String(++uidN).padStart(12, '0')}`
let ms = 1_790_000_000_000
const hlc = (device = 'pc'): string => `${String(ms++).padStart(13, '0')}.0000.${device}`
const push = (user: string, ws: string, changes: Row[]): Promise<PushResult[]> =>
  as(user, async () => (await one<{ r: PushResult[] }>('select public.sync_push($1, $2::jsonb) as r', [ws, JSON.stringify(changes)])).r)
const upsert = (table: string, u: string, values: Row, h = hlc()): Row => ({ table, uid: u, op: 'upsert', hlc: h, values })
const pull = (user: string, ws: string, since = 0, lim = 500) =>
  as(user, async () => (await one<{ r: { rows: { table: string; seq: number; row: Row }[]; next_seq: number; more: boolean } }>('select public.sync_pull($1, $2, $3) as r', [ws, since, lim])).r)
const row = (table: string, u: string): Promise<Row | undefined> => one(`select * from public.${table} where uid = $1`, [u])

try {
  console.log('supabase-smoke')

  await test('mirror tables match src/shared/sync/tables.ts; sync_meta has SYNC_SCHEMA_VERSION', async () => {
    for (const t of SYNCED_TABLES) {
      const cols = (await q<{ column_name: string }>("select column_name from information_schema.columns where table_schema = 'public' and table_name = $1", [t.name])).map(
        (c) => c.column_name
      )
      assert.deepEqual([...cols].sort(), [...SERVER_META_COLUMNS, ...serverColumnNames(t)].sort(), t.name)
      const cfg = await one<{ columns: string[]; refs: Record<string, string>; append_only: boolean }>('select columns, refs, append_only from public.sync_tables where name = $1', [t.name])
      assert.deepEqual(cfg.columns, serverColumnNames(t), `${t.name}: sync_tables.columns`)
      assert.deepEqual(cfg.refs, Object.fromEntries(t.columns.filter((c) => c.ref).map((c) => [c.as, c.ref])), `${t.name}: refs`)
      assert.equal(cfg.append_only, Boolean(t.appendOnly), `${t.name}: append-only`)
    }
    assert.equal((await one<{ v: number }>('select schema_version as v from public.sync_meta')).v, SYNC_SCHEMA_VERSION)
    assert.ok(!(await q("select 1 from information_schema.columns where table_schema = 'public' and column_name = 'repo_path'")).length, 'repo_path never on the server')
  })

  let wsA = ''
  let wsB = ''
  await test('workspaces: one per user on first use, idempotent; anon gets nothing; no direct writes', async () => {
    wsA = await as(A, async () => (await one<{ w: string }>('select public.ensure_workspace() as w')).w)
    assert.equal(await as(A, async () => (await one<{ w: string }>('select public.ensure_workspace() as w')).w), wsA, 'same workspace again')
    wsB = await as(B, async () => (await one<{ w: string }>('select public.ensure_workspace() as w')).w)
    assert.notEqual(wsA, wsB)
    await assert.rejects(as(null, () => q('select * from public.tasks')), /permission denied/)
    await assert.rejects(as(null, () => q('select public.ensure_workspace()')), /permission denied/)
    await assert.rejects(as(A, () => q(`insert into public.tasks (uid, workspace_id, level, title) values ('${uid()}', '${wsA}', 'vision', 'x')`)), /permission denied/)
    await assert.rejects(as(A, () => q('update public.tasks set title = $1', ['x'])), /permission denied/)
    await assert.rejects(as(A, () => q('select nextval($1)', ['public.sync_seq'])), /permission denied/)
  })

  const vision = uid()
  const project = uid()
  const milestone = uid()
  const task = uid()
  await test('push + pull: rows land with increasing server_seq; pull pages from a sequence number', async () => {
    const r = await push(A, wsA, [
      upsert('tasks', vision, { level: 'vision', title: 'Vision', status: 'todo', sort_order: 0, number: 1 }),
      upsert('tasks', project, { parent_uid: vision, level: 'project', title: 'Project', status: 'todo', sort_order: 0, number: 2, repo_path: 'E:\\secret' }),
      upsert('tasks', milestone, { parent_uid: project, level: 'milestone', title: 'M', status: 'todo', sort_order: 0 }),
      upsert('tasks', task, { parent_uid: milestone, level: 'task', title: 'T', status: 'todo', sort_order: 0, daily_minimum: 3 })
    ])
    assert.deepEqual(r.map((x) => x.status), ['accepted', 'accepted', 'accepted', 'accepted'], JSON.stringify(r))
    const all = await pull(A, wsA)
    assert.deepEqual(all.rows.map((x) => x.row.title), ['Vision', 'Project', 'M', 'T'])
    assert.ok(all.rows.every((x, i) => i === 0 || x.seq > all.rows[i - 1].seq))
    assert.equal(all.more, false)
    assert.equal(all.next_seq, all.rows.at(-1)!.seq)
    assert.equal(all.rows[3].row.daily_minimum, 3)
    assert.equal('repo_path' in all.rows[1].row, false, 'unknown keys are ignored')
    const page = await pull(A, wsA, 0, 2)
    assert.deepEqual([page.rows.length, page.more, page.next_seq], [2, true, page.rows[1].seq])
    const rest = await pull(A, wsA, page.next_seq)
    assert.deepEqual(rest.rows.map((x) => x.row.title), ['M', 'T'])
    assert.equal((await pull(A, wsA, all.next_seq)).rows.length, 0, 'nothing new')
  })

  await test('RLS: user B sees none of A’s rows and can’t push or pull A’s workspace', async () => {
    assert.equal((await as(B, () => q('select * from public.tasks'))).length, 0)
    assert.equal((await as(A, () => q('select * from public.tasks'))).length, 4)
    await assert.rejects(push(B, wsA, [upsert('tasks', uid(), { level: 'vision', title: 'Intruder' })]), /not a member/)
    await assert.rejects(pull(B, wsA), /not a member/)
    // B can't take over A's row through B's own workspace either.
    const r = await push(B, wsB, [upsert('tasks', vision, { title: 'Hijack' })])
    assert.equal(r[0].status, 'rejected')
    assert.match(r[0].reason!, /another workspace/)
    assert.equal((await row('tasks', vision))!.title, 'Vision')
  })

  await test('field-level merge: different fields both kept; same field: the later HLC wins (older = lost)', async () => {
    const phone = hlc('phone')
    const pc = hlc('pc')
    let r = await push(A, wsA, [upsert('tasks', task, { status: 'in_progress' }, pc)])
    assert.equal(r[0].status, 'accepted')
    r = await push(A, wsA, [upsert('tasks', task, { title: 'Renamed on phone' }, phone)]) // older stamp, other field
    assert.equal(r[0].status, 'accepted')
    let t = (await row('tasks', task))!
    assert.deepEqual([t.title, t.status], ['Renamed on phone', 'in_progress'])
    r = await push(A, wsA, [upsert('tasks', task, { title: 'Older title', priority: 'high' }, phone)]) // same stamp as the title: replay
    assert.equal(r[0].status, 'accepted')
    r = await push(A, wsA, [upsert('tasks', task, { title: 'Stale', deadline: '2026-12-01' }, '1700000000000.0000.phone')])
    assert.equal(r[0].status, 'partial')
    assert.deepEqual(r[0].lost, ['title'])
    t = (await row('tasks', task))!
    assert.deepEqual([t.title, t.deadline], ['Older title', '2026-12-01'])
    assert.equal(r[0].current!.title, 'Older title', 'the server row comes back for the conflicts log')
    // Clock groups: status + completed_at win or lose together.
    const later = hlc()
    await push(A, wsA, [upsert('tasks', task, { status: 'done', completed_at: '2026-11-27T10:00:00Z' }, later)])
    r = await push(A, wsA, [upsert('tasks', task, { completed_at: null }, '1700000000001.0000.phone')])
    assert.equal(r[0].status, 'rejected')
    assert.equal((await row('tasks', task))!.completed_at, '2026-11-27T10:00:00Z')
  })

  await test('levels and cycles: the server refuses a bad parent or a cycle and returns its own row', async () => {
    let r = await push(A, wsA, [upsert('tasks', uid(), { parent_uid: vision, level: 'task', title: 'Wrong level' })])
    assert.equal(r[0].status, 'rejected')
    assert.match(r[0].reason!, /can't be under a vision/)
    r = await push(A, wsA, [upsert('tasks', uid(), { level: 'project', title: 'No parent' })])
    assert.match(r[0].reason!, /needs a parent/)
    // A cycle: move the vision's subtree under itself (levels can't make one, so fake a vision-free chain).
    const p1 = uid()
    const p2 = uid()
    await push(A, wsA, [upsert('tasks', p1, { parent_uid: vision, level: 'project', title: 'P1' }), upsert('tasks', p2, { parent_uid: vision, level: 'project', title: 'P2' })])
    r = await push(A, wsA, [upsert('tasks', project, { parent_uid: milestone }, hlc())])
    assert.equal(r[0].status, 'rejected')
    assert.match(r[0].reason!, /can't be under a milestone|cycle/)
    assert.equal(r[0].current!.parent_uid, vision, 'unchanged; the device gets this row back')
    assert.equal((await row('tasks', project))!.parent_uid, vision)
    r = await push(A, wsA, [upsert('tasks', milestone, { parent_uid: p2, sort_order: 4 }, hlc())])
    assert.equal(r[0].status, 'accepted', 'a valid move')
    const m = (await row('tasks', milestone))!
    assert.deepEqual([m.parent_uid, m.sort_order], [p2, 4])
    // parent_uid + sort_order are one clock group: an older move loses as a whole.
    r = await push(A, wsA, [upsert('tasks', milestone, { parent_uid: p1, sort_order: 9 }, '1700000000002.0000.phone')])
    assert.equal(r[0].status, 'rejected')
    assert.deepEqual([(await row('tasks', milestone))!.parent_uid, (await row('tasks', milestone))!.sort_order], [p2, 4])
  })

  await test('delete wins: a later edit of a deleted item is rejected; a new child under it too', async () => {
    const gone = uid()
    await push(A, wsA, [upsert('tasks', gone, { parent_uid: milestone, level: 'task', title: 'Doomed' })])
    let r = await push(A, wsA, [{ table: 'tasks', uid: gone, op: 'delete', hlc: '1700000000003.0000.pc' }]) // even with an old stamp
    assert.equal(r[0].status, 'accepted')
    assert.ok((await row('tasks', gone))!.deleted_at, 'a tombstone, not a hard delete')
    r = await push(A, wsA, [upsert('tasks', gone, { title: 'Edited on phone' }, hlc('phone'))])
    assert.equal(r[0].status, 'rejected')
    assert.equal(r[0].reason, 'deleted')
    assert.deepEqual(r[0].lost, { title: 'Edited on phone' })
    r = await push(A, wsA, [upsert('tasks', uid(), { parent_uid: gone, level: 'microtask', title: 'Orphan' })])
    assert.equal(r[0].status, 'rejected')
    assert.match(r[0].reason!, /parent_uid points at a missing or deleted row/)
    const tomb = (await pull(A, wsA)).rows.find((x) => x.row.uid === gone)!
    assert.ok(tomb.row.deleted_at, 'tombstones are pulled too')
    r = await push(A, wsA, [{ table: 'tasks', uid: gone, op: 'delete', hlc: hlc() }])
    assert.equal(r[0].status, 'accepted', 'deleting twice is fine')
  })

  await test('one running timer: the earlier one is stopped at the later one’s start', async () => {
    const pcTimer = uid()
    const phoneTimer = uid()
    await push(A, wsA, [upsert('time_entries', pcTimer, { task_uid: task, started_at: '2026-11-27T09:00:00.000Z', ended_at: null, note: '', source: 'timer' })])
    await push(A, wsA, [upsert('time_entries', phoneTimer, { task_uid: task, started_at: '2026-11-27T09:30:00.000Z', ended_at: null, note: '', source: 'timer' }, hlc('phone'))])
    assert.equal((await row('time_entries', pcTimer))!.ended_at, '2026-11-27T09:30:00.000Z')
    assert.equal((await row('time_entries', phoneTimer))!.ended_at, null)
    assert.equal((await q("select 1 from public.time_entries where ended_at is null and deleted_at is null")).length, 1)
  })

  await test('notes and the completion log are append-only; one completion per occurrence', async () => {
    const note = uid()
    const values = { task_uid: task, created_at: '2026-11-27T09:00:00Z', author: 'me', text: 'From the phone' }
    assert.equal((await push(A, wsA, [upsert('task_notes', note, values)]))[0].status, 'accepted')
    assert.equal((await push(A, wsA, [upsert('task_notes', note, values)]))[0].status, 'accepted', 're-sending the same note is fine')
    const r = await push(A, wsA, [upsert('task_notes', note, { ...values, text: 'Edited' }, hlc())])
    assert.equal(r[0].status, 'rejected')
    assert.match(r[0].reason!, /append-only/)
    await assert.rejects(q("update public.task_notes set text = 'x'"), /append-only/, 'even directly, as the owner')
    await assert.rejects(q('delete from public.task_notes'), /append-only/)
    const c1 = uid()
    const c2 = uid()
    assert.equal((await push(A, wsA, [upsert('task_completions', c1, { task_uid: task, occurrence_date: '2026-11-27', completed_at: '2026-11-27T10:00:00Z' })]))[0].status, 'accepted')
    const dup = await push(A, wsA, [upsert('task_completions', c2, { task_uid: task, occurrence_date: '2026-11-27', completed_at: '2026-11-27T10:05:00Z' }, hlc('phone'))])
    assert.equal(dup[0].status, 'duplicate')
    assert.equal(dup[0].current!.uid, c1)
    assert.equal((await q('select 1 from public.task_completions')).length, 1)
  })

  await test('the other tables, unknown tables and bad changes: each change on its own', async () => {
    const wt = uid()
    const idea = uid()
    const r = await push(A, wsA, [
      upsert('work_types', wt, { name: 'Writing', color: '#fff', sort_order: 1 }),
      upsert('ideas', idea, { title: 'Idea', body: '', status: 'raw', project_uid: project, inbox: 1 }),
      upsert('idea_tags', uid(), { idea_uid: idea, tag: 'phone' }),
      upsert('up_next', uid(), { task_uid: task, position: 0, added_at: 'x' }),
      upsert('countdowns', uid(), { title: 'Go Public', root_uid: project }),
      upsert('money', uid(), { amount: 1 }),
      { table: 'tasks', uid: uid(), op: 'upsert', values: { level: 'vision', title: 'No clock' } },
      { table: 'tasks', uid: 'not-a-uuid', op: 'upsert', hlc: hlc(), values: {} }
    ])
    assert.deepEqual(r.map((x) => x.status), ['accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'rejected', 'rejected', 'rejected'])
    assert.match(r[5].reason!, /unknown table money/)
    assert.match(r[6].reason!, /missing hlc/)
    const tables = new Set((await pull(A, wsA)).rows.map((x) => x.table))
    for (const t of ['work_types', 'ideas', 'idea_tags', 'up_next', 'countdowns', 'tasks', 'task_notes', 'task_completions', 'time_entries']) assert.ok(tables.has(t), t)
  })

  // ---------- the phone's Review tab (Forge #358) ----------
  const rpc = <T = Row>(user: string | null, fn: string, args: Record<string, unknown>): Promise<T> =>
    as(user, async () => {
      const names = Object.keys(args)
      const params = names.map((n) => (typeof args[n] === 'object' && args[n] !== null ? JSON.stringify(args[n]) : args[n]))
      return (await one<{ r: T }>(`select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`, params)).r
    })
  type Cmd = { id: string; status: string; kind: string; task_uid: string; result: string | null; note: string | null }
  const cmd = (user: string, ws: string, id: string, kind: string, note: string | null = null, task_ = task) =>
    rpc<Cmd>(user, 'review_command', { ws, cmd_id: id, cmd_task: task_, cmd_kind: kind, cmd_note: note })

  await test('review tables: RLS on, members read only, anon nothing, no direct writes', async () => {
    for (const t of ['review_snapshots', 'review_commands']) {
      assert.equal((await one<{ rls: boolean }>("select relrowsecurity as rls from pg_class where relname = $1 and relnamespace = 'public'::regnamespace", [t])).rls, true, t)
      await assert.rejects(as(null, () => q(`select * from public.${t}`)), /permission denied/)
    }
    await assert.rejects(as(A, () => q(`insert into public.review_commands (id, workspace_id, task_uid, kind) values ('${uid()}', '${wsA}', '${task}', 'merge')`)), /permission denied/)
    await assert.rejects(as(A, () => q("update public.review_snapshots set items = '[]'")), /permission denied/)
    await assert.rejects(as(null, () => q(`select public.review_poll('${wsA}')`)), /permission denied/)
    await assert.rejects(as(A, () => q(`select public.review_expire('${wsA}')`)), /permission denied/)
  })

  await test('review_command: a repeated id is one command; a second Merge tap returns the open merge; send back needs a note', async () => {
    const id1 = uid()
    const c1 = await cmd(A, wsA, id1, 'merge')
    assert.deepEqual([c1.id, c1.status, c1.kind], [id1, 'queued', 'merge'])
    assert.equal((await cmd(A, wsA, id1, 'merge')).id, id1, 'same tap sent again')
    const c2 = await cmd(A, wsA, uid(), 'retry')
    assert.equal(c2.id, id1, 'a second merge tap while one is open = the open one')
    assert.equal((await q("select 1 from public.review_commands where kind in ('merge','retry')")).length, 1)
    await assert.rejects(cmd(A, wsA, uid(), 'send_back', '   '), /say what needs changing/)
    await assert.rejects(cmd(A, wsA, uid(), 'deploy'), /unknown command/)
    await assert.rejects(cmd(B, wsA, uid(), 'merge'), /not a member/)
    // B can't read A's command, nor reuse its id from B's workspace.
    assert.equal((await as(B, () => q('select * from public.review_commands'))).length, 0)
    await assert.rejects(cmd(B, wsB, id1, 'merge'), /another workspace/)
  })

  await test('review_poll: heartbeat; each queued command handed out once (queued -> accepted); update only while open', async () => {
    const sb = uid()
    await cmd(A, wsA, sb, 'send_back', 'Please rename the button')
    const first = await rpc<Cmd[]>(A, 'review_poll', { ws: wsA, lim: 10 })
    assert.deepEqual(first.map((c) => c.kind).sort(), ['merge', 'send_back'])
    assert.ok(first.every((c) => c.status === 'accepted'))
    assert.equal((await rpc<Cmd[]>(A, 'review_poll', { ws: wsA, lim: 10 })).length, 0, 'never handed out twice')
    const snap = await as(A, () => one<{ pc_seen_at: string | null }>('select pc_seen_at from public.review_snapshots'))
    assert.ok(snap.pc_seen_at, 'heartbeat recorded')
    const merge = first.find((c) => c.kind === 'merge')!
    assert.equal((await rpc<Cmd>(A, 'review_command_update', { ws: wsA, cmd_id: merge.id, cmd_status: 'running', cmd_result: 'Merging… (running npm test)' })).status, 'running')
    assert.equal((await rpc<Cmd>(A, 'review_command_update', { ws: wsA, cmd_id: merge.id, cmd_status: 'done', cmd_result: 'Merged as abc1234' })).status, 'done')
    const after = await rpc<Cmd>(A, 'review_command_update', { ws: wsA, cmd_id: merge.id, cmd_status: 'failed', cmd_result: 'late' })
    assert.deepEqual([after.status, after.result], ['done', 'Merged as abc1234'], 'a finished command never changes')
    await assert.rejects(rpc(A, 'review_command_update', { ws: wsA, cmd_id: merge.id, cmd_status: 'queued' }), /unknown status/)
    await assert.rejects(rpc(B, 'review_poll', { ws: wsA }), /not a member/)
    // Merge finished: a new Merge tap is a new command.
    const again = await cmd(A, wsA, uid(), 'merge')
    assert.notEqual(again.id, merge.id)
    assert.equal(again.status, 'queued')
  })

  await test('commands older than 24 h expire (queued or taken) and are never handed out', async () => {
    await pg.exec("update public.review_commands set created_at = now() - interval '25 hours' where status in ('queued', 'accepted', 'running')")
    assert.equal((await rpc<Cmd[]>(A, 'review_poll', { ws: wsA })).length, 0)
    const rows = await q<{ status: string; result: string }>("select status, result from public.review_commands where created_at < now() - interval '24 hours'")
    assert.ok(rows.length >= 1)
    assert.ok(rows.every((r) => r.status === 'expired' && /24 hours/.test(r.result)))
  })

  await test('review_publish: one snapshot per workspace, replaced each time; members read it, others not', async () => {
    assert.equal(await rpc<number>(A, 'review_publish', { ws: wsA, items: [{ taskUid: task, title: 'T' }, { taskUid: uid(), title: 'U' }] }), 2)
    assert.equal(await rpc<number>(A, 'review_publish', { ws: wsA, items: [{ taskUid: task, title: 'T2' }] }), 1)
    const rows = await as(A, () => q<{ items: { title: string }[]; published_at: string }>('select items, published_at from public.review_snapshots'))
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].items.map((i) => i.title), ['T2'])
    assert.equal((await as(B, () => q('select * from public.review_snapshots'))).length, 0)
    await assert.rejects(rpc(B, 'review_publish', { ws: wsA, items: [] }), /not a member/)
    await assert.rejects(rpc(A, 'review_publish', { ws: wsA, items: { not: 'an array' } }), /must be an array/)
  })

  // ---------- the phone's Watch later tab (Forge #361) ----------
  type WCmd = { id: string; status: string; kind: string; video_id: string; result: string | null }
  const wcmd = (user: string, ws: string, id: string, video = 'aaaaaaaaaa1', kind = 'watched') =>
    rpc<WCmd>(user, 'watch_later_command', { ws, cmd_id: id, cmd_video: video, cmd_kind: kind })

  await test('watch later tables: RLS on, members read only, anon nothing, no direct writes', async () => {
    for (const t of ['watch_later_snapshots', 'watch_later_commands']) {
      assert.equal((await one<{ rls: boolean }>("select relrowsecurity as rls from pg_class where relname = $1 and relnamespace = 'public'::regnamespace", [t])).rls, true, t)
      await assert.rejects(as(null, () => q(`select * from public.${t}`)), /permission denied/)
    }
    await assert.rejects(as(A, () => q(`insert into public.watch_later_commands (id, workspace_id, video_id, kind) values ('${uid()}', '${wsA}', 'x', 'watched')`)), /permission denied/)
    await assert.rejects(as(A, () => q("update public.watch_later_snapshots set items = '[]'")), /permission denied/)
    await assert.rejects(as(null, () => q(`select public.watch_later_poll('${wsA}')`)), /permission denied/)
    await assert.rejects(as(A, () => q(`select public.watch_later_expire('${wsA}')`)), /permission denied/)
  })

  await test('watch_later_command: a repeated id is one command; a second tap returns the open one; bad input refused', async () => {
    const id1 = uid()
    const c1 = await wcmd(A, wsA, id1)
    assert.deepEqual([c1.id, c1.status, c1.kind, c1.video_id], [id1, 'queued', 'watched', 'aaaaaaaaaa1'])
    assert.equal((await wcmd(A, wsA, id1)).id, id1, 'same tap sent again')
    assert.equal((await wcmd(A, wsA, uid())).id, id1, 'a second tap while one is open = the open one')
    assert.equal((await q("select 1 from public.watch_later_commands where video_id = 'aaaaaaaaaa1'")).length, 1)
    await assert.rejects(wcmd(A, wsA, uid(), 'aaaaaaaaaa1', 'remove'), /unknown command/)
    await assert.rejects(wcmd(A, wsA, uid(), '  '), /which video/)
    await assert.rejects(wcmd(A, wsA, uid(), 'x'.repeat(301)), /which video/)
    await assert.rejects(wcmd(B, wsA, uid()), /not a member/)
    assert.equal((await as(B, () => q('select * from public.watch_later_commands'))).length, 0)
    await assert.rejects(wcmd(B, wsB, id1), /another workspace/)
  })

  await test('watch_later_poll: heartbeat; each queued command handed out once; update only while accepted', async () => {
    await wcmd(A, wsA, uid(), 'patreon:ep9')
    const first = await rpc<WCmd[]>(A, 'watch_later_poll', { ws: wsA, lim: 10 })
    assert.deepEqual(first.map((c) => c.video_id).sort(), ['aaaaaaaaaa1', 'patreon:ep9'])
    assert.ok(first.every((c) => c.status === 'accepted'))
    assert.equal((await rpc<WCmd[]>(A, 'watch_later_poll', { ws: wsA })).length, 0, 'never handed out twice')
    assert.ok((await as(A, () => one<{ pc_seen_at: string | null }>('select pc_seen_at from public.watch_later_snapshots'))).pc_seen_at, 'heartbeat')
    const c = first[0]
    assert.equal((await rpc<WCmd>(A, 'watch_later_command_update', { ws: wsA, cmd_id: c.id, cmd_status: 'done', cmd_result: 'Marked watched on the PC.' })).status, 'done')
    const after = await rpc<WCmd>(A, 'watch_later_command_update', { ws: wsA, cmd_id: c.id, cmd_status: 'failed', cmd_result: 'late' })
    assert.deepEqual([after.status, after.result], ['done', 'Marked watched on the PC.'], 'a finished command never changes')
    await assert.rejects(rpc(A, 'watch_later_command_update', { ws: wsA, cmd_id: c.id, cmd_status: 'queued' }), /unknown status/)
    await assert.rejects(rpc(B, 'watch_later_poll', { ws: wsA }), /not a member/)
    const again = await wcmd(A, wsA, uid(), c.video_id)
    assert.notEqual(again.id, c.id, 'finished: a new tap is a new command')
  })

  await test('watch later commands older than 7 days expire and are never handed out', async () => {
    await pg.exec("update public.watch_later_commands set created_at = now() - interval '8 days' where status in ('queued', 'accepted')")
    assert.equal((await rpc<WCmd[]>(A, 'watch_later_poll', { ws: wsA })).length, 0)
    const rows = await q<{ status: string; result: string }>("select status, result from public.watch_later_commands where created_at < now() - interval '7 days'")
    assert.ok(rows.length >= 1)
    assert.ok(rows.every((r) => r.status === 'expired' && /7 days/.test(r.result)))
  })

  await test('watch_later_publish: one snapshot per workspace, replaced each time; members read it, others not', async () => {
    assert.equal(await rpc<number>(A, 'watch_later_publish', { ws: wsA, items: [{ videoId: 'a', title: 'One' }, { videoId: 'b', title: 'Two' }] }), 2)
    assert.equal(await rpc<number>(A, 'watch_later_publish', { ws: wsA, items: [{ videoId: 'b', title: 'Two' }] }), 1)
    const rows = await as(A, () => q<{ items: { title: string }[] }>('select items from public.watch_later_snapshots'))
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].items.map((i) => i.title), ['Two'])
    assert.equal((await as(B, () => q('select * from public.watch_later_snapshots'))).length, 0)
    await assert.rejects(rpc(B, 'watch_later_publish', { ws: wsA, items: [] }), /not a member/)
    await assert.rejects(rpc(A, 'watch_later_publish', { ws: wsA, items: { not: 'an array' } }), /must be an array/)
  })

  console.log(`supabase-smoke: ${passed} passed`)
} finally {
  await pg.close()
}
