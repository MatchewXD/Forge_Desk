// Smoke test for the shared DB layer, run in plain Node (no Electron):
//   npm run test:db
// Exercises the same code path the Phase 1.5 MCP server will use.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  TaskRepository,
  openDatabase,
  addDays,
  firstOccurrence,
  nextOccurrence,
  toLocalDateString,
  parseLocalDate,
  normalizeRepoPath,
  QUEUE_STALE_SECONDS,
  SCHEMA_VERSION,
  HealthRepository,
  WatchRepository,
  TimeRepository,
  UpNextRepository,
  NowRepository,
  nowSummaryText,
  sessionActiveSeconds,
  IdeaRepository,
  CountdownRepository,
  migrate,
  type DbLike,
  type SqlValue,
  type TaskNode
} from '../src/shared/db/index.ts'
import { migrationSql } from '../src/shared/db/schema.ts'
import { buildBoard, compareBoardCards, listBoardProjects } from '../src/shared/db/board.ts'
import {
  MAP_CARD_HEIGHT,
  MAP_CARD_WIDTH,
  MAP_MAX_ZOOM,
  MAP_MIN_ZOOM,
  branchBounds,
  buildMap,
  defaultMapCollapsed,
  edgePath,
  fitRect,
  prepareMapTree,
  visibleInRect,
  worldRect,
  zoomAt
} from '../src/shared/db/map.ts'
import { buildTimeline, startOfWeek, timelineEventRange, type TimelineEntry } from '../src/shared/db/timeline.ts'
import type { CalendarEvent } from '../src/shared/db/model.ts'
import { moreHasAlert, movePinned, parseNavPrefs, resolveNav, setPinned, type NavPageDef } from '../src/shared/db/nav.ts'
import {
  TASKS_START_COLLAPSED_DEFAULT,
  buildUpNextSuggestions,
  expandedToMilestones,
  filterTree,
  initialTasksExpanded,
  shouldAutoExpandFirstRun,
  shouldExpandForFilterChange,
  upNextBranchIds
} from '../src/shared/db/up-next.ts'
import { recapDayLabel, recapToMarkdown, recapWeekLabel } from '../src/shared/db/recap.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-'))
const dbPath = join(dir, 'test.db')

