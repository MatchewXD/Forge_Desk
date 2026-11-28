// Phone sync from the MCP server and the work queue (Forge #304, docs/SYNC_PLAN.md sections 8-9), end
// to end: a PC database set up with Settings › Sync (SyncService, first upload) against a local HTTP
// fake Supabase (scripts/supabase-http-fake.ts, PGlite behind it, 127.0.0.1 only), a "phone" (a second
// SQLite device running the real engine), and the real MCP server / queue.ts spawned on the PC DB.
// Part of `npm run test:mcp` (MCP half) and `npm run test:queue` (`--queue`: the queue half).
// Windows only (the refresh token is read from Credential Manager, under a throwaway name that is
// deleted afterwards).
// MCP: a phone change is pulled before a read when the last pull is > 2 min old; uid + syncState
// (synced / pending / conflict); a fresh pull isn't repeated; another process's lease is respected;
// a slow server costs at most ~4 s and the answer comes from local data.
// Queue: `wait` pulls (every 5 min), so a task Matt adds on the phone is numbered and handed out.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { TaskRepository, openDatabase } from '../src/shared/db/index.ts'
import { WindowsCredentialStore } from '../src/shared/db/watch-keystore.ts'
import { RpcSyncTransport, SyncEngine, SyncService, setSyncEnabled } from '../src/shared/sync/index.ts'
import { startHttpFakeSupabase } from './supabase-http-fake.ts'

const QUEUE_PART = process.argv.includes('--queue')
if (process.platform !== 'win32') {
  console.log('sync-mcp-smoke: skipped (needs Windows Credential Manager)')
  process.exit(0)
}
let passed = 0
const test = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const dir = mkdtempSync(join(tmpdir(), 'forge-sync-mcp-'))
const credPrefix = `ForgeDeskSyncTest${process.pid}`
const tokens = new WindowsCredentialStore(`${credPrefix}/Sync refresh token`, 'Forge Desk sync test (deleted afterwards)')
const fake = await startHttpFakeSupabase()
const dbPath = join(dir, 'forge-desk.db')
const db = openDatabase(dbPath)
const repo = new TaskRepository(db)
const v = repo.createTask({ title: 'Together Forge' })
const repoDir = join(dir, 'Coding', 'proj')
const p = repo.createTask({ parentId: v.id, title: 'Proj', repoPath: repoDir })
const m = repo.createTask({ parentId: p.id, title: 'Milestone' })
const t1 = repo.createTask({ parentId: m.id, title: 'First item' })

// The PC: Settings › Sync, as Matt would do it (through the real HTTP client).
const pc = new SyncService({ db, dir, store: tokens, holder: 'test-setup' })
pc.saveConfig({ url: fake.url, publishableKey: fake.key })
await pc.signIn(fake.email, fake.password)
const up = await pc.firstUpload()
assert.equal(up.status, 'ok', up.reason ?? '')

// The phone: its own SQLite file pulling the board through the same server.
const phoneDb = openDatabase(join(dir, 'phone.db'))
const phoneRepo = new TaskRepository(phoneDb)
const phoneClient = fake.pg.client(fake.user)
const phone = new SyncEngine(phoneDb, { transport: new RpcSyncTransport(phoneClient), numberAuthority: false, holder: 'phone' })
setSyncEnabled(phoneDb, true)
assert.equal((await phone.sync()).status, 'ok')
const phoneId = (pcId: number): number => {
  const uid = (db.prepare('SELECT uid FROM tasks WHERE id = ?').get(pcId) as { uid: string }).uid
  return (phoneDb.prepare('SELECT id FROM tasks WHERE uid = ?').get(uid) as { id: number }).id
}
/** Make the PC's last pull look old (the app isn't running). */
const agePull = (minutes: number): void => {
  db.prepare('UPDATE sync_state SET last_pull_at = ?, lease_holder = NULL, lease_until = NULL WHERE id = 1').run(new Date(Date.now() - minutes * 60_000).toISOString())
}

