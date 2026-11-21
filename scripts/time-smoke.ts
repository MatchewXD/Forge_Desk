// Time tracking: timer rules, manual entries, roll-up, reports, CSV, Clockify parsing + import.
//   npm run test:time
// Plain Node against a temporary database (no Electron).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import {
  TaskRepository,
  TimeRepository,
  addDays,
  formatClock,
  formatDuration,
  openDatabase,
  parseClockifyFile,
  parseClockifyRows,
  parseCsv,
  readXlsx,
  toLocalDateString,
  categoryKey,
  fetchClockifyHistory,
  verifyClockifyKey,
  lifetimeMark,
  formatHours,
  CLOCKIFY_NO_PROJECT
} from '../src/shared/db/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-time-'))

/** A local date + "HH:MM" as a Date. */
const at = (date: string, hm: string): Date => new Date(`${date}T${hm}:00`)

try {
  const db = openDatabase(join(dir, 'test.db'))
  const repo = new TaskRepository(db)
  const time = new TimeRepository(db)
  const today = toLocalDateString()
  const yesterday = addDays(today, -1)

  const vision = repo.createTask({ title: 'Studio' })
  const project = repo.createTask({ parentId: vision.id, title: 'Game One' })
  const other = repo.createTask({ parentId: vision.id, title: 'Website' })
  const ms = repo.createTask({ parentId: project.id, title: 'Prototype' })
  const task = repo.createTask({ parentId: ms.id, title: 'Movement' })
  const micro = repo.createTask({ parentId: task.id, title: 'Jump' })
  const task2 = repo.createTask({ parentId: ms.id, title: 'Camera' })

  // ---------- formatting ----------
  assert.equal(formatDuration(40), '40s')
  assert.equal(formatDuration(25 * 60), '25m')
  assert.equal(formatDuration(3600 + 5 * 60), '1h 05m')
  assert.equal(formatClock(65), '1:05')
  assert.equal(formatClock(3600 + 65), '1:01:05')

  // ---------- timer ----------
  assert.equal(time.getRunning(), null)
  assert.equal(time.stopTimer(), null, 'stopping with nothing running is a no-op')
  assert.throws(() => time.startTimer(vision.id), /can't be tracked on a vision/)
  assert.throws(() => time.startTimer(9999), /not found/)

  const t0 = at(yesterday, '09:00')
  const r1 = time.startTimer(task.id, { now: t0 })
  assert.equal(r1.entry.taskId, task.id)
  assert.equal(r1.entry.endedAt, null)
  assert.deepEqual(r1.entry.path, ['Game One', 'Prototype'], 'path from the project down, vision left out')
  assert.equal(r1.task?.title, 'Movement')
  // Starting the same item again changes nothing.
  assert.equal(time.startTimer(task.id, { now: at(yesterday, '09:10') }).entry.id, r1.entry.id)
  // Starting another item stops the first at the same instant.
  const r2 = time.startTimer(micro.id, { now: at(yesterday, '10:00') })
  assert.notEqual(r2.entry.id, r1.entry.id)
  const first = time.getEntry(r1.entry.id)!
  assert.equal(first.endedAt, at(yesterday, '10:00').toISOString())
  assert.equal(first.seconds, 3600)
  assert.equal(time.listEntries().filter((e) => e.endedAt === null).length, 1, 'one timer at a time')
  // The DB refuses a second running entry even if a client bypassed the rule.
  assert.throws(() =>
    db
      .prepare("INSERT INTO time_entries (task_id, started_at, created_at, updated_at) VALUES (?, 'x', 'x', 'x')")
      .run(task2.id)
  )
  const stopped = time.stopTimer(at(yesterday, '10:30'))!
  assert.equal(stopped.id, r2.entry.id)
  assert.equal(stopped.seconds, 1800)
  assert.equal(time.getRunning(), null)

  // Survives a "restart": a new connection sees the running timer.
  time.startTimer(task2.id, { now: new Date(Date.now() - 120_000) })
  {
    const db2 = openDatabase(join(dir, 'test.db'))
    const running = new TimeRepository(db2).getRunning()!
    assert.equal(running.entry.taskId, task2.id)
    assert.ok(running.entry.seconds >= 119 && running.entry.seconds < 200, 'running entry counts up to now')
    db2.close()
  }
  time.stopTimer()

  // ---------- manual entries ----------
  // Relative to now so the test passes at any hour (entries can't end in the future).
  const ago = (min: number): string => new Date(Date.now() - min * 60_000).toISOString()
  const manual = time.addEntry({
    taskId: task.id,
    startedAt: ago(180),
    endedAt: ago(150),
    note: '  forgot the timer  '
  })
  assert.equal(manual.source, 'manual')
  assert.equal(manual.seconds, 1800)
  assert.equal(manual.note, 'forgot the timer')
  assert.throws(
    () => time.addEntry({ taskId: task.id, startedAt: ago(150), endedAt: ago(180) }),
    /after the start/
  )
  assert.throws(
    () =>
      time.addEntry({
        taskId: task.id,
        startedAt: new Date(Date.now() + 3600_000).toISOString(),
        endedAt: new Date(Date.now() + 7200_000).toISOString()
      }),
    /future/
  )
  assert.throws(() => time.addEntry({ taskId: task.id, startedAt: 'nope', endedAt: 'nope' }), /Invalid start/)
  const edited = time.updateEntry(manual.id, { endedAt: ago(135), note: 'longer' })
  assert.equal(edited.seconds, 45 * 60)
  assert.equal(edited.note, 'longer')
  const moved = time.updateEntry(manual.id, { taskId: other.id })
  assert.equal(moved.taskId, other.id)
  time.updateEntry(manual.id, { taskId: task.id })
  const extra = time.addEntry({ taskId: task2.id, startedAt: ago(10), endedAt: ago(5) })
  time.deleteEntry(extra.id)
  assert.throws(() => time.deleteEntry(extra.id), /not found/)
  // Can't set an end on the running timer through an edit.
  const run3 = time.startTimer(task.id)
  assert.throws(() => time.updateEntry(run3.entry.id, { endedAt: new Date().toISOString() }), /Stop the running timer/)
  time.deleteEntry(run3.entry.id)

  // ---------- roll-up on the tree ----------
  // Movement: 1h (timer) + 45m (manual); Jump: 30m; Camera: ~2m (restart check).
  const tree = repo.getTree()
  const find = (id: number): any => {
    const walk = (nodes: any[]): any => {
      for (const n of nodes) {
        if (n.id === id) return n
        const f = walk(n.children)
        if (f) return f
      }
    }
    return walk(tree)
  }
  assert.equal(find(micro.id).trackedSeconds, 1800)
  assert.equal(find(task.id).trackedSeconds, 3600 + 2700 + 1800, 'task = own + micro-task')
  const camera = find(task2.id).trackedSeconds
  assert.ok(camera >= 119 && camera < 200)
  assert.equal(find(ms.id).trackedSeconds, 3600 + 2700 + 1800 + camera)
  assert.equal(find(project.id).trackedSeconds, find(ms.id).trackedSeconds)
  assert.equal(find(vision.id).trackedSeconds, find(project.id).trackedSeconds)
  assert.equal(find(other.id).trackedSeconds, 0)
  // Active/filtered views keep the numbers.
  assert.equal(repo.getTree({ view: 'active', rootId: task.id })[0].trackedSeconds, 3600 + 2700 + 1800)

  // ---------- entries listing ----------
  assert.equal(time.listEntries({ underId: task.id }).length, 3, 'task + its micro-task')
  assert.equal(time.listEntries({ taskId: task.id }).length, 2)
  assert.equal(time.listEntries({ from: today, to: today }).every((e) => toLocalDateString(new Date(e.startedAt)) === today), true)
  assert.equal(time.listEntries({ limit: 1 }).length, 1)

  // ---------- report ----------
  const rep = time.getReport({ from: yesterday, to: today, groupBy: 'day' })
  assert.equal(rep.buckets.length, 2)
  assert.equal(rep.buckets[0].start, yesterday)
  assert.ok(rep.buckets[0].seconds >= 3600 + 1800)
  assert.equal(rep.totalSeconds, rep.buckets.reduce((s, b) => s + b.seconds, 0))
  assert.deepEqual(
    rep.rows.map((r) => [r.title, r.depth]),
    [
      ['Game One', 0],
      ['Prototype', 1],
      ['Movement', 2],
      ['Jump', 3],
      ['Camera', 2]
    ]
  )
  const movementRow = rep.rows.find((r) => r.taskId === task.id)!
  assert.equal(movementRow.ownSeconds, 3600 + 2700)
  assert.equal(movementRow.seconds, 3600 + 2700 + 1800)
  assert.equal(rep.rows[0].seconds, rep.totalSeconds)
  // Week/month buckets cover the whole range, empty ones included.
  const wk = time.getReport({ from: addDays(today, -20), to: today, groupBy: 'week' })
  assert.ok(wk.buckets.length >= 3 && wk.buckets.length <= 4)
  assert.equal(new Date(`${wk.buckets[0].start}T00:00`).getDay(), 1, 'weeks start on Monday')
  const mo = time.getReport({ from: '2026-01-15', to: '2026-03-02', groupBy: 'month' })
  assert.deepEqual(mo.buckets.map((b) => b.start), ['2026-01-01', '2026-02-01', '2026-03-01'])
  // Project filter
  assert.equal(time.getReport({ from: yesterday, to: today, projectId: other.id }).totalSeconds, 0)
  assert.equal(time.getReport({ from: yesterday, to: today, projectId: project.id }).totalSeconds, rep.totalSeconds)
  assert.throws(() => time.getReport({ from: today, to: today, projectId: ms.id }), /not a project/)
  assert.throws(() => time.getReport({ from: today, to: yesterday }), /ends before/)
  assert.throws(() => time.getReport({ from: 'x', to: today }), /Invalid date/)

  // Week summary
  const week = time.getWeekTime(today)
  assert.equal(new Date(`${week.weekStart}T00:00`).getDay(), 1)
  assert.ok(week.todaySeconds >= 119, 'the Camera entry started today (2 minutes ago)')
  assert.equal(week.totalSeconds, week.byProject.reduce((s, p) => s + p.seconds, 0))
  assert.equal(week.byProject[0].title, 'Game One')

  // CSV
  const csv = time.reportCsv({ from: yesterday, to: today })
  const lines = parseCsv(csv)
  assert.deepEqual(lines[0].slice(0, 5), ['Date', 'Start', 'End', 'Duration', 'Hours'])
  assert.equal(lines.length, 1 + rep.entryCount)
  assert.deepEqual(lines[1].slice(0, 8), [yesterday, '09:00', '10:00', '1:00:00', '1.00', 'Game One', 'Prototype', 'Movement'])

  // ---------- Clockify parsing ----------
  const rows = parseCsv(
    '﻿"Project","Client","Description","Task","User","Group","Email","Tags","Billable","Start Date","Start Time","End Date","End Time","Duration (h)","Duration (decimal)"\r\n' +
      '"Game One","Together Forge","Level design, part 2","Movement","Matt","","m@x","art","No","11/03/2026","09:00:00 AM","11/03/2026","10:30:00 AM","01:30:00","1.50"\r\n' +
      '"Website","","Fix ""nav""","","Matt","","m@x","","No","11/03/2026","01:00:00 PM","11/03/2026","01:15:00 PM","00:15:00","0.25"\r\n' +
      '"Old Client Work","ACME","Late night","","Matt","","m@x","","No","11/04/2026","11:30:00 PM","11/05/2026","12:30:00 AM","01:00:00","1.00"\r\n' +
      '"","","No project entry","","Matt","","m@x","","No","11/05/2026","08:00:00 AM","11/05/2026","08:20:00 AM","00:20:00","0.33"\r\n' +
      '"Bad","","Broken","","Matt","","m@x","","No","not a date","","","","",""\r\n'
  )
  assert.equal(rows[1][2], 'Level design, part 2')
  assert.equal(rows[2][2], 'Fix "nav"')
  const parsed = parseClockifyRows(rows)
  assert.equal(parsed.entries.length, 4)
  assert.equal(parsed.warnings.length, 1)
  assert.match(parsed.warnings[0], /Row 6/)
  const [e1, e2, e3, e4] = parsed.entries
  assert.equal(e1.start.getTime(), new Date(2026, 10, 3, 9, 0).getTime(), 'MM/DD/YYYY, 12-hour')
  assert.equal(e1.end.getTime() - e1.start.getTime(), 90 * 60_000)
  assert.equal(e2.start.getHours(), 13)
  assert.equal(e3.end.getTime() - e3.start.getTime(), 3600_000, 'over midnight')
  assert.equal(e4.project, CLOCKIFY_NO_PROJECT)

  // DD/MM/YYYY detected from a day > 12; 24-hour times; duration-only rows.
  const dmy = parseClockifyRows([
    ['Project', 'Description', 'Start Date', 'Start Time', 'Duration (h)'],
    ['P', 'a', '25/10/2026', '14:00', '00:30:00'],
    ['P', 'b', '03/11/2026', '08:15', '01:00:00']
  ])
  assert.equal(dmy.entries[1].start.getTime(), new Date(2026, 10, 3, 8, 15).getTime())
  assert.equal(dmy.entries[0].end.getTime() - dmy.entries[0].start.getTime(), 30 * 60_000)
  assert.throws(() => parseClockifyRows([['Name', 'Hours'], ['x', '1']]), /Detailed report/)

  // .xlsx (shared strings, inline strings, Excel serial date/time)
  const xlsxPath = join(dir, 'clockify.xlsx')
  writeFileSync(
    xlsxPath,
    makeZip({
      'xl/sharedStrings.xml':
        '<sst><si><t>Project</t></si><si><t>Description</t></si><si><t>Start Date</t></si><si><t>Start Time</t></si>' +
        '<si><t>End Date</t></si><si><t>End Time</t></si><si><r><t>Game </t></r><r><t>One</t></r></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c></row>' +
        // 46329 = 2026-11-03; .375 = 09:00, .4375 = 10:30
        '<row r="2"><c r="A2" t="s"><v>6</v></c><c r="B2" t="inlineStr"><is><t>Art &amp; code</t></is></c><c r="C2"><v>46329</v></c><c r="D2"><v>0.375</v></c><c r="E2"><v>46329</v></c><c r="F2"><v>0.4375</v></c></row>' +
        '</sheetData></worksheet>'
    })
  )
  const xrows = readXlsx(makeZip({ 'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="B1" t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>' }))
  assert.deepEqual(xrows, [['', 'x']])
  const fromXlsx = parseClockifyFile(xlsxPath)
  assert.equal(fromXlsx.entries.length, 1)
  assert.equal(fromXlsx.entries[0].project, 'Game One')
  assert.equal(fromXlsx.entries[0].description, 'Art & code')
  assert.equal(fromXlsx.entries[0].start.getTime(), new Date(2026, 10, 3, 9, 0).getTime())
  assert.equal(fromXlsx.entries[0].end.getTime() - fromXlsx.entries[0].start.getTime(), 90 * 60_000)
  const csvPath = join(dir, 'clockify.csv')
  writeFileSync(csvPath, rows.map((r) => r.map((f) => `"${f.replace(/"/g, '""')}"`).join(',')).join('\n'))
  assert.equal(parseClockifyFile(csvPath).entries.length, 4)

  // ---------- Clockify import ----------
  const preview = time.previewClockify('clockify.csv', parsed.entries, parsed.warnings)
  assert.equal(preview.entryCount, 4)
  assert.equal(preview.alreadyImported, 0)
  assert.equal(preview.projects.find((p) => p.name === 'Game One')!.suggestedProjectId, project.id, 'same title suggested')
  assert.equal(preview.projects.find((p) => p.name === 'Old Client Work')!.suggestedProjectId, null)
  assert.equal(preview.from, '2026-11-03')
  assert.equal(preview.projects.find((p) => p.name === 'Game One')!.key, categoryKey('Together Forge', 'Game One'))
  assert.throws(
    () => time.importClockify(parsed.entries, { [categoryKey('Together Forge', 'Game One')]: vision.id }),
    /can't be tracked on a vision/
  )
  const before = time.listEntries().length
  const res = time.importClockify(parsed.entries, {
    [categoryKey('Together Forge', 'Game One')]: project.id,
    [categoryKey('', 'Website')]: other.id,
    [categoryKey('ACME', 'Old Client Work')]: null
  })
  assert.deepEqual(res, { imported: 4, skipped: 0, matchedItems: 1, keptAsImported: 2 })
  assert.equal(time.listEntries().length, before + 4)
  const imported = time.listEntries({ from: '2026-11-03', to: '2026-11-05' })
  const movementImport = imported.find((e) => e.importProject === 'Game One')!
  assert.equal(movementImport.taskId, task.id, 'matched to the item by Clockify task name')
  assert.equal(movementImport.note, 'Level design, part 2')
  assert.equal(movementImport.tags, 'art')
  assert.equal(movementImport.billable, false)
  assert.equal(movementImport.category!.client, 'Together Forge')
  assert.equal(movementImport.source, 'clockify')
  const websiteImport = imported.find((e) => e.importProject === 'Website')!
  assert.equal(websiteImport.taskId, null, 'no task name: no item of its own')
  assert.equal(websiteImport.itemId, other.id, '… but it counts for the item its category is linked to')
  assert.equal(websiteImport.title, 'Website')
  const kept = imported.find((e) => e.importProject === 'Old Client Work')!
  assert.equal(kept.taskId, null)
  assert.equal(kept.title, 'Clockify: Old Client Work')
  // Importing the same export again adds nothing.
  assert.equal(time.previewClockify('clockify.csv', parsed.entries).alreadyImported, 4)
  assert.deepEqual(time.importClockify(parsed.entries, {}), { imported: 0, skipped: 4, matchedItems: 0, keptAsImported: 0 })
  // Imported groups show in reports (not under a project filter).
  const irep = time.getReport({ from: '2026-11-03', to: '2026-11-05', groupBy: 'day' })
  assert.equal(irep.totalSeconds, 90 * 60 + 15 * 60 + 3600 + 20 * 60)
  assert.deepEqual(
    irep.rows.filter((r) => r.taskId === null).map((r) => r.title),
    ['Clockify: Old Client Work', `Clockify: ${CLOCKIFY_NO_PROJECT}`]
  )
  assert.equal(time.getReport({ from: '2026-11-03', to: '2026-11-05', projectId: project.id }).totalSeconds, 90 * 60)

  // ---------- deleting an item keeps its hours ----------
  const doomed = repo.createTask({ parentId: ms.id, title: 'Doomed' })
  const dEntry = time.addEntry({ taskId: doomed.id, startedAt: at(yesterday, '12:00').toISOString(), endedAt: at(yesterday, '12:10').toISOString() })
  repo.deleteTask(doomed.id)
  const orphan = time.getEntry(dEntry.id)!
  assert.equal(orphan.taskId, null)
  assert.equal(orphan.title, '(deleted item)')
  assert.ok(time.getReport({ from: yesterday, to: yesterday }).rows.some((r) => r.title === '(deleted item)'))

  // ---------- work types (Forge #178) ----------
  {
    const types = time.listWorkTypes()
    assert.deepEqual(
      types.map((t) => t.name),
      ['Video editing', 'Website development', 'Game development', 'Writing', 'Art/AI generation', 'Admin', 'Planning']
    )
    const id = (name: string): number => time.listWorkTypes().find((t) => t.name === name)!.id
    const VIDEO = id('Video editing')
    const WEB = id('Website development')
    const WRITING = id('Writing')
    assert.throws(() => time.createWorkType({ name: ' video EDITING ' }), /already a work type/)
    assert.throws(() => time.createWorkType({ name: 'No work type' }), /reserved/)
    assert.throws(() => time.createWorkType({ name: '   ' }), /needs a name/)
    assert.throws(() => time.createWorkType({ name: 'Music', color: 'red' }), /Invalid colour/)
    const music = time.createWorkType({ name: '  Music   production ' })
    assert.equal(music.name, 'Music production')
    assert.match(music.color, /^#[0-9a-f]{6}$/)
    assert.equal(time.listWorkTypes().at(-1)!.id, music.id, 'new work types go last')
    assert.equal(time.updateWorkType(music.id, { name: 'Music', color: '#ABCDEF' }).color, '#abcdef')
    assert.throws(() => time.updateWorkType(music.id, { name: 'Admin' }), /already a work type/)
    assert.equal(time.updateWorkType(music.id, { name: 'music' }).name, 'music', 'renaming to a different case is fine')
    assert.equal(time.moveWorkType(music.id, 0)[0].id, music.id)
    assert.throws(() => time.updateWorkType(9999, { name: 'x' }), /not found/)

    // Items: a project's work type is the default below it; milestones/tasks override; not on visions.
    const studio = repo.createTask({ title: 'Channel' })
    assert.throws(() => repo.updateTask(studio.id, { workTypeId: VIDEO }), /vision has no work type/)
    assert.throws(() => repo.createTask({ title: 'Bad', workTypeId: VIDEO }), /vision has no work type/)
    const yt = repo.createTask({ parentId: studio.id, title: 'YouTube', workTypeId: VIDEO })
    assert.equal(yt.workTypeId, VIDEO)
    assert.throws(() => repo.updateTask(yt.id, { workTypeId: 9999 }), /Work type 9999 not found/)
    const howWins = repo.createTask({ parentId: yt.id, title: 'How Together Forge Wins' })
    const site = repo.createTask({ parentId: howWins.id, title: 'Landing page', workTypeId: WEB })
    const copy = repo.createTask({ parentId: site.id, title: 'Copy' })
    const weForge = repo.createTask({ parentId: yt.id, title: 'Together We Forge', workTypeId: WRITING })
    assert.equal(time.effectiveWorkType(howWins.id)!.name, 'Video editing')
    assert.equal(time.effectiveWorkType(copy.id)!.name, 'Website development', 'inherited from its task')
    assert.equal(time.effectiveWorkType(studio.id), null)
    assert.equal(repo.updateTask(howWins.id, { workTypeId: null }).workTypeId, null)

    // A week two weeks ago, so nothing ends in the future.
    const mon = time.getTimesheet(addDays(today, -14)).weekStart
    const add = (taskId: number, day: number, hm: string, min: number, workTypeId?: number | null): number => {
      const start = at(addDays(mon, day), hm)
      return time.addEntry({
        taskId,
        startedAt: start.toISOString(),
        endedAt: new Date(start.getTime() + min * 60_000).toISOString(),
        workTypeId
      }).id
    }
    add(howWins.id, 0, '09:00', 60) // Video editing (the project's)
    add(site.id, 0, '11:00', 30) // Website development (the task's)
    add(copy.id, 1, '09:00', 15) // Website development (inherited from its task)
    const override = add(site.id, 1, '10:00', 20, WRITING) // Writing (set on the entry)
    add(weForge.id, 2, '09:00', 45) // Writing (the milestone's)
    add(yt.id, 6, '09:00', 10) // Video editing (on the project itself)
    assert.equal(time.getEntry(override)!.workTypeId, WRITING)
    assert.equal(time.getEntry(override)!.workType!.name, 'Writing')
    assert.equal(time.getEntry(override)!.projectId, yt.id)
    assert.throws(() => add(site.id, 3, '09:00', 5, 9999), /Work type 9999 not found/)

    const range = { from: mon, to: addDays(mon, 6), projectId: yt.id }
    const wrep = time.getReport(range)
    assert.deepEqual(
      wrep.byWorkType.map((t) => [t.name, t.seconds / 60]),
      [['Video editing', 70], ['Writing', 65], ['Website development', 45]]
    )
    assert.equal(wrep.byWorkType[0].color, '#e5484d')
    assert.equal(time.getReport({ ...range, workTypeId: WEB }).totalSeconds, 45 * 60)
    assert.deepEqual(
      time.getReport({ ...range, workTypeId: WRITING }).rows.map((r) => [r.title, r.seconds / 60]),
      [['YouTube', 65], ['How Together Forge Wins', 20], ['Landing page', 20], ['Together We Forge', 45]]
    )
    assert.equal(time.getReport({ ...range, workTypeId: null }).totalSeconds, 0)
    assert.throws(() => time.getReport({ ...range, workTypeId: 9999 }), /not found/)
    assert.deepEqual(
      time.listEntries({ from: mon, to: addDays(mon, 6), workTypeId: WEB, limit: 1 }).map((e) => e.title),
      ['Copy'],
      'work-type filter applies before the limit'
    )
    // Milestone totals roll up (the How Together Forge Wins milestone = the sum of its lines).
    const node = (nid: number): { trackedSeconds: number; ownTrackedSeconds: number } => {
      const walk = (ns: ReturnType<typeof repo.getTree>): ReturnType<typeof repo.getTree>[number] | undefined => {
        for (const n of ns) {
          if (n.id === nid) return n
          const f = walk(n.children)
          if (f) return f
        }
      }
      return walk(repo.getTree())!
    }
    assert.deepEqual([node(howWins.id).trackedSeconds / 60, node(howWins.id).ownTrackedSeconds / 60], [60 + 30 + 15 + 20, 60])
    assert.deepEqual([node(yt.id).trackedSeconds / 60, node(yt.id).ownTrackedSeconds / 60], [180, 10])

    // Weekly timesheet: days × projects
    const sheet = time.getTimesheet(addDays(mon, 3))
    assert.equal(sheet.weekStart, mon)
    assert.equal(sheet.days.length, 7)
    const ytRow = sheet.rows.find((r) => r.projectId === yt.id)!
    assert.deepEqual(ytRow.seconds.map((s) => s / 60), [90, 35, 45, 0, 0, 0, 10])
    assert.equal(ytRow.totalSeconds, 180 * 60)
    assert.equal(sheet.totalSeconds, sheet.dayTotals.reduce((a, b) => a + b, 0))
    assert.deepEqual(time.getTimesheet(mon, { workTypeId: WRITING }).rows.map((r) => [r.title, r.seconds.map((s) => s / 60)]), [
      ['YouTube', [0, 20, 45, 0, 0, 0, 0]]
    ])

    // CSV has the effective work type
    const wcsv = parseCsv(time.reportCsv(range))
    const col = wcsv[0].indexOf('Work type')
    assert.ok(col > 0)
    assert.deepEqual(wcsv.slice(1).map((l) => l[col]), [
      'Video editing',
      'Website development',
      'Website development',
      'Writing',
      'Writing',
      'Video editing'
    ])

    // An entry's override can be cleared; the timer can carry one too.
    assert.equal(time.updateEntry(override, { workTypeId: null }).workType!.name, 'Website development')
    assert.equal(time.startTimer(howWins.id, { workTypeId: WEB }).entry.workType!.name, 'Website development')
    assert.equal(time.stopTimer()!.workTypeId, WEB)
    assert.ok(time.getWeekTime(today).byWorkType.some((t) => t.workTypeId === WEB))

    // Deleting a work type makes its items and entries inherit again.
    time.deleteWorkType(WEB)
    assert.equal(repo.getTask(site.id)!.workTypeId, null)
    assert.equal(time.effectiveWorkType(copy.id)!.name, 'Video editing')
    assert.deepEqual(time.getReport(range).byWorkType.map((t) => t.name), ['Video editing', 'Writing'])
    assert.throws(() => time.deleteWorkType(WEB), /not found/)
  }

  // ---------- time categories, free-text timers, lifetime totals, Clockify API (Forge #182) ----------
  {
    const day = addDays(today, -3)
    const tf = repo.createTask({ title: 'Together Forge' })
    const site = repo.createTask({ parentId: tf.id, title: 'TF Website' })
    const videos = repo.createTask({ parentId: tf.id, title: 'TF Videos' })
    const wins = repo.createTask({ parentId: videos.id, title: 'How Together Forge Wins' })

    // Free-text timer: a description plus an item or a client › project.
    assert.throws(() => time.start({ note: 'Just words' }), /Pick an item or a client\/project/)
    assert.throws(() => time.start({ categoryId: 9999 }), /Time category 9999 not found/)
    const f1 = time.start({ client: 'Together Forge', project: 'Reviews', note: '  Reviewing new Forge Desk features ' }, at(day, '09:00'))
    assert.equal(f1.entry.note, 'Reviewing new Forge Desk features')
    assert.equal(f1.entry.taskId, null)
    assert.equal(f1.entry.itemId, null)
    assert.equal(f1.entry.category!.label, 'Together Forge › Reviews')
    assert.equal(f1.entry.title, 'Together Forge › Reviews')
    assert.equal(f1.task, null)
    const reviewsId = f1.entry.categoryId!
    // Same client › project (any case) and description: nothing changes.
    assert.equal(time.start({ client: 'together forge', project: 'REVIEWS', note: 'Reviewing new Forge Desk features' }, at(day, '09:05')).entry.id, f1.entry.id)
    assert.equal(time.start({ categoryId: reviewsId }, at(day, '09:06')).entry.id, f1.entry.id, 'no description = keep going')
    // A new description starts a new entry (the first one stops at that instant).
    const f2 = time.start({ categoryId: reviewsId, note: 'Writing feedback' }, at(day, '09:30'))
    assert.notEqual(f2.entry.id, f1.entry.id)
    assert.equal(time.getEntry(f1.entry.id)!.seconds, 30 * 60)
    // An item with a description; the item again without one is a no-op; another description = new entry.
    const f3 = time.start({ taskId: wins.id, note: 'Editing' }, at(day, '10:00'))
    assert.equal(time.getEntry(f2.entry.id)!.seconds, 30 * 60)
    assert.equal(time.start({ taskId: wins.id }, at(day, '10:10')).entry.id, f3.entry.id)
    assert.equal(time.startTimer(wins.id, { now: at(day, '10:15') }).entry.id, f3.entry.id)
    const f4 = time.start({ taskId: wins.id, note: 'Color grading' }, at(day, '11:00'))
    assert.notEqual(f4.entry.id, f3.entry.id)
    time.stopTimer(at(day, '11:30'))
    // Item and category together: the item wins for roll-up, the category still groups it.
    const both = time.addEntry({
      taskId: wins.id,
      categoryId: reviewsId,
      startedAt: at(day, '12:00').toISOString(),
      endedAt: at(day, '12:15').toISOString()
    })
    assert.equal(both.itemId, wins.id)
    assert.equal(both.category!.id, reviewsId)

    // Manual entries on a category only; an entry needs one or the other.
    const catOnly = time.addEntry({ categoryId: reviewsId, startedAt: at(day, '13:00').toISOString(), endedAt: at(day, '14:00').toISOString(), note: 'Notes' })
    assert.equal(catOnly.itemId, null)
    assert.throws(
      () => time.addEntry({ startedAt: at(day, '13:00').toISOString(), endedAt: at(day, '14:00').toISOString() }),
      /needs an item or a client\/project/
    )
    assert.throws(() => time.updateEntry(f3.entry.id, { taskId: null }), /needs an item or a client\/project/)
    assert.equal(time.updateEntry(both.id, { taskId: null }).itemId, null, 'a category is enough')
    time.updateEntry(both.id, { taskId: wins.id })

    // Categories: one per client › project (case-insensitive), renamable, linkable to any timer-level item.
    const reviews = time.listCategories().find((c) => c.id === reviewsId)!
    assert.deepEqual([reviews.client, reviews.name, reviews.source, reviews.entryCount, reviews.seconds / 60], ['Together Forge', 'Reviews', 'manual', 4, 30 + 30 + 15 + 60])
    assert.equal(time.createCategory({ client: ' together  forge', name: 'reviews' }).id, reviewsId)
    const spare = time.createCategory({ client: 'Together Forge', name: 'Spare' })
    assert.throws(() => time.updateCategory(spare.id, { name: 'REVIEWS' }), /already a category/)
    assert.throws(() => time.updateCategory(spare.id, { name: '  ' }), /needs a name/)
    assert.throws(() => time.updateCategory(spare.id, { taskId: tf.id }), /can't be tracked on a vision/)
    assert.throws(() => time.deleteCategory(reviewsId), /has 4 time entries/)
    time.deleteCategory(spare.id)
    assert.equal(time.getCategory(spare.id), null)

    // Unlinked: the hours are in reports under the category's label, not on any item.
    const range = { from: day, to: day }
    const before = time.getReport(range)
    assert.ok(before.rows.some((r) => r.taskId === null && r.title === 'Together Forge › Reviews' && r.seconds === 120 * 60))
    // Linking rolls every entry of the category up to the item (and its parents).
    const linked = time.updateCategory(reviewsId, { taskId: site.id })
    assert.deepEqual([linked.taskId, linked.linkedTitle, linked.linkedPath], [site.id, 'TF Website', []])
    const tnode = (nid: number): { trackedSeconds: number; ownTrackedSeconds: number } => {
      const walk = (ns: ReturnType<typeof repo.getTree>): ReturnType<typeof repo.getTree>[number] | undefined => {
        for (const n of ns) {
          if (n.id === nid) return n
          const f = walk(n.children)
          if (f) return f
        }
      }
      return walk(repo.getTree())!
    }
    assert.equal(tnode(site.id).trackedSeconds, 120 * 60, 'category-only entries count for the linked item')
    assert.equal(tnode(wins.id).trackedSeconds, (60 + 30 + 15) * 60)
    assert.equal(tnode(tf.id).trackedSeconds, (120 + 105) * 60, 'vision = website + videos')
    assert.equal(time.listEntries({ taskId: site.id }).length, 3)
    assert.equal(time.listEntries({ underId: tf.id }).length, 6)
    assert.equal(time.listEntries({ categoryId: reviewsId }).length, 4)
    const after = time.getReport(range)
    assert.ok(!after.rows.some((r) => r.title === 'Together Forge › Reviews'))
    assert.equal(after.rows.find((r) => r.taskId === site.id)!.seconds, 120 * 60)
    assert.equal(after.totalSeconds, before.totalSeconds)

    // CSV has the client, category, tags and billable columns.
    const ccsv = parseCsv(time.reportCsv(range))
    const h = ccsv[0]
    assert.deepEqual(h.slice(-4), ['Client', 'Category', 'Tags', 'Billable'])
    const notes = ccsv.find((l) => l[h.indexOf('Note')] === 'Notes')!
    assert.deepEqual([notes[h.indexOf('Project')], notes[h.indexOf('Item')], notes[h.indexOf('Client')], notes[h.indexOf('Category')]], [
      'TF Website',
      'TF Website',
      'Together Forge',
      'Reviews'
    ])

    // Lifetime totals: vision › project › milestone, and Clockify client › project.
    const life = time.getLifetime()
    const tfLife = life.visions.find((v) => v.taskId === tf.id)!
    assert.equal(tfLife.seconds, (120 + 105) * 60)
    assert.deepEqual(tfLife.children.map((c) => [c.title, c.seconds / 60]), [['TF Website', 120], ['TF Videos', 105]])
    assert.deepEqual(tfLife.children[1].children.map((c) => c.title), ['How Together Forge Wins'])
    assert.equal(tfLife.entryCount, 6)
    assert.equal(life.totalSeconds, time.listEntries().reduce((s, e) => s + e.seconds, 0))
    const tfClient = life.clients.find((c) => c.client === 'Together Forge')!
    assert.deepEqual(tfClient.projects.map((p) => p.name), ['Reviews', 'Game One'])
    assert.equal(tfClient.projects[0].seconds, 135 * 60, 'client view counts every entry of the category')
    assert.ok(life.unlinked.some((u) => u.title === 'Clockify: Old Client Work'))
    assert.ok(life.firstAt !== null && life.firstAt <= tfLife.firstAt!)

    // Rewarding marks
    assert.deepEqual(lifetimeMark(0), { reached: null, next: 1, progress: 0 })
    assert.deepEqual(lifetimeMark(132 * 3600), { reached: 100, next: 250, progress: 32 / 150 })
    assert.equal(lifetimeMark(20000 * 3600).progress, 1)
    assert.equal(formatHours(132.4 * 3600), '132h')
    assert.equal(formatHours(12.34 * 3600), '12.3h')
    assert.equal(formatHours(90 * 60), '1h 30m')

    // Clockify categories from the import: the one-at-a-time linking screen suggests a same-titled item.
    const oldCat = time.listCategories().find((c) => c.name === 'Old Client Work')!
    assert.deepEqual([oldCat.client, oldCat.source, oldCat.taskId, oldCat.suggestedTaskId], ['ACME', 'clockify', null, null])
    const acme = repo.createTask({ parentId: vision.id, title: 'Old Client Work' })
    assert.equal(time.getCategory(oldCat.id)!.suggestedTaskId, acme.id)
    time.updateCategory(oldCat.id, { taskId: acme.id })
    const irep2 = time.getReport({ from: '2026-11-03', to: '2026-11-05' })
    assert.equal(irep2.rows.find((r) => r.taskId === acme.id)!.seconds, 3600)
    assert.ok(!irep2.rows.some((r) => r.title === 'Clockify: Old Client Work'))
    // Re-importing keeps links that the mapping leaves out; the preview suggests the current link.
    assert.equal(time.previewClockify('again', parsed.entries).projects.find((p) => p.name === 'Old Client Work')!.suggestedProjectId, acme.id)
    time.importClockify(parsed.entries, {})
    assert.equal(time.getCategory(oldCat.id)!.taskId, acme.id)

    // Clockify API: full history over GET requests with the X-Api-Key header (fake fetch, no network).
    const KEY = 'abcDEF1234567890abcdef12'
    const calls: { url: string; init?: RequestInit }[] = []
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    const e1 = parsed.entries[0]
    const fakeFetch = (async (url: string | URL, init?: RequestInit): Promise<Response> => {
      const u = String(url)
      calls.push({ url: u, init })
      if ((init?.headers as Record<string, string>)['X-Api-Key'] !== KEY) return json({ message: 'nope' }, 401)
      const path = u.replace('https://api.clockify.me/api/v1', '')
      if (path === '/user') return json({ id: 'u1', name: 'Matt' })
      if (path === '/workspaces') return json([{ id: 'w1', name: 'Mine' }])
      if (path.startsWith('/workspaces/w1/projects')) return json([{ id: 'p9', name: 'Arc Raiders: DPS Guide', clientName: 'MatchewXD Game Guides' }])
      if (path.startsWith('/workspaces/w1/tags')) return json([{ id: 't1', name: 'editing' }])
      if (path.startsWith('/workspaces/w1/user/u1/time-entries')) {
        return json([
          // The same entry as the CSV row (hydrated): skipped as already imported.
          {
            id: 'a1',
            description: e1.description,
            billable: false,
            project: { name: 'Game One', clientName: 'Together Forge' },
            task: { name: 'Movement' },
            tags: [{ name: 'art' }],
            timeInterval: { start: e1.start.toISOString(), end: e1.end.toISOString() }
          },
          // Not hydrated: names come from the project and tag lists.
          {
            id: 'a2',
            description: 'Recording',
            billable: true,
            projectId: 'p9',
            tagIds: ['t1'],
            timeInterval: { start: '2026-10-01T16:00:00Z', end: '2026-10-01T18:30:00Z' }
          },
          { id: 'a3', description: 'still running', timeInterval: { start: '2026-11-01T16:00:00Z', end: null } }
        ])
      }
      return json({}, 404)
    }) as typeof fetch
    await assert.rejects(fetchClockifyHistory('not a key!', { fetch: fakeFetch }), /doesn't look like a Clockify API key/)
    await assert.rejects(
      fetchClockifyHistory('wrongKEY1234567890abcdef', { fetch: fakeFetch }),
      (err: Error) => /refused the API key \(401\)/.test(err.message) && !err.message.includes('wrongKEY')
    )
    assert.equal(await verifyClockifyKey(KEY, { fetch: fakeFetch }), 'Matt')
    calls.length = 0
    const api = await fetchClockifyHistory(` ${KEY} `, { fetch: fakeFetch })
    assert.ok(calls.every((c) => c.init?.method === 'GET' && !c.url.includes(KEY)), 'GET only, key never in a URL')
    assert.equal(api.entries.length, 2)
    assert.match(api.warnings.join(' '), /1 running timer skipped/)
    assert.match(api.source, /Matt/)
    const dps = api.entries[1]
    assert.deepEqual([dps.client, dps.project, dps.tags, dps.billable, dps.description], ['MatchewXD Game Guides', 'Arc Raiders: DPS Guide', 'editing', true, 'Recording'])
    const apiPreview = time.previewClockify(api.source, api.entries, api.warnings)
    assert.equal(apiPreview.alreadyImported, 1, 'the same entry from the CSV is recognised')
    assert.deepEqual(time.importClockify(api.entries, {}), { imported: 1, skipped: 1, matchedItems: 0, keptAsImported: 1 })
    const dpsEntry = time.listEntries({ from: '2026-10-01', to: '2026-10-01' })[0]
    assert.deepEqual([dpsEntry.seconds, dpsEntry.billable, dpsEntry.tags, dpsEntry.title], [9000, true, 'editing', 'Clockify: Arc Raiders: DPS Guide'])
    const guides = time.getLifetime().clients.find((c) => c.client === 'MatchewXD Game Guides')!
    assert.deepEqual(guides.projects.map((p) => [p.name, p.seconds / 3600]), [['Arc Raiders: DPS Guide', 2.5]])
    assert.deepEqual(time.importClockify(api.entries, {}), { imported: 0, skipped: 2, matchedItems: 0, keptAsImported: 0 }, 're-runnable')
  }

  db.close()
  console.log('time-smoke: all checks passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

/** A minimal zip (deflated entries) for the .xlsx reader test. */
function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name)
    const data = deflateRawSync(Buffer.from(text))
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(text.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(text.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBuf, data)
    centrals.push(central, nameBuf)
    offset += 30 + nameBuf.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}
