// Tests for the read-only calendar module (iCal parsing, recurrence, time zones, feed cache):
//   npm run test:calendar
// Runs in plain Node against a temp folder; downloads are faked, nothing touches the network.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CalendarService, expandEvents, parseIcs, zonedToUtc } from '../src/shared/calendar/index.ts'
import type { CalendarEvent } from '../src/shared/db/index.ts'

const TZ = 'America/Los_Angeles'

const ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Google Inc//Google Calendar 70.9054//EN',
  'X-WR-CALNAME:Matt',
  'X-WR-TIMEZONE:America/Los_Angeles',
  'BEGIN:VTIMEZONE',
  'TZID:America/Los_Angeles',
  'BEGIN:STANDARD',
  'DTSTART:19701101T020000',
  'TZOFFSETFROM:-0700',
  'TZOFFSETTO:-0800',
  'END:STANDARD',
  'END:VTIMEZONE',
  // 1. plain timed event in LA, with a folded, escaped description and an alarm
  'BEGIN:VEVENT',
  'UID:dentist@x',
  'DTSTART;TZID=America/Los_Angeles:20261119T090000',
  'DTEND;TZID=America/Los_Angeles:20261119T100000',
  'SUMMARY:Dentist\\, cleaning',
  'LOCATION:Main St',
  'DESCRIPTION:Line one\\nLine two that is quite long and gets folded by the',
  '  server at 75 octets',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'DESCRIPTION:Alarm text must not leak',
  'TRIGGER:-PT10M',
  'END:VALARM',
  'END:VEVENT',
  // 2. UTC event
  'BEGIN:VEVENT',
  'UID:lunch@x',
  'DTSTART:20261119T200000Z',
  'DTEND:20261119T210000Z',
  'SUMMARY:Lunch',
  'END:VEVENT',
  // 3. single all-day event
  'BEGIN:VEVENT',
  'UID:allday@x',
  'DTSTART;VALUE=DATE:20261120',
  'DTEND;VALUE=DATE:20261121',
  'SUMMARY:Day off',
  'END:VEVENT',
  // 4. multi-day all-day event (Nov 25-27)
  'BEGIN:VEVENT',
  'UID:trip@x',
  'DTSTART;VALUE=DATE:20261125',
  'DTEND;VALUE=DATE:20261128',
  'SUMMARY:Trip',
  'END:VEVENT',
  // 5. weekly Mon/Wed 18:00 across the DST change, with an EXDATE and a moved occurrence
  'BEGIN:VEVENT',
  'UID:gym@x',
  'DTSTART;TZID=America/Los_Angeles:20261005T180000',
  'DTEND;TZID=America/Los_Angeles:20261005T190000',
  'RRULE:FREQ=WEEKLY;WKST=SU;BYDAY=MO,WE',
  'EXDATE;TZID=America/Los_Angeles:20261118T180000',
  'SUMMARY:Gym',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:gym@x',
  'RECURRENCE-ID;TZID=America/Los_Angeles:20261116T180000',
  'DTSTART;TZID=America/Los_Angeles:20261116T193000',
  'DTEND;TZID=America/Los_Angeles:20261116T203000',
  'SUMMARY:Gym (late)',
  'END:VEVENT',
  // 6. daily, COUNT=3
  'BEGIN:VEVENT',
  'UID:pills@x',
  'DTSTART;TZID=America/Los_Angeles:20261119T080000',
  'DURATION:PT15M',
  'RRULE:FREQ=DAILY;COUNT=3',
  'SUMMARY:Pills',
  'END:VEVENT',
  // 7. monthly on the last Friday
  'BEGIN:VEVENT',
  'UID:club@x',
  'DTSTART;TZID=America/Los_Angeles:20260925T190000',
  'DTEND;TZID=America/Los_Angeles:20260925T210000',
  'RRULE:FREQ=MONTHLY;BYDAY=-1FR',
  'SUMMARY:Book club',
  'END:VEVENT',
  // 8. yearly all-day birthday
  'BEGIN:VEVENT',
  'UID:bday@x',
  'DTSTART;VALUE=DATE:19900315',
  'DTEND;VALUE=DATE:19900316',
  'RRULE:FREQ=YEARLY',
  'SUMMARY:Mom birthday',
  'END:VEVENT',
  // 9. weekly with one occurrence cancelled and an UNTIL in UTC
  'BEGIN:VEVENT',
  'UID:class@x',
  'DTSTART;TZID=America/Los_Angeles:20261102T120000',
  'DTEND;TZID=America/Los_Angeles:20261102T130000',
  'RRULE:FREQ=WEEKLY;UNTIL=20261124T075959Z',
  'SUMMARY:Class',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:class@x',
  'RECURRENCE-ID;TZID=America/Los_Angeles:20261109T120000',
  'DTSTART;TZID=America/Los_Angeles:20261109T120000',
  'DTEND;TZID=America/Los_Angeles:20261109T130000',
  'STATUS:CANCELLED',
  'SUMMARY:Class',
  'END:VEVENT',
  // 10. crosses midnight
  'BEGIN:VEVENT',
  'UID:late@x',
  'DTSTART;TZID=America/Los_Angeles:20261120T230000',
  'DTEND;TZID=America/Los_Angeles:20261121T010000',
  'SUMMARY:Late show',
  'END:VEVENT',
  // 11. another zone
  'BEGIN:VEVENT',
  'UID:ny@x',
  'DTSTART;TZID=America/New_York:20261120T120000',
  'DTEND;TZID=America/New_York:20261120T130000',
  'SUMMARY:NY call',
  'END:VEVENT',
  // 12. floating time (uses X-WR-TIMEZONE)
  'BEGIN:VEVENT',
  'UID:float@x',
  'DTSTART:20261121T100000',
  'DTEND:20261121T110000',
  'SUMMARY:Floating',
  'END:VEVENT',
  // 13. cancelled single event
  'BEGIN:VEVENT',
  'UID:gone@x',
  'DTSTART;TZID=America/Los_Angeles:20261119T150000',
  'DTEND;TZID=America/Los_Angeles:20261119T160000',
  'STATUS:CANCELLED',
  'SUMMARY:Cancelled thing',
  'END:VEVENT',
  // 14. daily at 09:00 across the spring-forward change
  'BEGIN:VEVENT',
  'UID:spring@x',
  'DTSTART;TZID=America/Los_Angeles:20270313T090000',
  'DTEND;TZID=America/Los_Angeles:20270313T093000',
  'RRULE:FREQ=DAILY;UNTIL=20270315',
  'SUMMARY:Standup',
  'END:VEVENT',
  // 15. Windows zone name
  'BEGIN:VEVENT',
  'UID:outlook@x',
  'DTSTART;TZID="Eastern Standard Time":20261123T090000',
  'DTEND;TZID="Eastern Standard Time":20261123T100000',
  'SUMMARY:Outlook meeting',
  'END:VEVENT',
  'END:VCALENDAR',
  ''
].join('\r\n')

