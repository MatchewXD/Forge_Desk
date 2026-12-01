// Test of the phone's Watch later tab, PC side (Forge #361), against a temp database and the real
// Supabase migrations on PGlite (scripts/supabase-pglite.ts; no network). Part of `npm run test:watch`.
// Covers: the snapshot (Matt's order, only the list's fields: no description / summary text / Patreon
// feed link, thumbnails from i.ytimg.com only); publishing it only when it changed (or every 10 min); a
// phone "Mark watched" running through WatchRepository.watchLaterWatched (watched + off the list +
// republished); a re-delivered command never running twice; a video already watched on the PC (done)
// or gone (failed, with the reason); nothing at all while sync is off.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WatchLaterRemote, WatchRepository, openDatabase, type FeedVideo, type RemoteWatchLaterItem, type WatchLaterCommand } from '../src/shared/db/index.ts'
import { createFakeSupabase } from './supabase-pglite.ts'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const dir = mkdtempSync(join(tmpdir(), 'forge-watch-later-remote-'))
const db = openDatabase(join(dir, 'w.db'))
const watch = new WatchRepository(db)
const CH = 'UC' + 'y'.repeat(22)
const t0 = new Date('2026-11-27T12:00:00Z')
const vid = (id: string, title: string, hoursAfter: number): FeedVideo => ({
  videoId: id,
  title,
  description: 'A long description that never leaves the PC',
  url: `https://www.youtube.com/watch?v=${id}`,
  thumbnailUrl: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
  publishedAt: new Date(t0.getTime() + hoursAfter * 3_600_000).toISOString(),
  isShort: false
})
watch.addChannel({ channelId: CH, title: 'Based Camp', url: 'https://www.youtube.com/@x' }, [], t0)
watch.ingest(CH, [vid('bbbbbbbbbb1', 'Episode one', 1), vid('bbbbbbbbbb2', 'Episode two', 2), vid('bbbbbbbbbb3', 'Episode three', 3)], new Date(t0.getTime() + 4 * 3_600_000))
db.prepare(
  `INSERT INTO watch_videos (video_id, channel_id, title, description, url, thumbnail_url, published_at, is_short, status, first_seen_at, source, media)
   VALUES ('patreon:ep9', ?, 'Weekend show', 'Patreon text', 'https://www.patreon.com/posts/9', 'https://c10.patreonusercontent.com/t.jpg', ?, 0, 'unwatched', ?, 'patreon', 'audio')`
).run(CH, new Date(t0.getTime() + 5 * 3_600_000).toISOString(), t0.toISOString())
// A known length (from a summary) for one of them.
db.prepare(`INSERT INTO watch_summaries (video_id, status, attempts, duration_seconds, queued_at) VALUES ('bbbbbbbbbb2', 'done', 1, 3725, ?)`).run(t0.toISOString())
watch.saveForLater('bbbbbbbbbb2', new Date('2026-11-28T10:00:00Z'))
watch.saveForLater('patreon:ep9', new Date('2026-11-28T11:00:00Z'))
watch.saveForLater('bbbbbbbbbb1', new Date('2026-11-28T12:00:00Z'))

const supa = await createFakeSupabase()
const USER = '55555555-5555-4555-8555-555555555555'
const client = supa.client(USER)
const ws = (await client.rpc('ensure_workspace', {})).data as string
let online = true
let clock = new Date('2026-11-30T12:00:00Z')
const remote = new WatchLaterRemote({ db, watch, connect: async () => (online ? { client, workspace: ws } : null), now: () => clock })
const published = async (): Promise<RemoteWatchLaterItem[]> => {
  const r = await client.from('watch_later_snapshots').select('items')
  return ((r.data as { items: RemoteWatchLaterItem[] }[])[0]?.items ?? []) as RemoteWatchLaterItem[]
}
const phone = async (videoId: string, id = crypto.randomUUID()): Promise<WatchLaterCommand> => {
  const r = await client.rpc('watch_later_command', { ws, cmd_id: id, cmd_video: videoId, cmd_kind: 'watched' })
  if (r.error) throw new Error(r.error.message)
  return r.data as WatchLaterCommand
}
const command = async (id: string): Promise<WatchLaterCommand> =>
  ((await client.from('watch_later_commands').select('*')).data as WatchLaterCommand[]).find((c) => c.id === id)!

