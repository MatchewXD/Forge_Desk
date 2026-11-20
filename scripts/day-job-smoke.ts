// Day job timer (Forge #198): auto-start + backdating, days off, no second start, takeover, the
// 11 PM cutoff and its Brief flag, the calendar rule, "only stops by hand", reports and set_timer_start.
//   npm run test:time (runs after time-smoke.ts)
// Plain Node against a temporary database, with a fake clock (every call gets its `now`).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DayJobRepository,
  DayJobRunningError,
  NowRepository,
  TaskRepository,
  TimeRepository,
  UpNextRepository,
  decideWorkDay,
  normalizeDayJobSettings,
  wakingSecondsPerDay,
  openDatabase,
  type CalendarEvent
} from '../src/shared/db/index.ts'
import { dayJobCard } from '../src/shared/brief/cards.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-dayjob-'))

/** A local date + "HH:MM" as a Date. */
const at = (date: string, hm: string): Date => new Date(`${date}T${hm}:00`)
const iso = (date: string, hm: string): string => at(date, hm).toISOString()

// Fixed dates in the past (Nov 2026): Mon 9, Tue 10, Wed 11, Thu 12, Fri 13, Sat 14, Thu 5, Tue 17.
const MON = '2026-11-09'
const TUE = '2026-11-10'
const WED = '2026-11-11'
const THU = '2026-11-12'
const FRI = '2026-11-13'
const SAT = '2026-11-14'
const THU_BEFORE = '2026-11-05'
const NEXT_TUE = '2026-11-17'