const cal = parseIcs(ICS)
assert.equal(cal.timeZone, 'America/Los_Angeles')
const range = (from: string, to: string = from): CalendarEvent[] =>
  expandEvents(cal, { from, to, timeZone: TZ, calendarId: 'c1', calendarName: 'Personal' })
const titles = (evs: CalendarEvent[]): string[] => evs.map((e) => e.title)
const find = (evs: CalendarEvent[], title: string): CalendarEvent => {
  const e = evs.find((x) => x.title === title)
  assert.ok(e, `missing ${title} in ${JSON.stringify(titles(evs))}`)
  return e
}

// --- time zone helpers ---
assert.equal(new Date(zonedToUtc({ y: 2026, m: 7, d: 1, hh: 9, mi: 0, ss: 0 }, TZ)).toISOString(), '2026-07-01T16:00:00.000Z')
assert.equal(new Date(zonedToUtc({ y: 2026, m: 12, d: 1, hh: 9, mi: 0, ss: 0 }, TZ)).toISOString(), '2026-12-01T17:00:00.000Z')

// --- Nov 19: timed, UTC, daily COUNT, cancelled ---
const nov19 = range('2026-11-19')
assert.deepEqual(titles(nov19), ['Pills', 'Dentist, cleaning', 'Lunch'])
const dentist = find(nov19, 'Dentist, cleaning')
assert.equal(dentist.startTime, '09:00')
assert.equal(dentist.endTime, '10:00')
assert.equal(dentist.start, '2026-11-19T17:00:00.000Z')
assert.equal(dentist.location, 'Main St')
assert.equal(dentist.description, 'Line one\nLine two that is quite long and gets folded by the server at 75 octets')
assert.equal(dentist.recurring, false)
assert.equal(dentist.calendarName, 'Personal')
assert.equal(find(nov19, 'Lunch').startTime, '12:00')
assert.equal(find(nov19, 'Pills').endTime, '08:15')
assert.equal(find(nov19, 'Pills').recurring, true)

