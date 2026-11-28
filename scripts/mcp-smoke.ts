// End-to-end test of the MCP server over stdio, against a temporary database:
//   npm run test:mcp
// Spawns src/mcp/server.ts exactly as Claude would and calls every tool.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { addDays, toLocalDateString } from '../src/shared/db/dates.ts'
import {
  HotTopicRepository,
  TaskRepository,
  VideoRepository,
  WatchRepository,
  WindowsCredentialStore,
  openDatabase
} from '../src/shared/db/index.ts'
import { CalendarService } from '../src/shared/calendar/index.ts'
import { DpapiCredentialStore } from '../src/shared/email/index.ts'
import { startMockImap } from './imap-mock.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-mcp-'))
// A throwaway asset folder (never the real Art_Projects defaults), with a blocked subfolder.
const assetRoot = join(dir, 'art')
mkdirSync(join(assetRoot, 'Explicit'), { recursive: true })
writeFileSync(join(assetRoot, 'castle.png'), Buffer.from('89504e470d0a1a0a0000000d49484452000000400000002008060000', 'hex'))
writeFileSync(join(assetRoot, 'castle.txt'), 'a castle at dusk')
writeFileSync(join(assetRoot, 'theme.mp3'), 'ID3')
writeFileSync(join(assetRoot, 'Explicit', 'hidden.png'), 'x')

// A local iCal feed for get_calendar_events (calendar config lives next to the database).
const ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:appt@test',
  'DTSTART;TZID=America/Los_Angeles:20261119T140000',
  'DTEND;TZID=America/Los_Angeles:20261119T150000',
  'RRULE:FREQ=WEEKLY;COUNT=2',
  'SUMMARY:Doctor',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n')
let feedHits = 0
const feed = createServer((_req, res) => {
  feedHits++
  res.writeHead(200, { 'content-type': 'text/calendar' }).end(ICS)
})
await new Promise<void>((r) => feed.listen(0, '127.0.0.1', r))
const feedUrl = `http://127.0.0.1:${(feed.address() as AddressInfo).port}/private-secret123/basic.ics`

// A fake YouTube for add_watch_channel (FORGE_DESK_YOUTUBE_ORIGIN): a channel page for @TestChan and
// its Atom feed (an old video that counts as seen, one from 2 h ago that adding brings along, and one
// from 60 h ago that only a 72 h backfill_watch_channel brings). Never contacts YouTube.
const TEST_CHANNEL = 'UCtestchannel0000000000a'
const youtubeHits: string[] = []
const youtube = createServer((req, res) => {
  youtubeHits.push(req.url ?? '')
  const u = new URL(req.url ?? '/', 'http://x')
  if (u.pathname === '/@TestChan') {
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<link rel="canonical" href="https://www.youtube.com/channel/${TEST_CHANNEL}">`)
  } else if (u.pathname === '/feeds/videos.xml' && u.searchParams.get('channel_id') === TEST_CHANNEL) {
    res.writeHead(200, { 'content-type': 'application/atom+xml' }).end(
      `<feed><yt:channelId>${TEST_CHANNEL}</yt:channelId><title>Test Channel</title>` +
        [
          ['tcRecent', 'Two hours old', new Date(Date.now() - 2 * 3600_000).toISOString()],
          ['tcMid', 'Sixty hours old', new Date(Date.now() - 60 * 3600_000).toISOString()],
          ['tcOld', 'Already out', '2026-01-01T00:00:00+00:00']
        ]
          .map(
            ([id, title, published]) =>
              `<entry><yt:videoId>${id}</yt:videoId><title>${title}</title><published>${published}</published>` +
              `<link rel="alternate" href="https://www.youtube.com/watch?v=${id}"/></entry>`
          )
          .join('') +
        `</feed>`
    )
  } else {
    res.writeHead(404).end()
  }
})
await new Promise<void>((r) => youtube.listen(0, '127.0.0.1', r))
const youtubeOrigin = `http://127.0.0.1:${(youtube.address() as AddressInfo).port}`
// A throwaway Credential Manager name for the Anthropic key check (never the app's real key).
const credPrefix = `ForgeDeskTest199-${process.pid}`
const isWindows = process.platform === 'win32'
new CalendarService({ dir }).addSource('Personal', feedUrl)

// Email: a mock Gmail IMAP server on loopback, and credentials saved (DPAPI) next to the temp DB.
const mockImap = await startMockImap({
  user: 'me@gmail.com',
  pass: 'abcdefghijklmnop',
  messages: [
    {
      uid: 5,
      msgId: '42',
      threadId: '42',
      from: { name: 'Mom', address: 'mom@example.com' },
      subject: 'Dinner?',
      date: new Date('2026-11-18T18:00:00Z'),
      flags: [],
      labels: ['\\Inbox'],
      category: 'primary',
      parts: [{ type: 'text/plain', body: 'Sunday at six?' }]
    },
    {
      uid: 4,
      msgId: '41',
      threadId: '41',
      from: { name: 'Shop', address: 'deals@shop.example' },
      subject: 'Sale',
      date: new Date('2026-11-17T18:00:00Z'),
      flags: ['\\Seen'],
      labels: ['\\Inbox'],
      category: 'promotions',
      parts: [{ type: 'text/html', body: '<p>Big <b>sale</b></p>' }]
    }
  ]
})
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve(import.meta.dirname, '../src/mcp/server.ts')],
  env: { ...process.env, FORGE_DESK_DB: join(dir, 'test.db'), FORGE_DESK_AGENT: 'claude-code', FORGE_DESK_ASSET_ROOTS: assetRoot, FORGE_DESK_IMAP_HOST: '127.0.0.1', FORGE_DESK_IMAP_PORT: String(mockImap.port), FORGE_DESK_IMAP_INSECURE: '1', FORGE_DESK_YOUTUBE_ORIGIN: youtubeOrigin, FORGE_DESK_CRED_PREFIX: credPrefix } as Record<
    string,
    string
  >,
  stderr: 'ignore'
})
const client = new Client({ name: 'forge-desk-smoke', version: '0.0.0' })

async function call<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean
    content: { type: string; text: string }[]
  }
  if (res.isError) throw new Error(res.content[0].text)
  return JSON.parse(res.content[0].text) as T
}