try {
  if (!QUEUE_PART) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve(import.meta.dirname, '../src/mcp/server.ts')],
      env: { ...process.env, FORGE_DESK_DB: dbPath, FORGE_DESK_AGENT: 'claude-code', FORGE_DESK_CRED_PREFIX: credPrefix } as Record<string, string>,
      stderr: 'ignore'
    })
    const client = new Client({ name: 'forge-desk-sync-smoke', version: '0.0.0' })
    const call = async <T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
      const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
      if (res.isError) throw new Error(res.content[0].text)
      return JSON.parse(res.content[0].text) as T
    }
    await client.connect(transport)
    try {
      await test('a phone change is pulled before the read when the last pull is old; uid + syncState', async () => {
        phoneRepo.updateTask(phoneId(t1.id), { title: 'Renamed on the phone' })
        assert.equal((await phone.sync()).status, 'ok')
        agePull(3)
        const d = await call('get_task', { id: t1.id })
        assert.equal(d.task.title, 'Renamed on the phone')
        assert.equal(d.task.syncState, 'synced')
        assert.match(d.task.uid, /^[0-9a-f-]{36}$/)
        assert.equal(d.ancestors[0].syncState, 'synced')
        const list = await call<any[]>('list_tasks', { under_id: p.id })
        assert.ok(list.every((t) => typeof t.uid === 'string' && t.syncState === 'synced'))
      })

      await test('a fresh pull isn’t repeated; a local change shows as pending', async () => {
        const before = fake.requests.length
        await call('update_task', { id: t1.id, priority: 'urgent' })
        const d = await call('get_task', { id: t1.id })
        assert.equal(fake.requests.length, before, 'the last pull is < 2 min old: no request')
        assert.equal(d.task.syncState, 'pending')
      })

      await test('an open conflict shows as conflict; another process holding the lease is respected', async () => {
        const uid = (db.prepare('SELECT uid FROM tasks WHERE id = ?').get(m.id) as { uid: string }).uid
        db.prepare("INSERT INTO sync_conflicts (at, table_name, uid, kind, lost, note) VALUES (?, 'tasks', ?, 'field', '{}', 'test')").run(new Date().toISOString(), uid)
        assert.equal((await call('get_task', { id: m.id })).task.syncState, 'conflict')
        agePull(3)
        db.prepare("UPDATE sync_state SET lease_holder = 'app:1', lease_until = ? WHERE id = 1").run(new Date(Date.now() + 60_000).toISOString())
        const before = fake.requests.length
        await call('get_task', { id: t1.id })
        assert.equal(fake.requests.length, before, 'the app is syncing: the MCP server leaves it alone')
      })

      await test('a slow server costs at most ~4 s and the answer comes from local data', async () => {
        agePull(3)
        fake.delayMs = 8_000
        const t0 = Date.now()
        const d = await call('get_task', { id: t1.id })
        const took = Date.now() - t0
        fake.delayMs = 0
        assert.ok(took < 7_000, `took ${took} ms`)
        assert.ok(took >= 3_500, `waited for the sync (${took} ms)`)
        assert.equal(d.task.title, 'Renamed on the phone')
      })
    } finally {
      await client.close()
    }
  } else {
    await test('queue.ts wait pulls, so a task Matt adds on the phone is numbered and handed out', async () => {
      const execP = promisify(execFile)
      const created = phoneRepo.createTask({ parentId: phoneId(m.id), title: 'Queued from the phone', assignee: 'claude-code', priority: 'urgent' })
      assert.ok(created.id >= 1_000_000_000, 'the phone gives it a temporary id')
      assert.equal((await phone.sync()).status, 'ok')
      agePull(10)
      // A git repo for the project, so `wait` can hand the task out.
      const { mkdirSync, writeFileSync } = await import('node:fs')
      mkdirSync(repoDir, { recursive: true })
      const git = (...a: string[]) => execP('git', a, { cwd: repoDir })
      await git('init', '-q', '-b', 'main')
      writeFileSync(join(repoDir, 'README.md'), '# proj\n')
      await git('add', '-A')
      await git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init')
      const env = { ...process.env, FORGE_DESK_DB: dbPath, FORGE_DESK_CRED_PREFIX: credPrefix, FORGE_DESK_NOTIFY_CMD: 'off', FORGE_DESK_ALERTS: 'off', FORGE_DESK_QUEUE_POLL_SECONDS: '1' }
      const Q = resolve(import.meta.dirname, 'queue.ts')
      const run = async (...a: string[]): Promise<any> => JSON.parse((await execP(process.execPath, [Q, ...a], { cwd: join(dir, 'Coding'), env })).stdout.trim().split('\n').pop()!)
      assert.equal((await run('start', '--hours', '1')).event, 'started')
      const w = await run('wait', '--max-seconds', '20')
      assert.equal(w.event, 'task', JSON.stringify(w))
      assert.equal(w.title, 'Queued from the phone')
      assert.ok(w.taskId < 1_000_000_000, `numbered by the PC (#${w.taskId})`)
      await run('stop', 'test')
    })
  }
  console.log(`sync-mcp-smoke${QUEUE_PART ? ' (queue)' : ''}: ${passed} passed`)
} finally {
  db.close()
  phoneDb.close()
  await tokens.delete().catch(() => undefined)
  await fake.close()
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // a file may still be locked on Windows
  }
}