try {
  // ---------- pure helpers ----------
  const defaults = normalizeDayJobSettings({})
  assert.deepEqual(defaults.workDays, [2, 4, 5, 6], 'default work days: Tue, Thu, Fri, Sat')
  assert.equal(defaults.startTime, '06:00')
  assert.equal(defaults.cutoffTime, '23:00')
  assert.equal(normalizeDayJobSettings({ startTime: 'nope', workDays: [9, 1] }).startTime, '06:00')
  assert.deepEqual(normalizeDayJobSettings({ workDays: [9, 1] }).workDays, [1])
  assert.equal(wakingSecondsPerDay(defaults), 16 * 3600, '6 AM to 10 PM = 16 h')
  assert.equal(decideWorkDay(TUE, defaults, null).workDay, true)
  assert.equal(decideWorkDay(MON, defaults, null).workDay, false)
  const workEvent = (date: string): Pick<CalendarEvent, 'title' | 'startDate' | 'endDate'> => ({ title: ' Work ', startDate: date, endDate: date })
  // With "Work" events, the calendar decides: Wednesday (not in the list) is a work day, Tuesday without one is off.
  assert.deepEqual(decideWorkDay(WED, defaults, [workEvent(WED)]), { date: WED, workDay: true, source: 'calendar' })
  assert.equal(decideWorkDay(TUE, defaults, [workEvent(WED)]).workDay, false, 'a work weekday with no Work event = time off')
  assert.equal(decideWorkDay(TUE, defaults, [{ title: 'Dentist', startDate: TUE, endDate: TUE }]).source, 'weekdays')
  assert.equal(decideWorkDay(WED, { ...defaults, useCalendar: false }, [workEvent(WED)]).workDay, false)

  const db = openDatabase(join(dir, 'test.db'))
  const repo = new TaskRepository(db)
  const time = new TimeRepository(db)
  const life = repo.createTask({ title: 'Life' })
  const job = repo.createTask({ parentId: life.id, title: 'Day job' })
  const tf = repo.createTask({ parentId: null, title: 'Together Forge' })
  const desk = repo.createTask({ parentId: tf.id, title: 'Forge Desk' })
  const ms = repo.createTask({ parentId: desk.id, title: 'Features' })
  const feature = repo.createTask({ parentId: ms.id, title: 'Day job timer' })

  let calendarEvents: CalendarEvent[] = []
  let calendarSources: unknown[] = []
  const calendar = { listSources: () => calendarSources, getEvents: () => calendarEvents }
  const dayJob = new DayJobRepository(db, time, { calendar })

  // ---------- off until there is a day-job item ----------
  // The default item is #197; this database has no "Day job" item 197, so nothing happens.
  assert.equal(dayJob.item(), null)
  assert.deepEqual(dayJob.tick(at(TUE, '09:30')), { started: null, backdated: null, capped: null, tookOverFrom: null, note: null })
  assert.equal(time.getRunning(at(TUE, '09:30')), null)

  dayJob.saveSettings({ taskId: job.id })
  assert.equal(dayJob.item()?.id, job.id)
  assert.equal(dayJob.business()?.id, tf.id, 'business root defaults to the Together Forge vision')
  assert.throws(() => dayJob.saveSettings({ taskId: life.id }), /vision/)
  assert.throws(() => dayJob.saveSettings({ startTime: '25:00' }), /Invalid start time/)
  assert.throws(() => dayJob.saveSettings({ startTime: '23:30' }), /cutoff time must be after/)

  // ---------- asleep at 6:00, app opened at 9:30 on a work day → the entry starts at 6:00 ----------
  const r1 = dayJob.tick(at(TUE, '09:30'))
  assert.ok(r1.started, 'started on a work day')
  const run1 = time.getRunning(at(TUE, '09:30'))!
  assert.equal(run1.entry.startedAt, iso(TUE, '06:00'), 'backdated to 6:00 AM')
  assert.equal(run1.entry.taskId, job.id)
  assert.equal(run1.dayJob, true)
  assert.match(r1.note ?? '', /backdated/)
  assert.equal(dayJob.tick(at(TUE, '09:31')).started, null, 'the same day is decided once')

  // ---------- it only stops by hand ----------
  assert.throws(() => time.startTimer(feature.id, { now: at(TUE, '10:00') }), DayJobRunningError)
  assert.throws(() => time.start({ project: 'Reviews', note: 'x' }, at(TUE, '10:00')), /day-job timer is running/)
  assert.equal(time.getRunning(at(TUE, '10:00'))!.entry.id, run1.entry.id, 'still the day job')
  // The Now page's "timer follows Now" leaves it alone, and so does Pause.
  const upNext = new UpNextRepository(db)
  upNext.add(feature.id)
  const nowPage = new NowRepository(db)
  nowPage.start(at(TUE, '10:01'))
  assert.equal(time.getRunning(at(TUE, '10:01'))!.dayJob, true, 'Get started does not replace the day-job timer')
  nowPage.pause(at(TUE, '10:02'))
  assert.equal(time.getRunning(at(TUE, '10:02'))!.dayJob, true, 'Pause does not stop the day-job timer')
  nowPage.stop(at(TUE, '10:03'))
  upNext.remove(feature.id)

  // ---------- stopped by hand, then the app restarts → no second start ----------
  const stopped = time.stopTimer(at(TUE, '17:20'))!
  assert.equal(stopped.id, run1.entry.id)
  assert.equal(new DayJobRepository(db, time, { calendar }).tick(at(TUE, '17:30')).started, null, 'no second start after a restart')
  // Even if the remembered day were lost, a finished day-job entry today blocks a new start.
  db.prepare("DELETE FROM app_settings WHERE key = 'dayjob.state'").run()
  const again = dayJob.tick(at(TUE, '18:00'))
  assert.equal(again.started, null)
  assert.match(again.note ?? '', /already stopped/)
  // A business timer after the day job is fine.
  time.startTimer(feature.id, { now: at(TUE, '18:00') })
  time.stopTimer(at(TUE, '19:00'))

  // ---------- a day off → nothing ----------
  assert.equal(dayJob.tick(at(MON, '09:30')).started, null, 'Monday is a day off')
  assert.equal(time.getRunning(at(MON, '09:30')), null)
  // Before the start time nothing happens either.
  assert.equal(dayJob.tick(at(THU, '05:30')).started, null)

  // ---------- a business timer running at 6:00 → the day job takes over at 6:00 ----------
  // Wednesday evening: business time (day off).
  time.addEntry({ taskId: feature.id, startedAt: iso(WED, '19:00'), endedAt: iso(WED, '21:00') }, at(WED, '21:00'))
  time.startTimer(feature.id, { now: at(THU, '05:30') })
  const r2 = dayJob.tick(at(THU, '06:00'))
  assert.ok(r2.started && r2.tookOverFrom)
  const biz = time.getEntry(r2.tookOverFrom!)!
  assert.equal(biz.endedAt, iso(THU, '06:00'), 'the business timer stops at 6:00')
  assert.equal(time.getRunning(at(THU, '06:00'))!.entry.startedAt, iso(THU, '06:00'))

  // ---------- 11 PM cap: stopped at the last PC activity, flagged for the Brief ----------
  assert.equal(dayJob.tick(at(THU, '22:59')).capped, null, 'not before the cutoff')
  const r3 = dayJob.tick(at(THU, '23:00'), { lastActivityAt: iso(THU, '21:15') })
  assert.ok(r3.capped)
  const capped = time.getEntry(r3.capped!)!
  assert.equal(capped.endedAt, iso(THU, '21:15'), 'stopped at the last activity')
  let status = dayJob.getStatus(at(FRI, '05:00'))
  assert.equal(status.flags.length, 1)
  assert.equal(status.flags[0].reason, 'activity')

  // App closed all night on Friday (no activity known): Saturday morning the Friday entry stops at 11 PM,
  // and Saturday's starts at 6:00.
  dayJob.tick(at(FRI, '06:30'))
  assert.equal(time.getRunning(at(FRI, '06:30'))!.entry.startedAt, iso(FRI, '06:00'))
  db.prepare("DELETE FROM app_settings WHERE key = 'dayjob.lastActivityAt'").run()
  const r4 = dayJob.tick(at(SAT, '07:00'), { lastActivityAt: null })
  assert.ok(r4.capped && r4.started)
  assert.equal(time.getEntry(r4.capped!)!.endedAt, iso(FRI, '23:00'), 'no activity known → the cutoff time')
  assert.equal(time.getRunning(at(SAT, '07:00'))!.entry.startedAt, iso(SAT, '06:00'))
  status = dayJob.getStatus(at(SAT, '07:00'))
  assert.equal(status.flags.length, 2)
  assert.equal(status.flags.find((f) => f.entryId === r4.capped)!.reason, 'cutoff')
  // Activity stored by the app counts too, and recordActivity only moves forward.
  dayJob.recordActivity(at(SAT, '08:00'))
  dayJob.recordActivity(at(SAT, '07:00'))
  assert.equal(dayJob.getLastActivity(), iso(SAT, '08:00'))

  // The Brief card: this week's split and the flags.
  const week = dayJob.getWeek(SAT, at(SAT, '12:00'))!
  assert.equal(week.running, true)
  const card = dayJobCard.build({ since: iso(MON, '00:00'), now: at(SAT, '12:00'), today: SAT, tasks: repo, watch: null as never, website: null, dayJob: week })!
  assert.match(card.summary, /^Day job this week: \d+(\.\d)? h · Together Forge: 3.5 h$/)
  assert.equal(card.lines.filter((l) => l.tone === 'danger').length, 2, 'both capped entries are flagged')
  assert.equal(dayJobCard.build({ since: '', now: new Date(), today: SAT, tasks: repo, watch: null as never, website: null, dayJob: null }), null)

  // Fixing the end time clears the flag; "It's right" dismisses one.
  time.updateEntry(r3.capped!, { endedAt: iso(THU, '17:45') }, at(SAT, '12:00'))
  status = dayJob.getStatus(at(SAT, '12:00'))
  assert.deepEqual(status.flags.map((f) => f.entryId), [r4.capped])
  assert.equal(dayJob.dismissFlag(r4.capped!).flags.length, 0)
  time.stopTimer(at(SAT, '16:00'))

  // ---------- report: day job vs business, waking-hours share, running total ----------
  const rep = dayJob.getReport({ groupBy: 'week', periods: 2 }, at(SAT, '18:00'))
  assert.equal(rep.buckets.length, 2)
  const wk = rep.buckets[1]
  assert.equal(wk.start, MON)
  assert.equal(wk.end, SAT, 'the current week counts up to today')
  // Tue 6:00-17:20 (11h20) + Thu 6:00-17:45 (11h45) + Fri 6:00-23:00 (17h) + Sat 6:00-16:00 (10h) = 50h05
  assert.equal(wk.dayJobSeconds, (11 * 60 + 20 + 11 * 60 + 45 + 17 * 60 + 10 * 60) * 60)
  // Business: Tue 18-19 (1h) + Wed 19-21 (2h) + Thu 5:30-6:00 (30m)
  assert.equal(wk.businessSeconds, 3.5 * 3600)
  assert.equal(wk.workDays, 4)
  assert.equal(wk.wakingSeconds, 6 * 16 * 3600)
  assert.ok(Math.abs(wk.share - wk.dayJobSeconds / wk.wakingSeconds) < 1e-9)
  assert.equal(rep.lifetime.dayJobSeconds, wk.dayJobSeconds)
  assert.equal(rep.lifetime.since, iso(TUE, '06:00'))
  assert.equal(dayJob.getReport({ groupBy: 'month' }, at(SAT, '18:00')).buckets.length, 6)
  // Day-job time never counts toward Together Forge totals.
  const tree = repo.getTree({ view: 'all' })
  const tfNode = tree.find((n) => n.id === tf.id)!
  assert.equal(tfNode.trackedSeconds, 3.5 * 3600)
  const split = dayJob.getSplit(MON, SAT, at(SAT, '18:00'))
  assert.equal(split.dayJobSeconds, wk.dayJobSeconds)
  assert.equal(split.businessSeconds, wk.businessSeconds)

  // ---------- other time tracked after 6:00 → he was at his desk, no auto-start ----------
  time.addEntry({ taskId: feature.id, startedAt: iso(THU_BEFORE, '06:30'), endedAt: iso(THU_BEFORE, '08:00') }, at(THU_BEFORE, '08:00'))
  const r5 = dayJob.tick(at(THU_BEFORE, '09:00'))
  assert.equal(r5.started, null)
  assert.match(r5.note ?? '', /Not started/)

  // ---------- started by hand from chat at 7:03 → the backdate rule moves it to 6:00 ----------
  time.startTimer(job.id, { now: at(NEXT_TUE, '07:03'), note: 'real start was 6:00' })
  const r6 = dayJob.tick(at(NEXT_TUE, '07:04'))
  assert.ok(r6.backdated)
  assert.equal(time.getRunning(at(NEXT_TUE, '07:04'))!.entry.startedAt, iso(NEXT_TUE, '06:00'))

  // ---------- set_timer_start: "I actually left at 5:45" ----------
  const fixed = time.setStart(null, '05:45', at(NEXT_TUE, '08:00'))
  assert.equal(fixed.startedAt, iso(NEXT_TUE, '05:45'))
  assert.throws(() => time.setStart(null, '09:00', at(NEXT_TUE, '08:00')), /future/)
  assert.throws(() => time.setStart(null, '25:00', at(NEXT_TUE, '08:00')), /Invalid/)
  // With stopDayJob the business timer replaces it (the app's "Yes, stop it").
  time.startTimer(feature.id, { now: at(NEXT_TUE, '18:00'), stopDayJob: true })
  assert.equal(time.getEntry(fixed.id)!.endedAt, iso(NEXT_TUE, '18:00'))
  assert.equal(time.getRunning(at(NEXT_TUE, '18:00'))!.dayJob, false)
  time.stopTimer(at(NEXT_TUE, '18:30'))

  // ---------- the calendar rule, through the repository ----------
  calendarSources = [{ id: 'x' }]
  calendarEvents = [{ ...workEvent(WED), id: 'w', calendarId: 'x', calendarName: 'G', location: null, description: null, allDay: true, startTime: null, endTime: null, start: WED, end: WED, recurring: false }]
  assert.deepEqual(dayJob.workDay(WED), { date: WED, workDay: true, source: 'calendar' })
  assert.equal(dayJob.workDay(TUE).workDay, false, 'calendar in use and no Work event on Tuesday')
  calendarSources = []
  assert.equal(dayJob.workDay(TUE).source, 'weekdays', 'no calendar → weekday list')

  // ---------- switched off → no auto-start, no guard ----------
  dayJob.saveSettings({ enabled: false })
  assert.equal(dayJob.tick(at('2026-11-19', '09:00')).started, null)
  time.startTimer(job.id, { now: at('2026-11-19', '09:00') })
  assert.equal(time.getRunning(at('2026-11-19', '09:00'))!.dayJob, false)
  time.startTimer(feature.id, { now: at('2026-11-19', '09:10') }) // not refused while off
  time.stopTimer(at('2026-11-19', '09:20'))

  db.close()
  console.log('day-job smoke test passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
