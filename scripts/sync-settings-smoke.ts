// Test of Settings › Sync on the PC (Forge #303): the connection check, the fetch-based Supabase client
// (sign-in, refresh, sign-out, RPC; against a fake fetch, no network), and SyncService end to end
// through the real engine and RpcSyncTransport against the PGlite "Supabase" (scripts/supabase-pglite.ts)
// with a fake sign-in. Part of `npm run test:sync`.
// Covers: nothing changes before setup (no outbox, no timer syncs), secret / service-role keys refused,
// http only for localhost, the refresh token only in the token store (never in sync-config.json), the
// first-upload summary + warning, first upload, the timer (start, debounce after a change, 60 s, back-off
// after a failure), pending count, conflicts, a restart restoring the session from the stored token,
// an expired token signing out, Re-upload everything, sign out (sync off, token gone, board kept).
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskRepository, openDatabase } from '../src/shared/db/index.ts'
import {
  FIRST_UPLOAD_WARNING,
  RpcSyncTransport,
  SYNC_DEBOUNCE_MS,
  SYNC_INTERVAL_MS,
  SYNC_RETRY_MS,
  SupabaseError,
  SupabaseRest,
  SyncService,
  getSyncState,
  keyHint,
  outboxCount,
  syncBadge,
  validateSyncConfig,
  type AuthSession,
  type SyncBackendFactory,
  type TokenStore
} from '../src/shared/sync/index.ts'
import { createFakeSupabase } from './supabase-pglite.ts'