try {
  const db = openDatabase(dbPath)
  const repo = new TaskRepository(db)
  const today = toLocalDateString()

  const vision = repo.createTask({ title: 'Ship indie games' })
  assert.equal(vision.level, 'vision')
  const project = repo.createTask({ parentId: vision.id, title: 'Game #1' })
  assert.equal(project.level, 'project')
  const ms = repo.createTask({ parentId: project.id, title: 'Prototype', deadline: addDays(today, 3) })
  const t1 = repo.createTask({ parentId: ms.id, title: 'Movement', deadline: today, priority: 'high' })
  const t2 = repo.createTask({ parentId: ms.id, title: 'Combat', deadline: addDays(today, -2) })
  const m1 = repo.createTask({ parentId: t2.id, title: 'Hitboxes' })
  const m2 = repo.createTask({ parentId: t2.id, title: 'Damage numbers' })
  assert.equal(m1.level, 'microtask')

  // Level rules
  assert.throws(() => repo.createTask({ parentId: m1.id, title: 'too deep' }), /cannot have children/)
  assert.throws(() => repo.createTask({ title: 'orphan', level: 'task' }), /must have a parent/)
  assert.throws(() => repo.moveTask(t1.id, project.id), /only be moved under a milestone/)
  assert.throws(() => repo.updateTask(t1.id, { deadline: '2026-02-30' }), /Invalid deadline/)

  // Progress roll-up: t1 leaf (0), t2 has 2 microtasks
  repo.completeTask(m1.id)
  let [root] = repo.getTree()
  const t2Node = root.children[0].children[0].children[1]
  assert.equal(t2Node.progress, 0.5)
  assert.equal(root.progress, 0.25) // milestone = avg(0, 0.5)
  assert.equal(root.leafCount, 3)
  assert.equal(root.leafDone, 1)

  // Cascade complete
  repo.completeTask(t2.id, { cascade: true })
  assert.equal(repo.getTask(m2.id)!.status, 'done')
  ;[root] = repo.getTree()
  assert.equal(root.progress, 0.5)

  // Status change back to todo clears completed_at
  const reopened = repo.updateTask(m2.id, { status: 'todo' })
  assert.equal(reopened.completedAt, null)

  // Move + ordering
  const ms2 = repo.createTask({ parentId: project.id, title: 'Polish' })
  repo.moveTask(t1.id, ms2.id)
  assert.equal(repo.getTask(t1.id)!.parentId, ms2.id)
  const t3 = repo.createTask({ parentId: ms2.id, title: 'Juice' })
  repo.moveTask(t3.id, ms2.id, 0)
  assert.deepEqual(
    repo.listTasks({ parentId: ms2.id }).map((t) => t.title),
    ['Juice', 'Movement']
  )

  // Today view
  repo.updateTask(t2.id, { status: 'in_progress' })
  const view = repo.getToday(today)
  assert.deepEqual(view.overdue.map((t) => t.title), ['Combat'])
  assert.deepEqual(view.dueToday.map((t) => t.title), ['Movement'])
  assert.deepEqual(view.upcoming.map((t) => t.title), ['Prototype'])
  assert.deepEqual(view.dueToday[0].path, ['Ship indie games', 'Game #1', 'Polish'])

  // A second connection (as the MCP server would be) sees the same data
  const otherDb = openDatabase(dbPath)
  const other = new TaskRepository(otherDb)
  other.createTask({ parentId: vision.id, title: 'Written by another process' })
  assert.equal(repo.listTasks({ parentId: vision.id }).length, 2)

  // Cascade delete
  repo.deleteTask(project.id)
  assert.equal(repo.getTask(m1.id), null)

  // ---------- active / completed views ----------
  const v2 = repo.createTask({ title: 'V2' })
  const p2 = repo.createTask({ parentId: v2.id, title: 'P2' })
  const msA = repo.createTask({ parentId: p2.id, title: 'MsA' })
  const doneTask = repo.createTask({ parentId: msA.id, title: 'Done task' })
  const openTask = repo.createTask({ parentId: msA.id, title: 'Open task' })
  repo.completeTask(doneTask.id)
  const titles = (nodes: TaskNode[]): string[] =>
    nodes.flatMap((n) => [`${n.title}${n.isContext ? '*' : ''}`, ...titles(n.children)])
  assert.deepEqual(titles(repo.getTree({ rootId: v2.id, view: 'active' })), ['V2', 'P2', 'MsA', 'Open task'])
  assert.deepEqual(titles(repo.getTree({ rootId: v2.id, view: 'completed' })), ['V2*', 'P2*', 'MsA*', 'Done task'])
  assert.equal(repo.getTree({ rootId: v2.id, view: 'active' })[0].progress, 0.5) // progress uses the full tree

  // Done parent with an open child: parent stays in the active tree as context
  repo.completeTask(msA.id)
  assert.deepEqual(titles(repo.getTree({ rootId: v2.id, view: 'active' })), ['V2', 'P2', 'MsA*', 'Open task'])
  assert.deepEqual(titles(repo.getTree({ rootId: v2.id, view: 'completed' })), ['V2*', 'P2*', 'MsA', 'Done task'])

  // Reopening a child also reopens its done ancestors
  repo.reopenTask(doneTask.id)
  assert.equal(repo.getTask(msA.id)!.status, 'todo')
  assert.equal(repo.getTask(doneTask.id)!.completedAt, null)
  assert.deepEqual(titles(repo.getTree({ rootId: v2.id, view: 'completed' })), [])

  // ---------- recurrence ----------
  assert.equal(nextOccurrence('weekdays', '2026-11-20', '2026-11-19'), '2026-11-23') // Fri -> Mon
  assert.equal(nextOccurrence('weekly', '2026-11-20', '2026-11-19'), '2026-11-27')
  assert.equal(nextOccurrence('daily', '2026-11-10', '2026-11-19'), '2026-11-20') // missed days skip ahead
  assert.equal(nextOccurrence('weekly', '2026-11-02', '2026-11-19'), '2026-11-23') // keeps weekday (Mon)
  assert.equal(firstOccurrence('weekdays', '2026-11-21'), '2026-11-23') // Sat -> Mon

  assert.throws(() => repo.updateTask(msA.id, { recurrence: 'daily' }), /Only tasks and micro-tasks/)
  assert.throws(() => repo.updateTask(openTask.id, { recurrence: 'hourly' as never }), /Invalid recurrence/)

  const daily = repo.createTask({ parentId: msA.id, title: 'Standup', recurrence: 'daily' })
  assert.equal(daily.deadline, today) // no deadline given -> first occurrence today
  const step1 = repo.createTask({ parentId: daily.id, title: 'Check board' })
  repo.completeTask(step1.id)

  const afterDaily = repo.completeTask(daily.id)
  assert.equal(afterDaily.status, 'todo')
  assert.equal(afterDaily.deadline, addDays(today, 1))
  assert.equal(repo.getTask(step1.id)!.status, 'todo') // checklist resets with it
  let log = repo.listCompletions(daily.id)
  assert.equal(log.length, 1)
  assert.equal(log[0].occurrenceDate, today)

  // status=done through updateTask also logs an occurrence
  repo.updateTask(daily.id, { status: 'done' })
  assert.equal(repo.getTask(daily.id)!.deadline, addDays(today, 2))
  log = repo.listCompletions(daily.id)
  assert.equal(log.length, 2)

  // Completed view: recurring task as context, carrying its log
  const done = repo.getTree({ rootId: v2.id, view: 'completed' })
  const standup = done[0].children[0].children[0].children.find((n) => n.title === 'Standup')!
  assert.equal(standup.isContext, true)
  assert.equal(standup.completions!.length, 2)
  // Still in the active tree and on Today when due
  assert.ok(titles(repo.getTree({ rootId: v2.id, view: 'active' })).includes('Standup'))

  const weekly = repo.createTask({ parentId: msA.id, title: 'Review', recurrence: 'weekly', deadline: addDays(today, -3) })
  assert.deepEqual(repo.getToday(today).overdue.map((t) => t.title), ['Review'])
  assert.equal(repo.completeTask(weekly.id).deadline, addDays(today, 4))

  // Turning recurrence off makes it a normal task again
  repo.updateTask(weekly.id, { recurrence: null })
  assert.equal(repo.completeTask(weekly.id).status, 'done')

  // ---------- assignee, review status, notes ----------
  const forClaude = repo.createTask({ parentId: msA.id, title: 'Build feature X', assignee: 'claude-code', priority: 'high' })
  assert.equal(forClaude.assignee, 'claude-code')
  assert.equal(repo.createTask({ parentId: msA.id, title: 'Mine' }).assignee, 'me') // default
  assert.throws(() => repo.updateTask(forClaude.id, { assignee: 'bob' as never }), /Invalid assignee/)
  assert.deepEqual(repo.listTasks({ assignee: 'claude-code' }).map((t) => t.title), ['Build feature X'])
  // Assignee filter keeps ancestors as context
  assert.deepEqual(titles(repo.getTree({ view: 'active', assignee: 'claude-code' })), [
    'V2*',
    'P2*',
    'MsA*',
    'Build feature X'
  ])

  // review = finished but awaiting check: still open (active tree, not counted as done)
  const reviewed = repo.updateTask(forClaude.id, { status: 'review' })
  assert.equal(reviewed.status, 'review')
  assert.equal(reviewed.completedAt, null)
  assert.ok(titles(repo.getTree({ rootId: v2.id, view: 'active' })).includes('Build feature X'))

  // Notes: append-only log
  const n1 = repo.addNote(forClaude.id, 'Spec: add a button', 'me')
  const n2 = repo.addNote(forClaude.id, 'Built it on branch claude/x', 'claude-code')
  assert.equal(repo.addNote(forClaude.id, 'default author').author, 'me')
  assert.deepEqual(repo.listNotes(forClaude.id).map((n) => n.id), [n1.id, n2.id, n2.id + 1])
  assert.throws(() => repo.addNote(forClaude.id, '   '), /Note text is required/)
  assert.throws(() => repo.addNote(forClaude.id, 'x', 'bob' as never), /Invalid assignee/)
  assert.throws(() => db.exec(`UPDATE task_notes SET text = 'edited' WHERE id = ${n1.id}`), /append-only/)
  assert.throws(() => db.exec(`DELETE FROM task_notes WHERE id = ${n1.id}`), /append-only/)
  assert.equal(repo.getTaskDetail(forClaude.id).notes.length, 3)
  // ...but deleting the item removes its notes with it
  repo.deleteTask(forClaude.id)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_notes').get()!.n, 0)

  // ---------- repo_path (project level) ----------
  assert.equal(normalizeRepoPath('E:\\Coding\\Forge_Desk\\'), 'e:/coding/forge_desk')
  assert.equal(normalizeRepoPath('/e/Coding/Forge_Desk'), 'e:/coding/forge_desk') // Git Bash style
  assert.equal(normalizeRepoPath('E:/Coding/Forge_Desk'), 'e:/coding/forge_desk') // git rev-parse style
  assert.equal(normalizeRepoPath('E:\\'), 'e:/')
  assert.equal(repo.createTask({ title: 'No repo' }).repoPath, null)
  const withRepo = repo.updateTask(p2.id, { repoPath: '  E:\\Coding\\Some_Repo  ' })
  assert.equal(withRepo.repoPath, 'E:\\Coding\\Some_Repo') // stored as typed (trimmed)
  assert.deepEqual(repo.listTasks({ repoPath: 'E:/coding/some_repo/' }).map((t) => t.id), [p2.id])
  assert.deepEqual(repo.listTasks({ repoPath: 'E:/Coding/Other' }), [])
  assert.throws(() => repo.updateTask(msA.id, { repoPath: 'E:\\x' }), /Only projects have a repo path/)
  assert.throws(
    () => repo.createTask({ parentId: v2.id, title: 'Dup', repoPath: '/e/coding/some_repo' }),
    /already used by project/
  )
  const p3 = repo.createTask({ parentId: v2.id, title: 'P3', repoPath: 'E:\\Coding\\Third' })
  assert.equal(p3.repoPath, 'E:\\Coding\\Third')
  assert.equal(repo.updateTask(p2.id, { repoPath: 'E:\\Coding\\Some_Repo' }).repoPath, 'E:\\Coding\\Some_Repo') // re-saving own path is fine
  assert.equal(repo.updateTask(p3.id, { repoPath: '' }).repoPath, null) // '' clears
  // underId: descendants at any depth (used to scope /next-task to one project)
  const deep = repo.createTask({ parentId: openTask.id, title: 'Deep micro', assignee: 'claude-code' })
  assert.deepEqual(
    repo.listTasks({ underId: p2.id, assignee: 'claude-code' }).map((t) => t.id),
    [deep.id]
  )
  assert.deepEqual(repo.listTasks({ underId: p3.id }), [])

  // ---------- daily-minimum goals ("Today's N") ----------
  {
    const gv = repo.createTask({ title: 'Goal vision' })
    const gp = repo.createTask({ parentId: gv.id, title: 'Goal project' })
    const goal = repo.createTask({ parentId: gp.id, title: 'Visions, line by line' })
    const gt1 = repo.createTask({ parentId: goal.id, title: 'Line 1' })
    const a = repo.createTask({ parentId: gt1.id, title: 'a' })
    const b = repo.createTask({ parentId: gt1.id, title: 'b' })
    const gt2 = repo.createTask({ parentId: goal.id, title: 'Line 2' })
    const c = repo.createTask({ parentId: gt2.id, title: 'c' })
    const l3 = repo.createTask({ parentId: goal.id, title: 'Line 3' })
    const l4 = repo.createTask({ parentId: goal.id, title: 'Line 4', deadline: today })
    const rec = repo.createTask({ parentId: goal.id, title: 'Weekly sync', recurrence: 'weekly' })
    repo.createTask({ parentId: goal.id, title: 'Line 6' })
    repo.createTask({ parentId: goal.id, title: 'Line 7' })
    const goalOf = (day: string) => {
      const g = repo.getToday(day).goals.find((x) => x.goal.id === goal.id)
      assert.ok(g, 'goal listed')
      return g
    }

    // Validation: milestones and tasks only, whole number >= 1, real date
    assert.throws(() => repo.updateTask(gp.id, { dailyMinimum: 5 }), /Only milestones and tasks/)
    assert.throws(() => repo.updateTask(a.id, { dailyMinimum: 5 }), /Only milestones and tasks/)
    assert.throws(() => repo.updateTask(goal.id, { dailyMinimum: 0 }), /whole number/)
    assert.throws(() => repo.updateTask(goal.id, { dailyMinimum: 2.5 }), /whole number/)
    assert.throws(() => repo.updateTask(goal.id, { dailyMinimum: 3, finishBy: '2026-02-30' }), /finish-by/)
    assert.equal(repo.getTask(goal.id)!.dailyMinimum, null)
    assert.equal(repo.getToday(today).goals.some((g) => g.goal.id === goal.id), false)
    assert.ok(repo.getToday(today).dueToday.some((t) => t.id === l4.id)) // no goal yet: on Today as usual

    const set = repo.updateTask(goal.id, { dailyMinimum: 3 })
    assert.equal(set.dailyMinimum, 3)
    assert.equal(set.finishBy, null)
    const created = repo.createTask({ parentId: gp.id, title: 'Created with goal', dailyMinimum: 2, finishBy: today })
    assert.equal(created.dailyMinimum, 2)
    assert.equal(created.finishBy, today)
    repo.deleteTask(created.id)

    // Fresh goal: next 3 open leaves in tree order; the recurring task is skipped
    let g = goalOf(today)
    assert.deepEqual(g.todayItems.map((t) => t.title), ['a', 'b', 'c'])
    assert.deepEqual(g.todayItems[0].path, ['Line 1'])
    assert.equal(g.goal.path.join(' > '), 'Goal vision > Goal project')
    assert.equal(g.total, 7)
    assert.equal(g.remaining, 7)
    assert.equal(g.doneToday, 0)
    assert.equal(g.metToday, false)
    assert.equal(g.streak, 0)
    assert.equal(g.projectedFinish, addDays(today, 2)) // 3 today, 3 tomorrow, 1 the day after
    assert.equal(g.behind, false)
    // Items under a goal show only in the goal section, never twice; recurring ones stay
    const tv = repo.getToday(today)
    assert.equal([...tv.overdue, ...tv.dueToday, ...tv.upcoming].some((t) => t.id === l4.id), false)
    assert.ok(tv.dueToday.some((t) => t.id === rec.id))

    // Do more than N today: all done items stay listed, nothing open is added
    for (const t of [a, b, c, l3]) repo.completeTask(t.id)
    g = goalOf(today)
    assert.deepEqual(g.todayItems.map((t) => [t.title, t.status]), [
      ['a', 'done'], ['b', 'done'], ['c', 'done'], ['Line 3', 'done']
    ])
    assert.equal(g.doneToday, 4)
    assert.equal(g.metToday, true)
    assert.equal(g.streak, 1)
    assert.equal(g.remaining, 3)
    assert.equal(g.projectedFinish, addDays(today, 1))

    // Tomorrow still asks for the next N (no credit carried forward); streak survives until the day ends
    g = goalOf(addDays(today, 1))
    assert.deepEqual(g.todayItems.map((t) => t.title), ['Line 4', 'Line 6', 'Line 7'])
    assert.equal(g.doneToday, 0)
    assert.equal(g.streak, 1)
    // Missing days never pile up: still N, streak resets quietly
    g = goalOf(addDays(today, 4))
    assert.equal(g.todayItems.length, 3)
    assert.equal(g.streak, 0)

    // Streak across days (local dates): a, b, c done yesterday, Line 3 today
    const yesterdayNoon = parseLocalDate(addDays(today, -1))
    yesterdayNoon.setHours(12)
    const setDone = db.prepare('UPDATE tasks SET completed_at = ? WHERE id = ?')
    for (const t of [a, b, c]) setDone.run(yesterdayNoon.toISOString(), t.id)
    g = goalOf(today)
    assert.deepEqual(g.todayItems.map((t) => t.title), ['Line 3', 'Line 4', 'Line 6'])
    assert.equal(g.doneToday, 1)
    assert.equal(g.metToday, false)
    assert.equal(g.streak, 1) // yesterday met, today not over yet
    // 3 remaining, 2 slots today => 1 left for tomorrow
    assert.equal(g.projectedFinish, addDays(today, 1))

    // finish_by: projection passes it -> behind, with the pace needed (today counts what's done)
    g = (repo.updateTask(goal.id, { finishBy: today }), goalOf(today))
    assert.equal(g.finishBy, today)
    assert.equal(g.behind, true)
    assert.equal(g.requiredPace, 4) // 1 done + 3 remaining, all today
    repo.updateTask(goal.id, { finishBy: addDays(today, 5) })
    g = goalOf(today)
    assert.equal(g.behind, false)
    assert.equal(g.requiredPace, null)
    repo.updateTask(goal.id, { finishBy: addDays(today, -1) })
    g = goalOf(today)
    assert.equal(g.behind, true)
    assert.equal(g.requiredPace, null) // the date has passed

    // Clearing the goal puts dated items back on the regular lists
    repo.updateTask(goal.id, { dailyMinimum: null, finishBy: null })
    assert.equal(repo.getToday(today).goals.some((x) => x.goal.id === goal.id), false)
    assert.ok(repo.getToday(today).dueToday.some((t) => t.id === l4.id))
    assert.equal(repo.getTask(goal.id)!.finishBy, null)
    repo.deleteTask(gv.id)
  }

  // ---------- /work-queue ----------
  {
    const qv = repo.createTask({ title: 'Queue vision' })
    const linked1 = repo.createTask({ parentId: qv.id, title: 'Linked 1', repoPath: 'E:\\q\\one' })
    const linked2 = repo.createTask({ parentId: qv.id, title: 'Linked 2', repoPath: 'E:\\q\\two' })
    const unlinked = repo.createTask({ parentId: qv.id, title: 'Unlinked' })
    const m1 = repo.createTask({ parentId: linked1.id, title: 'm1' })
    const m2 = repo.createTask({ parentId: linked2.id, title: 'm2' })
    const mu = repo.createTask({ parentId: unlinked.id, title: 'mu' })
    // Clear claude-code todos left by earlier sections so the pick is deterministic
    for (const t of repo.listTasks({ assignee: 'claude-code', status: 'todo' })) repo.updateTask(t.id, { assignee: 'me' })

    assert.equal(repo.nextQueueTask(), null)
    repo.createTask({ parentId: mu.id, title: 'Urgent but unlinked', assignee: 'claude-code', priority: 'urgent' })
    assert.equal(repo.nextQueueTask(), null) // projects without a repo_path never count
    const medLate = repo.createTask({ parentId: m1.id, title: 'med late', assignee: 'claude-code', priority: 'medium', deadline: '2026-12-31' })
    const medNone = repo.createTask({ parentId: m2.id, title: 'med none', assignee: 'claude-code', priority: 'medium' })
    const medEarly = repo.createTask({ parentId: m2.id, title: 'med early', assignee: 'claude-code', priority: 'medium', deadline: '2026-12-01' })
    let pick = repo.nextQueueTask()!
    assert.equal(pick.task.id, medEarly.id) // same priority: earliest deadline wins, across projects
    assert.equal(pick.project.id, linked2.id)
    assert.equal(pick.repoPath, 'E:\\q\\two')
    const high = repo.createTask({ parentId: m1.id, title: 'high', assignee: 'claude-code', priority: 'high' })
    assert.equal(repo.nextQueueTask()!.task.id, high.id) // priority beats deadline
    repo.updateTask(high.id, { status: 'review' })
    repo.updateTask(medEarly.id, { status: 'blocked' })
    assert.equal(repo.nextQueueTask()!.task.id, medLate.id) // only todo; dated before undated
    repo.updateTask(medLate.id, { status: 'review' })
    assert.equal(repo.nextQueueTask()!.task.id, medNone.id)

    // State machine + liveness
    const t0 = new Date('2026-11-19T10:00:00Z')
    const at = (s: number): Date => new Date(t0.getTime() + s * 1000)
    assert.equal(repo.getQueueStatus(t0).status, 'stopped')
    assert.equal(repo.getQueueStatus(t0).alive, false)
    assert.throws(() => repo.queueStart(17, { now: t0 }), /at most 16/)
    assert.throws(() => repo.queueStart(0, { now: t0 }), /more than 0/)
    let q = repo.queueStart(4, { now: t0 })
    assert.equal(q.status, 'idle')
    assert.equal(q.endsAt, '2026-11-19T14:00:00.000Z')
    assert.equal(q.alive, true)
    assert.throws(() => repo.queueStart(1, { now: at(10) }), /already idle/) // one runner at a time
    assert.equal(repo.getQueueStatus(at(QUEUE_STALE_SECONDS + 1)).alive, false) // went quiet
    assert.equal(repo.queueHeartbeat(at(200)).alive, true)

    q = repo.setQueuePaused(true, at(210))
    assert.equal(q.status, 'paused')
    assert.equal(q.paused, true)
    assert.equal(repo.queueHeartbeat(at(220)).status, 'paused')
    q = repo.setQueuePaused(false, at(230))
    assert.equal(q.status, 'idle')

    q = repo.queueBegin(medNone.id, at(240))
    assert.equal(q.status, 'running')
    assert.equal(q.currentTaskTitle, 'med none')
    assert.equal(repo.getQueueStatus(at(240 + 3600)).alive, true) // long task: still alive
    // Pause while running: the task keeps running; queueEnd then lands in 'paused'
    assert.equal(repo.setQueuePaused(true, at(300)).status, 'running')
    repo.updateTask(medNone.id, { status: 'review' })
    let end = repo.queueEnd(medNone.id, at(400))
    assert.equal(end.taskStatus, 'review')
    assert.equal(end.queue.status, 'paused')
    assert.equal(end.queue.currentTaskId, null)
    assert.equal(end.queue.blockedStreak, 0)
    repo.setQueuePaused(false, at(410))

    // Blocked streak counts consecutive blocked outcomes and resets on success
    const b = [1, 2, 3].map((i) => repo.createTask({ parentId: m1.id, title: `b${i}`, assignee: 'claude-code' }))
    for (const [i, t] of b.entries()) {
      repo.queueBegin(t.id, at(500 + i))
      repo.updateTask(t.id, { status: i === 1 ? 'review' : 'blocked' })
      end = repo.queueEnd(t.id, at(510 + i))
    }
    assert.equal(end.queue.blockedStreak, 1) // blocked, review (reset), blocked
    const b4 = repo.createTask({ parentId: m1.id, title: 'b4', assignee: 'claude-code' })
    repo.queueBegin(b4.id, at(600))
    repo.updateTask(b4.id, { status: 'blocked' })
    assert.equal(repo.queueEnd(b4.id, at(610)).queue.blockedStreak, 2)

    q = repo.queueStop('time limit reached', at(700))
    assert.equal(q.status, 'stopped')
    assert.equal(q.stoppedReason, 'time limit reached')
    assert.equal(q.alive, false)
    assert.equal(repo.queueHeartbeat(at(710)).status, 'stopped') // heartbeats don't revive it
    assert.equal(repo.queueStart(0.5, { now: at(720) }).blockedStreak, 0) // fresh start resets
    repo.queueStop('test done', at(730))
    // A full 16-hour workday session is allowed (QUEUE_MAX_HOURS)
    assert.equal(repo.queueStart(16, { now: at(731) }).endsAt, new Date(at(731).getTime() + 16 * 3600_000).toISOString())
    repo.queueStop('test done', at(732))
    // Deleting the current task doesn't break the status
    repo.queueBegin(b4.id, at(740))
    repo.deleteTask(b4.id)
    assert.equal(repo.getQueueStatus(at(750)).currentTaskId, null)
    repo.queueStop('test done', at(760))
  }

  otherDb.close()
  db.close()

  // ---------- migration from a v2 database (pre-assignee) keeps data and links ----------
  const legacyPath = join(dir, 'legacy.db')
  const legacy = new DatabaseSync(legacyPath)
  legacy.exec(`
    CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
      level TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','blocked','done')),
      deadline TEXT, priority TEXT NOT NULL DEFAULT 'medium', sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT, recurrence TEXT);
    CREATE TABLE task_completions (id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, occurrence_date TEXT, completed_at TEXT NOT NULL);
    INSERT INTO tasks VALUES (1, NULL, 'vision', 'Old vision', '', 'todo', NULL, 'high', 0, 'x', 'x', NULL, NULL);
    INSERT INTO tasks VALUES (5, 1, 'project', 'Old project', '', 'done', NULL, 'low', 0, 'x', 'x', 'y', NULL);
    INSERT INTO task_completions VALUES (1, 5, '2026-01-01', 'z');
    PRAGMA user_version = 2;`)
  legacy.close()
  const migrated = openDatabase(legacyPath)
  const mrepo = new TaskRepository(migrated)
  assert.deepEqual(
    mrepo.listTasks().map((t) => [t.id, t.parentId, t.title, t.status, t.assignee]),
    [
      [1, null, 'Old vision', 'todo', 'me'],
      [5, 1, 'Old project', 'done', 'me']
    ]
  )
  assert.equal(mrepo.listCompletions(5).length, 1) // not cascaded away by the table rebuild
  assert.equal(migrated.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1) // switched back on
  assert.equal(mrepo.createTask({ title: 'New' }).id, 6) // ids continue after the old max
  mrepo.deleteTask(1) // cascades still work after the rebuild
  assert.equal(mrepo.listCompletions().length, 0)
  migrated.close()

  // ---------- DB shapes left behind by parallel review branches ----------
  // Migrations 6-14 were each written on a separate review branch, where most of them were numbered
  // 6 (#142 daily minimums, #63 assets, #144 Watch List) or 9 (#147 email, #151 Patreon, #163
  // countdowns, #164 Idea Vault, #165 time tracking; #166 = Patreon 9 + summaries 10), and renumbered
  // 6-14 by the integration branches (Forge #148, #170). A real DB may have been opened with any one of
  // those branches (its user_version, only that branch's schema); every shape must upgrade to the full
  // schema, keep its data, and run each seed at most once.
  // Migrations 15-19 again came from parallel branches (Forge #188): #178 work types "15", #182 time
  // categories "16" and #180 Video Stats "17" (a chain), #176 Up Next "15" (also in #177 and #181) and
  // #183 queue shutdown "15". Renumbered 15 work types, 16 time categories, 17 Video Stats, 18 Up Next,
  // 19 queue shutdown. 20 (Forge #199) = watch_channels.removed_at (soft remove keeps watched history).
  // 21 (Forge #200) = Watch List hot topics (watch_topics, watch_topic_videos, watch_api_usage.purpose).
  // 22 (Forge #202, its branch's "20") = Health autopilot (integration branch Forge #206).
  // 23 (Forge #209) = Video Stats followed channels (video_channels, video_stats.is_short / source).
  // 24 (Forge #299) = sync groundwork (uid on synced tables, sync_outbox / sync_state / sync_conflicts).
  // 25 (Forge #301) = notes may move with their item while the sync engine applies pulled changes.
  // 26 (Forge #301) = sync_conflicts.resolved_at (failed rows are retried).
  // 27 (Forge #310) = work-queue lanes (queue_lanes, queue_state.runner_id).
  // 28 (Forge #326) = AI News (ai_news_feeds, ai_news_items, ai_news_topics).
  {
    assert.equal(SCHEMA_VERSION, 28)
    const tableExists = (d: DatabaseSync, name: string): boolean =>
      d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
    const columnExists = (d: DatabaseSync, table: string, col: string): boolean =>
      d.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, col) !== undefined
    const base = [6, 7, 8] // claude/integration-2026-11-19 (#148), where every "migration 9" branch started
    const variants: { name: string; version: number; apply: number[]; clockify?: boolean }[] = [
      { name: 'v5 (main before the merges; the real DB)', version: 5, apply: [] },
      { name: 'v6 daily minimums (#142)', version: 6, apply: [6] },
      { name: 'v6 AI asset library (#63)', version: 6, apply: [7] },
      { name: 'v6 Watch List (#144)', version: 6, apply: [8] },
      { name: 'v7 daily minimums + assets', version: 7, apply: [6, 7] },
      { name: 'v8 first integration branch (#148)', version: 8, apply: base },
      { name: 'v9 Email (#147)', version: 9, apply: [...base, 9] },
      { name: 'v9 Watch List Patreon (#151)', version: 9, apply: [...base, 10] },
      { name: 'v9 Go Public countdown (#163)', version: 9, apply: [...base, 11] },
      { name: 'v9 Idea Vault (#164)', version: 9, apply: [...base, 12] },
      { name: 'v9 time tracking (#165)', version: 9, apply: [...base, 13] },
      { name: 'v10 Watch List summaries (#166, on top of Patreon)', version: 10, apply: [...base, 10, 14] },
      { name: 'v14 main before work types (#178)', version: 14, apply: [...base, 9, 10, 11, 12, 13, 14] },
      { name: 'v15 work types (#178), with Clockify imports', version: 15, apply: [...base, 9, 10, 11, 12, 13, 14, 15], clockify: true },
      { name: 'v16 time categories (#182)', version: 16, apply: [...base, 9, 10, 11, 12, 13, 14, 15, 16] },
      { name: 'v17 Video Stats (#180)', version: 17, apply: [...base, 9, 10, 11, 12, 13, 14, 15, 16, 17] },
      { name: 'v15 Up Next (#176, #177 Map, #181 Now)', version: 15, apply: [...base, 9, 10, 11, 12, 13, 14, 18] },
      { name: 'v15 queue shutdown (#183)', version: 15, apply: [...base, 9, 10, 11, 12, 13, 14, 19] },
      // Matt's real DB on Nov 20: opened by both the #176 and the #183 branch (both "migration 15")
      { name: 'v15 Up Next + queue shutdown (the real DB)', version: 15, apply: [...base, 9, 10, 11, 12, 13, 14, 18, 19] },
      // Forge #206: main after #188 (v19; also #198 day job, which has no migration), #199 (v20),
      // #200 Hot topics (v21) and #202 Health, whose branch numbered its migration "20" (now 22).
      { name: 'v19 main after #188 / #198 day job', version: 19, apply: [...base, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19] },
      { name: 'v20 main after #199', version: 20, apply: [...base, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20] },
      { name: 'v21 Hot topics (#200)', version: 21, apply: [...base, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21] },
      { name: 'v20 Health autopilot (#202)', version: 20, apply: [...base, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 22] },
      { name: 'v22 main after #206 (videos kept)', version: 22, apply: [...base, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22] }
    ]
    const tables = [
      'app_settings', 'asset_roots', 'assets', 'asset_tags', 'watch_channels', 'watch_videos',
      'email_messages', 'email_category_messages', 'email_categories', 'email_sync', 'countdowns',
      'ideas', 'idea_tags', 'idea_images', 'time_entries', 'watch_summaries', 'watch_api_usage', 'work_types',
      'time_categories', 'video_stats', 'video_stats_history', 'up_next', 'video_channels',
      'health_exercises', 'health_routines', 'health_workouts', 'health_foods', 'health_recipes', 'health_menus',
      'health_meal_log', 'health_weighins', 'health_measurements', 'health_usda_cache', 'queue_lanes', 'ai_news_feeds', 'ai_news_items', 'ai_news_topics'
    ]
    for (const v of variants) {
      const p = join(dir, `variant-${v.version}-${v.apply.join('-')}.db`)
      const raw = new DatabaseSync(p)
      for (let n = 1; n <= 5; n++) raw.exec(migrationSql(n))
      for (const n of v.apply) raw.exec(migrationSql(n))
      raw.exec(`PRAGMA user_version = ${v.version}`)
      raw.exec(`INSERT INTO tasks (id, level, title, created_at, updated_at) VALUES (1, 'vision', 'Kept', 'x', 'x')`)
      raw.exec(`INSERT INTO tasks (id, parent_id, level, title, created_at, updated_at) VALUES (2, 1, 'project', 'Go Public', 'x', 'x')`)
      if (v.apply.includes(6)) raw.exec('UPDATE tasks SET daily_minimum = 3 WHERE id = 1')
      if (v.apply.includes(8)) raw.exec("UPDATE watch_channels SET title = 'Renamed by user'")
      if (v.apply.includes(12)) raw.exec("INSERT INTO ideas (title, created_at, updated_at) VALUES ('Kept idea', 'x', 'x')")
      if (v.apply.includes(13)) {
        raw.exec("INSERT INTO time_entries (task_id, started_at, ended_at, created_at, updated_at) VALUES (2, '2026-11-19T10:00:00.000Z', '2026-11-19T11:00:00.000Z', 'x', 'x')")
      }
      if (v.apply.includes(14)) raw.exec("UPDATE watch_channels SET mode = 'summarize'")
      if (v.apply.includes(18)) raw.exec("INSERT INTO up_next (task_id, position, added_at) VALUES (2, 0, 'x')")
      if (v.apply.includes(19)) raw.exec('UPDATE queue_state SET last_task_id = 2')
      if (v.apply.includes(22)) raw.exec("INSERT INTO health_weighins (day, lb, created_at) VALUES ('2026-11-20', 135, 'x')")
      if (v.apply.includes(17)) raw.exec("INSERT INTO video_stats (video_id, notes, created_at, updated_at) VALUES ('aaaaaaaaaa1', 'Kept note', 'x', 'x')")
      if (v.clockify) {
        // Two Clockify entries of one client › project: migration 16 gives them one category.
        for (const h of ['12', '13']) {
          raw.exec(
            `INSERT INTO time_entries (task_id, started_at, ended_at, source, import_project, import_client, import_key, created_at, updated_at)
             VALUES (NULL, '2026-11-18T${h}:00:00.000Z', '2026-11-18T${h}:30:00.000Z', 'clockify', 'Arc Raiders: DPS Guide', 'MatchewXD Game Guides', 'k${h}', 'x', 'x')`
          )
        }
      }
      raw.close()

      for (let open = 0; open < 2; open++) {
        // second open: nothing left to do, nothing re-run
        const d = openDatabase(p)
        try {
          const ver = (d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
          assert.equal(ver, SCHEMA_VERSION, v.name)
          assert.ok(columnExists(d, 'tasks', 'daily_minimum') && columnExists(d, 'tasks', 'finish_by'), v.name)
          assert.ok(columnExists(d, 'watch_channels', 'patreon_added_at') && columnExists(d, 'watch_videos', 'source'), v.name)
          assert.ok(columnExists(d, 'watch_channels', 'mode'), v.name)
          assert.ok(columnExists(d, 'tasks', 'work_type_id') && columnExists(d, 'time_entries', 'work_type_id'), v.name)
          assert.equal((d.prepare('SELECT count(*) AS n FROM work_types').get() as { n: number }).n, 7, `${v.name}: work types seeded once`)
          assert.ok(columnExists(d, 'queue_state', 'shutdown_when_done') && columnExists(d, 'queue_state', 'last_task_id'), v.name)
          assert.ok(columnExists(d, 'queue_state', 'runner_id'), v.name)
          for (const t of tables) assert.ok(tableExists(d, t), `${v.name}: ${t}`)
          const task = d.prepare('SELECT title, daily_minimum FROM tasks WHERE id = 1').get() as {
            title: string
            daily_minimum: number | null
          }
          assert.deepEqual([task.title, task.daily_minimum], [open === 0 ? 'Kept' : 'Still kept', v.apply.includes(6) ? 3 : null], v.name)
          const channels = d.prepare('SELECT title, mode FROM watch_channels').all() as { title: string; mode: string }[]
          assert.deepEqual(
            channels.map((c) => [c.title, c.mode]),
            [[v.apply.includes(8) ? 'Renamed by user' : 'Based Camp with Simone & Malcolm Collins', v.apply.includes(14) ? 'summarize' : 'watch']],
            `${v.name}: seeded exactly once, existing row untouched`
          )
          // The countdown seed runs only when migration 11 runs (here: after "Go Public" exists).
          const cds = d.prepare('SELECT title, root_id FROM countdowns').all() as { title: string; root_id: number }[]
          assert.deepEqual(cds.map((c) => [c.title, c.root_id]), v.apply.includes(11) ? [] : [['Go Public', 2]], `${v.name}: countdown seed`)
          assert.equal((d.prepare('SELECT count(*) AS n FROM email_sync').get() as { n: number }).n, 1, `${v.name}: email_sync row`)
          assert.equal((d.prepare('SELECT count(*) AS n FROM ideas').get() as { n: number }).n, v.apply.includes(12) ? 1 : 0, v.name)
          assert.equal(
            (d.prepare('SELECT count(*) AS n FROM time_entries').get() as { n: number }).n,
            (v.apply.includes(13) ? 1 : 0) + (v.clockify ? 2 : 0),
            v.name
          )
          assert.ok(columnExists(d, 'time_entries', 'category_id') && columnExists(d, 'time_entries', 'billable'), v.name)
          assert.ok(columnExists(d, 'watch_channels', 'removed_at'), `${v.name}: migration 20`)
          assert.ok(tableExists(d, 'health_exercises') && tableExists(d, 'health_measurements'), `${v.name}: migration 22`)
          assert.ok(columnExists(d, 'video_stats', 'is_short') && columnExists(d, 'video_stats', 'source'), `${v.name}: migration 23`)
          assert.ok(tableExists(d, 'sync_outbox') && columnExists(d, 'tasks', 'uid'), `${v.name}: migration 24`)
          assert.equal(
            (d.prepare('SELECT count(*) AS n FROM tasks WHERE uid IS NULL').get() as { n: number }).n +
              (d.prepare('SELECT count(*) AS n FROM task_notes WHERE uid IS NULL').get() as { n: number }).n,
            0,
            `${v.name}: every task and note has a uid`
          )
          assert.deepEqual(
            (d.prepare('SELECT notes, source, is_short FROM video_stats').all() as { notes: string; source: string; is_short: number | null }[]).map(
              (x) => [x.notes, x.source, x.is_short]
            ),
            v.apply.includes(17) ? [['Kept note', 'manual', null]] : [],
            `${v.name}: videos kept, added by hand`
          )
          assert.deepEqual(
            (d.prepare('SELECT lb FROM health_weighins').all() as { lb: number }[]).map((x) => x.lb),
            v.apply.includes(22) ? [135] : [],
            `${v.name}: weigh-ins kept`
          )
          assert.ok(
            tableExists(d, 'watch_topics') && tableExists(d, 'watch_topic_videos') && columnExists(d, 'watch_api_usage', 'purpose'),
            `${v.name}: migration 21`
          )
          assert.deepEqual(
            (d.prepare('SELECT task_id FROM up_next').all() as { task_id: number }[]).map((x) => x.task_id),
            v.apply.includes(18) ? [2] : [],
            `${v.name}: Up Next kept`
          )
          const q = d.prepare('SELECT shutdown_when_done, last_task_id FROM queue_state').get() as { shutdown_when_done: number; last_task_id: number | null }
          assert.deepEqual([q.shutdown_when_done, q.last_task_id], [0, v.apply.includes(19) ? 2 : null], `${v.name}: shutdown off after upgrade`)
          if (v.clockify) {
            const cats = d.prepare('SELECT id, client, name, source FROM time_categories').all() as { id: number; client: string; name: string; source: string }[]
            assert.deepEqual(cats.map((c) => [c.client, c.name, c.source]), [['MatchewXD Game Guides', 'Arc Raiders: DPS Guide', 'clockify']], v.name)
            const linked = d.prepare('SELECT count(*) AS n FROM time_entries WHERE category_id = ?').get(cats[0].id) as { n: number }
            assert.equal(linked.n, 2, `${v.name}: Clockify entries get their category`)
          }
          assert.equal(d.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1)
          assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(), [], v.name)
          // every feature's repository works on the upgraded DB
          const r = new TaskRepository(d)
          assert.equal(r.updateTask(1, { title: 'Still kept' }).title, 'Still kept')
          assert.equal(new WatchRepository(d).getWatchList().channels.length, 1)
          assert.equal(new HealthRepository(d).listRoutines().filter((x) => x.rotationOrder != null).length, 3, `${v.name}: health seeded`)
        } finally {
          d.close()
        }
      }
    }

    // A DB that never got a branch's migration but is already past it (e.g. user_version 14 from this
    // branch with a table dropped by hand) still gets the missing schema back.
    const p = join(dir, 'variant-missing.db')
    const d0 = openDatabase(p)
    d0.exec('DROP TABLE idea_images; DROP TABLE idea_tags; DROP TABLE ideas')
    d0.close()
    const d1 = openDatabase(p)
    assert.ok(tableExists(d1, 'ideas') && tableExists(d1, 'idea_images'))
    assert.equal((d1.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION)
    d1.close()

    // 19 (Forge #183, its branch's 15): a DB at user_version 15 from another branch's migration 15 (no shutdown
    // columns) still gets them; queue status reads them (off by default).
    const p15 = join(dir, 'variant-15-other.db')
    const d2 = openDatabase(p15)
    d2.exec('ALTER TABLE queue_state DROP COLUMN last_task_id; ALTER TABLE queue_state DROP COLUMN shutdown_at; ALTER TABLE queue_state DROP COLUMN shutdown_when_done')
    d2.close()
    const d3 = openDatabase(p15)
    assert.ok(columnExists(d3, 'queue_state', 'shutdown_when_done') && columnExists(d3, 'queue_state', 'shutdown_at'))
    const qs15 = new TaskRepository(d3).getQueueStatus()
    assert.deepEqual([qs15.shutdownWhenDone, qs15.shutdownAt, qs15.lastTaskId], [false, null, null])
    d3.close()
  }

  // Kanban board grouping (src/shared/db/board.ts) over a real active tree
  {
    const bdb = openDatabase(join(dir, 'board.db'))
    const b = new TaskRepository(bdb)
    const v = b.createTask({ title: 'Together Forge' })
    const pA = b.createTask({ parentId: v.id, title: 'Go Public' })
    const pB = b.createTask({ parentId: v.id, title: 'Other' })
    const msA = b.createTask({ parentId: pA.id, title: 'YouTube marketing', status: 'in_progress' })
    const low = b.createTask({ parentId: msA.id, title: 'Low', priority: 'low' })
    const urgentLate = b.createTask({ parentId: msA.id, title: 'Urgent late', priority: 'urgent', deadline: addDays(today, 5) })
    const urgentSoon = b.createTask({ parentId: msA.id, title: 'Urgent soon', priority: 'urgent', deadline: addDays(today, 1) })
    const urgentNone = b.createTask({ parentId: msA.id, title: 'Urgent none', priority: 'urgent' })
    const withSubs = b.createTask({ parentId: msA.id, title: 'Has subs', status: 'review', assignee: 'claude-code' })
    const subDone = b.createTask({ parentId: withSubs.id, title: 'Sub done' })
    b.createTask({ parentId: withSubs.id, title: 'Sub open', status: 'blocked' })
    b.completeTask(subDone.id)
    const msB = b.createTask({ parentId: pB.id, title: 'B milestone' })
    const doneTask = b.createTask({ parentId: msB.id, title: 'Finished' })
    b.completeTask(doneTask.id)

    const tree = b.getTree({ view: 'active' })
    const board = buildBoard(tree)
    assert.deepEqual(
      board.todo.map((c) => c.node.title),
      ['Urgent soon', 'Urgent late', 'Urgent none', 'B milestone', 'Low'] // priority, then deadline (none last)
    )
    assert.deepEqual(board.in_progress.map((c) => c.node.id), [msA.id])
    assert.deepEqual(board.review.map((c) => c.node.id), [withSubs.id])
    assert.deepEqual(board.blocked.map((c) => c.node.title), ['Sub open'])
    assert.ok(!Object.values(board).flat().some((c) => c.node.status === 'done' || c.node.level === 'project'))
    const subsCard = board.review[0]
    assert.deepEqual(subsCard.path, ['Go Public', 'YouTube marketing']) // vision left out
    assert.equal(subsCard.projectId, pA.id)
    assert.equal(subsCard.hasChildren, true)
    assert.equal(subsCard.openDescendants, 1)
    assert.equal(board.todo.find((c) => c.node.id === low.id)!.hasChildren, false)
    assert.equal(board.in_progress[0].hasChildren, true)

    // Project and level filters
    const onlyB = buildBoard(tree, { projectId: pB.id })
    assert.deepEqual(onlyB.todo.map((c) => c.node.id), [msB.id])
    assert.equal(onlyB.blocked.length + onlyB.review.length + onlyB.in_progress.length, 0)
    const microOnly = buildBoard(tree, { levels: ['microtask'] })
    assert.deepEqual(microOnly.blocked.map((c) => c.node.title), ['Sub open'])
    assert.equal(microOnly.todo.length + microOnly.review.length + microOnly.in_progress.length, 0)
    assert.deepEqual(
      listBoardProjects(tree).map((p) => [p.title, p.visionTitle]),
      [['Go Public', 'Together Forge'], ['Other', 'Together Forge']]
    )

    // Assignee-filtered tree: context ancestors don't become cards, progress bar still known
    const cc = buildBoard(b.getTree({ view: 'active', assignee: 'claude-code' }))
    assert.deepEqual(Object.values(cc).flat().map((c) => c.node.id), [withSubs.id])
    assert.equal(cc.review[0].hasChildren, true)
    assert.equal(compareBoardCards(b.getTree({ rootId: urgentSoon.id })[0], b.getTree({ rootId: urgentLate.id })[0]) < 0, true)
    assert.ok(urgentNone.id > 0)
    bdb.close()
  }

  // Timeline (src/shared/db/timeline.ts): week grouping over a real active tree, fixed "today"
  {
    const T = '2026-11-19' // a Thursday; its week runs Mon 16 – Sun 22
    assert.equal(startOfWeek(T), '2026-11-16')
    assert.equal(startOfWeek('2026-11-16'), '2026-11-16')
    assert.equal(startOfWeek('2026-11-22'), '2026-11-16') // Sunday ends the week
    assert.equal(startOfWeek('2027-01-01'), '2026-12-28') // across a year boundary

    const tdb = openDatabase(join(dir, 'timeline.db'))
    try {
      const r = new TaskRepository(tdb)
      const v = r.createTask({ title: 'Vision' })
      const pA = r.createTask({ parentId: v.id, title: 'Alpha', deadline: '2026-12-31' })
      const pB = r.createTask({ parentId: v.id, title: 'Beta' })
      const msA = r.createTask({ parentId: pA.id, title: 'MS A' }) // no deadline
      const late = r.createTask({ parentId: msA.id, title: 'Late', deadline: '2026-11-10', assignee: 'claude-code' })
      const sun = r.createTask({ parentId: msA.id, title: 'Sunday', deadline: '2026-11-22' })
      const todayLow = r.createTask({ parentId: msA.id, title: 'Today low', deadline: T, priority: 'low' })
      const todayHigh = r.createTask({ parentId: msA.id, title: 'Today high', deadline: T, priority: 'high' })
      const nextMon = r.createTask({ parentId: msA.id, title: 'Next Monday', deadline: '2026-11-23' })
      const far = r.createTask({ parentId: msA.id, title: 'Far', deadline: '2026-12-09' })
      const recur = r.createTask({ parentId: msA.id, title: 'Weekly', deadline: '2026-12-02', recurrence: 'weekly' })
      const finished = r.createTask({ parentId: msA.id, title: 'Finished', deadline: '2026-11-20' })
      r.completeTask(finished.id)
      const sub = r.createTask({ parentId: far.id, title: 'Far sub' })
      const msB = r.createTask({ parentId: pB.id, title: 'MS B', deadline: '2026-11-21' })

      const tl = buildTimeline(r.getTree({ view: 'active' }), T)
      assert.deepEqual(
        tl.groups.map((g) => [g.kind, g.weekStart, g.items.map((i) => i.node.title)]),
        [
          ['overdue', null, ['Late']],
          ['this_week', '2026-11-16', ['Today high', 'Today low', 'MS B', 'Sunday']], // by date, then priority
          ['next_week', '2026-11-23', ['Next Monday']],
          ['later', '2026-11-30', ['Weekly']], // recurring: once, at its next deadline
          ['later', '2026-12-07', ['Far']],
          ['later', '2026-12-28', ['Alpha']] // projects with a deadline show too
        ]
      )
      assert.ok(!tl.groups.some((g) => g.items.some((i) => i.node.id === finished.id))) // done items never show
      // No deadline: visions left out, tree order
      assert.deepEqual(tl.noDeadline.map((i) => i.node.title), ['MS A', 'Far sub', 'Beta'])
      const farItem = tl.groups.flatMap((g) => g.items).find((i) => i.node.id === far.id)!
      assert.deepEqual(farItem.path, ['Alpha', 'MS A'])
      assert.equal(farItem.projectId, pA.id)
      assert.equal(farItem.openDescendants, 1)
      assert.ok(sub.id > 0 && sun.id > 0 && todayLow.id > 0 && todayHigh.id > 0 && nextMon.id > 0 && recur.id > 0)

      // Completing the recurring task moves it to its next occurrence only (never listed twice)
      r.completeTask(recur.id)
      const afterRecur = buildTimeline(r.getTree({ view: 'active' }), T)
      const weekly = afterRecur.groups.flatMap((g) => g.items).filter((i) => i.node.id === recur.id)
      assert.equal(weekly.length, 1)
      assert.ok(weekly[0].node.deadline! > '2026-12-02')

      // Project filter (shared with the Board): the project itself plus everything under it
      const onlyB = buildTimeline(r.getTree({ view: 'active' }), T, { projectId: pB.id })
      assert.deepEqual(onlyB.groups.flatMap((g) => g.items.map((i) => i.node.id)), [msB.id])
      assert.deepEqual(onlyB.noDeadline.map((i) => i.node.id), [pB.id])

      // Assignee-filtered tree: context ancestors appear neither dated nor in "No deadline"
      const cc = buildTimeline(r.getTree({ view: 'active', assignee: 'claude-code' }), T)
      assert.deepEqual(cc.groups.flatMap((g) => g.items.map((i) => i.node.id)), [late.id])
      assert.equal(cc.noDeadline.length, 0)

      // Calendar events alongside deadlines (T = Thu 2026-11-19)
      const ev = (id: string, startDate: string, endDate = startDate, startTime: string | null = null): CalendarEvent => ({
        id,
        calendarId: 'c1',
        calendarName: 'Personal',
        title: id,
        location: null,
        description: null,
        allDay: startTime == null,
        startDate,
        endDate,
        startTime,
        endTime: startTime,
        start: startTime == null ? startDate : `${startDate}T${startTime}:00.000Z`,
        end: startTime == null ? addDays(endDate, 1) : `${endDate}T${startTime}:00.000Z`,
        recurring: false
      })
      const events = [
        ev('Past', '2026-11-17'), // ended before today: left out
        ev('Trip', '2026-11-18', '2026-11-20'), // still on: listed today
        ev('Dentist', T, T, '15:00'),
        ev('Lunch', T, T, '12:00'),
        ev('Sat gig', '2026-11-21', '2026-11-21', '19:00'),
        ev('Quiet week', '2026-11-30')
      ]
      const withEv = buildTimeline(r.getTree({ view: 'active' }), T, { events })
      assert.equal(withEv.eventCount, 5)
      const label = (e: TimelineEntry): string => (e.kind === 'item' ? e.item.node.title : `@${e.event.event.title}`)
      assert.deepEqual(
        withEv.groups.map((g) => [g.kind, g.weekStart, g.entries.map(label)]),
        [
          ['overdue', null, ['Late']], // no events in Overdue
          // same day: events first (all-day, then by time), then that day's items
          ['this_week', '2026-11-16', ['@Trip', '@Lunch', '@Dentist', 'Today high', 'Today low', '@Sat gig', 'MS B', 'Sunday']],
          ['next_week', '2026-11-23', ['Next Monday']],
          ['later', '2026-11-30', ['@Quiet week']], // a week with only an event is a group too
          ['later', '2026-12-07', ['Far', 'Weekly']], // (Weekly rolled forward above)
          ['later', '2026-12-28', ['Alpha']]
        ]
      )
      const tw = withEv.groups[1]
      assert.deepEqual(tw.items.map((i) => i.node.title), ['Today high', 'Today low', 'MS B', 'Sunday']) // items unchanged
      assert.deepEqual(tw.events.map((e) => [e.event.title, e.date]), [['Trip', T], ['Lunch', T], ['Dentist', T], ['Sat gig', '2026-11-21']])
      // A week with only events becomes its own group
      const onlyEvents = buildTimeline([], T, { events: [ev('Far trip', '2027-01-06')] })
      assert.deepEqual(onlyEvents.groups.map((g) => [g.kind, g.weekStart, g.items.length, g.events.length]), [['later', '2027-01-04', 0, 1]])
      // A project filter hides events (they belong to no project)
      const filtered = buildTimeline(r.getTree({ view: 'active' }), T, { projectId: pB.id, events })
      assert.equal(filtered.eventCount, 0)
      assert.ok(filtered.groups.every((g) => g.events.length === 0))
      // Range: today → Sunday of the latest deadline's week, at least 4 weeks after this one, at most 365 days
      assert.deepEqual(timelineEventRange(r.getTree({ view: 'active' }), T), { from: T, to: '2027-01-03' }) // Alpha, 2026-12-31
      assert.deepEqual(timelineEventRange([], T), { from: T, to: '2026-12-20' }) // week of Mon 14 Dec
      r.updateTask(pA.id, { deadline: '2028-06-01' })
      assert.deepEqual(timelineEventRange(r.getTree({ view: 'active' }), T), { from: T, to: addDays(T, 365) })
    } finally {
      tdb.close()
    }
  }
  // Sidebar nav (src/shared/db/nav.ts): pinned vs "More", saved prefs, new pages, reorder, More dot
  {
    const pages: NavPageDef[] = [
      { id: 'today', pinned: { unlessPage: 'brief' } },
      { id: 'tasks', pinned: true },
      { id: 'board', pinned: true },
      { id: 'completed' },
      { id: 'watch' }
    ]
    // Defaults: Today/Tasks/Board pinned, everything else (and anything without `pinned`) under More
    assert.deepEqual(resolveNav(pages, null), { pinned: ['today', 'tasks', 'board'], more: ['completed', 'watch'] })
    // A Brief page replaces Today by default; a Review page marked pinned is pinned
    const withBrief: NavPageDef[] = [{ id: 'brief', pinned: true }, ...pages, { id: 'review', pinned: true }]
    assert.deepEqual(resolveNav(withBrief, null), {
      pinned: ['brief', 'tasks', 'board', 'review'],
      more: ['today', 'completed', 'watch']
    })

    // Pin / unpin
    let prefs = setPinned(pages, null, 'watch', true)
    assert.deepEqual(resolveNav(pages, prefs).pinned, ['today', 'tasks', 'board', 'watch'])
    prefs = setPinned(pages, prefs, 'today', false)
    assert.deepEqual(resolveNav(pages, prefs), { pinned: ['tasks', 'board', 'watch'], more: ['today', 'completed'] })
    assert.deepEqual(setPinned(pages, prefs, 'nope', true).pinned, ['tasks', 'board', 'watch']) // unknown id ignored

    // Reorder: before another pinned page, or to the end; moving an unpinned page pins it there
    prefs = movePinned(pages, prefs, 'watch', 'tasks')
    assert.deepEqual(resolveNav(pages, prefs).pinned, ['watch', 'tasks', 'board'])
    prefs = movePinned(pages, prefs, 'watch', null)
    assert.deepEqual(resolveNav(pages, prefs).pinned, ['tasks', 'board', 'watch'])
    prefs = movePinned(pages, prefs, 'completed', 'board')
    assert.deepEqual(resolveNav(pages, prefs).pinned, ['tasks', 'completed', 'board', 'watch'])
    assert.deepEqual(movePinned(pages, prefs, 'board', 'board').pinned, prefs.pinned) // onto itself: no change

    // Saved prefs survive new pages: a new unpinned page goes to More, a new default-pinned page is
    // appended, a page the user unpinned stays unpinned, and removed pages drop out
    const saved = parseNavPrefs(JSON.parse(JSON.stringify(prefs)))!
    const grown: NavPageDef[] = [...pages.filter((p) => p.id !== 'watch'), { id: 'money' }, { id: 'review', pinned: true }]
    assert.deepEqual(resolveNav(grown, saved), {
      pinned: ['tasks', 'completed', 'board', 'review'],
      more: ['today', 'money']
    })
    // A new default-pinned page marked `top` goes to the top of saved prefs instead (the Now page)
    assert.deepEqual(resolveNav([{ id: 'now', pinned: true, top: true }, ...grown], saved).pinned, [
      'now',
      'tasks',
      'completed',
      'board',
      'review'
    ])
    // Once seen (saved again), a default-pinned page the user unpins stays unpinned
    const unpinnedReview = setPinned(grown, saved, 'review', false)
    assert.deepEqual(resolveNav(grown, unpinnedReview).pinned, ['tasks', 'completed', 'board'])

    // Malformed stored prefs fall back to the defaults
    assert.equal(parseNavPrefs(null), null)
    assert.equal(parseNavPrefs({ pinned: 'tasks', known: [] }), null)
    assert.equal(parseNavPrefs({ pinned: [1], known: [] }), null)

    // More dot: only alerts on pages under More count
    const layout = resolveNav(pages, null)
    assert.equal(moreHasAlert(layout, { today: true }), false) // Today is pinned
    assert.equal(moreHasAlert(layout, { watch: false, completed: undefined }), false)
    assert.equal(moreHasAlert(layout, { watch: true }), true)
  }


  // Weekly recap (src/shared/db/recap.ts via TaskRepository.getWeeklyRecap), fixed "today"
  {
    const T = '2026-11-19' // Thursday; week Mon 16 – Sun 22
    assert.equal(recapWeekLabel('2026-11-16'), '16–22 Nov 2026')
    assert.equal(recapWeekLabel('2026-11-30'), '30 Nov – 6 Dec 2026')
    assert.equal(recapWeekLabel('2025-12-29'), '29 Dec 2025 – 4 Jan 2026')
    assert.equal(recapDayLabel('2026-11-18'), 'Wed 18 Nov')

    const rdb = openDatabase(join(dir, 'recap.db'))
    try {
      const r = new TaskRepository(rdb)
      const v = r.createTask({ title: 'Studio' })
      const game = r.createTask({ parentId: v.id, title: 'Game' })
      const proto = r.createTask({ parentId: game.id, title: 'Prototype' })
      const move = r.createTask({ parentId: proto.id, title: 'Movement' })
      const jump = r.createTask({ parentId: proto.id, title: 'Jump' })
      const coyote = r.createTask({ parentId: jump.id, title: 'Coyote time' })
      const art = r.createTask({ parentId: game.id, title: 'Art', dailyMinimum: 2 })
      const arts = ['A1', 'A2', 'A3', 'A4', 'A5'].map((title) => r.createTask({ parentId: art.id, title }))
      const sketch = r.createTask({ parentId: art.id, title: 'Sketch', recurrence: 'daily' })
      const tools = r.createTask({ parentId: v.id, title: 'Tools' })
      const old = r.createTask({ parentId: tools.id, title: 'Old' })
      const prev = r.createTask({ parentId: old.id, title: 'Prev week' })
      const undone = r.createTask({ parentId: old.id, title: 'Undone' })

      const at = (day: string, hour = 12): string => {
        const d = parseLocalDate(day)
        d.setHours(hour)
        return d.toISOString()
      }
      rdb.prepare('UPDATE tasks SET created_at = ?').run(at('2026-11-01'))
      const doneOn = (id: number, day: string, hour?: number): void => {
        r.completeTask(id)
        rdb.prepare('UPDATE tasks SET completed_at = ? WHERE id = ?').run(at(day, hour), id)
      }
      doneOn(move.id, '2026-11-16')
      doneOn(coyote.id, '2026-11-17')
      doneOn(jump.id, '2026-11-18', 10)
      doneOn(proto.id, '2026-11-18', 11)
      doneOn(arts[0].id, '2026-11-17')
      doneOn(arts[1].id, '2026-11-17')
      doneOn(arts[2].id, '2026-11-18')
      doneOn(arts[3].id, '2026-11-18')
      doneOn(prev.id, '2026-11-12')
      doneOn(undone.id, '2026-11-17')
      r.reopenTask(undone.id) // reopening drops it from the recap
      r.completeTask(sketch.id) // recurring: logs an occurrence, stays open
      rdb.prepare('UPDATE task_completions SET completed_at = ? WHERE task_id = ?').run(at(T, 9), sketch.id)

      const w = r.getWeeklyRecap(undefined, T)
      assert.equal(w.weekStart, '2026-11-16')
      assert.equal(w.weekEnd, '2026-11-22')
      assert.equal(w.isCurrentWeek, true)
      assert.equal(w.total, 9)
      assert.equal(w.recurring, 1)
      assert.deepEqual(w.byLevel, { vision: 0, project: 0, milestone: 1, task: 7, microtask: 1 })
      assert.deepEqual(w.days.map((d) => d.count), [1, 3, 4, 1, 0, 0, 0])
      assert.deepEqual(w.projects.map((p) => [p.title, p.vision, p.count, p.finished]), [['Game', 'Studio', 9, false]])
      const [msProto, msArt] = w.projects[0].milestones
      assert.equal(msProto.finished, true)
      assert.deepEqual(msProto.items.map((i) => [i.title, i.path, i.day]), [
        ['Movement', [], '2026-11-16'],
        ['Coyote time', ['Jump'], '2026-11-17'],
        ['Jump', [], '2026-11-18']
      ])
      assert.equal(msArt.finished, false)
      assert.deepEqual(msArt.items.map((i) => [i.title, i.recurring]), [
        ['A1', false], ['A2', false], ['A3', false], ['A4', false], ['Sketch', true]
      ])
      assert.deepEqual(w.highlights.map((h) => [h.title, h.level, h.day, h.path]), [['Prototype', 'milestone', '2026-11-18', ['Game']]])
      assert.equal(w.streaks.length, 1)
      const st = w.streaks[0]
      assert.equal(st.goalId, art.id)
      assert.deepEqual(st.days.map((d) => d.done), [0, 2, 2, 0]) // Mon–Thu; later days not yet
      assert.equal(st.daysMet, 2)
      assert.equal(st.doneThisWeek, 4) // the recurring Sketch never counts toward a goal
      assert.equal(st.streak, 2) // today isn't over, so Tue + Wed still count

      // Any day of the week gives the same week; another week is independent
      assert.equal(r.getWeeklyRecap('2026-11-22', T).total, 9)
      const last = r.getWeeklyRecap('2026-11-12', T)
      assert.equal(last.weekStart, '2026-11-09')
      assert.equal(last.isCurrentWeek, false)
      assert.equal(last.total, 1)
      assert.deepEqual(last.projects.map((p) => p.milestones.map((m) => m.items.map((i) => i.title))), [[['Prev week']]])
      assert.deepEqual(last.streaks.map((s) => [s.title, s.daysMet, s.days.length, s.streak]), [['Art', 0, 7, 0]])
      // A goal created later isn't listed for an earlier week
      assert.equal(r.getWeeklyRecap('2026-10-20', T).streaks.length, 0)
      assert.throws(() => r.getWeeklyRecap('2026-02-30', T), /Invalid date/)

      const md = recapToMarkdown(w)
      assert.ok(md.startsWith('# Week of 16–22 Nov 2026\n'))
      assert.ok(md.includes('**9 items completed** (7 tasks, 1 micro-task, 1 milestone), including 1 recurring check-in.'))
      assert.ok(md.includes('- Finished milestone **Prototype** (Game) on Wed 18 Nov'))
      assert.ok(md.includes('- **Art** (2/day): met 2 of 4 days, 4 done, streak 2 days'))
      assert.ok(md.includes('## Game\n\n### Prototype (finished)\n\n- Movement\n- Jump › Coyote time\n- Jump\n'))
      assert.ok(md.includes('- Sketch (recurring)'))
      assert.equal(recapToMarkdown(r.getWeeklyRecap('2026-10-20', T)), '# Week of 19–25 Oct 2026\n\nNothing completed this week.\n')
      assert.deepEqual(w.time, { totalSeconds: 0, entryCount: 0, projects: [], byWorkType: [] }) // no time tracked yet
      assert.ok(!md.includes('## Time tracked'))

      // Tracked time: total, per project, per milestone (micro-task time counts for its milestone,
      // time on the project itself is its own row, Clockify / deleted-item time has no project)
      const time = new TimeRepository(rdb)
      const now = new Date(at('2026-11-22', 23))
      const log = (taskId: number, day: string, hour: number, minutes: number): void => {
        const start = new Date(at(day, hour))
        time.addEntry({ taskId, startedAt: start.toISOString(), endedAt: new Date(start.getTime() + minutes * 60_000).toISOString() }, now)
      }
      log(move.id, '2026-11-16', 9, 60) // Game › Prototype
      log(coyote.id, '2026-11-17', 9, 30) // Game › Prototype › Jump › Coyote time
      log(art.id, '2026-11-18', 9, 45) // Game › Art (on the milestone itself)
      log(game.id, '2026-11-19', 9, 15) // Game (on the project itself)
      log(prev.id, '2026-11-20', 9, 20) // Tools › Old
      log(prev.id, '2026-11-12', 9, 120) // last week: not counted this week
      rdb
        .prepare(
          `INSERT INTO time_entries (task_id, started_at, ended_at, note, source, import_project, created_at, updated_at)
           VALUES (NULL, ?, ?, '', 'clockify', 'Freelance', ?, ?)`
        )
        .run(at('2026-11-21', 9), at('2026-11-21', 10), at('2026-11-21', 10), at('2026-11-21', 10))
      const wt = r.getWeeklyRecap(undefined, T, now).time
      assert.equal(wt.totalSeconds, (60 + 30 + 45 + 15 + 20 + 60) * 60)
      assert.equal(wt.entryCount, 6)
      assert.deepEqual(
        wt.projects.map((p) => [p.title, p.projectId, p.seconds / 60, p.milestones.map((m) => [m.title, m.milestoneId, m.seconds / 60])]),
        [
          ['Game', game.id, 150, [['Prototype', proto.id, 90], ['Art', art.id, 45], ['(project itself)', null, 15]]],
          ['Clockify: Freelance', null, 60, []],
          ['Tools', tools.id, 20, [['Old', old.id, 20]]]
        ]
      )
      assert.equal(r.getWeeklyRecap('2026-11-12', T, now).time.totalSeconds, 120 * 60)
      const tmd = recapToMarkdown(r.getWeeklyRecap(undefined, T, now))
      assert.ok(
        tmd.includes(
          '## Time tracked\n\n**3h 50m** in total.\n\n- **Game**: 2h 30m\n  - Prototype: 1h 30m\n  - Art: 45m\n' +
            '  - (project itself): 15m\n- **Clockify: Freelance**: 1h 00m\n- **Tools**: 20m\n  - Old: 20m\n\n## Game\n'
        )
      )
      // A week with time but nothing completed still shows the time
      const lastMd = recapToMarkdown(r.getWeeklyRecap('2026-11-02', T, now))
      assert.equal(lastMd, '# Week of 2–8 Nov 2026\n\nNothing completed this week.\n')
      log(prev.id, '2026-11-03', 9, 10)
      assert.equal(
        recapToMarkdown(r.getWeeklyRecap('2026-11-02', T, now)),
        '# Week of 2–8 Nov 2026\n\nNothing completed this week.\n\n## Time tracked\n\n**10m** in total.\n\n- **Tools**: 10m\n  - Old: 10m\n'
      )

      // Work types (Forge #178): the project's is the default, a milestone overrides it, and an
      // entry can override both. Without any, time is "No work type" and the Markdown has no line.
      assert.deepEqual(wt.byWorkType.map((t) => [t.name, t.seconds / 60]), [['No work type', 230]])
      const types = new Map(time.listWorkTypes().map((t) => [t.name, t.id]))
      r.updateTask(game.id, { workTypeId: types.get('Game development')! })
      r.updateTask(art.id, { workTypeId: types.get('Art/AI generation')! })
      const toolsEntry = time.listEntries({ taskId: prev.id, from: '2026-11-20', to: '2026-11-20' })[0]
      time.updateEntry(toolsEntry.id, { workTypeId: types.get('Writing')! }, now)
      const wt2 = r.getWeeklyRecap(undefined, T, now).time
      assert.deepEqual(
        wt2.byWorkType.map((t) => [t.name, t.seconds / 60]),
        [['Game development', 105], ['No work type', 60], ['Art/AI generation', 45], ['Writing', 20]]
      )
      assert.ok(
        recapToMarkdown(r.getWeeklyRecap(undefined, T, now)).includes(
          '**3h 50m** in total.\n\nBy work type: Game development 1h 45m, No work type 1h 00m, Art/AI generation 45m, Writing 20m.\n\n- **Game**'
        )
      )
    } finally {
      rdb.close()
    }
  }
  // Up Next (Forge #176): list rules, auto-advance, suggestions, Tasks-page helpers
  {
    const udb = openDatabase(join(dir, 'upnext.db'))
    try {
      const r = new TaskRepository(udb)
      const u = new UpNextRepository(udb)
      const v = r.createTask({ title: 'V' })
      const p = r.createTask({ parentId: v.id, title: 'P', status: 'in_progress' })
      const m = r.createTask({ parentId: p.id, title: 'M' })
      const m2 = r.createTask({ parentId: p.id, title: 'M2' })
      const a = r.createTask({ parentId: m.id, title: 'A' })
      const b = r.createTask({ parentId: m.id, title: 'B' })
      const c = r.createTask({ parentId: m.id, title: 'C' })
      const ids = (): number[] => u.get().items.map((i) => i.id)

      assert.deepEqual(u.get(), { items: [] })
      u.add(a.id)
      u.add(b.id)
      u.add(p.id, 0) // any level, at Now
      assert.deepEqual(ids(), [p.id, a.id, b.id])
      assert.deepEqual(u.get().items[1].path, ['V', 'P', 'M'])
      assert.deepEqual(u.get().items.map((i) => i.position), [0, 1, 2])
      u.add(b.id, 1) // already there: moves
      assert.deepEqual(ids(), [p.id, b.id, a.id])
      u.add(c.id, 99) // past the end = the end
      assert.deepEqual(ids(), [p.id, b.id, a.id, c.id])
      const addedAt = u.get().items.find((i) => i.id === a.id)!.addedAt
      u.set([a.id, c.id, b.id, p.id])
      assert.deepEqual(ids(), [a.id, c.id, b.id, p.id])
      assert.equal(u.get().items[0].addedAt, addedAt, 'reordering keeps added_at')
      assert.throws(() => u.set([a.id, a.id]), /twice/)
      assert.throws(() => u.add(9999), /not found/)
      assert.throws(() => u.add(a.id, -1), /Position/)
      assert.deepEqual(ids(), [a.id, c.id, b.id, p.id], 'a refused write changes nothing')
      u.remove(c.id)
      u.remove(c.id) // no-op
      assert.deepEqual(u.get().items.map((i) => [i.id, i.position]), [[a.id, 0], [b.id, 1], [p.id, 2]])
      assert.equal(u.has(a.id), true)

      // Auto-advance: completing Now removes it; the next one becomes Now
      r.completeTask(a.id)
      assert.deepEqual(ids(), [b.id, p.id])
      assert.equal(u.has(a.id), false)
      assert.throws(() => u.add(a.id), /already done/)
      // Reopening doesn't put it back (Matt decides)
      r.reopenTask(a.id)
      assert.deepEqual(ids(), [b.id, p.id])
      // Via updateTask status done too
      r.updateTask(b.id, { status: 'done' })
      assert.deepEqual(ids(), [p.id])
      // Cascade: completing a parent removes its sub-items from the list
      u.set([c.id, p.id])
      r.completeTask(m.id, { cascade: true })
      assert.deepEqual(ids(), [p.id])
      // Recurring: completing the occurrence takes it off the list (it rolls forward, stays open)
      const rec = r.createTask({ parentId: m2.id, title: 'Daily', recurrence: 'daily' })
      u.set([rec.id, p.id])
      r.completeTask(rec.id)
      assert.equal(r.getTask(rec.id)!.status, 'todo')
      assert.deepEqual(ids(), [p.id])
      // Deleting an item drops it
      const gone = r.createTask({ parentId: m2.id, title: 'Gone' })
      u.add(gone.id, 0)
      r.deleteTask(gone.id)
      assert.deepEqual(ids(), [p.id])
      assert.deepEqual(u.get().items.map((i) => i.position), [0])
      u.set([])

      // Suggestions: in progress (not visions/projects, not Claude Code's), overdue, due today, today's
      // minimum, due soon (<= 3 days), Claude Code review; deduped, minus Up Next and done items
      const T = today
      const ms = r.createTask({ parentId: p.id, title: 'Goal', dailyMinimum: 1 })
      const g1 = r.createTask({ parentId: ms.id, title: 'G1' })
      r.createTask({ parentId: ms.id, title: 'G2' })
      const ip = r.createTask({ parentId: m2.id, title: 'Doing', status: 'in_progress', deadline: addDays(T, -1) })
      const ccIp = r.createTask({ parentId: m2.id, title: 'CC doing', status: 'in_progress', assignee: 'claude-code' })
      const late = r.createTask({ parentId: m2.id, title: 'Late', deadline: addDays(T, -2) })
      const dueT = r.createTask({ parentId: m2.id, title: 'Due today', deadline: T })
      const soon = r.createTask({ parentId: m2.id, title: 'Soon', deadline: addDays(T, 3) })
      r.createTask({ parentId: m2.id, title: 'Later', deadline: addDays(T, 4) })
      r.createTask({ parentId: m2.id, title: 'Review me', status: 'review', assignee: 'claude-code' })
      r.createTask({ parentId: m2.id, title: 'Mine in review', status: 'review' })
      const sug = u.suggestions(T)
      assert.deepEqual(
        sug.map((s) => [s.task.title, s.reasons]),
        [
          ['Doing', ['in_progress', 'overdue']],
          ['Late', ['overdue']],
          ['Due today', ['due_today']],
          ['G1', ['todays_goal']],
          ['Daily', ['due_soon']], // logged today, next due tomorrow
          ['Soon', ['due_soon']],
          ['Review me', ['review']]
        ]
      )
      assert.ok(!sug.some((s) => s.task.id === ccIp.id || s.task.id === p.id))
      assert.deepEqual(sug.find((s) => s.task.id === g1.id)!.task.path, ['V', 'P', 'Goal'])
      u.add(late.id)
      assert.ok(!u.suggestions(T).some((s) => s.task.id === late.id), 'already in Up Next')
      // The pure builder directly: excluded and done items are skipped
      const pure = buildUpNextSuggestions(
        [{ ...ip, path: [] }],
        { today: T, goals: [], overdue: [], dueToday: [{ ...dueT, path: [], status: 'done' }], upcoming: [{ ...soon, path: [] }] },
        new Set([soon.id])
      )
      assert.deepEqual(pure.map((s) => s.task.id), [ip.id])

      // Tasks page helpers
      const tree = r.getTree({ view: 'active' })
      const keep = upNextBranchIds(tree, [late.id])
      assert.ok(keep.has(v.id) && keep.has(p.id) && keep.has(m2.id) && keep.has(late.id))
      assert.ok(!keep.has(ms.id) && !keep.has(dueT.id))
      assert.ok(upNextBranchIds(tree, [ms.id]).has(g1.id), 'a kept item brings its whole subtree')
      const filtered = filterTree(tree, keep)
      assert.deepEqual(filtered[0].children[0].children.map((n) => n.title), ['M2'])
      assert.deepEqual(filtered[0].children[0].children[0].children.map((n) => n.title), ['Late'])
      assert.equal(upNextBranchIds(tree, [123456]).size, 0)
      assert.deepEqual([...expandedToMilestones(tree)].sort((x, y) => x - y), [v.id, p.id])

      // Tasks page starts collapsed (Forge #208): on by default; on ignores the saved expand state,
      // off restores it (#176) and keeps the first-run "open visions + projects".
      assert.equal(TASKS_START_COLLAPSED_DEFAULT, true)
      assert.equal(initialTasksExpanded(true, [v.id, p.id]).size, 0, 'starts collapsed: nothing open')
      assert.deepEqual([...initialTasksExpanded(false, [v.id, p.id])], [v.id, p.id], 'off: saved state is used')
      assert.equal(initialTasksExpanded(false, null).size, 0)
      assert.deepEqual([...initialTasksExpanded(false, [v.id, 'x', null])], [v.id], 'bad saved entries dropped')
      assert.equal(shouldAutoExpandFirstRun(true, 0), false, 'starts collapsed: no first-run auto-expand')
      assert.equal(shouldAutoExpandFirstRun(false, 0), true)
      assert.equal(shouldAutoExpandFirstRun(false, 2), false)
      // Forge #224: a remembered assignee filter must not expand the tree on start / on mount.
      assert.equal(shouldExpandForFilterChange('me', 'me'), false, 'remembered filter on mount: no expand')
      assert.equal(shouldExpandForFilterChange('all', 'all'), false)
      assert.equal(shouldExpandForFilterChange('all', 'me'), true, 'picking a filter opens the matches')
      assert.equal(shouldExpandForFilterChange('me', 'claude-code'), true)
      assert.equal(shouldExpandForFilterChange('me', 'all'), false, 'back to Everyone: no expand')
    } finally {
      udb.close()
    }
  }

  // ---- Map page model (Forge #177) ----
  {
    const mdb = openDatabase(join(dir, 'map.db'))
    try {
      const r = new TaskRepository(mdb)
      const v = r.createTask({ title: 'V' })
      const pA = r.createTask({ parentId: v.id, title: 'A' })
      const pB = r.createTask({ parentId: v.id, title: 'B' })
      const m1 = r.createTask({ parentId: pA.id, title: 'M1' })
      const m2 = r.createTask({ parentId: pA.id, title: 'M2' })
      const t1 = r.createTask({ parentId: m1.id, title: 'T1' })
      const t2 = r.createTask({ parentId: m1.id, title: 'T2' })
      const t3 = r.createTask({ parentId: m2.id, title: 'T3' })
      const mB = r.createTask({ parentId: pB.id, title: 'MB' })
      const doneT = r.createTask({ parentId: mB.id, title: 'Done T' })
      r.completeTask(doneT.id)
      const v2 = r.createTask({ title: 'V2' })

      const active = r.getTree({ view: 'active' })
      const all = r.getTree({ view: 'all' })
      const ids = (m: { nodes: { id: number }[] }): number[] => m.nodes.map((x) => x.id)

      // Top-down: every item once, parents before children, one edge per child
      const down = buildMap(active, { layout: 'down' })
      assert.deepEqual(ids(down), [v.id, pA.id, m1.id, t1.id, t2.id, m2.id, t3.id, pB.id, mB.id, v2.id])
      assert.equal(down.edges.length, down.nodes.length - 2) // two roots
      const n = (id: number) => down.byId.get(id)!
      // Depth runs down, siblings side by side, parents centred over their children
      assert.equal(n(v.id).y, 0)
      assert.ok(n(pA.id).y > n(v.id).y && n(m1.id).y > n(pA.id).y)
      assert.equal(n(t1.id).y, n(t2.id).y)
      assert.ok(n(t2.id).x >= n(t1.id).x + MAP_CARD_WIDTH, 'siblings do not overlap')
      assert.equal(n(m1.id).x, (n(t1.id).x + n(t2.id).x) / 2)
      assert.ok(n(v2.id).x > n(t3.id).x, 'second root placed after the first')
      for (const a of down.nodes) {
        for (const b of down.nodes) {
          if (a.id >= b.id) continue
          const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y
          assert.ok(apart, `cards ${a.node.title} and ${b.node.title} overlap`)
        }
      }
      const e1 = down.edges.find((e) => e.to === t1.id)!
      assert.equal(e1.from, m1.id)
      assert.equal(e1.y1, n(m1.id).y + MAP_CARD_HEIGHT)
      assert.equal(e1.y2, n(t1.id).y)
      assert.ok(edgePath(e1, 'down').startsWith(`M${e1.x1},${e1.y1} C`))
      assert.equal(n(m1.id).childCount, 2)
      assert.equal(n(t1.id).childCount, 0)

      // Mind map: depth runs right, siblings stacked
      const right = buildMap(active, { layout: 'right' })
      const rn = (id: number) => right.byId.get(id)!
      assert.equal(rn(t1.id).x, rn(t2.id).x)
      assert.ok(rn(t2.id).y >= rn(t1.id).y + MAP_CARD_HEIGHT)
      assert.ok(rn(m1.id).x > rn(pA.id).x)
      assert.equal(right.edges.find((e) => e.to === t1.id)!.x1, rn(m1.id).x + MAP_CARD_WIDTH)

      // Done items: hidden by default, shown faded with showDone
      assert.ok(!buildMap(all).byId.has(doneT.id))
      const withDone = buildMap(all, { showDone: true })
      assert.ok(withDone.byId.get(doneT.id)!.faded)
      assert.ok(!withDone.byId.get(mB.id)!.faded)
      // A done item with open items under it stays so the hierarchy holds
      r.updateTask(m2.id, { status: 'done' })
      const keepCtx = prepareMapTree(r.getTree({ view: 'all' }))
      const m2Node = keepCtx[0].children[0].children.find((c) => c.id === m2.id)
      assert.ok(m2Node && m2Node.status === 'done' && m2Node.children.length === 1)
      r.updateTask(m2.id, { status: 'todo' })

      // Project filter keeps the vision as the root
      const onlyB = buildMap(active, { projectId: pB.id })
      assert.deepEqual(ids(onlyB), [v.id, pB.id, mB.id])
      assert.equal(buildMap(active, { projectId: 999999 }).nodes.length, 0)

      // Collapse: children hidden, count shown, Up Next items inside counted
      const folded = buildMap(active, { collapsed: new Set([pA.id]), upNext: [t2.id, mB.id] })
      assert.ok(!folded.byId.has(m1.id) && !folded.byId.has(t1.id))
      assert.equal(folded.byId.get(pA.id)!.collapsed, true)
      assert.equal(folded.byId.get(pA.id)!.hiddenCount, 5)
      assert.equal(folded.byId.get(pA.id)!.upNextInside, 1)
      assert.equal(folded.byId.get(mB.id)!.upNext, 1)
      assert.equal(buildMap(active, { collapsed: new Set([t1.id]) }).byId.get(t1.id)!.collapsed, false) // a leaf can't fold
      assert.deepEqual([...defaultMapCollapsed(active)].sort((a, b) => a - b), [m1.id, m2.id].sort((a, b) => a - b))

      // Up Next: markers by position; "Up Next only" dims everything off the path
      const un = buildMap(active, { upNext: [t2.id, mB.id], upNextOnly: true })
      assert.equal(un.byId.get(t2.id)!.upNext, 0)
      assert.equal(un.byId.get(t1.id)!.upNext, null)
      for (const id of [v.id, pA.id, m1.id, t2.id, pB.id, mB.id]) assert.equal(un.byId.get(id)!.dim, false)
      for (const id of [t1.id, m2.id, t3.id, v2.id]) assert.equal(un.byId.get(id)!.dim, true)
      assert.ok(un.edges.find((e) => e.to === t1.id)!.dim)
      assert.ok(!buildMap(active, { upNext: [t2.id] }).nodes.some((x) => x.dim))

      // Branch bounds cover the branch and nothing beside it
      const bb = branchBounds(down, m1.id)!
      assert.equal(bb.x, n(t1.id).x)
      assert.equal(bb.width, n(t2.id).x + MAP_CARD_WIDTH - n(t1.id).x)
      assert.equal(bb.y, n(m1.id).y)
      assert.equal(branchBounds(down, 424242), null)

      // Viewport maths
      const fit = fitRect({ x: 0, y: 0, width: 1000, height: 500 }, 600, 400, 50)
      assert.equal(fit.zoom, 0.5)
      assert.equal(fit.x, 50)
      assert.equal(fit.y, (400 - 250) / 2)
      assert.equal(fitRect({ x: 0, y: 0, width: 10, height: 10 }, 800, 600).zoom, 1.2) // capped
      assert.deepEqual(zoomAt({ x: 0, y: 0, zoom: 1 }, 2, 100, 100), { x: -100, y: -100, zoom: 2 }) // cursor point stays put
      assert.equal(zoomAt({ x: 0, y: 0, zoom: 1 }, 1000, 0, 0).zoom, MAP_MAX_ZOOM)
      assert.equal(zoomAt({ x: 0, y: 0, zoom: 1 }, 0.0001, 0, 0).zoom, MAP_MIN_ZOOM)
      assert.deepEqual(worldRect({ x: -100, y: -50, zoom: 2 }, 400, 200), { x: 50, y: 25, width: 200, height: 100 })

      // Only visible cards/edges are returned (virtualization)
      const vis = visibleInRect(down, { x: n(t1.id).x + 10, y: n(t1.id).y - 5, width: MAP_CARD_WIDTH - 20, height: 20 })
      assert.deepEqual(vis.nodes.map((x) => x.id), [t1.id])
      assert.ok(vis.edges.some((e) => e.to === t1.id))
      assert.equal(visibleInRect(down, { x: -1e6, y: -1e6, width: 10, height: 10 }).nodes.length, 0)
      assert.equal(visibleInRect(down, down.bounds).nodes.length, down.nodes.length)

      // Hundreds of items lay out quickly, and only a screenful is drawn
      const big = r.createTask({ title: 'Big' })
      const bp = r.createTask({ parentId: big.id, title: 'Big project' })
      for (let i = 0; i < 20; i++) {
        const bm = r.createTask({ parentId: bp.id, title: `BM${i}` })
        for (let j = 0; j < 25; j++) r.createTask({ parentId: bm.id, title: `BT${i}.${j}` })
      }
      const bigTree = r.getTree({ view: 'active' })
      const started = performance.now()
      const bigMap = buildMap(bigTree, { layout: 'right' })
      const took = performance.now() - started
      assert.ok(bigMap.nodes.length > 500)
      assert.ok(took < 500, `layout of ${bigMap.nodes.length} items took ${took.toFixed(0)} ms`)
      const screen = visibleInRect(bigMap, worldRect({ x: 0, y: 0, zoom: 1 }, 1600, 900))
      assert.ok(screen.nodes.length < 60, 'only what fits on screen is drawn')
    } finally {
      mdb.close()
    }
  }

  // Now page (Forge #181): Done → Next, Skip, Back, sessions, the timer following Now, summaries
  {
    const ndb = openDatabase(join(dir, 'now.db'))
    try {
      const r = new TaskRepository(ndb)
      const u = new UpNextRepository(ndb)
      const n = new NowRepository(ndb)
      const tm = new TimeRepository(ndb)
      const v = r.createTask({ title: 'V' })
      const p = r.createTask({ parentId: v.id, title: 'P' })
      const m = r.createTask({ parentId: p.id, title: 'M' })
      const a = r.createTask({ parentId: m.id, title: 'A' })
      const b = r.createTask({ parentId: m.id, title: 'B' })
      const c = r.createTask({ parentId: m.id, title: 'C' })
      const t0 = Date.now() - 3 * 3600_000
      const at = (min: number): Date => new Date(t0 + min * 60_000)
      const runningId = (): number | null => tm.getRunning()?.entry.taskId ?? null

      // Empty: nothing is Now; the actions explain why
      let s = n.state()
      assert.deepEqual([s.current, s.next, s.remaining, s.session, s.autoTimer, s.undo, s.summary], [null, null, 0, null, true, null, null])
      assert.throws(() => n.completeCurrent(), /Nothing is planned/)
      assert.throws(() => n.start(), /Nothing is planned/)
      assert.throws(() => n.pause(), /No session/)
      assert.throws(() => n.back(), /Nothing to undo/)

      // Plan mode (no session): Done → Next works but starts no timer
      u.set([a.id, b.id, c.id])
      s = n.state()
      assert.deepEqual([s.current?.id, s.next?.id, s.remaining], [a.id, b.id, 3])
      assert.deepEqual(s.current?.path, ['V', 'P', 'M'])
      let res = n.completeCurrent({}, at(0))
      assert.equal(res.completed.status, 'done')
      assert.deepEqual([res.state.current?.id, res.state.next?.id, res.state.undo], [b.id, c.id, { kind: 'done', id: a.id, title: 'A' }])
      assert.equal(runningId(), null, 'no timer without a session')
      // Back reopens it and makes it Now again
      s = n.back(at(1))
      assert.equal(r.getTask(a.id)!.status, 'todo')
      assert.deepEqual([s.current?.id, s.remaining, s.undo], [a.id, 3, null])
      // Skip moves Now to the end; Back moves it back
      s = n.skip(at(2))
      assert.deepEqual(u.get().items.map((i) => i.id), [b.id, c.id, a.id])
      assert.equal(s.undo?.kind, 'skip')
      s = n.back(at(3))
      assert.deepEqual(u.get().items.map((i) => i.id), [a.id, b.id, c.id])

      // Work session: Get started starts Now's timer; Done stops it and starts the next one's
      s = n.start(at(10))
      assert.equal(s.session?.paused, false)
      assert.equal(runningId(), a.id)
      assert.throws(() => n.start(), /already running/)
      res = n.completeCurrent({}, at(30))
      assert.equal(runningId(), b.id, 'the next item timer starts')
      assert.deepEqual(res.state.session?.done.map((d) => d.title), ['A'])
      const aEntries = tm.listEntries({ taskId: a.id })
      assert.equal(aEntries.length, 1)
      assert.equal(aEntries[0].endedAt, at(30).toISOString(), 'Done stopped its timer')
      // Pause stops the timer and keeps the place; resume starts it again; paused time doesn't count
      s = n.pause(at(40))
      assert.deepEqual([s.session?.paused, runningId(), s.current?.id], [true, null, b.id])
      assert.equal(s.session?.activeSeconds, 30 * 60)
      s = n.resume(at(60))
      assert.deepEqual([s.session?.paused, runningId()], [false, b.id])
      // Skip in a session: the timer follows the new Now
      s = n.skip(at(65))
      assert.deepEqual([s.current?.id, runningId()], [c.id, c.id])
      // Back after Skip: b is Now again with the timer
      s = n.back(at(66))
      assert.deepEqual([s.current?.id, runningId()], [b.id, b.id])
      // Back after Done in a session: reopens, takes it off the done list, timer on it
      n.completeCurrent({}, at(70))
      s = n.back(at(71))
      assert.deepEqual([s.current?.id, runningId(), s.session?.done.length, r.getTask(b.id)!.status], [b.id, b.id, 1, 'todo'])

      // Changes made elsewhere: the tree's checkbox completes Now -> sync counts it and moves the timer
      r.completeTask(b.id)
      s = n.sync(at(80))
      assert.deepEqual([s.current?.id, runningId()], [c.id, c.id])
      assert.deepEqual(s.session?.done.map((d) => d.title), ['A', 'B'])
      assert.equal(n.sync(at(81)).session?.done.length, 2, 'sync is idempotent')
      // A timer Matt started on something else is left alone when Now changes elsewhere
      const d = r.createTask({ parentId: m.id, title: 'D' })
      tm.startTimer(p.id, { now: at(82) })
      u.set([d.id, c.id])
      n.sync(at(83))
      assert.equal(runningId(), p.id)
      tm.startTimer(d.id, { now: at(84) })

      // Auto-timer off: no timer starts on the next one
      n.setAutoTimer(false)
      assert.equal(n.state().autoTimer, false)
      n.completeCurrent({}, at(90)) // d done
      assert.equal(runningId(), null, 'Done stopped it and nothing started')
      n.setAutoTimer(true)

      // The list runs out -> session ends with a summary; Back right after reopens it into the session
      s = n.completeCurrent({}, at(100)).state // c done
      assert.equal(s.session, null)
      assert.equal(s.summary?.reason, 'finished')
      assert.deepEqual(s.summary?.done.map((x) => x.title), ['A', 'B', 'D', 'C'])
      assert.equal(s.summary?.seconds, (100 - 10 - 20) * 60, 'active time leaves out the pause')
      assert.equal(nowSummaryText(s.summary!), 'You finished 4 tasks in 1h 10m')
      assert.equal(runningId(), null)
      s = n.back(at(105))
      assert.deepEqual([s.summary, s.current?.id, s.session?.done.length, runningId()], [null, c.id, 3, c.id])
      assert.equal(s.session?.activeSeconds, 70 * 60, 'the gap after it ended counts as a pause')
      // Stop session: unfinished items stay in Up Next, summary kept until dismissed
      s = n.stop(at(120))
      assert.deepEqual([s.session, s.summary?.reason, s.current?.id, runningId()], [null, 'stopped', c.id, null])
      s = n.dismissSummary()
      assert.equal(s.summary, null)
      assert.throws(() => n.stop(), /No session/)

      // Skip with nothing after it is refused; a recurring Now leaves the list (it stays open)
      assert.throws(() => n.skip(), /nothing to skip to/)
      const rec = r.createTask({ parentId: m.id, title: 'Daily', recurrence: 'daily' })
      u.set([rec.id, c.id])
      res = n.completeCurrent()
      assert.deepEqual([res.completed.status, res.state.current?.id], ['todo', c.id])
      s = n.back()
      assert.equal(s.current?.id, rec.id, 'Back puts a recurring item back as Now')

      // Visions can be Now but can't be timed
      u.set([v.id])
      n.start(at(130))
      assert.equal(runningId(), null)
      n.stop(at(131))

      // The pure helpers
      assert.equal(
        sessionActiveSeconds(
          { startedAt: at(0).toISOString(), pausedAt: at(50).toISOString(), pausedSeconds: 600, currentId: null, done: [] },
          at(70).toISOString()
        ),
        40 * 60
      )
      assert.equal(nowSummaryText({ done: [], seconds: 59 }), 'You finished no tasks in 59s')
    } finally {
      ndb.close()
    }
  }

  // ---------- DbLike (Forge #302): the repositories need nothing beyond the small interface ----------
  {
    // A deliberately narrow wrapper, like the phone's sqlite-wasm adapter will be: only exec,
    // prepare().run/get/all and isTransaction. Anything else a repository touched would throw here.
    const raw = new DatabaseSync(':memory:')
    raw.exec('PRAGMA foreign_keys = ON')
    const narrow: DbLike = Object.freeze({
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
    try {
      migrate(narrow)
      assert.equal((narrow.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION)
      const r = new TaskRepository(narrow)
      const v = r.createTask({ title: 'Narrow vision' })
      const p = r.createTask({ parentId: v.id, title: 'P' })
      const m = r.createTask({ parentId: p.id, title: 'M', dailyMinimum: 1 })
      const t = r.createTask({ parentId: m.id, title: 'Daily', recurrence: 'daily' })
      r.addNote(t.id, 'note through DbLike')
      r.completeTask(t.id)
      r.updateTask(m.id, { title: 'M2' })
      assert.equal(r.getTree({ view: 'all' })[0].children[0].children[0].title, 'M2')
      assert.equal(r.getTaskDetail(t.id)!.completions.length, 1)
      assert.ok(r.getToday())
      const time = new TimeRepository(narrow)
      time.start({ taskId: t.id })
      assert.ok(time.getRunning())
      time.stopTimer()
      const up = new UpNextRepository(narrow)
      up.add(m.id)
      assert.equal(up.get().items.length, 1)
      new NowRepository(narrow).start()
      const ideas = new IdeaRepository(narrow)
      const idea = ideas.createIdea({ title: 'Through DbLike', tags: ['phone'] })
      assert.equal(ideas.search({ tag: 'phone' }).total, 1)
      void idea
      const cd = new CountdownRepository(narrow, r)
      cd.create({ rootId: p.id, title: 'Launch' })
      assert.equal(cd.getStatuses().length, 1)
      r.deleteTask(v.id)
      assert.equal(r.listTasks().length, 0)
    } finally {
      raw.close()
    }
  }

  console.log('db-smoke: all checks passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
