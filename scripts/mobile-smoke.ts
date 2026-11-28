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
import { DbHost, PHONE_USER_KEY, type PhoneStatus, type PhoneSyncResult } from '../src/mobile/db/host.ts'
import { connectHost, serveHost, type PortLike } from '../src/mobile/db/protocol.ts'
import { FOREGROUND_MIN_GAP_MS, initialSyncLoop, syncChip, syncDue, syncLoopReduce, type SyncLoopState } from '../src/mobile/app/sync-loop.ts'
import { resolveConfig } from '../src/mobile/app/config.ts'
import { friendly } from '../src/mobile/app/session.ts'
import { ICONS, THEME, precacheList, serviceWorkerSource, webManifest } from '../src/mobile/pwa.ts'
import { SYNC_DEBOUNCE_MS, SYNC_INTERVAL_MS, SYNC_RETRY_MS } from '../src/shared/sync/model.ts'
import { createFakeSupabase } from './supabase-pglite.ts'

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
    server: serveHost(asPort(port1), {
      open: () => host.open(),
      status: () => host.status(),
      signedIn: (u: string) => host.signedIn(u),
      sync: () => host.sync(),
      wipe: () => host.wipe()
    })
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
