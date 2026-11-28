// Watch later (Forge #328), in plain Node against a temp database and a fake Google / YouTube API (no
// network). Part of `npm run test:watch`. Covers: the button moves a card off the Watch List (and the
// counts), the ordered list (reorder, Mark watched, Remove), Patreon items staying local, the
// playlist insert with the right video (and a Bearer token from the refresh token), a failure keeping
// the local item with its reason + Retry, a never-configured YouTube staying quiet, the OAuth
// sign-in (PKCE, loopback redirect, state, refresh token stored, "Up Next" picked), and no token or
// secret in any message or log.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MemoryKeyStore,
  WatchRepository,
  YoutubePlaylistService,
  openDatabase,
  saveForLaterAndSync,
  syncWatchLater,
  dropReorder,
  type FeedVideo,
  type PlaylistSettings
} from '../src/shared/db/index.ts'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const dir = mkdtempSync(join(tmpdir(), 'forge-watch-later-'))
const db = openDatabase(join(dir, 'w.db'))
const watch = new WatchRepository(db)
const CH = 'UC' + 'x'.repeat(22)
const t0 = new Date('2026-11-27T12:00:00Z')
const vid = (id: string, title: string, hoursAfter: number): FeedVideo => ({
  videoId: id,
  title,
  description: '',
  url: `https://www.youtube.com/watch?v=${id}`,
  thumbnailUrl: null,
  publishedAt: new Date(t0.getTime() + hoursAfter * 3_600_000).toISOString(),
  isShort: false
})
watch.addChannel({ channelId: CH, title: 'Based Camp', url: 'https://www.youtube.com/@x' }, [], t0)
watch.ingest(CH, [vid('aaaaaaaaaa1', 'Episode one', 1), vid('aaaaaaaaaa2', 'Episode two', 2), vid('aaaaaaaaaa3', 'Episode three', 3)], new Date(t0.getTime() + 4 * 3_600_000))
db.prepare(
  `INSERT INTO watch_videos (video_id, channel_id, title, description, url, thumbnail_url, published_at, is_short, status, first_seen_at, source, media)
   VALUES ('patreon:ep9', ?, 'Weekend show', '', 'https://www.patreon.com/posts/9', NULL, ?, 0, 'unwatched', ?, 'patreon', 'audio')`
).run(CH, new Date(t0.getTime() + 5 * 3_600_000).toISOString(), t0.toISOString())

// ---------- a fake Google: token endpoint + YouTube Data API ----------
const SECRET = 'GOCSPX-supersecretclientsecret'
const REFRESH = '1//0refresh-token-very-secret-value'
const ACCESS = 'ya29.access-token-very-secret-value'
const requests: { url: string; method: string; headers: Record<string, string>; body: string }[] = []
let insertFails: string | null = null
const fakeFetch = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
  requests.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ?? '' })
  const reply = (status: number, body: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) })
  if (url === 'https://oauth2.googleapis.com/token') {
    const p = new URLSearchParams(init.body ?? '')
    if (p.get('client_secret') !== SECRET) return reply(401, { error: 'invalid_client' })
    if (p.get('grant_type') === 'authorization_code') {
      return p.get('code') === 'good-code' && (p.get('code_verifier') ?? '').length >= 43
        ? reply(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 })
        : reply(400, { error: 'invalid_grant' })
    }
    return p.get('refresh_token') === REFRESH ? reply(200, { access_token: ACCESS, expires_in: 3600 }) : reply(400, { error: 'invalid_grant' })
  }
  if ((init.headers ?? {}).Authorization !== `Bearer ${ACCESS}`) return reply(401, { error: { message: 'Invalid Credentials' } })
  if (url.startsWith('https://www.googleapis.com/youtube/v3/playlists?')) {
    return reply(200, { items: [{ id: 'PLother', snippet: { title: 'Music' } }, { id: 'PLupnext', snippet: { title: 'Up Next' } }] })
  }
  if (url === 'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet' && init.method === 'POST') {
    if (insertFails) return reply(403, { error: { message: `quota for ${ACCESS}`, errors: [{ reason: insertFails }] } })
    return reply(200, { id: 'PLI1' })
  }
  return reply(404, { error: { message: 'not found' } })
}

let picked: { id: string; title: string } | null = null
const settings: PlaylistSettings = { get: () => picked, set: (p) => (picked = p) }
const store = new MemoryKeyStore()
let opened = ''
const yt = new YoutubePlaylistService({
  store,
  settings,
  fetch: fakeFetch as never,
  // The "browser": follow Google's redirect back to the loopback server with a code.
  openBrowser: async (url) => {
    opened = url
    const u = new URL(url)
    const back = `${u.searchParams.get('redirect_uri')}/?code=good-code&state=${u.searchParams.get('state')}`
    const r = await fetch(back)
    assert.equal(r.status, 200)
  }
})

