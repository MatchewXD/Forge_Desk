// Test of the phone's Review tab, PC side (Forge #358), against throwaway git repos, a temp database
// and the real Supabase migrations on PGlite (scripts/supabase-pglite.ts; no network). Part of
// `npm run test:review`. Covers: the snapshot (items in Review with #number, project name, files with
// +/- counts, a diff per file, a big diff trimmed, the reviewer verdict, no repo path anywhere);
// publishing it; a phone Merge running through ReviewActions + the merge queue (the Review page's own
// code path: a manual queue entry, one merge commit) and reported Queued → Merging → Merged; a second
// tap and a re-delivered command never merging twice; Send back (note + todo); a conflict reported as
// Failed with the reason and Retry merge; a command older than 24 h expiring unrun; an unknown item;
// nothing at all while sync is off.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskRepository, openDatabase } from '../src/shared/db/index.ts'
import { MergeQueue, ReviewActions, ReviewRemote, ReviewService, type MergeQueueEntry, type RemoteCommand, type RemoteReviewItem } from '../src/shared/review/index.ts'
import { createFakeSupabase } from './supabase-pglite.ts'

Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })

const root = mkdtempSync(join(tmpdir(), 'forge-review-remote-'))
const g = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
const write = (dir: string, file: string, text: string): void => writeFileSync(join(dir, file), text)
let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const dir = join(root, 'Coding', 'gamma')
mkdirSync(dir, { recursive: true })
g(dir, 'init', '-q', '-b', 'main')
g(dir, 'config', 'core.autocrlf', 'false')
write(dir, 'CLAUDE.md', '# gamma\n\n**Verification commands:** `node check.mjs`\n')
write(dir, 'check.mjs', "console.log('ok')\n")
write(dir, 'shared.txt', 'line one\n')
g(dir, 'add', '-A')
g(dir, 'commit', '-q', '-m', 'init')

function branch(name: string, files: Record<string, string>): string {
  g(dir, 'switch', '-q', '-c', name, 'main')
  for (const [f, t] of Object.entries(files)) write(dir, f, t)
  g(dir, 'add', '-A')
  g(dir, 'commit', '-q', '-m', `work on ${name}`)
  const tip = g(dir, 'rev-parse', '--short', 'HEAD')
  g(dir, 'switch', '-q', 'main')
  return tip
}

const db = openDatabase(join(root, 'remote.db'))
const repo = new TaskRepository(db)
const review = new ReviewService(repo)
const v = repo.createTask({ title: 'V' })
const project = repo.createTask({ parentId: v.id, title: 'Gamma game', repoPath: dir })
const milestone = repo.createTask({ parentId: project.id, title: 'Phone' })
const inReview = (title: string, files: Record<string, string>) => {
  const name = `claude/task-${title.toLowerCase().replace(/\W+/g, '-')}`
  const tip = branch(name, files)
  const t = repo.createTask({ parentId: milestone.id, title, assignee: 'claude-code', description: 'Spec text' })
  repo.addNote(t.id, `## Done: ${title}\n**Repo:** \`${dir}\` · **Branch:** \`${name}\` · **Commit:** \`${tip}\`\n\n### Needs your attention\n- Nothing.\n`, 'claude-code')
  repo.updateTask(t.id, { status: 'review' })
  const uid = (db.prepare('SELECT uid FROM tasks WHERE id = ?').get(t.id) as { uid: string }).uid
  return { id: t.id, tip, name, uid }
}

const runs: Promise<MergeQueueEntry | null>[] = []
const queue = new MergeQueue({ db, tasks: repo, review })
const realActions = new ReviewActions({ review, queue, pump: () => runs.push(...queue.pump()) })
// A spy around the very object the Review page's IPC uses: every phone command must go through it.
const calls: string[] = []
const actions = {
  merge: (id: number, tip: string) => (calls.push(`merge ${id} ${tip}`), realActions.merge(id, tip)),
  sendBack: (id: number, note: string) => (calls.push(`sendBack ${id}`), realActions.sendBack(id, note))
} as unknown as ReviewActions
const drain = async (): Promise<void> => {
  while (runs.length) await runs.shift()
}

