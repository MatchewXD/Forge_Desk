// Tests for the read-only website taskboard module, in plain Node with a fake fetch:
//   npm run test:website
// Never contacts the real site.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WEBSITE_MANUAL_REFRESH_MS,
  WEBSITE_REFRESH_MS,
  WebsiteTaskboardService,
  buildTaskboard,
  normalizeCategory,
  validateWebsiteConfig,
  type FetchLike,
  type TaskboardRaw
} from '../src/shared/website/index.ts'

const jwt = (payload: object): string =>
  ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'sig'].join('.')
const ANON = jwt({ iss: 'supabase', ref: 'abcd', role: 'anon' })
const SERVICE = jwt({ iss: 'supabase', ref: 'abcd', role: 'service_role' })

// ---- config validation: public key only ----
assert.deepEqual(validateWebsiteConfig({ url: 'https://abcd.supabase.co/', anonKey: ` ${ANON} ` }), {
  url: 'https://abcd.supabase.co',
  anonKey: ANON
})
assert.equal(validateWebsiteConfig({ url: 'https://x.supabase.co', anonKey: 'sb_publishable_abc' }).anonKey, 'sb_publishable_abc')
assert.throws(() => validateWebsiteConfig({ url: 'https://abcd.supabase.co', anonKey: SERVICE }), /service-role/)
assert.throws(() => validateWebsiteConfig({ url: 'https://abcd.supabase.co', anonKey: 'sb_secret_xyz' }), /secret key/)
assert.throws(() => validateWebsiteConfig({ url: 'https://abcd.supabase.co', anonKey: 'not-a-key' }), /does not look like/)
assert.throws(() => validateWebsiteConfig({ url: 'http://abcd.supabase.co', anonKey: ANON }), /https/)
assert.throws(() => validateWebsiteConfig({ url: 'https://abcd.supabase.co/rest/v1', anonKey: ANON }), /just the project URL/)
assert.throws(() => validateWebsiteConfig({ url: '', anonKey: ANON }), /Enter the Supabase URL/)

assert.equal(normalizeCategory('coding'), 'Code')
assert.equal(normalizeCategory(' level design '), 'Level Design')
assert.equal(normalizeCategory(null), 'Other')
assert.equal(normalizeCategory('Marketing'), 'Marketing')

// ---- summary from raw rows ----
const raw: TaskboardRaw = {
  projects: [
    { id: 'p1', slug: 'tether', title: 'Tether' },
    { id: 'p2', slug: 'core', title: 'Core' }
  ],
  tasks: [
    { id: 'e1', project_id: 'p1', parent_task_id: null, title: 'Epic', category: 'Code', status: 'InProgress' },
    { id: 'm1', project_id: 'p1', parent_task_id: 'e1', title: 'Mid', category: 'Code', status: 'ToDo' },
    { id: 's1', project_id: 'p1', parent_task_id: 'm1', title: 'Small A', category: 'coding', status: 'ToDo', difficulty: 'Easy', created_at: '2026-01-02T00:00:00Z' },
    { id: 's2', project_id: 'p1', parent_task_id: 'm1', title: 'Small B', category: 'Code', status: 'InProgress' },
    { id: 's3', project_id: 'p1', parent_task_id: 'e1', title: 'Small C', category: 'Art', status: 'Completed' },
    { id: 't1', project_id: 'p2', parent_task_id: null, title: 'Solo', category: 'Art', status: 'InReview' },
    { id: 't2', project_id: 'p2', parent_task_id: null, title: 'Old open', category: '', status: 'ToDo', staff_only: true, created_at: '2026-01-01T00:00:00Z' }
  ],
  activity: [
    { id: 'a1', project_id: 'p1', action: 'claimed', target_id: 's2', target_title: 'Small B', created_at: '2026-02-01T10:00:00Z', profiles: { username: 'vera' } },
    { id: 'a2', project_id: 'p1', action: 'completed', target_id: 's3', target_title: 'Small C', created_at: '2026-02-02T10:00:00Z', profiles: [{ username: 'sam' }] },
    { id: 'a3', project_id: 'p1', action: 'claimed', target_id: 'staging-task', target_title: 'Secret staging task', created_at: '2026-02-03T10:00:00Z', profiles: null },
    { id: 'a4', project_id: 'p2', action: 'updated progress on', target_id: 't1', target_title: 'Solo', created_at: '2026-02-04T10:00:00Z' },
    { id: 'a5', project_id: 'p2', action: 'auto-returned', target_id: 't2', target_title: 'Old open', created_at: '2026-02-05T10:00:00Z' }
  ]
}
const board = buildTaskboard(raw)
// Leaves only: s1, s2, s3, t1, t2 (e1 and m1 are containers)
assert.deepEqual(board.summary, { open: 2, inProgress: 1, inReview: 1, done: 1, total: 5 })
const tether = board.projects.find((p) => p.name === 'Tether')!
assert.equal(tether.total, 3)
assert.equal(tether.done, 1)
assert.equal(Math.round(tether.progress * 100), 33)
assert.deepEqual(
  board.categories.map((c) => [c.name, c.total]),
  [['Art', 2], ['Code', 2], ['Other', 1]]
)
assert.deepEqual(board.openTasks.map((t) => t.title), ['Old open', 'Small A'])
assert.deepEqual(board.openTasks[1].path, ['Epic', 'Mid'])
assert.equal(board.openTasks[0].staffOnly, true)
// Newest first; progress updates and activity on tasks not on the public board are dropped
assert.deepEqual(board.recent.map((a) => [a.kind, a.taskTitle, a.user]), [
  ['returned', 'Old open', null],
  ['completed', 'Small C', 'sam'],
  ['claimed', 'Small B', 'vera']
])
assert.ok(!JSON.stringify(board).includes('Secret staging task'))