try {
  await client.connect(transport)
  const tools = (await client.listTools()).tools.map((t) => t.name).sort()
  assert.deepEqual(tools, [
    'add_exercise',
    'add_food',
    'add_idea',
    'add_note',
    'add_recipe',
    'add_routine',
    'add_to_up_next',
    'add_watch_channel',
    'attach_grocery_list',
    'backfill_watch_channel',
    'complete_current',
    'complete_task',
    'create_task',
    'get_ai_news',
    'get_brief',
    'get_calendar_events',
    'get_countdowns',
    'get_email',
    'get_health_today',
    'get_health_week',
    'get_hot_topics',
    'get_lifetime_time',
    'get_merge_policy',
    'get_queue_status',
    'get_task',
    'get_time_report',
    'get_today',
    'get_up_next',
    'get_video_stats',
    'get_watch_list',
    'get_website_taskboard',
    'get_weekly_recap',
    'list_emails',
    'list_ideas',
    'list_notes',
    'list_tasks',
    'list_time_categories',
    'list_work_types',
    'log_meal_exception',
    'log_weigh_in',
    'log_workout',
    'mark_watched',
    'move_task',
    'remove_from_up_next',
    'remove_watch_channel',
    'search_assets',
    'set_auto_merge_paused',
    'set_countdown',
    'set_merge_policy',
    'set_queue_paused',
    'set_queue_shutdown_when_done',
    'set_timer_start',
    'set_up_next',
    'start_timer',
    'stop_timer',
    'update_asset',
    'update_health_settings',
    'update_idea',
    'update_task',
    'update_time_category',
    'update_watch_channel'
  ])

  const today = toLocalDateString()
  const vision = await call('create_task', { title: 'Vision' })
  assert.equal(vision.level, 'vision')
  const project = await call('create_task', { title: 'Project', parent_id: vision.id })
  const ms1 = await call('create_task', { title: 'M1', parent_id: project.id })
  const ms2 = await call('create_task', { title: 'M2', parent_id: project.id })
  const task = await call('create_task', { title: 'Task', parent_id: ms1.id })
  assert.equal(task.level, 'task')

  const updated = await call('update_task', { id: task.id, deadline: today, priority: 'high', status: 'in_progress' })
  assert.equal(updated.deadline, today)
  assert.equal(updated.priority, 'high')

  const agenda = await call('get_today')
  assert.deepEqual(agenda.dueToday.map((t: any) => t.title), ['Task'])
  assert.deepEqual(agenda.dueToday[0].path, ['Vision', 'Project', 'M1'])

  const moved = await call('move_task', { id: task.id, new_parent_id: ms2.id })
  assert.equal(moved.parentId, ms2.id)

  const done = await call('complete_task', { id: task.id })
  assert.equal(done.status, 'done')

  const detail = await call('get_task', { id: ms2.id })
  assert.equal(detail.task.progress, 1)
  assert.deepEqual(detail.ancestors.map((a: any) => a.title), ['Vision', 'Project'])

  const [root] = await call('list_tasks', { tree: true })
  assert.equal(root.progress, 0.5) // M1 (empty, 0) + M2 (100%)
  const flat = await call('list_tasks', { level: 'milestone' })
  assert.equal(flat.length, 2)

  // Active / completed views
  const active = await call('list_tasks', { tree: true, view: 'active' })
  assert.ok(!JSON.stringify(active).includes('"title":"Task"'))
  const archive = await call('list_tasks', { tree: true, view: 'completed' })
  assert.equal(archive[0].isContext, true)

  // Recurrence through create_task / update_task / complete_task
  const rec = await call('create_task', { title: 'Daily review', parent_id: ms1.id, recurrence: 'daily' })
  assert.equal(rec.recurrence, 'daily')
  assert.equal(rec.deadline, today)
  assert.equal((await call('get_today')).dueToday[0].title, 'Daily review')
  const next = await call('complete_task', { id: rec.id })
  assert.equal(next.status, 'todo')
  assert.notEqual(next.deadline, today)
  const recDetail = await call('get_task', { id: rec.id })
  assert.equal(recDetail.completions.length, 1)
  const weekly = await call('update_task', { id: rec.id, recurrence: 'weekly' })
  assert.equal(weekly.recurrence, 'weekly')
  assert.equal((await call('update_task', { id: rec.id, recurrence: null })).recurrence, null)
  await assert.rejects(call('update_task', { id: ms1.id, recurrence: 'daily' }), /Only tasks and micro-tasks/)

  // Daily-minimum goals through create_task / update_task / get_task / get_today
  const goalMs = await call('create_task', { title: 'Visuals', parent_id: project.id, daily_minimum: 2 })
  assert.equal(goalMs.dailyMinimum, 2)
  for (const t of ['L1', 'L2', 'L3']) await call('create_task', { title: t, parent_id: goalMs.id })
  const goalSet = await call('update_task', { id: goalMs.id, finish_by: today })
  assert.equal(goalSet.finishBy, today)
  assert.equal((await call('get_task', { id: goalMs.id })).task.dailyMinimum, 2)
  const g = (await call('get_today')).goals.find((x: any) => x.goal.id === goalMs.id)
  assert.deepEqual(g.todayItems.map((t: any) => t.title), ['L1', 'L2'])
  assert.equal(g.doneToday, 0)
  assert.equal(g.streak, 0)
  assert.equal(g.remaining, 3)
  assert.equal(g.behind, true) // 3 items at 2/day can't all be done today
  assert.equal(g.requiredPace, 3)
  await assert.rejects(call('update_task', { id: project.id, daily_minimum: 2 }), /Only milestones and tasks/)
  const cleared = await call('update_task', { id: goalMs.id, daily_minimum: null, finish_by: null })
  assert.equal(cleared.dailyMinimum, null)
  assert.equal((await call('get_today')).goals.length, 0)

  // Weekly recap: 'Task' (under M2) and one 'Daily review' occurrence (under M1) were completed today
  const recap = await call('get_weekly_recap')
  assert.equal(recap.total, 2)
  assert.equal(recap.recurring, 1)
  assert.equal(recap.isCurrentWeek, true)
  assert.equal(recap.days.length, 7)
  assert.deepEqual(
    recap.projects[0].milestones.map((m: any) => [m.title, m.items.map((i: any) => i.title)]),
    [['M1', ['Daily review']], ['M2', ['Task']]]
  )
  assert.match(recap.markdown, /^# Week of /)
  assert.match(recap.markdown, /- Daily review \(recurring\)/)
  const lastWeek = await call('get_weekly_recap', { date: addDays(today, -7) })
  assert.equal(lastWeek.total, 0)
  assert.equal(lastWeek.isCurrentWeek, false)
  await assert.rejects(call('get_weekly_recap', { date: '2026-02-30' }), /Invalid date|YYYY-MM-DD/)

  // Assignee + review + notes (the Claude Code handoff loop)
  const handoff = await call('create_task', {
    title: 'Implement thing',
    parent_id: ms2.id,
    assignee: 'claude-code',
    priority: 'urgent',
    description: 'Spec here'
  })
  assert.equal(handoff.assignee, 'claude-code')
  const mine = await call('list_tasks', { assignee: 'claude-code', status: 'todo' })
  assert.deepEqual(mine.map((t: any) => t.id), [handoff.id])
  const ctxTree = await call('list_tasks', { tree: true, view: 'active', assignee: 'claude-code' })
  assert.equal(ctxTree[0].isContext, true)
  await call('update_task', { id: handoff.id, status: 'in_progress' })
  const note = await call('add_note', { id: handoff.id, text: 'Built on branch x' })
  assert.equal(note.author, 'claude-code') // from FORGE_DESK_AGENT
  assert.equal((await call('add_note', { id: handoff.id, text: 'hi', author: 'me' })).author, 'me')
  assert.equal((await call('update_task', { id: handoff.id, status: 'review' })).status, 'review')
  const notes = await call('list_notes', { id: handoff.id })
  assert.deepEqual(notes.map((n: any) => n.text), ['Built on branch x', 'hi'])
  assert.equal((await call('get_task', { id: handoff.id })).notes.length, 2)
  assert.equal((await call('update_task', { id: handoff.id, assignee: 'me' })).assignee, 'me')
  await assert.rejects(call('add_note', { id: 9999, text: 'x' }), /not found/)

  // repo_path on projects + scoping by project (what /next-task uses)
  assert.equal((await call('update_task', { id: project.id, repo_path: 'E:\\Coding\\Some_Repo' })).repoPath, 'E:\\Coding\\Some_Repo')
  const found = await call('list_tasks', { repo_path: 'E:/coding/some_repo' })
  assert.deepEqual(found.map((t: any) => t.id), [project.id])
  assert.equal((await call('get_task', { id: project.id })).task.repoPath, 'E:\\Coding\\Some_Repo')
  const proj2 = await call('create_task', { title: 'Second', parent_id: vision.id, repo_path: '/e/Coding/Other' })
  assert.equal(proj2.repoPath, '/e/Coding/Other')
  assert.deepEqual((await call('list_tasks', { repo_path: 'E:\\Coding\\Other\\' })).map((t: any) => t.id), [proj2.id])
  await assert.rejects(call('update_task', { id: ms1.id, repo_path: 'E:\\x' }), /Only projects have a repo path/)
  await assert.rejects(call('update_task', { id: proj2.id, repo_path: 'e:/coding/some_repo' }), /already used/)
  const scoped = await call('list_tasks', { under_id: project.id, assignee: 'me', status: 'todo' })
  assert.ok(scoped.length > 0 && scoped.every((t: any) => t.assignee === 'me'))
  assert.deepEqual(await call('list_tasks', { under_id: proj2.id }), [])
  assert.equal((await call('update_task', { id: proj2.id, repo_path: null })).repoPath, null)

  // Auto-merge mode (Forge #207): merge policies (defaults: auto only for the known safe repos) + pause
  {
    const fd = await call('create_task', { title: 'Forge Desk', parent_id: vision.id, repo_path: 'E:\\Coding\\Forge_Desk' })
    let mp = await call('get_merge_policy', {})
    const byId = new Map(mp.policies.map((p: any) => [p.projectId, p]))
    assert.equal((byId.get(fd.id) as any).policy, 'auto')
    assert.equal((byId.get(project.id) as any).policy, 'manual') // E:\Coding\Some_Repo: new = manual
    assert.equal((byId.get(project.id) as any).isDefault, true)
    assert.deepEqual([mp.settings.enabled, mp.settings.paused, mp.settings.running], [true, false, null])
    mp = await call('get_merge_policy', { repo_path: 'e:/coding/forge_desk/' })
    assert.deepEqual(mp.policies.map((p: any) => p.projectId), [fd.id])
    const set = await call('set_merge_policy', { project_id: fd.id, policy: 'manual' })
    assert.deepEqual([set.policy, set.isDefault], ['manual', false])
    assert.equal((await call('set_merge_policy', { project_id: fd.id, policy: null })).policy, 'auto')
    await assert.rejects(call('set_merge_policy', { project_id: ms1.id, policy: 'auto' }), /not found/)
    assert.equal((await call('set_auto_merge_paused', { paused: true })).paused, true)
    assert.equal((await call('get_merge_policy', { project_id: fd.id })).settings.paused, true)
    assert.equal((await call('set_auto_merge_paused', { paused: false })).paused, false)
    await call('update_task', { id: fd.id, repo_path: null })
  }

  // Work-queue status + pause/resume (the runner itself is driven by scripts/queue.ts)
  let qs = await call('get_queue_status')
  assert.equal(qs.status, 'stopped')
  assert.equal(qs.alive, false)
  qs = await call('set_queue_paused', { paused: true })
  assert.equal(qs.paused, true)
  assert.equal(qs.status, 'stopped') // pausing can't start a stopped runner
  assert.equal((await call('set_queue_paused', { paused: false })).paused, false)
  // "shut down when done": off by default, refused while stopped, switchable during a run
  assert.deepEqual([qs.shutdownWhenDone, qs.shutdownAt], [false, null])
  await assert.rejects(call('set_queue_shutdown_when_done', { on: true }), /work queue is stopped/)
  {
    const qdb = openDatabase(join(dir, 'test.db'))
    new TaskRepository(qdb).queueStart(1) // what `queue.ts start` does
    qdb.close()
  }
  qs = await call('set_queue_shutdown_when_done', { on: true })
  assert.deepEqual([qs.status, qs.shutdownWhenDone, qs.shutdownAt], ['idle', true, null])
  assert.equal((await call('get_queue_status')).shutdownWhenDone, true)
  assert.equal((await call('set_queue_shutdown_when_done', { on: false })).shutdownWhenDone, false)
  {
    const qdb = openDatabase(join(dir, 'test.db'))
    new TaskRepository(qdb).queueStop('stopped by the test')
    qdb.close()
  }
  // Lanes (Forge #310): get_queue_status lists every lane; `lane` picks one (title / repo / id);
  // set_queue_paused with a lane pauses only that one, without a lane every lane.
  {
    const qdb = openDatabase(join(dir, 'test.db'))
    const qr = new TaskRepository(qdb)
    const lv = qr.createTask({ title: 'Lane vision' })
    const lp = qr.createTask({ parentId: lv.id, title: 'Lane Project', repoPath: join(dir, 'lane-repo') })
    qr.queueStart(1, { lane: lp.id })
    qr.queueStart(1)
    qdb.close()
    qs = await call('get_queue_status')
    assert.deepEqual(qs.lanes.map((l: any) => [l.projectId, l.projectTitle, l.status]), [[null, null, 'idle'], [lp.id, 'Lane Project', 'idle']])
    assert.equal((await call('get_queue_status', { lane: 'Lane Project' })).projectId, lp.id)
    qs = await call('set_queue_paused', { paused: true, lane: 'Lane Project' })
    assert.deepEqual([qs.projectId, qs.paused, qs.lanes.map((l: any) => l.paused)], [lp.id, true, [false, true]])
    qs = await call('set_queue_paused', { paused: true })
    assert.deepEqual(qs.lanes.map((l: any) => l.status), ['paused', 'paused'])
    qs = await call('set_queue_paused', { paused: false, lane: 'main' })
    assert.deepEqual(qs.lanes.map((l: any) => l.status), ['idle', 'paused'])
    await assert.rejects(call('get_queue_status', { lane: 'No such project' }), /No open project/)
    const qdb2 = openDatabase(join(dir, 'test.db'))
    const qr2 = new TaskRepository(qdb2)
    qr2.queueStop('stopped by the test')
    qr2.queueStop('stopped by the test', new Date(), lp.id)
    qr2.deleteTask(lv.id)
    qdb2.close()
  }

  // AI asset library
  let found2 = await call('search_assets', {})
  assert.equal(found2.total, 0) // nothing indexed until a scan
  found2 = await call('search_assets', { rescan: true })
  assert.equal(found2.total, 2) // Explicit/hidden.png never indexed
  assert.ok(found2.assets.every((a: any) => !/explicit/i.test(a.path)))
  const castle = (await call('search_assets', { text: 'dusk', kind: 'image' })).assets[0]
  assert.equal(castle.name, 'castle.png')
  assert.equal(castle.prompt, 'a castle at dusk') // imported from castle.txt
  assert.equal(castle.width, 64)
  const tagged = await call('update_asset', {
    id: castle.id,
    tags: ['Castle', 'key art'],
    tool: 'RFAB.ai',
    project_id: project.id,
    notes: 'use for the store page'
  })
  assert.deepEqual(tagged.tags, ['castle', 'key art'])
  assert.equal(tagged.projectTitle, 'Project')
  assert.deepEqual((await call('update_asset', { id: castle.id, add_tags: ['hero'], remove_tags: ['castle'] })).tags, [
    'hero',
    'key art'
  ])
  assert.equal((await call('search_assets', { tag: 'key art', project_id: project.id })).total, 1)
  assert.equal((await call('search_assets', { kind: 'audio' })).assets[0].name, 'theme.mp3')
  await assert.rejects(call('update_asset', { id: castle.id, project_id: ms1.id }), /not a project/)
  await assert.rejects(call('update_asset', { id: 9999, notes: 'x' }), /not found/)
  // Website taskboard: read-only; with no config saved next to the temp DB it reports unconfigured
  // (and never contacts the network)
  const site = await call('get_website_taskboard')
  assert.equal(site.state, 'unconfigured')
  assert.equal(site.summary, undefined)
  // Watch List: the app ingests feeds; here a second connection plays the app's part.
  let wl = await call('get_watch_list')
  assert.deepEqual(wl.channels.map((c: any) => c.title), ['Based Camp with Simone & Malcolm Collins'])
  assert.equal(wl.unwatched.length, 0)
  const appDb = openDatabase(join(dir, 'test.db'))
  const channelId = wl.channels[0].channelId
  new WatchRepository(appDb).ingest(channelId, [
    {
      videoId: 'vid1',
      title: 'New episode',
      description: 'Long description',
      url: 'https://www.youtube.com/watch?v=vid1',
      thumbnailUrl: null,
      publishedAt: new Date(Date.now() + 60_000).toISOString(),
      isShort: false
    }
  ])
  appDb.close()
  wl = await call('get_watch_list')
  assert.deepEqual(wl.unwatched.map((v: any) => [v.videoId, v.title, v.description]), [['vid1', 'New episode', 'Long description']])
  wl = await call('get_watch_list', { include_descriptions: false })
  assert.equal(wl.unwatched[0].description, undefined)
  const marked = await call('mark_watched', { video_ids: ['vid1'] })
  assert.equal(marked[0].status, 'watched')
  wl = await call('get_watch_list')
  assert.equal(wl.unwatched.length, 0)
  assert.deepEqual(wl.recentlyWatched.map((v: any) => v.videoId), ['vid1'])
  assert.equal((await call('mark_watched', { video_ids: ['vid1'], unwatched: true }))[0].status, 'unwatched')
  await assert.rejects(call('mark_watched', { video_ids: ['nope'] }), /not on the watch list/)
  // Calendar (read-only): first call downloads the feed, expands recurrence, hides the secret address
  const cal = await call('get_calendar_events', { from: '2026-11-19', to: '2026-11-30' })
  assert.equal(feedHits, 1)
  assert.equal(cal.timeZone, 'America/Los_Angeles')
  assert.deepEqual(cal.calendars.map((c: any) => [c.name, c.lastError]), [['Personal', null]])
  assert.deepEqual(cal.events.map((e: any) => `${e.startDate} ${e.startTime} ${e.title}`), [
    '2026-11-19 14:00 Doctor',
    '2026-11-26 14:00 Doctor'
  ])
  assert.ok(!JSON.stringify(cal).includes('secret123'))
  const calDefault = await call('get_calendar_events')
  assert.equal(calDefault.from, today)
  assert.equal(feedHits, 1) // cached copy is fresh: no second download
  await assert.rejects(call('get_calendar_events', { from: '2026-11-19', to: '2026-11-01' }), /before/)

  // Email (read-only Gmail): unconfigured until the app saves an app password
  let mail = await call('list_emails')
  assert.equal(mail.configured, false)
  assert.deepEqual(mail.messages, [])
  if (process.platform === 'win32') {
    await new DpapiCredentialStore(join(dir, 'gmail-credentials.dpapi')).save({ address: 'me@gmail.com', appPassword: 'abcdefghijklmnop' })
    mail = await call('list_emails') // never synced: syncs first
    assert.equal(mail.configured, true)
    assert.equal(mail.offline, false)
    assert.deepEqual(mail.messages.map((m: any) => [m.id, m.subject, m.unread]), [['42', 'Dinner?', true]])
    assert.equal(mail.categories.find((c: any) => c.category === 'primary').unread, 1)
    mail = await call('list_emails', { category: 'promotions' })
    assert.deepEqual(mail.messages.map((m: any) => m.subject), ['Sale'])
    assert.equal((await call('list_emails', { category: 'promotions', unread_only: true })).messages.length, 0)
    const msg = await call('get_email', { id: '42' })
    assert.equal(msg.text, 'Sunday at six?')
    assert.equal(msg.html, undefined)
    assert.match(msg.gmailUrl, /^https:\/\/mail\.google\.com\//)
    assert.equal((await call('get_email', { id: '41' })).text, 'Big sale')
    assert.equal((await call('get_email', { id: '42', max_chars: 100 })).truncated, undefined)
    await assert.rejects(call('get_email', { id: '7' }), /No email with id/)
    assert.deepEqual(mockImap.violations, [])
    assert.deepEqual(mockImap.messages[0].flags, [], 'still unread in Gmail')
  }

  // Brief: same cards as the app; read-only unless mark_seen
  await call('create_task', { title: 'Due for the brief', parent_id: ms1.id, deadline: today })
  let brief = await call('get_brief')
  assert.equal(brief.lastSeenAt, null)
  assert.equal(brief.cards.find((c: any) => c.id === 'today').summary, '1 due today')
  assert.equal(brief.cards.find((c: any) => c.id === 'watch').summary, '1 new · 1 unwatched')
  assert.match(brief.text, /^Since you were last here \(first visit\)/)
  assert.equal(brief.markedSeenAt, undefined)
  brief = await call('get_brief', { mark_seen: true })
  assert.equal(brief.lastSeenAt, null)
  assert.ok(brief.markedSeenAt)
  const markedAt = brief.markedSeenAt
  brief = await call('get_brief')
  assert.equal(brief.lastSeenAt, markedAt)
  assert.equal(brief.cards.find((c: any) => c.id === 'watch'), undefined, 'nothing new since the visit')
  assert.ok(brief.cards.some((c: any) => c.id === 'today'), 'due today is not tied to the visit')
  assert.ok(brief.cards.some((c: any) => c.id === 'health'), 'the Health card is in the MCP Brief too (Forge #206)')
  brief = await call('get_brief', { since: '2000-01-01T00:00:00Z' })
  assert.equal(brief.since, '2000-01-01T00:00:00Z')
  await assert.rejects(call('get_brief', { since: 'yesterday' }))

  // Countdowns
  assert.deepEqual(await call('get_countdowns'), [])
  let cdown = await call('set_countdown', { root_id: project.id })
  assert.deepEqual([cdown.title, cdown.rootId, cdown.targetDate, cdown.daysLeft], ['Project', project.id, null, null])
  assert.ok(Array.isArray(cdown.parts) && typeof cdown.percent === 'number')
  const launch = new Date()
  launch.setDate(launch.getDate() + 10)
  cdown = await call('set_countdown', { id: cdown.id, target_date: toLocalDateString(launch), title: 'Go Public' })
  assert.deepEqual([cdown.title, cdown.daysLeft], ['Go Public', 10])
  cdown = await call('set_countdown', { id: cdown.id, target_date: null })
  assert.equal(cdown.daysLeft, null)
  assert.deepEqual((await call('get_countdowns')).map((c: any) => c.title), ['Go Public'])
  await assert.rejects(call('set_countdown', { title: 'x' }), /root_id/)
  await assert.rejects(call('set_countdown', { root_id: 9999 }), /not found/)
  await call('set_countdown', { id: cdown.id, delete: true })
  assert.deepEqual(await call('get_countdowns'), [])

  // Up Next (Forge #176): get / set / add / remove, suggestions, auto-advance on complete_task
  {
    const a = await call('create_task', { title: 'UN a', parent_id: ms1.id })
    const b = await call('create_task', { title: 'UN b', parent_id: ms1.id, status: 'in_progress' })
    const c = await call('create_task', { title: 'UN c', parent_id: ms1.id })
    assert.deepEqual(await call('get_up_next'), { now: null, next: null, remaining: 0, session: null, lastSessionSummary: null, autoTimer: true, items: [] })
    let un = await call('set_up_next', { ids: [a.id, c.id] })
    assert.deepEqual(un.items.map((i: any) => i.id), [a.id, c.id])
    assert.equal(un.now.id, a.id)
    assert.deepEqual(un.items[0].path, ['Vision', 'Project', 'M1'])
    un = await call('add_to_up_next', { id: b.id, position: 0 })
    assert.deepEqual(un.items.map((i: any) => i.id), [b.id, a.id, c.id])
    un = await call('add_to_up_next', { id: b.id }) // already there: moves to the end
    assert.deepEqual(un.items.map((i: any) => i.id), [a.id, c.id, b.id])
    un = await call('remove_from_up_next', { id: c.id })
    assert.deepEqual(un.items.map((i: any) => i.position), [0, 1])
    await assert.rejects(call('set_up_next', { ids: [a.id, a.id] }), /twice/)
    await assert.rejects(call('add_to_up_next', { id: 9999 }), /not found/)
    const withSug = await call('get_up_next', { include_suggestions: true })
    assert.ok(withSug.suggestions.every((s: any) => s.id !== a.id && s.id !== b.id), 'items already in the list are not suggested')
    await call('complete_task', { id: a.id })
    un = await call('get_up_next')
    assert.equal(un.now.id, b.id, 'completing Now makes the next one Now')
    await assert.rejects(call('add_to_up_next', { id: a.id }), /already done/)
    // Now page (Forge #181): complete_current = Done → Next in one step
    un = await call('set_up_next', { ids: [b.id, c.id] })
    assert.deepEqual([un.now.id, un.next.id, un.remaining, un.session], [b.id, c.id, 2, null])
    let cur = await call('complete_current')
    assert.deepEqual([cur.completed.id, cur.completed.status], [b.id, 'done'])
    assert.deepEqual([cur.now.id, cur.next, cur.remaining], [c.id, null, 1])
    cur = await call('complete_current')
    assert.deepEqual([cur.now, cur.remaining], [null, 0])
    await assert.rejects(call('complete_current'), /Nothing is planned/)
    await call('set_up_next', { ids: [] })
  }

  // Idea Vault: add_idea lands in the Inbox, authored by this server's agent
  const idea = await call('add_idea', { title: 'Grappling hook', body: 'Swing **between** roofs', tags: ['Mechanic'] })
  assert.deepEqual([idea.inbox, idea.status, idea.addedBy, idea.tags], [true, 'raw', 'claude-code', ['mechanic']])
  const filedIdea = await call('add_idea', { title: 'Vault page', project_id: project.id, status: 'exploring', inbox: false })
  assert.equal(filedIdea.projectTitle, 'Project')
  let ideaList = await call('list_ideas')
  assert.equal(ideaList.total, 2)
  assert.deepEqual(ideaList.ideas.map((i: any) => i.title), ['Vault page', 'Grappling hook'])
  assert.deepEqual((await call('list_ideas', { inbox: true })).ideas.map((i: any) => i.id), [idea.id])
  assert.deepEqual((await call('list_ideas', { text: 'roofs' })).ideas.map((i: any) => i.id), [idea.id])
  assert.deepEqual((await call('list_ideas', { project_id: project.id, status: ['exploring'] })).ideas.map((i: any) => i.id), [filedIdea.id])
  const upd = await call('update_idea', { id: idea.id, add_tags: ['Movement'], project_id: project.id, status: 'approved', inbox: false })
  assert.deepEqual([upd.tags, upd.projectId, upd.status, upd.inbox], [['mechanic', 'movement'], project.id, 'approved', false])
  ideaList = await call('list_ideas', { tag: 'movement' })
  assert.deepEqual(ideaList.ideas.map((i: any) => i.id), [idea.id])
  await assert.rejects(call('update_idea', { id: idea.id, project_id: ms1.id }), /not a project/)
  await assert.rejects(call('update_idea', { id: 9999, title: 'x' }), /not found/)

  // Time tracking
  {
    const timed = await call('create_task', { title: 'Timed', parent_id: ms1.id, level: 'task' })
    assert.equal((await call('stop_timer')).running, false)
    const started = await call('start_timer', { task_id: timed.id, note: 'from chat' })
    assert.equal(started.entry.taskId, timed.id)
    assert.equal(started.entry.endedAt, null)
    assert.equal(started.entry.note, 'from chat')
    assert.equal((await call('stop_timer', { peek: true })).running.entry.id, started.entry.id)
    await assert.rejects(call('start_timer', { task_id: vision.id }), /can't be tracked on a vision/)
    await assert.rejects(call('start_timer', { note: 'only words' }), /Pick an item or a client\/project/)
    const stopped = await call('stop_timer')
    assert.equal(stopped.stopped.id, started.entry.id)
    assert.ok(stopped.stopped.endedAt)
    assert.equal(typeof stopped.duration, 'string')
    const report = await call('get_time_report', { include_entries: true })
    assert.equal(report.groupBy, 'day')
    assert.equal(report.running, null)
    assert.equal(report.entries.length, 1)
    assert.equal(report.rows.some((r: any) => r.taskId === timed.id), true)
    assert.equal(typeof report.total, 'string')
    const byMonth = await call('get_time_report', { from: '2026-01-01', to: '2026-03-31', group_by: 'month' })
    assert.equal(byMonth.buckets.length, 3)
    await assert.rejects(call('get_time_report', { from: '2026-02-01', to: '2026-01-01' }), /ends before/)
    const todayView = await call('get_today')
    assert.equal(typeof todayView.weekTime.totalSeconds, 'number')
    // The weekly recap includes the week's tracked time (per project › milestone)
    const recapTime = (await call('get_weekly_recap')).time
    assert.equal(recapTime.entryCount, 1)
    assert.equal(recapTime.projects.length, 1)
    assert.equal(recapTime.projects[0].milestones[0].milestoneId, ms1.id)
    assert.equal(typeof recapTime.projects[0].milestones[0].seconds, 'number')

    // Work types (Forge #178): the project's is the default, an item or a timer can override it
    const { workTypes } = await call('list_work_types')
    assert.equal(workTypes.length, 7)
    const video = workTypes.find((w: any) => w.name === 'Video editing')
    const web = workTypes.find((w: any) => w.name === 'Website development')
    assert.equal((await call('update_task', { id: project.id, work_type_id: video.id })).workTypeId, video.id)
    await assert.rejects(call('update_task', { id: vision.id, work_type_id: video.id }), /vision has no work type/)
    await assert.rejects(call('update_task', { id: project.id, work_type_id: 9999 }), /Work type 9999 not found/)
    const webTask = await call('create_task', { title: 'Site', parent_id: ms1.id, level: 'task', work_type_id: web.id })
    assert.equal(webTask.workTypeId, web.id)
    await call('start_timer', { task_id: timed.id, work_type_id: web.id })
    await call('stop_timer')
    const typed = await call('get_time_report', { include_entries: true })
    assert.deepEqual(
      typed.byWorkType.map((t: any) => [t.name, typeof t.duration]).sort(),
      [['Video editing', 'string'], ['Website development', 'string']]
    )
    assert.equal(typed.entries.find((e: any) => e.id === started.entry.id).workType.name, 'Video editing')
    // Free-text timer on a client › project (Forge #182), then link the category to an item.
    const free = await call('start_timer', { client: 'Together Forge', project: 'Reviews', note: 'Reviewing new Forge Desk features' })
    assert.equal(free.entry.category.label, 'Together Forge › Reviews')
    assert.equal(free.entry.itemId, null)
    await call('stop_timer')
    const { categories } = await call('list_time_categories', { unlinked_only: true })
    const reviews = categories.find((c: any) => c.name === 'Reviews')
    assert.equal(reviews.entryCount, 1)
    assert.equal(typeof reviews.duration, 'string')
    const linkedCat = await call('update_time_category', { id: reviews.id, task_id: timed.id })
    assert.equal(linkedCat.linkedTitle, 'Timed')
    await assert.rejects(call('update_time_category', { id: reviews.id, task_id: vision.id }), /can't be tracked on a vision/)
    assert.equal((await call('list_time_categories', { unlinked_only: true })).categories.length, 0)
    const life = await call('get_lifetime_time')
    assert.equal(typeof life.total, 'string')
    assert.equal(life.clients[0].client, 'Together Forge')
    assert.equal(life.visions[0].taskId, vision.id)
    assert.equal(typeof life.visions[0].mark.progress, 'number')
    assert.equal(life.visions[0].children[0].taskId, project.id)
    const grouped = await call('get_time_report', { group_by: 'work_type' })
    assert.equal(grouped.groupBy, 'work_type')
    assert.equal(grouped.buckets, undefined)
    assert.deepEqual(grouped.groups.map((g: any) => g.projects.map((p: any) => p.projectId)), [[project.id], [project.id]])
    const onlyWeb = await call('get_time_report', { work_type_id: web.id, include_entries: true })
    assert.equal(onlyWeb.entryCount, 1)
    assert.equal(onlyWeb.entries[0].workType.id, web.id)
    assert.equal((await call('get_time_report', { work_type_id: null })).entryCount, 0)

    // Day job timer (Forge #198): only stops by hand; set_timer_start fixes a start; get_time_report splits it.
    {
      const lifeVision = await call('create_task', { title: 'Life', level: 'vision' })
      const jobItem = await call('create_task', { title: 'Day job', parent_id: lifeVision.id, level: 'project' })
      const sdb = openDatabase(join(dir, 'test.db'))
      // No work days, so the server's auto-start never fires during the test; the guard still applies.
      sdb
        .prepare("INSERT INTO app_settings (key, value) VALUES ('dayjob.settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify({ enabled: true, taskId: jobItem.id, workDays: [], useCalendar: false }))
      sdb.close()
      const t0 = Date.now()
      const startIso = new Date(t0 - 3 * 60_000).toISOString()
      const dj = await call('start_timer', { task_id: jobItem.id, note: 'Day job', started_at: startIso })
      assert.equal(dj.dayJob, true)
      assert.equal(dj.entry.startedAt, startIso)
      await assert.rejects(call('start_timer', { task_id: timed.id }), /day-job timer is running/)
      assert.equal((await call('stop_timer', { peek: true })).running.entry.id, dj.entry.id, 'still running')
      const earlier = new Date(t0 - 10 * 60_000).toISOString()
      const fixedStart = await call('set_timer_start', { started_at: earlier })
      assert.equal(fixedStart.entry.startedAt, earlier)
      await assert.rejects(call('set_timer_start', { started_at: new Date(t0 + 3_600_000).toISOString() }), /future/)
      const djReport = await call('get_time_report')
      assert.equal(djReport.dayJob.item.id, jobItem.id)
      assert.ok(djReport.dayJob.dayJobSeconds >= 600)
      assert.equal(typeof djReport.dayJob.sharePercent, 'number')
      assert.equal(djReport.dayJobStatus.running, true)
      // "Yes, stop it": stop_day_job lets the business timer take over.
      const biz = await call('start_timer', { task_id: timed.id, stop_day_job: true })
      assert.equal(biz.dayJob, false)
      await call('stop_timer')
      const djBrief = await call('get_brief', { since: new Date(t0 - 86_400_000).toISOString() })
      assert.ok(djBrief.cards.some((c: any) => c.id === 'day-job' && /^Day job this week:/.test(c.summary)))
    }

    // Video Stats (Forge #180): the app stores videos + stats; the MCP tool reads them.
    {
      const app = openDatabase(join(dir, 'test.db'))
      const vr = new VideoRepository(app)
      const [video] = vr.add(['https://youtu.be/aaaaaaaaaa1'], { categoryId: reviews.id }).added
      vr.applyStats({
        videos: [{ videoId: 'aaaaaaaaaa1', title: 'Reviews video', channelId: 'UC1', channelTitle: 'MatchewXD Game Guides', thumbnailUrl: null, publishedAt: '2026-11-01T00:00:00.000Z', durationSeconds: 600, views: 5000, likes: 100, comments: 7 }],
        missing: []
      })
      vr.update(video.id, { concept: 'Tier list' })
      // Forge #209: a followed channel's imported Short is listed with its channel.
      const followed = vr.addChannel({ channelId: 'UCtogetherforge000000000', title: 'Together Forge', handle: '@TogetherForge', uploadsPlaylistId: 'UUtogetherforge000000000' })
      vr.importChannelVideos(followed.id, ['aaaaaaaaaa2'], ['aaaaaaaaaa2'])
      app.close()
      const withChannel = await call('get_video_stats')
      assert.equal(withChannel.channels.length, 1)
      assert.deepEqual([withChannel.channels[0].title, withChannel.channels[0].videoCount, withChannel.channels[0].shortsCount], ['Together Forge', 1, 1])
      const short = withChannel.videos.find((v: any) => v.videoId === 'aaaaaaaaaa2')
      assert.deepEqual([short.isShort, short.source, short.channel.followed, short.group], [true, 'channel', true, 'Together Forge'])
      const handAdded = withChannel.videos.find((v: any) => v.videoId === 'aaaaaaaaaa1')
      assert.deepEqual(handAdded.channel, { id: 'UC1', title: 'MatchewXD Game Guides', followed: false })
      {
        const again = openDatabase(join(dir, 'test.db'))
        new VideoRepository(again).removeChannel(followed.id, { removeVideos: true })
        again.close()
      }
      const stats = await call('get_video_stats')
      assert.equal(stats.channels.length, 0)
      assert.equal(stats.videos.length, 1)
      assert.equal(stats.videos[0].title, 'Reviews video')
      assert.equal(stats.videos[0].concept, 'Tier list')
      assert.equal(stats.videos[0].group, 'Together Forge', "the linked category's client")
      assert.equal(stats.videos[0].categoryLabel, 'Together Forge › Reviews')
      assert.equal(typeof stats.videos[0].hoursText, 'string')
      assert.equal(typeof stats.summary.correlation, 'string')
      assert.equal(stats.videos[0].history, undefined)
      const one = await call('get_video_stats', { video_id: video.id })
      assert.equal(one.history.length, 1)
      assert.equal(one.history[0].views, 5000)
      assert.equal((await call('get_video_stats', { group: 'Nobody' })).videos.length, 0)
      await assert.rejects(call('get_video_stats', { video_id: 99999 }), /not found/)
    }
  }
  // Summarize channels: summaries come with get_watch_list in short form (Read list = toRead).
  {
    const app = openDatabase(join(dir, 'test.db'))
    const w = new WatchRepository(app)
    w.ingest(channelId, [
      {
        videoId: 'vid2',
        title: 'Summarized episode',
        description: 'Desc',
        url: 'https://www.youtube.com/watch?v=vid2',
        thumbnailUrl: null,
        publishedAt: new Date(Date.now() + 120_000).toISOString(),
        isShort: false
      }
    ])
    w.markWatched(['vid1']) // else switching to Summarize would queue it too
    w.setChannelMode(channelId, 'summarize')
    w.recordApiUsage('vid2', { model: 'claude-haiku-5-5', inputTokens: 1000, outputTokens: 200, costUsd: 0.0002 })
    w.saveSummary(
      'vid2',
      { tldr: 'It is about things.', keyPoints: ['Point one', 'Point two'], moments: [{ seconds: 90, label: 'Big claim' }] },
      { model: 'claude-haiku-5-5', durationSeconds: 600, transcriptSource: 'youtube' }
    )
    app.close()
  }
  wl = await call('get_watch_list')
  assert.deepEqual(wl.toRead.map((v: any) => v.videoId), ['vid2'])
  assert.ok(!wl.unwatched.some((v: any) => v.videoId === 'vid2'))
  assert.deepEqual(wl.toRead[0].summary, {
    status: 'done',
    tldr: 'It is about things.',
    keyPoints: ['Point one', 'Point two'],
    moments: [{ seconds: 90, label: 'Big claim', url: 'https://www.youtube.com/watch?v=vid2&t=90s' }],
    durationSeconds: 600
  })
  assert.equal(wl.summaries.model, 'claude-haiku-5-5')
  assert.ok(Math.abs(wl.summaries.monthSpentUsd - 0.0002) < 1e-9)
  wl = await call('get_watch_list', { include_descriptions: false })
  assert.equal(wl.toRead[0].summary.moments, undefined) // short form
  assert.equal(wl.toRead[0].summary.tldr, 'It is about things.')
  await call('mark_watched', { video_ids: ['vid2'] })
  wl = await call('get_watch_list')
  assert.deepEqual([wl.toRead.length, wl.recentlyRead.map((v: any) => v.videoId)], [0, ['vid2']])

  // Hot topics (Forge #200): the app detects and researches them; get_hot_topics / get_watch_list relay them.
  {
    assert.deepEqual((await call('get_hot_topics')).topics, [])
    // AI News (Forge #326): read-only; a fresh DB has the default feeds and no cards yet.
    const news = await call('get_ai_news', { include_saved: true })
    assert.deepEqual([news.cards, news.saved, news.paused], [[], [], null])
    assert.ok(news.feeds.length >= 8 && news.feeds.every((f: { url: string }) => f.url.startsWith('https://')))
    const app = openDatabase(join(dir, 'test.db'))
    const w = new WatchRepository(app)
    const other = 'UC' + 'h'.repeat(22)
    const at = new Date(Date.now() - 3600_000)
    w.addChannel({ channelId: other, title: 'News Channel', url: 'https://www.youtube.com/@news' }, [], new Date(at.getTime() - 3600_000))
    w.ingest(other, [
      {
        videoId: 'hot1',
        title: 'Big event explained',
        description: 'd',
        url: 'https://www.youtube.com/watch?v=hot1',
        thumbnailUrl: null,
        publishedAt: at.toISOString(),
        isShort: false
      }
    ])
    const topics = new HotTopicRepository(app, w)
    const candidates = topics.candidates().filter((c) => c.videoId === 'hot1' || c.videoId === 'vid2')
    assert.equal(candidates.length, 2)
    topics.applyGroups(
      [{ topicId: null, title: 'Big event', gist: 'Something big happened.', kind: 'world', videoIds: ['hot1', 'vid2'] }],
      candidates
    )
    const [t] = topics.listHot()
    topics.saveResearch(t.id, '**What happened:** a big event (rumor: more soon).', [{ title: 'Src', url: 'https://src.example' }])
    app.close()
  }
  const hot = await call('get_hot_topics')
  assert.deepEqual(
    hot.topics.map((t: any) => [t.title, t.kind, t.channelCount, t.research.status, t.research.sources[0].url]),
    [['Big event', 'world', 2, 'done', 'https://src.example']]
  )
  assert.match(hot.topics[0].research.briefing, /What happened/)
  assert.equal(hot.stats.settings.worldMinChannels, 2)
  wl = await call('get_watch_list', { include_descriptions: false })
  assert.deepEqual(
    wl.hotTopics.map((t: any) => [t.title, t.channels.sort()]),
    [['Big event', ['Based Camp with Simone & Malcolm Collins', 'News Channel']]]
  )
  brief = await call('get_brief')
  assert.equal(brief.hotTopics.length, 1)
  assert.match(brief.text, /Hot topics: 1/)
  {
    // Leave the channel list as the next checks expect it (removing drops its unwatched video from the topic).
    const app = openDatabase(join(dir, 'test.db'))
    new WatchRepository(app).removeChannel('UC' + 'h'.repeat(22))
    app.close()
  }

  // Watch List channels from chat (Forge #199): add / duplicate / mode change / remove, and the key check.
  {
    // No Anthropic key under the throwaway name: summaries can't run (yes/no only, never the key).
    wl = await call('get_watch_list', { include_descriptions: false })
    assert.equal(wl.summaries.hasApiKey, isWindows ? false : null)
    assert.equal(wl.summaries.canRun, false)

    const added = await call('add_watch_channel', { url_or_handle: '@TestChan', mode: 'summarize' })
    assert.deepEqual(
      [added.added, added.channel.channelId, added.channel.title, added.channel.mode, added.channel.hideShorts, added.channel.url],
      [true, TEST_CHANNEL, 'Test Channel', 'summarize', true, 'https://www.youtube.com/@TestChan']
    )
    assert.ok(youtubeHits.includes('/@TestChan')) // resolved through the channel page, like the app
    wl = await call('get_watch_list')
    assert.deepEqual(
      wl.channels.map((c: any) => [c.title, c.mode]),
      [['Based Camp with Simone & Malcolm Collins', 'summarize'], ['Test Channel', 'summarize']]
    )
    // The last 48 h come along (Forge #210): the 2 h old video, on the Read list (summarize) with a
    // summary queued; the older ones are only "seen".
    assert.equal(added.recentVideos, 1)
    assert.deepEqual([wl.unwatched.length, wl.toRead.map((v: any) => v.videoId)], [0, ['tcRecent']])
    assert.equal(wl.toRead[0].summary.status, 'pending')
    // backfill_watch_channel: a wider window brings the 60 h old one; again, nothing is duplicated.
    let pulled = await call('backfill_watch_channel', { channel_id: TEST_CHANNEL, hours: 72 })
    assert.deepEqual([pulled.channelId, pulled.title, pulled.added], [TEST_CHANNEL, 'Test Channel', 1])
    pulled = await call('backfill_watch_channel', { channel_id: TEST_CHANNEL, hours: 72 })
    assert.equal(pulled.added, 0)
    wl = await call('get_watch_list')
    assert.deepEqual(wl.toRead.map((v: any) => v.videoId), ['tcRecent', 'tcMid'])
    assert.ok(!youtubeHits.some((h) => h.endsWith('/videos')), 'a short feed: no uploads walk')
    await assert.rejects(call('backfill_watch_channel', { channel_id: 'UCnope', hours: 5 }), /Not following/)
    await assert.rejects(call('backfill_watch_channel', { channel_id: TEST_CHANNEL, hours: 0 }))
    await assert.rejects(call('backfill_watch_channel', { channel_id: TEST_CHANNEL, hours: 1000 }))
    // Duplicates are refused (by id or URL) and change nothing.
    await assert.rejects(
      call('add_watch_channel', { url_or_handle: TEST_CHANNEL, mode: 'watch' }),
      /Already following Test Channel \(Summarize mode\), so nothing was changed/
    )
    await assert.rejects(call('add_watch_channel', { url_or_handle: `https://www.youtube.com/channel/${TEST_CHANNEL}` }), /Already following/)
    await assert.rejects(call('add_watch_channel', { url_or_handle: '@missing' }), /404/)
    await assert.rejects(call('add_watch_channel', { url_or_handle: 'https://example.com/x' }), /Not a YouTube channel/)

    // Mode / Hide Shorts changes
    let ch = await call('update_watch_channel', { channel_id: TEST_CHANNEL, mode: 'watch', hide_shorts: false })
    assert.deepEqual([ch.mode, ch.hideShorts], ['watch', false])
    ch = await call('update_watch_channel', { channel_id: TEST_CHANNEL, mode: 'summarize' })
    assert.deepEqual([ch.mode, ch.hideShorts], ['summarize', false])
    await assert.rejects(call('update_watch_channel', { channel_id: TEST_CHANNEL }), /Nothing to change/)
    await assert.rejects(call('update_watch_channel', { channel_id: 'UCnope', mode: 'watch' }), /Not following/)
    await assert.rejects(call('update_watch_channel', { channel_id: TEST_CHANNEL, mode: 'loud' }))

    // New videos arrive (the app's feed check) and one is watched; removing keeps that history.
    {
      const app = openDatabase(join(dir, 'test.db'))
      const w = new WatchRepository(app)
      w.setChannelMode(TEST_CHANNEL, 'watch')
      const video = (id: string, title: string, ms: number) => ({
        videoId: id,
        title,
        description: '',
        url: `https://www.youtube.com/watch?v=${id}`,
        thumbnailUrl: null,
        publishedAt: new Date(Date.now() + ms).toISOString(),
        isShort: false
      })
      w.ingest(TEST_CHANNEL, [video('tcNew1', 'Watched one', 60_000), video('tcNew2', 'Not watched yet', 120_000)])
      app.close()
    }
    await call('mark_watched', { video_ids: ['tcNew1'] })
    const removed = await call('remove_watch_channel', { channel_id: TEST_CHANNEL })
    assert.deepEqual(removed, { removed: true, channelId: TEST_CHANNEL, title: 'Test Channel' })
    wl = await call('get_watch_list')
    assert.ok(!wl.channels.some((c: any) => c.channelId === TEST_CHANNEL))
    assert.ok(!wl.unwatched.some((v: any) => v.videoId === 'tcNew2'))
    assert.equal(wl.recentlyWatched[0].videoId, 'tcNew1') // watched history kept
    assert.equal(wl.recentlyWatched[0].channelTitle, 'Test Channel')
    await assert.rejects(call('remove_watch_channel', { channel_id: TEST_CHANNEL }), /Not following/)
    await assert.rejects(call('mark_watched', { video_ids: ['tcNew1'], unwatched: true }), /no longer followed/)
    // Adding it again starts empty from now; the history stays.
    const again = await call('add_watch_channel', { url_or_handle: TEST_CHANNEL })
    assert.deepEqual([again.channel.title, again.channel.mode, again.channel.hideShorts], ['Test Channel', 'watch', true])
    wl = await call('get_watch_list')
    assert.equal(wl.recentlyWatched[0].videoId, 'tcNew1')
    await call('remove_watch_channel', { channel_id: TEST_CHANNEL })

    // With a key saved (a fake one, under the throwaway name): hasApiKey true, the key never in the output.
    if (isWindows) {
      const store = new WindowsCredentialStore(`${credPrefix}/AnthropicApiKey`)
      const fakeKey = 'sk-ant-api03-FAKE-test-key-199'
      try {
        await store.set(fakeKey)
        const res = (await client.callTool({ name: 'get_watch_list', arguments: {} })) as { content: { text: string }[] }
        assert.ok(!res.content[0].text.includes(fakeKey), 'the key never appears')
        const withKey = JSON.parse(res.content[0].text)
        assert.deepEqual([withKey.summaries.hasApiKey, withKey.summaries.canRun], [true, true])
      } finally {
        await store.delete()
      }
      assert.equal(await store.has(), false)
    }
  }

  // Health autopilot (Forge #202)
  {
    const h = await call('get_health_today')
    assert.ok(['gym', 'rest', 'done', 'skipped'].includes(h.workout.kind))
    assert.equal(h.meals.length, 5)
    assert.equal(h.calories.target, 2800)
    assert.match(h.text, /not medical advice/)
    await call('add_exercise', { name: 'Barbell row', primary: ['back'], secondary: ['biceps'], heavy_compound: true })
    const routine = await call('add_routine', { name: 'Pull', focus: 'Back + biceps', region: 'upper', rotation_order: null, exercises: [{ exercise: 'Barbell row', scheme: 'straight', sets: '4x8' }] })
    assert.deepEqual(routine.exercises[0].ranges.length, 4)
    await assert.rejects(call('add_routine', { name: 'Bad', exercises: [{ exercise: 'Nope', sets: '3x5' }] }), /No exercise/)
    await call('add_food', { name: 'Spinach pasta', nutrients: { kcal: 200, protein: 7, iron: 2 }, unit: 'cup cooked', aisle: 'grains' })
    const recipe = await call('add_recipe', { name: 'Spinach pasta bowl', slot: 'dinner', prep: 'batch', ingredients: [{ food: 'Spinach pasta', servings: 2 }, { food: 'Olive oil', servings: 1 }] })
    assert.equal(recipe.status, 'mine')
    assert.ok(recipe.perPortion.kcal > 500)
    await call('add_food', { name: 'Sweet potato', nutrients: { kcal: 115 } })
    await assert.rejects(call('add_recipe', { name: 'SP', slot: 'lunch', ingredients: [{ food: 'Sweet potato', servings: 1 }] }), /Allergy/)
    const ex = await call('log_meal_exception', { slot: 'lunch', description: 'fast food' })
    assert.equal(ex.nutrients.kcal, 1000)
    const skipped = await call('log_workout', { status: 'skipped' })
    assert.equal(skipped.kind, 'skipped')
    const cleared = await call('log_workout', { clear: true })
    assert.notEqual(cleared.kind, 'skipped')
    const w = await call('log_weigh_in', { lb: 135.4 })
    assert.equal(w.weighIn.lb, 135.4)
    const week = await call('get_health_week')
    assert.ok(Array.isArray(week.nutrients.rows) && week.nutrients.rows.length > 10)
    assert.ok(week.grocery.aisles.length > 0)
    assert.ok(week.prep.containers.length > 0)
    const settings = await call('update_health_settings', { patch: { age: 33, bogus: 1 } })
    assert.equal(settings.age, 33)
    const attached = await call('attach_grocery_list')
    assert.equal(attached.groceryTaskId, null, 'no Grocery shopping task in this DB')
  }
  // Repository rules surface as tool errors
  await assert.rejects(call('create_task', { title: 'Bad', parent_id: vision.id, level: 'task' }), /must be a project/)
  await assert.rejects(call('move_task', { id: task.id, new_parent_id: project.id }), /only be moved under a milestone/)
  await assert.rejects(call('get_task', { id: 9999 }), /not found/)

  console.log('mcp-smoke: all checks passed')
} finally {
  await client.close()
  feed.close()
  youtube.close()
  await mockImap.close()
  rmSync(dir, { recursive: true, force: true })
}
