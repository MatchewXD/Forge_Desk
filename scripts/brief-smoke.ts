// Brief ("Since you were last here") test, in plain Node against a temp database and a fake
// website source (no network):
//   npm run test:brief
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HealthRepository, TaskRepository, WatchRepository, addDays, openDatabase, toLocalDateString, type DayJobWeek } from '../src/shared/db/index.ts'
import type { WebsiteTaskboard, ActivityItem } from '../src/shared/website/model.ts'
import {
  BRIEF_CARDS,
  BRIEF_FIRST_VISIT_HOURS,
  BRIEF_MAX_LINES,
  BriefService,
  briefToText,
  timeAgo,
  type Brief,
  type BriefCardProvider,
  type WebsiteSource
} from '../src/shared/brief/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-brief-'))
const db = openDatabase(join(dir, 'test.db'))
const tasks = new TaskRepository(db)
const watch = new WatchRepository(db)
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const card = (b: Brief, id: string) => b.cards.find((c) => c.id === id)
const HOUR = 3_600_000

try {
  // ---- pure helpers ----
  const now = Date.parse('2026-11-19T20:00:00Z')
  assert.equal(timeAgo(null, now), 'first visit')
  assert.equal(timeAgo('2026-11-19T19:59:40Z', now), 'just now')
  assert.equal(timeAgo('2026-11-19T19:59:00Z', now), '1 minute ago')
  assert.equal(timeAgo('2026-11-19T19:15:00Z', now), '45 minutes ago')
  assert.equal(timeAgo('2026-11-19T15:00:00Z', now), '5 hours ago')
  assert.equal(timeAgo('2026-11-18T12:00:00Z', now), 'yesterday')
  assert.equal(timeAgo('2026-11-15T20:00:00Z', now), '4 days ago')
  assert.equal(timeAgo('2026-11-05T20:00:00Z', now), '2 weeks ago')
  assert.equal(new Set(BRIEF_CARDS.map((p) => p.id)).size, BRIEF_CARDS.length, 'card ids are unique')

  // ---- empty board, first visit ----
  const service = new BriefService(db, { tasks, watch })
  assert.equal(service.getLastSeen(), null)
  let b = await service.getBrief()
  assert.equal(b.lastSeenAt, null)
  assert.ok(Math.abs(Date.parse(b.generatedAt) - Date.parse(b.since) - BRIEF_FIRST_VISIT_HOURS * HOUR) < 1000)
  assert.equal(b.today, toLocalDateString())
  assert.deepEqual(b.cards, [], 'nothing to say: no cards')
  assert.match(briefToText(b), /first visit[\s\S]*Nothing new/)

  // ---- last-seen bookkeeping (app_settings) ----
  const seen1 = service.markSeen(new Date('2026-01-01T00:00:00Z'))
  assert.equal(seen1, '2026-01-01T00:00:00.000Z')
  assert.equal(service.getLastSeen(), seen1)
  const seen2 = service.markSeen()
  assert.equal(service.getLastSeen(), seen2, 'markSeen overwrites')

  // ---- Claude Code card ----
  const today = toLocalDateString()
  const vision = tasks.createTask({ title: 'Vision' })
  const project = tasks.createTask({ title: 'Project', parentId: vision.id })
  const ms = tasks.createTask({ title: 'Milestone', parentId: project.id })
  const old = tasks.createTask({ title: 'Old review', parentId: ms.id, assignee: 'claude-code', status: 'review' })
  await sleep(15)
  const cutoff = new Date().toISOString()
  await sleep(15)
  const finished = tasks.createTask({ title: 'Finished one', parentId: ms.id, assignee: 'claude-code' })
  tasks.completeTask(finished.id)
  const review = tasks.createTask({ title: 'Needs review', parentId: ms.id, assignee: 'claude-code' })
  tasks.updateTask(review.id, { status: 'review' })
  const blocked = tasks.createTask({ title: 'Stuck', parentId: ms.id, assignee: 'claude-code' })
  tasks.updateTask(blocked.id, { status: 'blocked' })
  tasks.createTask({ title: 'Still todo', parentId: ms.id, assignee: 'claude-code' })
  tasks.createTask({ title: 'Mine, done', parentId: ms.id, status: 'done' })

  b = await service.getBrief({ lastSeenAt: cutoff })
  assert.equal(b.lastSeenAt, cutoff)
  assert.equal(b.since, cutoff)
  const cc = card(b, 'claude-code')!
  assert.equal(cc.page, 'tasks')
  assert.equal(cc.summary, '1 finished · 1 waiting in review · 1 blocked')
  assert.deepEqual(
    cc.lines.map((l) => [l.taskId, l.detail, l.tone]),
    [
      [blocked.id, 'Blocked', 'danger'],
      [review.id, 'Waiting for review', 'warn'],
      [finished.id, 'Finished', 'good']
    ],
    'blocked first, then review, then finished; the review from before the visit is left out'
  )
  assert.ok(!cc.lines.some((l) => l.taskId === old.id))
  assert.equal(cc.lines[0].text, `#${blocked.id} Stuck`)
  // Nothing new after the visit: no card
  b = await service.getBrief({ lastSeenAt: new Date(Date.now() + HOUR).toISOString() })
  assert.equal(card(b, 'claude-code'), undefined)
  // Stored last visit is used when none is passed
  service.markSeen(new Date(Date.parse(cutoff)))
  b = await service.getBrief()
  assert.equal(b.lastSeenAt, cutoff)
  assert.equal(card(b, 'claude-code')!.lines.length, 3)

  // ---- Today's goals card ----
  const future = new Date(Date.now() + HOUR).toISOString()
  b = await service.getBrief({ lastSeenAt: future })
  assert.equal(card(b, 'today'), undefined, 'no goals, nothing due: no card')
  const goal = tasks.createTask({ title: 'Write chapters', parentId: ms.id, dailyMinimum: 2 })
  const c1 = tasks.createTask({ title: 'Ch 1', parentId: goal.id })
  tasks.createTask({ title: 'Ch 2', parentId: goal.id })
  tasks.createTask({ title: 'Ch 3', parentId: goal.id })
  tasks.completeTask(c1.id)
  const late = tasks.createTask({ title: 'Late thing', parentId: ms.id, deadline: addDays(today, -2) })
  const due = tasks.createTask({ title: 'Due thing', parentId: ms.id, deadline: today })
  b = await service.getBrief({ lastSeenAt: future })
  const td = card(b, 'today')!
  assert.equal(td.title, "Today's goals")
  assert.equal(td.page, 'today')
  assert.equal(td.summary, "Today's 2: 1 of 2 done · 1 overdue · 1 due today")
  assert.deepEqual(
    td.lines.map((l) => [l.text, l.taskId, l.tone ?? 'normal']),
    [
      ["Today's 2: Write chapters: 1 of 2 done", goal.id, 'normal'],
      ['Late thing', late.id, 'danger'],
      ['Due thing', due.id, 'normal']
    ]
  )
  assert.match(td.lines[1].detail!, /^Overdue/)
  // Two goals: summary counts goals met
  const goal2 = tasks.createTask({ title: 'Sketches', parentId: ms.id, dailyMinimum: 1 })
  const s1 = tasks.createTask({ title: 'S1', parentId: goal2.id })
  tasks.completeTask(s1.id)
  tasks.createTask({ title: 'S2', parentId: goal2.id })
  b = await service.getBrief({ lastSeenAt: future })
  assert.equal(card(b, 'today')!.summary, '1 of 2 daily minimums met · 1 overdue · 1 due today')
  assert.equal(card(b, 'today')!.lines.find((l) => l.taskId === goal2.id)!.tone, 'good')

  // ---- Watch List card: only videos first seen since the visit ----
  const channelId = watch.listChannels()[0].channelId
  const video = (id: string) => ({
    videoId: id,
    title: `Video ${id}`,
    description: '',
    url: `https://www.youtube.com/watch?v=${id}`,
    thumbnailUrl: null,
    publishedAt: new Date(Date.now() + 60_000).toISOString(),
    isShort: false
  })
  watch.ingest(channelId, [video('a1')], new Date(Date.now() - 2 * HOUR))
  const visit = new Date(Date.now() - HOUR).toISOString()
  watch.ingest(channelId, [video('b2'), video('c3')])
  b = await service.getBrief({ lastSeenAt: visit })
  const wc = card(b, 'watch')!
  assert.equal(wc.summary, '2 new · 3 unwatched')
  assert.deepEqual(wc.lines.map((l) => l.url).sort(), ['https://www.youtube.com/watch?v=b2', 'https://www.youtube.com/watch?v=c3'])
  assert.equal(wc.lines[0].detail, 'Based Camp with Simone & Malcolm Collins')
  watch.markWatched(['b2', 'c3'])
  b = await service.getBrief({ lastSeenAt: visit })
  assert.equal(card(b, 'watch'), undefined, 'watched videos drop off')

  // ---- Website card (fake source, never the network) ----
  const act = (id: string, kind: ActivityItem['kind'], at: string, user: string | null = 'vol'): ActivityItem => ({
    id,
    kind,
    action: kind,
    taskId: id,
    taskTitle: `Task ${id}`,
    project: 'Game',
    user,
    at
  })
  const board = (recent: ActivityItem[], offline = false): WebsiteTaskboard => ({
    state: 'ok',
    fetchedAt: new Date().toISOString(),
    offline,
    error: null,
    fromCache: true,
    nextRefreshAt: null,
    data: {
      summary: { open: 0, inProgress: 0, inReview: 0, done: 0, total: 0 },
      projects: [],
      categories: [],
      recent,
      openTasks: []
    }
  })
  const fresh = new Date(Date.now() - 10 * 60_000).toISOString()
  const stale = new Date(Date.now() - 3 * HOUR).toISOString()
  let current = board([act('1', 'completed', fresh), act('2', 'claimed', fresh, null), act('3', 'claimed', fresh), act('4', 'claimed', stale)])
  const site: WebsiteSource = { getTaskboard: async () => current }
  const withSite = new BriefService(db, { tasks, watch, website: site })
  b = await withSite.getBrief({ lastSeenAt: visit })
  const ws = card(b, 'website')!
  assert.equal(ws.page, 'website')
  assert.equal(ws.summary, '1 completed · 2 claimed')
  assert.deepEqual(ws.lines.map((l) => l.text), ['vol completed “Task 1”', 'Someone claimed “Task 2”', 'vol claimed “Task 3”'])
  assert.equal(ws.lines[0].tone, 'good')
  current = board([act('1', 'completed', fresh)], true)
  b = await withSite.getBrief({ lastSeenAt: visit })
  assert.equal(card(b, 'website')!.summary, '1 completed (offline copy)')
  current = { ...board([]), state: 'unconfigured', data: null }
  b = await withSite.getBrief({ lastSeenAt: visit })
  assert.equal(card(b, 'website'), undefined, 'unconfigured: no card')
  // A slow or failing site never holds the Brief up or breaks it
  const slow = new BriefService(db, {
    tasks,
    watch,
    website: { getTaskboard: () => new Promise<WebsiteTaskboard>((r) => setTimeout(() => r(board([act('9', 'claimed', fresh)])), 2000)) },
    websiteTimeoutMs: 50
  })
  const t0 = Date.now()
  b = await slow.getBrief({ lastSeenAt: visit })
  assert.ok(Date.now() - t0 < 1000, 'website timeout honoured')
  assert.equal(card(b, 'website'), undefined)
  assert.ok(card(b, 'claude-code'), 'other cards still built')
  const failing = new BriefService(db, { tasks, watch, website: { getTaskboard: () => Promise.reject(new Error('down')) } })
  b = await failing.getBrief({ lastSeenAt: visit })
  assert.equal(card(b, 'website'), undefined)

  // ---- Day job card (Forge #198), from a fake source ----
  const djWeek: DayJobWeek = {
    weekStart: addDays(toLocalDateString(), -2),
    dayJobSeconds: 46 * 3600,
    businessSeconds: 18 * 3600,
    businessTitle: 'Together Forge',
    itemTitle: 'Day job',
    running: true,
    runningSince: new Date(Date.now() - 2 * HOUR).toISOString(),
    flags: [
      { entryId: 7, date: toLocalDateString(), endedAt: new Date().toISOString(), reason: 'cutoff', title: 'Day job', startedAt: new Date(Date.now() - 10 * HOUR).toISOString(), seconds: 10 * 3600 }
    ]
  }
  let djSource: DayJobWeek | null = djWeek
  const withDayJob = new BriefService(db, { tasks, watch, dayJob: { getWeek: () => djSource } })
  b = await withDayJob.getBrief({ lastSeenAt: visit })
  const dj = card(b, 'day-job')!
  assert.equal(dj.summary, 'Day job this week: 46 h · Together Forge: 18 h')
  assert.equal(dj.page, 'time')
  assert.equal(dj.lines[0].tone, 'danger', 'an entry the cutoff stopped is flagged first')
  assert.match(dj.lines[0].text, /^Stopped automatically at /)
  assert.match(dj.lines[1].text, /^Running since /)
  djSource = { ...djWeek, dayJobSeconds: 0, running: false, runningSince: null, flags: [] }
  b = await withDayJob.getBrief({ lastSeenAt: visit })
  assert.equal(card(b, 'day-job'), undefined, 'nothing tracked, nothing running: no card')
  djSource = null
  b = await withDayJob.getBrief({ lastSeenAt: visit })
  assert.equal(card(b, 'day-job'), undefined, 'no day-job item: no card')

  // ---- order, line limit, extensibility, error isolation ----
  b = await withSite.getBrief({ lastSeenAt: cutoff })
  assert.deepEqual(
    b.cards.map((c) => c.id),
    BRIEF_CARDS.map((p) => p.id).filter((id) => b.cards.some((c) => c.id === id)),
    'cards keep BRIEF_CARDS order'
  )
  const broken: BriefCardProvider = {
    id: 'broken',
    title: 'Broken',
    build: () => {
      throw new Error('boom')
    }
  }
  const quiet: BriefCardProvider = { id: 'quiet', title: 'Quiet', build: () => null }
  const custom = new BriefService(db, { tasks, watch, providers: [broken, quiet, ...BRIEF_CARDS.filter((p) => p.id === 'claude-code')] })
  b = await custom.getBrief({ lastSeenAt: cutoff })
  assert.deepEqual(b.cards.map((c) => c.id), ['broken', 'claude-code'])
  assert.equal(b.cards[0].lines[0].text, 'boom')
  assert.equal(b.cards[0].lines[0].tone, 'danger')
  // A card built with the shared helper is trimmed to BRIEF_MAX_LINES (Claude Code card here)
  for (let i = 0; i < BRIEF_MAX_LINES + 3; i++) {
    const t = tasks.createTask({ title: `Batch ${i}`, parentId: ms.id, assignee: 'claude-code' })
    tasks.completeTask(t.id)
  }
  b = await service.getBrief({ lastSeenAt: cutoff })
  const big = card(b, 'claude-code')!
  assert.equal(big.lines.length, BRIEF_MAX_LINES)
  // 1 blocked + 1 review + (1 + BRIEF_MAX_LINES + 3) finished = BRIEF_MAX_LINES + 6 lines
  assert.equal(big.more, 6)
  assert.match(big.summary, new RegExp(`^${BRIEF_MAX_LINES + 4} finished`))

  // ---- cards for the other features (Forge #170), from fake sources ----
  {
    const day = toLocalDateString()
    const tomorrow = addDays(day, 1)
    const ev = (title: string, d: string, startTime: string | null) => ({
      id: `${title}-${d}`,
      calendarId: 'c',
      calendarName: 'Personal',
      title,
      location: null,
      description: null,
      allDay: startTime === null,
      startDate: d,
      endDate: d,
      startTime,
      endTime: startTime,
      start: d,
      end: d,
      recurring: false
    })
    const freshIso = new Date().toISOString()
    const full = new BriefService(db, {
      tasks,
      watch,
      calendar: { getEvents: () => [ev('Dentist', day, '14:30'), ev('Holiday', tomorrow, null)] },
      email: {
        getList: async () => ({
          configured: true,
          address: 'me@gmail.com',
          lastSyncAt: freshIso,
          lastAttemptAt: freshIso,
          error: null,
          offline: false,
          categories: [{ category: 'primary', unread: 3, total: 10 }],
          messages: [
            { id: '1', threadId: '1', fromName: 'Mom', fromAddress: 'mom@x', subject: 'Dinner?', preview: '', date: freshIso, unread: true, starred: false, important: false, hasAttachments: false, categories: ['primary'] },
            { id: '2', threadId: '2', fromName: 'Shop', fromAddress: 'shop@x', subject: 'Sale', preview: '', date: freshIso, unread: true, starred: false, important: false, hasAttachments: false, categories: ['promotions'] }
          ]
        }) as never
      },
      money: {
        check: async () => ({ available: true, weekStart: day, spentThisWeekCents: 12345, uncategorized: 2, lastRefreshAt: null, lastError: null })
      },
      countdowns: {
        getStatuses: () => [{ title: 'Go Public', percent: 42, complete: false, daysLeft: 10, partsDone: 1, parts: [{}, {}, {}] }] as never
      },
      time: {
        getWeekTime: () => ({
          weekStart: day,
          today: day,
          totalSeconds: 5400,
          todaySeconds: 1800,
          byProject: [{ projectId: 1, title: 'Game', seconds: 5400 }],
          byWorkType: [
            { workTypeId: 3, name: 'Video editing', color: '#e5484d', seconds: 3600 },
            { workTypeId: null, name: 'No work type', color: '#5b5d66', seconds: 1800 }
          ]
        })
      },
      ideas: {
        counts: () => ({ inbox: 2 }),
        search: () => ({ ideas: [{ title: 'New idea', createdAt: freshIso, addedBy: 'claude' }, { title: 'Old idea', createdAt: '2020-01-01T00:00:00Z', addedBy: 'me' }] as never })
      }
    })
    const fb = await full.getBrief({ lastSeenAt: new Date(Date.now() - HOUR).toISOString() })
    const cal = card(fb, 'calendar')!
    assert.equal(cal.summary, '1 today · 1 tomorrow')
    assert.deepEqual(cal.lines.map((l) => [l.text, l.detail]), [['2:30 PM Dentist', 'Today'], ['All day Holiday', 'Tomorrow']])
    const mail = card(fb, 'email')!
    assert.equal(mail.summary, '3 unread in Primary')
    assert.deepEqual(mail.lines.map((l) => [l.text, l.detail]), [['Dinner?', 'Mom']]) // Promotions left out
    assert.equal(mail.more, 2)
    const money = card(fb, 'money')!
    assert.equal(money.sensitive, true)
    assert.equal(money.summary, '$123.45 this week · 2 to sort')
    assert.equal(card(fb, 'countdown')!.summary, 'Go Public: 42% ready · 10 days left')
    assert.equal(card(fb, 'time')!.summary, '1h 30m this week · 30m today. Video editing 1h 00m, No work type 30m')
    const ideaCard = card(fb, 'ideas')!
    assert.equal(ideaCard.summary, '1 new · 2 in the Inbox')
    assert.deepEqual(ideaCard.lines.map((l) => l.text), ['New idea'])
    assert.deepEqual(
      fb.cards.map((c) => c.id).filter((id) => ['calendar', 'email', 'money', 'countdown', 'time', 'ideas'].includes(id)),
      ['calendar', 'email', 'money', 'countdown', 'time', 'ideas'],
      'page order'
    )

    // Sources that have nothing, aren't set up, or fail just leave their card out
    const quietAll = new BriefService(db, {
      tasks,
      watch,
      calendar: { getEvents: () => [] },
      email: { getList: async () => ({ configured: false, categories: [], messages: [] }) as never },
      money: { check: async () => null }, // e.g. MCP without money access
      countdowns: {
        getStatuses: () => {
          throw new Error('db gone')
        }
      },
      time: { getWeekTime: () => ({ weekStart: day, today: day, totalSeconds: 0, todaySeconds: 0, byProject: [], byWorkType: [] }) },
      ideas: { counts: () => ({ inbox: 0 }), search: () => ({ ideas: [] }) }
    })
    const qb = await quietAll.getBrief({ lastSeenAt: new Date(Date.now() - HOUR).toISOString() })
    for (const id of ['calendar', 'email', 'money', 'countdown', 'time', 'ideas']) assert.equal(card(qb, id), undefined, id)
    // A slow email source doesn't hold the Brief up
    const slowMail = new BriefService(db, { tasks, watch, websiteTimeoutMs: 50, email: { getList: () => new Promise(() => {}) } })
    const t0 = Date.now()
    assert.equal(card(await slowMail.getBrief(), 'email'), undefined)
    assert.ok(Date.now() - t0 < 2000)
  }

  // ---- Health card (Forge #202): workout or rest day, "Eat now" at meal times, weight sparkline ----
  {
    const health = new HealthRepository(db)
    health.logWeighIn(135, '2026-11-20')
    health.logWeighIn(135.6, '2026-11-27')
    const hs = new BriefService(db, { tasks, watch, health })
    // Tue 2026-11-24 12:10 (a work day, lunch time)
    const tue = await hs.getBrief({ now: new Date(2026, 10, 24, 12, 10), lastSeenAt: null })
    const hc = card(tue, 'health')!
    assert.equal(hc.page, 'health')
    assert.match(hc.summary, /^Rest day · Eat now: .*container 3/)
    assert.match(hc.lines[0].text, /^Eat now: Lunch: /)
    assert.deepEqual(hc.spark, [135, 135.6])
    // Sun 2026-11-22 6:00: gym day
    const sun = await hs.getBrief({ now: new Date(2026, 10, 22, 6, 0), lastSeenAt: null })
    assert.match(card(sun, 'health')!.summary, /^Gym: Heavy A \(Chest \+ arms\)/)
    // A failing source just leaves the card out
    const broken = new BriefService(db, { tasks, watch, health: { getToday: () => { throw new Error('x') } } })
    assert.equal(card(await broken.getBrief(), 'health'), undefined)
  }

  // ---- text form ----
  const text = briefToText(b, Date.parse(b.generatedAt))
  assert.match(text, /^Since you were last here \(/)
  assert.match(text, /Claude Code: \d+ finished/)
  assert.match(text, /- …and 6 more/)

  console.log('brief-smoke: all checks passed')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