const logs: string[] = []
for (const k of ['log', 'error', 'warn'] as const) {
  const orig = console[k]
  console[k] = (...a: unknown[]) => {
    logs.push(a.map(String).join(' '))
    orig(...a)
  }
}

try {
  console.log('watch-later-smoke')

  await test('Watch later moves the card off the Watch List (and out of the counts); the list keeps its order', () => {
    assert.equal(watch.unwatchedCount(), 4)
    const item = watch.saveForLater('aaaaaaaaaa2', new Date(t0.getTime() + 6 * 3_600_000))
    assert.deepEqual([item.video.videoId, item.youtube, item.youtubeError], ['aaaaaaaaaa2', 'none', null])
    const list = watch.getWatchList()
    assert.ok(!list.unwatched.some((v) => v.videoId === 'aaaaaaaaaa2'), 'off the Watch List')
    assert.deepEqual(list.watchLater.map((i) => i.video.videoId), ['aaaaaaaaaa2'])
    assert.equal(watch.unwatchedCount(), 3)
    assert.equal(watch.getChannel(CH)!.unwatchedCount, 3)
    watch.saveForLater('aaaaaaaaaa2')
    assert.equal(watch.listWatchLater().length, 1, 'saving again is a no-op')
    watch.saveForLater('aaaaaaaaaa1')
    assert.deepEqual(watch.reorderWatchLater(['aaaaaaaaaa1', 'aaaaaaaaaa2']).map((i) => i.video.videoId), ['aaaaaaaaaa1', 'aaaaaaaaaa2'])
  })

  await test('YouTube not set up: saved locally, no request, no message', async () => {
    const before = requests.length
    const item = await saveForLaterAndSync(watch, yt, 'aaaaaaaaaa3')
    assert.equal(requests.length, before)
    assert.deepEqual([item.youtube, item.youtubeError], ['none', null])
  })

  await test('Connect YouTube: PKCE + loopback sign-in, refresh token stored (not shown), "Up Next" picked', async () => {
    await assert.rejects(yt.saveClient('nope', SECRET), /client ID/)
    await yt.saveClient('123-abc.apps.googleusercontent.com', SECRET)
    const st = await yt.connect()
    assert.deepEqual(st, { configured: true, connected: true, playlist: { id: 'PLupnext', title: 'Up Next' } })
    const u = new URL(opened)
    assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
    assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/youtube')
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
    assert.match(u.searchParams.get('redirect_uri') ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(JSON.parse((await store.get())!).refreshToken, REFRESH)
    assert.ok(!JSON.stringify(st).includes(REFRESH) && !JSON.stringify(st).includes(SECRET), 'status never carries tokens')
  })

  await test('a YouTube video goes onto the playlist with the right id; a Patreon episode stays local', async () => {
    const item = await saveForLaterAndSync(watch, yt, 'aaaaaaaaaa3')
    assert.equal(item.youtube, 'added')
    const ins = requests.filter((r) => r.url.includes('/playlistItems'))
    assert.equal(ins.length, 1)
    assert.deepEqual(JSON.parse(ins[0].body), { snippet: { playlistId: 'PLupnext', resourceId: { kind: 'youtube#video', videoId: 'aaaaaaaaaa3' } } })
    assert.equal(ins[0].headers.Authorization, `Bearer ${ACCESS}`)
    const before = requests.length
    const p = await saveForLaterAndSync(watch, yt, 'patreon:ep9')
    assert.deepEqual([p.video.source, p.youtube], ['patreon', 'none'])
    assert.equal(requests.length, before, 'no YouTube call for Patreon')
    assert.ok(!requests.some((r) => r.method === 'DELETE'), 'nothing is ever removed from YouTube')
  })

  await test('a failed insert keeps the local item with the reason (no token in it); Retry adds it', async () => {
    watch.removeWatchLater('aaaaaaaaaa1')
    db.prepare(`UPDATE watch_videos SET status = 'unwatched' WHERE video_id = 'aaaaaaaaaa1'`).run()
    insertFails = 'quotaExceeded'
    const item = await saveForLaterAndSync(watch, yt, 'aaaaaaaaaa1')
    assert.equal(item.youtube, 'failed')
    assert.equal(item.youtubeError, 'YouTube: quotaExceeded')
    assert.ok(watch.listWatchLater().some((i) => i.video.videoId === 'aaaaaaaaaa1'), 'still saved locally')
    insertFails = null
    const again = await syncWatchLater(watch, yt, item)
    assert.deepEqual([again.youtube, again.youtubeError], ['added', null])
  })

  await test('Mark watched (off the list, watched) and Remove (off the list, hidden, not watched)', () => {
    const v = watch.watchLaterWatched('aaaaaaaaaa3')
    assert.equal(v.status, 'watched')
    assert.ok(!watch.listWatchLater().some((i) => i.video.videoId === 'aaaaaaaaaa3'))
    watch.removeWatchLater('aaaaaaaaaa1')
    assert.equal(watch.getVideo('aaaaaaaaaa1')!.status, 'seen')
    assert.ok(!watch.getWatchList().unwatched.some((x) => x.videoId === 'aaaaaaaaaa1'), 'not back on the Watch List')
    assert.deepEqual(watch.listWatchLater().map((i) => i.video.videoId), ['aaaaaaaaaa2', 'patreon:ep9'])
  })

  await test('an expired / revoked sign-in says so (no token in the message); disconnect forgets it', async () => {
    const raw = JSON.parse((await store.get())!)
    await store.set(JSON.stringify({ ...raw, refreshToken: '1//0revoked' }))
    const fresh = new YoutubePlaylistService({ store, settings, fetch: fakeFetch as never })
    await assert.rejects(fresh.addVideo('aaaaaaaaaa2'), /expired or was removed: connect YouTube again/)
    const st = await fresh.disconnect()
    assert.deepEqual(st, { configured: false, connected: false, playlist: null })
  })

  await test('Forge #337: drag to reorder (down one, to the end, up), a sign-in with no code doesn’t hang, Retry after disconnecting, twins leave too', async () => {
    assert.deepEqual(dropReorder(['a', 'b', 'c'], 'a', 'b'), ['b', 'a', 'c'], 'down one place')
    assert.deepEqual(dropReorder(['a', 'b', 'c'], 'a', 'c'), ['b', 'c', 'a'], 'to the end')
    assert.deepEqual(dropReorder(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b'], 'to the top')
    assert.deepEqual(dropReorder(['a', 'b'], 'a', 'a'), ['a', 'b'])
    // A redirect with the right state but neither a code nor an error answers at once instead of hanging.
    await store.set(JSON.stringify({ clientId: '123-abc.apps.googleusercontent.com', clientSecret: SECRET, refreshToken: null }))
    const noCode = new YoutubePlaylistService({
      store,
      settings,
      fetch: fakeFetch as never,
      signInTimeoutMs: 60_000,
      openBrowser: async (url) => {
        const u = new URL(url)
        await fetch(`${u.searchParams.get('redirect_uri')}/?state=${u.searchParams.get('state')}`)
      }
    })
    const t = Date.now()
    await assert.rejects(noCode.connect(), /no sign-in code/)
    assert.ok(Date.now() - t < 5_000, 'answered at once')
    // Retry once YouTube isn't set up any more: the old failure is cleared, not left as "failed".
    await noCode.disconnect()
    watch.setWatchLaterYoutube('aaaaaaaaaa2', 'failed', 'YouTube: quotaExceeded')
    const item = watch.listWatchLater().find((i) => i.video.videoId === 'aaaaaaaaaa2')!
    const r = await syncWatchLater(watch, noCode, item)
    assert.deepEqual([r.youtube, r.youtubeError], ['none', null])
    // An unsure Patreon twin of a saved YouTube video leaves the Watch List too (and back again when unsaved).
    db.prepare(
      `INSERT INTO watch_videos (video_id, channel_id, title, description, url, thumbnail_url, published_at, is_short, status, first_seen_at, source, media, match_video_id, match_sure)
       VALUES ('patreon:twin2', ?, 'Episode two (Patreon)', '', 'https://www.patreon.com/posts/2', NULL, ?, 0, 'unwatched', ?, 'patreon', 'audio', 'aaaaaaaaaa2', 0)`
    ).run(CH, t0.toISOString(), t0.toISOString())
    assert.ok(!watch.getWatchList().unwatched.some((v) => v.videoId === 'patreon:twin2'), 'twin of a saved video is hidden')
  })

  await test('no token or client secret in any log line or message', () => {
    for (const l of logs) for (const s of [REFRESH, ACCESS, SECRET]) assert.ok(!l.includes(s), `leak in log: ${l.slice(0, 80)}`)
    for (const i of watch.listWatchLater()) for (const s of [REFRESH, ACCESS, SECRET]) assert.ok(!(i.youtubeError ?? '').includes(s))
  })

  console.log(`watch-later-smoke: ${passed} passed`)
} finally {
  db.close()
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows may still hold the file
  }
}