// ---- service: GET only, cache, offline ----
const dir = mkdtempSync(join(tmpdir(), 'forge-desk-website-'))
try {
  let clock = Date.parse('2026-03-01T12:00:00Z')
  let online = true
  const calls: { url: string; method: string; headers: Record<string, string> }[] = []
  const fakeFetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers })
    if (!online) throw new Error('fetch failed')
    const path = new URL(url).pathname
    const body = path.endsWith('/projects') ? raw.projects : path.endsWith('/tasks') ? raw.tasks : raw.activity
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
  }
  const svc = new WebsiteTaskboardService({ dir, fetchImpl: fakeFetch, now: () => clock })

  const unconfigured = await svc.getTaskboard()
  assert.equal(unconfigured.state, 'unconfigured')
  assert.equal(calls.length, 0)
  assert.throws(() => svc.saveConfig({ url: 'https://abcd.supabase.co', anonKey: SERVICE }), /service-role/)
  assert.ok(!existsSync(svc.configPath))
  svc.saveConfig({ url: 'https://abcd.supabase.co', anonKey: ANON })
  assert.equal(JSON.parse(readFileSync(svc.configPath, 'utf8')).url, 'https://abcd.supabase.co')

  const first = await svc.getTaskboard()
  assert.equal(first.state, 'ok')
  assert.equal(first.fromCache, false)
  assert.equal(first.offline, false)
  assert.equal(first.data!.summary.total, 5)
  assert.equal(calls.length, 3) // projects, activity, one page of tasks
  for (const c of calls) {
    assert.equal(c.method, 'GET')
    assert.ok(c.url.startsWith('https://abcd.supabase.co/rest/v1/'), c.url)
    assert.equal(c.headers.apikey, ANON)
    assert.equal(c.headers.Authorization, undefined) // anon role only
  }
  const taskUrl = decodeURIComponent(calls.find((c) => c.url.includes('/tasks?'))!.url)
  assert.ok(taskUrl.includes('board_scope=eq.public') && taskUrl.includes('archived_at=is.null'))
  assert.ok(!taskUrl.includes('description'))
  const actUrl = decodeURIComponent(calls.find((c) => c.url.includes('/activity_log?'))!.url)
  assert.ok(!actUrl.includes('metadata'), 'never read activity metadata (it holds review feedback / evidence)')

  // Within 5 minutes: served from cache, no requests
  clock += WEBSITE_REFRESH_MS - 1000
  const cached = await svc.getTaskboard()
  assert.equal(cached.fromCache, true)
  assert.equal(calls.length, 3)
  // A manual refresh may go after 1 minute
  const manual = await svc.getTaskboard({ refresh: true })
  assert.equal(manual.fromCache, false)
  assert.equal(calls.length, 6)
  // ...but not again within the minute
  clock += WEBSITE_MANUAL_REFRESH_MS - 1000
  assert.equal((await svc.getTaskboard({ refresh: true })).fromCache, true)
  assert.equal(calls.length, 6)

  // Offline: keep the last good data, flag it
  const goodAt = manual.fetchedAt
  online = false
  clock += WEBSITE_REFRESH_MS
  const offline = await svc.getTaskboard()
  assert.equal(offline.state, 'ok')
  assert.equal(offline.offline, true)
  assert.match(offline.error!, /fetch failed/)
  assert.equal(offline.fetchedAt, goodAt)
  assert.equal(offline.data!.summary.total, 5)
  // A failed attempt also counts towards the rate limit
  const n = calls.length
  assert.equal((await svc.getTaskboard()).fromCache, true)
  assert.equal(calls.length, n)
  // Back online after the interval: fresh data, offline cleared
  online = true
  clock += WEBSITE_REFRESH_MS
  const back = await svc.getTaskboard()
  assert.equal(back.offline, false)
  assert.notEqual(back.fetchedAt, goodAt)

  // Concurrent callers share one fetch
  clock += WEBSITE_REFRESH_MS
  const before = calls.length
  await Promise.all([svc.getTaskboard(), svc.getTaskboard(), svc.getTaskboard()])
  assert.equal(calls.length, before + 3)

  // HTTP errors surface as an error state when nothing is cached (new URL ignores the old cache)
  svc.saveConfig({ url: 'https://other.supabase.co', anonKey: ANON })
  const failing = new WebsiteTaskboardService({
    dir,
    now: () => clock,
    fetchImpl: async () => ({ ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({}), text: async () => 'Invalid API key' })
  })
  const err = await failing.getTaskboard()
  assert.equal(err.state, 'error')
  assert.equal(err.data, null)
  assert.match(err.error!, /401 Unauthorized: Invalid API key/)

  console.log('website-smoke: all checks passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