// COUNT=3 → Nov 19, 20, 21 only
assert.deepEqual(range('2026-11-19', '2026-11-25').filter((e) => e.title === 'Pills').map((e) => e.startDate), [
  '2026-11-19',
  '2026-11-20',
  '2026-11-21'
])

// --- all-day ---
const nov20 = range('2026-11-20')
assert.equal(nov20[0].title, 'Day off') // all-day first
assert.equal(nov20[0].allDay, true)
assert.equal(nov20[0].startTime, null)
assert.equal(nov20[0].start, '2026-11-20')
assert.equal(nov20[0].end, '2026-11-21')
assert.equal(nov20[0].endDate, '2026-11-20')
assert.equal(find(nov20, 'NY call').startTime, '09:00') // New York noon = 9am LA
const late = find(nov20, 'Late show')
assert.equal(late.endDate, '2026-11-21')
assert.ok(titles(range('2026-11-21')).includes('Late show')) // still on the board the next day
assert.equal(find(range('2026-11-21'), 'Floating').startTime, '10:00')
const trip = find(range('2026-11-26'), 'Trip')
assert.equal(trip.startDate, '2026-11-25')
assert.equal(trip.endDate, '2026-11-27')
assert.ok(!titles(range('2026-11-28')).includes('Trip'))
assert.ok(!titles(range('2026-11-19')).includes('Cancelled thing'))

// --- weekly across DST, EXDATE, moved occurrence ---
const gym = range('2026-10-26', '2026-11-20').filter((e) => e.title.startsWith('Gym'))
assert.deepEqual(
  gym.map((e) => `${e.startDate} ${e.startTime}`),
  ['2026-10-26 18:00', '2026-10-28 18:00', '2026-11-02 18:00', '2026-11-04 18:00', '2026-11-09 18:00', '2026-11-11 18:00', '2026-11-16 19:30']
)
assert.equal(gym[0].start, '2026-10-27T01:00:00.000Z') // PDT, UTC-7
assert.equal(gym[2].start, '2026-11-03T02:00:00.000Z') // PST, UTC-8
assert.equal(gym[6].title, 'Gym (late)')

// --- monthly last Friday ---
assert.deepEqual(
  range('2026-09-01', '2027-01-31').filter((e) => e.title === 'Book club').map((e) => e.startDate),
  ['2026-09-25', '2026-10-30', '2026-11-27', '2026-12-25', '2027-01-29']
)

// --- yearly all-day ---
const bday = find(range('2027-03-15'), 'Mom birthday')
assert.equal(bday.allDay, true)
assert.equal(bday.id, 'c1:bday@x:2027-03-15')
assert.ok(!titles(range('2027-03-16')).includes('Mom birthday'))

// --- cancelled occurrence + UNTIL (last is Nov 23) ---
assert.deepEqual(
  range('2026-11-01', '2026-12-31').filter((e) => e.title === 'Class').map((e) => e.startDate),
  ['2026-11-02', '2026-11-16', '2026-11-23']
)

// --- spring forward: same local time, different UTC ---
const standup = range('2027-03-12', '2027-03-20').filter((e) => e.title === 'Standup')
assert.deepEqual(standup.map((e) => `${e.startDate} ${e.startTime}`), ['2027-03-13 09:00', '2027-03-14 09:00', '2027-03-15 09:00'])
assert.equal(standup[0].start, '2027-03-13T17:00:00.000Z')
assert.equal(standup[1].start, '2027-03-14T16:00:00.000Z')

// --- Windows zone name ---
assert.equal(find(range('2026-11-23'), 'Outlook meeting').startTime, '06:00')

// ids are unique per occurrence
const many = range('2026-09-01', '2027-03-31')
assert.equal(new Set(many.map((e) => e.id)).size, many.length)