const supa = await createFakeSupabase()
const USER = '33333333-3333-4333-8333-333333333333'
const client = supa.client(USER)
const ws = (await client.rpc('ensure_workspace', {})).data as string
let online = true
const remote = new ReviewRemote({ db, tasks: repo, review, queue, actions, connect: async () => (online ? { client, workspace: ws } : null) })
const phone = async (kind: string, taskUid: string, note: string | null = null, id = crypto.randomUUID()): Promise<RemoteCommand> => {
  const r = await client.rpc('review_command', { ws, cmd_id: id, cmd_task: taskUid, cmd_kind: kind, cmd_note: note })
  if (r.error) throw new Error(r.error.message)
  return r.data as RemoteCommand
}
const command = async (id: string): Promise<RemoteCommand> => (await supa.pg.query<RemoteCommand>('select * from public.review_commands where id = $1', [id])).rows[0]
const published = async (): Promise<RemoteReviewItem[]> =>
  ((await supa.pg.query<{ items: RemoteReviewItem[] }>('select items from public.review_snapshots where workspace_id = $1', [ws])).rows[0]?.items ?? [])

try {
  console.log('review-remote-smoke')
  const big = Array.from({ length: 3000 }, (_, i) => `const line${i} = ${i} // padding to make this diff big`).join('\n') + '\n'
  const one = inReview('Phone review tab', { 'review.ts': 'export const a = 1\nexport const b = 2\n', 'big.ts': big })
  repo.addNote(one.id, '## Reviewer: PASS\nSafe to merge? **Yes** · Adds the Review tab\n\nLooks fine. No risky changes.', 'claude-code')

  await test('sync off: nothing is read, run or published', async () => {
    online = false
    const r = await remote.tick()
    assert.deepEqual([r.connected, r.claimed, r.published], [false, 0, false])
    online = true
  })

  await test('the snapshot: #number, project name, files with +/- counts, per-file diffs (a big one trimmed), the verdict; no repo path', async () => {
    const items = remote.snapshot()
    assert.equal(items.length, 1)
    const it = items[0]
    assert.deepEqual([it.taskUid, it.number, it.title, it.project, it.path, it.branch, it.baseBranch], [one.uid, one.id, 'Phone review tab', 'Gamma game', ['Phone'], one.name, 'main'])
    const f = Object.fromEntries(it.files.map((x) => [x.path, x]))
    assert.deepEqual([f['review.ts'].added, f['review.ts'].removed, f['review.ts'].status], [2, 0, 'A'])
    assert.equal(f['big.ts'].added, 3000)
    const d = Object.fromEntries(it.diffs.map((x) => [x.path, x]))
    assert.equal(d['review.ts'].trimmed, false)
    assert.match(d['review.ts'].text, /^@@ .* @@\n\+export const a = 1\n\+export const b = 2/)
    assert.equal(d['big.ts'].trimmed, true, 'a big diff is cut: "trimmed, see PC"')
    assert.ok(d['big.ts'].text.length <= 20_000)
    assert.equal(it.diffTrimmed, true)
    assert.deepEqual([it.verdict?.verdict, it.verdict?.summary], ['PASS', 'Adds the Review tab'])
    assert.match(it.verdict!.text, /Looks fine/)
    assert.equal(it.mergeState?.kind, 'ready')
    const json = JSON.stringify(items)
    assert.ok(!json.includes(dir) && !json.includes(dir.replace(/\\/g, '/')) && !json.includes(root), 'no repo path on the server')
  })

  await test('tick publishes the snapshot (heartbeat too); unchanged = not published again', async () => {
    const r = await remote.tick()
    assert.deepEqual([r.connected, r.published, r.error], [true, true, null])
    const items = await published()
    assert.deepEqual(items.map((i) => i.number), [one.id])
    assert.equal((await remote.tick()).published, false, 'nothing changed')
  })

  await test('Merge from the phone: through ReviewActions + the merge queue (one manual entry), reported Queued → Merged; a second tap is the same merge', async () => {
    const c1 = await phone('merge', one.uid)
    const c2 = await phone('merge', one.uid)
    assert.equal(c2.id, c1.id, 'second tap = the same command')
    const r = await remote.tick()
    assert.equal(r.claimed, 1)
    assert.deepEqual(calls, [`merge ${one.id} ${one.tip}`], 'the Review page’s own merge, at the confirmed tip')
    const entries = queue.view().entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0].source, 'manual')
    assert.ok(['accepted', 'running'].includes((await command(c1.id)).status))
    await drain()
    const r2 = await remote.tick()
    assert.ok(r2.reported.some((x) => x.commandId === c1.id && x.status === 'done'))
    const done = await command(c1.id)
    assert.equal(done.status, 'done')
    assert.match(done.result!, /^Merged as [0-9a-f]{7}/)
    assert.equal(g(dir, 'log', '--format=%s', 'main').split('\n').filter((s) => s.startsWith(`Merge ${one.name}`)).length, 1)
    assert.equal(repo.getTask(one.id)!.status, 'done')
    assert.deepEqual(await published(), [], 'the merged item left the snapshot')
  })

  await test('never twice: a re-delivered command is not run again; a new Merge for a merged item fails plainly', async () => {
    const before = calls.length
    const c = await phone('merge', one.uid)
    // The server hands it out once; pretend it came again (e.g. a restored server row).
    await remote.tick()
    await supa.pg.query("update public.review_commands set status = 'queued' where id = $1", [c.id])
    await remote.tick()
    const after = await command(c.id)
    assert.equal(calls.length, before, 'no merge started for an item that is done')
    assert.match((await command(c.id)).result ?? '', /isn’t in Review any more/)
    assert.equal(after.status, 'accepted', 'a re-delivered command is skipped, not run again')
    await drain()
  })

  await test('Send back: Matt’s note on the task, status todo (the Review page’s send back)', async () => {
    const two = inReview('Send me back', { 'two.ts': 'x\n' })
    await remote.tick()
    const c = await phone('send_back', two.uid, 'Use a bigger font on the phone')
    await remote.tick()
    assert.equal((await command(c.id)).status, 'done')
    assert.ok(calls.includes(`sendBack ${two.id}`))
    assert.equal(repo.getTask(two.id)!.status, 'todo')
    const last = repo.listNotes(two.id).at(-1)!
    assert.deepEqual([last.text, last.author], ['Use a bigger font on the phone', 'me'])
  })

  await test('a conflict: Failed with the reason, shown on the item; Retry merge runs the same path again', async () => {
    const three = inReview('Conflicting', { 'shared.txt': 'from the branch\n' })
    write(dir, 'shared.txt', 'from main\n')
    g(dir, 'commit', '-q', '-am', 'main moves on')
    const c = await phone('merge', three.uid)
    await remote.tick()
    await drain()
    await remote.tick()
    const r = await command(c.id)
    assert.equal(r.status, 'failed')
    assert.match(r.result!, /Stopped: conflict in shared\.txt/)
    const item = (await published()).find((i) => i.number === three.id)!
    assert.deepEqual([item.merge?.status, item.merge?.reason], ['stopped', 'conflict in shared.txt'])
    const n = calls.length
    const retry = await phone('retry', three.uid)
    assert.notEqual(retry.id, c.id)
    await remote.tick()
    await drain()
    await remote.tick()
    assert.equal(calls.length, n + 1)
    assert.match(calls.at(-1)!, new RegExp(`^merge ${three.id} `))
    assert.equal((await command(retry.id)).status, 'failed')
  })

  await test('a command older than 24 h expires and never runs; an unknown item fails plainly', async () => {
    const four = inReview('Too late', { 'four.ts': 'x\n' })
    const old = await phone('merge', four.uid)
    await supa.pg.query("update public.review_commands set created_at = now() - interval '25 hours' where id = $1", [old.id])
    const n = calls.length
    await remote.tick()
    assert.equal(calls.length, n)
    assert.equal((await command(old.id)).status, 'expired')
    const ghost = await phone('send_back', crypto.randomUUID(), 'x')
    await remote.tick()
    const g2 = await command(ghost.id)
    assert.equal(g2.status, 'failed')
    assert.match(g2.result!, /isn’t on the PC yet/)
  })

  console.log(`review-remote-smoke: ${passed} passed`)
} finally {
  await drain().catch(() => undefined)
  db.close()
  await supa.close()
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // Windows may still hold a file for a moment
  }
}