try {
  await test('sync off: nothing is sent or read', async () => {
    online = false
    const r = await remote.tick()
    assert.deepEqual([r.connected, r.published, r.claimed], [false, false, 0])
    assert.deepEqual(client.calls, ['ensure_workspace'])
    online = true
  })

  await test('the snapshot: Matt’s order, only the list’s fields, YouTube thumbnails only', async () => {
    const s = remote.snapshot()
    assert.deepEqual(s.map((i) => i.videoId), ['bbbbbbbbbb2', 'patreon:ep9', 'bbbbbbbbbb1'])
    assert.deepEqual(s[0], {
      videoId: 'bbbbbbbbbb2', source: 'youtube', title: 'Episode two', channel: 'Based Camp', durationSeconds: 3725,
      thumbnailUrl: 'https://i.ytimg.com/vi/bbbbbbbbbb2/hqdefault.jpg', url: 'https://www.youtube.com/watch?v=bbbbbbbbbb2', savedAt: '2026-11-28T10:00:00.000Z'
    })
    assert.deepEqual([s[1].source, s[1].thumbnailUrl, s[1].url, s[1].durationSeconds], ['patreon', null, 'https://www.patreon.com/posts/9', null])
    const text = JSON.stringify(s)
    assert.doesNotMatch(text, /description|Patreon text|patreonusercontent|summary/i)
  })

  await test('published on the first tick, then only when it changed (or every 10 min)', async () => {
    const r1 = await remote.tick()
    assert.deepEqual([r1.connected, r1.published, r1.error], [true, true, null])
    assert.deepEqual((await published()).map((i) => i.title), ['Episode two', 'Weekend show', 'Episode one'])
    assert.equal((await remote.tick()).published, false, 'nothing changed')
    watch.reorderWatchLater(['bbbbbbbbbb1', 'bbbbbbbbbb2', 'patreon:ep9'])
    assert.equal((await remote.tick()).published, true, 'reordered on the PC')
    assert.deepEqual((await published()).map((i) => i.videoId), ['bbbbbbbbbb1', 'bbbbbbbbbb2', 'patreon:ep9'])
    clock = new Date(clock.getTime() + 11 * 60_000)
    assert.equal((await remote.tick()).published, true, 'refreshed after 10 min')
  })

  await test('Mark watched from the phone: watched on the PC, off the list, republished, reported done', async () => {
    const c = await phone('bbbbbbbbbb2')
    const r = await remote.tick()
    assert.deepEqual([r.claimed, r.changed, r.published], [1, 1, true])
    assert.deepEqual(r.reported, [{ commandId: c.id, status: 'done', result: 'Marked watched on the PC.' }])
    assert.equal(watch.getVideo('bbbbbbbbbb2')!.status, 'watched')
    assert.ok(!watch.listWatchLater().some((i) => i.video.videoId === 'bbbbbbbbbb2'))
    assert.deepEqual((await published()).map((i) => i.videoId), ['bbbbbbbbbb1', 'patreon:ep9'])
    assert.equal((await command(c.id)).status, 'done')
  })

  await test('a re-delivered command never runs twice; already watched = done; gone = failed with the reason', async () => {
    // Re-deliver: put an already handled command back in the queue on the server.
    const c = await phone('patreon:ep9')
    const state = JSON.parse((db.prepare("SELECT value FROM app_settings WHERE key = 'watchLaterRemote.state'").get() as { value: string }).value)
    state.handled.push(c.id)
    db.prepare("UPDATE app_settings SET value = ? WHERE key = 'watchLaterRemote.state'").run(JSON.stringify(state))
    const r = await remote.tick()
    assert.deepEqual([r.claimed, r.changed], [1, 0])
    assert.deepEqual(r.reported, [{ commandId: c.id, status: 'failed', result: 'Interrupted on the PC: tap Watched again.' }], 'closed, so the video isn’t stuck')
    assert.equal(watch.getVideo('patreon:ep9')!.status, 'unwatched', 'not run again')
    // Watched on the PC meanwhile: done, nothing changed.
    watch.watchLaterWatched('bbbbbbbbbb1')
    const w = await phone('bbbbbbbbbb1')
    const r2 = await remote.tick()
    assert.deepEqual(r2.reported, [{ commandId: w.id, status: 'done', result: 'Already watched on the PC.' }])
    assert.equal(r2.changed, 0)
    // Removed from Watch later on the PC (not watched): failed, with why.
    watch.removeWatchLater('patreon:ep9')
    const g = await phone('patreon:ep9')
    const r3 = await remote.tick()
    assert.deepEqual(r3.reported, [{ commandId: g.id, status: 'failed', result: 'That video isn’t on Watch later on the PC any more.' }])
    assert.equal((await command(g.id)).status, 'failed')
    assert.deepEqual(await published(), [])
  })

  console.log(`watch-later-remote-smoke: ${passed} passed`)
} finally {
  await supa.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