let passed = 0
const test = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const jwt = (payload: object): string => {
  const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.c2lnbmF0dXJl`
}
const PUB = 'sb_publishable_abcdefghijklmnop1234'

await test('the connection: https only (http for localhost), publishable / anon keys only', () => {
  assert.deepEqual(validateSyncConfig({ url: ' https://abc.supabase.co/ ', publishableKey: ` ${PUB} ` }), { url: 'https://abc.supabase.co', publishableKey: PUB })
  assert.equal(validateSyncConfig({ url: 'http://127.0.0.1:54321', publishableKey: PUB }).url, 'http://127.0.0.1:54321')
  assert.throws(() => validateSyncConfig({ url: 'http://abc.supabase.co', publishableKey: PUB }), /https/)
  assert.throws(() => validateSyncConfig({ url: 'https://abc.supabase.co/rest/v1', publishableKey: PUB }), /without a path/)
  assert.throws(() => validateSyncConfig({ url: 'nonsense', publishableKey: PUB }), /web address/)
  assert.throws(() => validateSyncConfig({ url: 'https://abc.supabase.co', publishableKey: 'sb_secret_abcdefghijklmnop' }), /secret key/)
  assert.throws(() => validateSyncConfig({ url: 'https://abc.supabase.co', publishableKey: jwt({ role: 'service_role' }) }), /service_role.*not anon/)
  assert.equal(validateSyncConfig({ url: 'https://abc.supabase.co', publishableKey: jwt({ role: 'anon' }) }).url, 'https://abc.supabase.co')
  assert.throws(() => validateSyncConfig({ url: 'https://abc.supabase.co', publishableKey: 'hello' }), /publishable key/)
  assert.throws(() => validateSyncConfig({ url: '', publishableKey: PUB }), /Project URL/)
  assert.equal(keyHint(PUB), 'sb_publishable_…1234')
  assert.equal(syncBadge(null), null, 'no badge before setup')
})

// ---------- SupabaseRest against a fake fetch ----------
interface Req {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}
await test('SupabaseRest: sign-in, RPC with the bearer token, refresh before expiry, rotation, sign-out; no secrets in errors', async () => {
  const reqs: Req[] = []
  let clock = 1_000_000
  let tokenN = 0
  let failNext: number | null = null
  let offline = false
  const reply = (status: number, body: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) })
  const fakeFetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    if (offline) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    const body = init.body ? JSON.parse(init.body) : undefined
    reqs.push({ url, method: init.method, headers: init.headers, body })
    if (failNext) {
      const s = failNext
      failNext = null
      return reply(s, { msg: 'Invalid login credentials', token: 'eyJhbGciOiJIUzI1NiJ9.secretsecretsecretsecret.sig' })
    }
    if (url.includes('/auth/v1/token')) {
      tokenN++
      return reply(200, { access_token: `access-${tokenN}`, refresh_token: `refresh-${tokenN}`, expires_in: 3600, user: { id: 'user-1', email: 'matt@example.com' } })
    }
    if (url.endsWith('/auth/v1/logout')) return reply(204, null)
    if (url.includes('/rest/v1/rpc/ensure_workspace')) return reply(200, 'ws-1')
    if (url.includes('/rest/v1/sync_meta')) return reply(200, [{ schema_version: 1 }])
    return reply(404, { message: 'not found' })
  }
  const sessions: (AuthSession | null)[] = []
  const c = new SupabaseRest({ url: 'https://abc.supabase.co/', publishableKey: PUB, fetch: fakeFetch, now: () => clock, onSession: (s) => sessions.push(s) })

  // Wrong password: a "credentials" error that names no token or password
  failNext = 400
  const bad = await c.signInWithPassword('matt@example.com', 'hunter2-wrong').catch((e) => e)
  assert.ok(bad instanceof SupabaseError && bad.kind === 'credentials', String(bad))
  assert.match(bad.message, /Invalid login credentials/)
  assert.ok(!bad.message.includes('hunter2') && !bad.message.includes('secretsecret'))

  const s = await c.signInWithPassword('matt@example.com', 'hunter2')
  assert.deepEqual([s.accessToken, s.refreshToken, s.userId, s.email], ['access-1', 'refresh-1', 'user-1', 'matt@example.com'])
  const signIn = reqs.at(-1)!
  assert.equal(signIn.url, 'https://abc.supabase.co/auth/v1/token?grant_type=password')
  assert.equal(signIn.headers.apikey, PUB)
  assert.equal(signIn.headers.Authorization, undefined, 'sign-in sends no bearer')

  // RPC through the real transport: apikey + bearer
  const transport = new RpcSyncTransport(c)
  assert.equal(await transport.ensureWorkspace(), 'ws-1')
  assert.equal(reqs.at(-1)!.headers.Authorization, 'Bearer access-1')
  assert.equal(reqs.at(-1)!.url, 'https://abc.supabase.co/rest/v1/rpc/ensure_workspace')
  assert.equal(await transport.schemaVersion(), 1)
  assert.equal(reqs.at(-1)!.url, 'https://abc.supabase.co/rest/v1/sync_meta?select=schema_version')

  // Close to expiry: refreshed first (the refresh token rotates and onSession sees it)
  clock += 3_590_000
  await transport.ensureWorkspace()
  assert.ok(reqs.some((r) => r.url.endsWith('grant_type=refresh_token') && (r.body as { refresh_token: string }).refresh_token === 'refresh-1'))
  assert.equal(reqs.at(-1)!.headers.Authorization, 'Bearer access-2')
  assert.equal(sessions.at(-1)?.refreshToken, 'refresh-2')

  // Offline: a plain message, no URL secrets
  offline = true
  const off = await c.rpc('ensure_workspace').then((r) => r.error?.message ?? '')
  assert.match(off, /Couldn’t reach the sync server \(ENOTFOUND\)/)
  offline = false

  // A refused refresh token = expired: session cleared
  clock += 4_000_000
  failNext = 400
  const exp = await c.refresh().catch((e) => e)
  assert.ok(exp instanceof SupabaseError && exp.kind === 'expired')
  assert.equal(c.session, null)
  assert.equal(sessions.at(-1), null)

  await c.signInWithPassword('matt@example.com', 'hunter2')
  await c.signOut()
  assert.ok(reqs.at(-1)!.url.endsWith('/auth/v1/logout'))
  assert.equal(c.session, null)
  // Bad names never become URLs
  assert.match((await c.rpc('x; drop')).error!.message, /bad function name/)
})

// ---------- SyncService end to end on PGlite ----------
const MATT = '44444444-4444-4444-8444-444444444444'
const server = await createFakeSupabase()
const root = mkdtempSync(join(tmpdir(), 'forge-sync-settings-'))

class MemTokens implements TokenStore {
  value: string | null = null
  async get(): Promise<string | null> {
    return this.value
  }
  async set(v: string): Promise<void> {
    this.value = v
  }
  async delete(): Promise<void> {
    this.value = null
  }
}

/** A fake backend: sign-in checks a password and hands out rotating tokens; the transport is PGlite. */
const fakeAuth = { password: 'correct horse', n: 0, valid: new Set<string>(), signOuts: 0 }
const backend: SyncBackendFactory = (_config, onSession) => {
  const client = server.client(MATT)
  const issue = (): AuthSession => {
    fakeAuth.n++
    const s = { accessToken: `a${fakeAuth.n}`, refreshToken: `r${fakeAuth.n}`, expiresAt: Date.now() + 3_600_000, userId: MATT, email: 'matt@example.com' }
    fakeAuth.valid.add(s.refreshToken)
    onSession(s)
    return s
  }
  return {
    async signIn(email, password) {
      if (password !== fakeAuth.password) throw new SupabaseError('credentials', 'Sign-in refused: Invalid login credentials.')
      return issue()
    },
    async restore(token) {
      if (!fakeAuth.valid.has(token)) throw new SupabaseError('expired', 'The sync sign-in has expired.')
      fakeAuth.valid.delete(token)
      return issue()
    },
    async signOut() {
      fakeAuth.signOuts++
      onSession(null)
    },
    transport: () => new RpcSyncTransport(client)
  }
}

const dbPath = join(root, 'pc.db')
const db = openDatabase(dbPath)
const repo = new TaskRepository(db)
const v = repo.createTask({ title: 'Together Forge', description: 'Studio' })
const p = repo.createTask({ parentId: v.id, title: 'Forge Desk', repoPath: 'E:\\Coding\\Forge_Desk' })
const m = repo.createTask({ parentId: p.id, title: 'Phone app' })
const t1 = repo.createTask({ parentId: m.id, title: 'Settings › Sync' })
repo.addNote(t1.id, 'a note', 'me')
let clock = new Date('2026-11-28T10:00:00Z').getTime()
const now = (): Date => new Date(clock)
const tokens = new MemTokens()
const svc = (): SyncService => new SyncService({ db, dir: root, store: tokens, backend, now, holder: 'test-app' })
let s = svc()

await test('before setup nothing changes: no config, no badge, no outbox, the timer never syncs', async () => {
  const o = await s.overview()
  assert.deepEqual([o.config, o.signedIn, o.enabled, o.pending], [null, false, false, 0])
  assert.equal(syncBadge(o), null)
  repo.updateTask(t1.id, { title: 'Settings › Sync (edited)' })
  assert.equal(outboxCount(db), 0, 'triggers record nothing while sync is off')
  assert.equal(s.due(), false)
  assert.equal(await s.tick(), null)
  assert.equal((await s.syncNow()).status, 'skipped')
  assert.equal(server.client(MATT).calls.length, 0)
  await assert.rejects(s.signIn('matt@example.com', 'x'), /Save the Project URL/)
})

await test('save the connection; sign in (wrong password refused); token only in the token store', async () => {
  assert.throws(() => s.saveConfig({ url: 'https://abc.supabase.co', publishableKey: 'sb_secret_xxxxxxxxxxxx' }), /secret key/)
  s.saveConfig({ url: 'https://abc.supabase.co', publishableKey: PUB })
  let o = await s.overview()
  assert.deepEqual([o.config?.url, o.config?.keyHint, o.signedIn], ['https://abc.supabase.co', 'sb_publishable_…1234', false])
  assert.equal(syncBadge(o)?.label, 'Sync: signed out')
  await assert.rejects(s.signIn('matt@example.com', 'wrong'), /Invalid login credentials/)
  assert.equal(tokens.value, null)
  o = await s.signIn('matt@example.com', fakeAuth.password)
  assert.deepEqual([o.signedIn, o.email, o.enabled], [true, 'matt@example.com', false])
  assert.equal(tokens.value, 'r1')
  const file = readFileSync(s.configPath, 'utf8')
  assert.ok(!file.includes('r1') && !file.includes('a1') && !file.includes(fakeAuth.password), 'no token or password in sync-config.json')
  assert.equal(syncBadge(o)?.label, 'Sync: not uploaded yet')
  assert.throws(() => s.saveConfig({ url: 'https://other.supabase.co', publishableKey: PUB }), /Sign out of sync first/)
  assert.equal(s.due(), false, 'no syncing before the first upload')
})

await test('first-upload summary lists every synced table with the descriptions warning; upload syncs', async () => {
  const sum = s.firstUploadSummary()
  assert.equal(sum.warning, FIRST_UPLOAD_WARNING)
  assert.match(sum.warning, /descriptions, notes/)
  assert.equal(sum.tables.find((t) => t.table === 'tasks')?.rows, 4)
  assert.equal(sum.tables.find((t) => t.table === 'task_notes')?.rows, 1)
  assert.ok(sum.total >= 5 + 7, 'items + note + seeded work types')
  const r = await s.firstUpload()
  assert.equal(r.status, 'ok', r.reason ?? '')
  assert.ok(r.pushed >= sum.total, `pushed ${r.pushed}`)
  const o = await s.overview()
  assert.deepEqual([o.enabled, o.pending, o.openConflicts], [true, 0, 0])
  assert.ok(o.firstUploadAt && o.lastPushAt && o.lastPullAt)
  assert.match(syncBadge(o, clock)!.label, /^Synced just now$/)
  const rows = (await server.pg.query<{ title: string; number: number; description: string }>("select title, number, description from public.tasks where deleted_at is null order by number")).rows
  assert.deepEqual(rows.map((x) => x.title), ['Together Forge', 'Forge Desk', 'Phone app', 'Settings › Sync (edited)'])
  assert.equal(rows[0].number, v.id)
  const repoCols = (await server.pg.query("select column_name from information_schema.columns where table_name = 'tasks' and column_name = 'repo_path'")).rows
  assert.equal(repoCols.length, 0, 'repo_path never reaches the server')
})

await test('the timer: debounced after a local change, every 60 s, waits after a failure; Sync now always runs', async () => {
  assert.equal(s.due(), false, 'just synced')
  repo.updateTask(t1.id, { status: 'in_progress' })
  assert.equal(outboxCount(db), 1)
  assert.equal((await s.overview()).pending, 1)
  assert.match(syncBadge(await s.overview(), clock)!.label, /1 to send/)
  clock += SYNC_DEBOUNCE_MS - 1
  assert.equal(s.due(), false)
  clock += 1
  const r = await s.tick()
  assert.equal(r?.status, 'ok')
  assert.equal(r?.pushed, 1)
  assert.equal(outboxCount(db), 0)
  clock += SYNC_INTERVAL_MS - 1
  assert.equal(s.due(), false)
  clock += 1
  assert.equal(s.due(), true, 'every 60 s')
  await s.tick()
  // A failure (server unreachable): the timer backs off; Sync now still tries.
  const offline = server.client(MATT)
  void offline
  const failing = new SyncService({
    db, dir: root, store: tokens, now, holder: 'test-app',
    backend: (c, on) => ({ ...backend(c, on), transport: () => ({ ...new RpcSyncTransport(server.client(MATT)), schemaVersion: async () => { throw new Error('Couldn’t reach the sync server (ENOTFOUND).') } }) as never })
  })
  const f = await failing.syncNow()
  assert.equal(f.status, 'error')
  assert.match((await failing.overview()).lastError ?? '', /Couldn’t reach/)
  assert.equal(syncBadge(await failing.overview())?.tone, 'bad')
  clock += SYNC_INTERVAL_MS
  assert.equal(failing.due(), false, 'backs off after a failure')
  clock += SYNC_RETRY_MS
  assert.equal(failing.due(), true)
  assert.equal((await s.syncNow()).status, 'ok', 'the working service clears the error')
  assert.equal((await s.overview()).lastError, null)
})

await test('a phone-side change is pulled in; the board refreshes (pulled > 0)', async () => {
  // Another device (straight through the server's RPC) renames the milestone.
  const client = server.client(MATT)
  const ws = (await client.rpc('ensure_workspace')).data as string
  const uid = (db.prepare('SELECT uid FROM tasks WHERE id = ?').get(m.id) as { uid: string }).uid
  const pushed = await client.rpc('sync_push', { ws, changes: [{ table: 'tasks', uid, op: 'upsert', hlc: `${String(clock + 60_000).padStart(13, '0')}.0000.phone`, values: { title: 'Phone app (from phone)' } }] })
  assert.equal(pushed.error, null)
  clock += SYNC_INTERVAL_MS
  const r = await s.tick()
  assert.ok(r && r.pulled >= 1, JSON.stringify(r))
  assert.equal(repo.getTask(m.id)!.title, 'Phone app (from phone)')
})

await test('restart: a new service restores the session from the stored token (rotated); an expired token signs out', async () => {
  const before = tokens.value
  s = svc()
  assert.equal((await s.overview()).signedIn, true, 'signed in from the stored token')
  repo.updateTask(t1.id, { priority: 'high' })
  const r = await s.syncNow()
  assert.equal(r.status, 'ok')
  assert.notEqual(tokens.value, before, 'the refresh token rotated and was stored again')
  // The stored token stops working (revoked on the server): signed out, sync skipped, board untouched.
  fakeAuth.valid.clear()
  s = svc()
  const r2 = await s.syncNow()
  assert.equal(r2.status, 'skipped')
  assert.match(r2.reason ?? '', /expired/)
  const o = await s.overview()
  assert.deepEqual([o.signedIn, tokens.value], [false, null])
  assert.equal(repo.getTask(t1.id)!.priority, 'high')
  await s.signIn('matt@example.com', fakeAuth.password)
})

await test('Re-upload everything queues every row again and syncs without duplicates', async () => {
  const r = await s.reuploadAll()
  assert.equal(r.status, 'ok', r.reason ?? '')
  assert.ok(r.pushed >= 5)
  const n = (await server.pg.query<{ n: number }>('select count(*)::int as n from public.tasks where deleted_at is null')).rows[0].n
  assert.equal(n, 4, 'merged, not duplicated')
})

await test('conflicts are listed in the overview', async () => {
  db.prepare("INSERT INTO sync_conflicts (at, table_name, uid, kind, lost, note) VALUES (?, 'tasks', 'u-1', 'field', '{}', 'title kept from the phone')").run(new Date(clock).toISOString())
  const o = await s.overview()
  assert.equal(o.openConflicts, 1)
  assert.equal(o.conflicts[0].note, 'title kept from the phone')
  assert.match(syncBadge(o, clock)!.label, /1 conflict/)
})

await test('sign out: token gone, sync off (nothing recorded), board kept; remove connection deletes the config file', async () => {
  const o = await s.signOut()
  assert.deepEqual([o.signedIn, o.enabled, tokens.value], [false, false, null])
  assert.equal(getSyncState(db).enabled, false)
  repo.updateTask(t1.id, { title: 'After sign-out' })
  assert.equal(outboxCount(db), 0, 'nothing recorded while signed out')
  assert.equal(s.due(), false)
  assert.equal(repo.listTasks({}).length, 4, 'the board on this PC stays')
  await s.removeConfig()
  assert.equal(existsSync(s.configPath), false)
  assert.equal(syncBadge(await s.overview()), null)
})

db.close()
await server.close()
rmSync(root, { recursive: true, force: true })
console.log(`sync-settings-smoke: ${passed} passed`)