// ---------------------------------------------------------------------------------------------
// CalendarService: config, secret handling, cache, offline
// ---------------------------------------------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), 'forge-desk-cal-'))
const SECRET = 'https://calendar.google.com/calendar/ical/matt%40example.com/private-abc123secret/basic.ics'
try {
  let online = true
  let calls = 0
  const fakeFetch = (async (url: string | URL | Request) => {
    calls++
    if (!online) throw Object.assign(new TypeError(`fetch failed for ${String(url)}`), { cause: { code: 'ENOTFOUND' } })
    if (String(url).includes('missing')) return new Response('nope', { status: 404 })
    return new Response(ICS, { status: 200, headers: { 'content-type': 'text/calendar' } })
  }) as typeof fetch
  let now = new Date('2026-11-19T18:00:00Z')
  const svc = new CalendarService({ dir, fetch: fakeFetch, now: () => now })

  assert.deepEqual(svc.listSources(), [])
  assert.deepEqual(svc.getEvents('2026-11-19'), [])

  // validation
  assert.throws(() => svc.addSource('x', 'not a url'), /not a valid web address/)
  assert.throws(() => svc.addSource('x', 'http://calendar.google.com/x.ics'), /https/)
  assert.throws(() => svc.addSource('x', 'ftp://calendar.google.com/x.ics'), /https/)

  // webcal:// becomes https://; the secret never comes back
  const src = svc.addSource(' Personal ', SECRET.replace('https://', 'webcal://'))
  assert.equal(src.name, 'Personal')
  assert.equal(src.urlHint, 'calendar.google.com/…/basic.ics')
  assert.equal(src.lastFetchedAt, null)
  assert.ok(!JSON.stringify(svc.listSources()).includes('abc123secret'))
  assert.throws(() => svc.addSource('again', SECRET), /already added/)
  const cfg = JSON.parse(readFileSync(join(dir, 'calendars.json'), 'utf8'))
  assert.equal(cfg.calendars[0].url, SECRET) // stored locally so it can be fetched

  // first refresh downloads; getEvents works from the cache
  assert.equal(svc.isStale(), true)
  let sources = await svc.refresh()
  assert.equal(calls, 1)
  assert.equal(sources[0].lastError, null)
  assert.equal(sources[0].lastFetchedAt, now.toISOString())
  assert.equal(svc.isStale(), false)
  assert.deepEqual(titles(svc.getEvents('2026-11-19')), ['Pills', 'Dentist, cleaning', 'Lunch'])
  assert.equal(svc.getEvents('2026-11-19')[0].calendarName, 'Personal')

  // not stale yet → no download unless forced
  await svc.refresh()
  assert.equal(calls, 1)
  await svc.refresh({ force: true })
  assert.equal(calls, 2)

  // offline: keeps the last good copy, records an error without the address
  online = false
  now = new Date('2026-11-19T19:00:00Z')
  sources = await svc.refresh()
  assert.equal(calls, 3)
  assert.equal(sources[0].lastError, 'Network error (ENOTFOUND)')
  assert.equal(sources[0].lastFetchedAt, '2026-11-19T18:00:00.000Z')
  assert.equal(sources[0].lastAttemptAt, now.toISOString())
  assert.equal(svc.getEvents('2026-11-19').length, 3)
  // a fresh service (e.g. the MCP server, or the app after a restart) reads the same cache
  assert.equal(new CalendarService({ dir, fetch: fakeFetch }).getEvents('2026-11-19').length, 3)

  // a second calendar; HTTP errors are reported
  online = true
  const second = svc.addSource('Broken', 'https://example.com/missing/basic.ics')
  sources = await svc.refresh({ force: true })
  assert.match(sources.find((s) => s.id === second.id)!.lastError!, /HTTP 404/)
  assert.equal(sources.find((s) => s.id === src.id)!.lastError, null)
  for (const f of readdirSync(join(dir, 'calendar-cache')))
    assert.ok(!readFileSync(join(dir, 'calendar-cache', f), 'utf8').includes('abc123secret'))

  // rename + remove
  assert.equal(svc.renameSource(src.id, 'Home').name, 'Home')
  assert.equal(svc.getEvents('2026-11-19')[0].calendarName, 'Home')
  svc.removeSource(src.id)
  assert.deepEqual(svc.getEvents('2026-11-19'), [])
  assert.deepEqual(svc.listSources().map((s) => s.name), ['Broken'])
  assert.throws(() => svc.removeSource('nope'), /not found/)

  // range validation
  assert.throws(() => svc.getEvents('2026-11-19', '2026-11-18'), /before/)
  assert.throws(() => svc.getEvents('2026-1-1'), /YYYY-MM-DD/)
  assert.throws(() => svc.getEvents('2026-01-01', '2027-06-01'), /at most/)

  console.log('calendar-smoke: all checks passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
