// Watch List smoke test, in plain Node against a temp database and a fake fetch (no network):
//   npm run test:watch
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WatchRepository,
  WATCH_RECENT_LIMIT,
  channelIdFromPage,
  openDatabase,
  parseChannelFeed,
  parseChannelInput,
  type FetchLike
} from '../src/shared/db/index.ts'

const BASED_CAMP = 'UCKl1rNF6tE8waTadKDiYKmg'
const OTHER = 'UC0123456789abcdefghijkl'

interface Entry {
  id: string
  title: string
  published: string
  short?: boolean
  description?: string
}

function feedXml(channelId: string, title: string, entries: Entry[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <link rel="self" href="http://www.youtube.com/feeds/videos.xml?channel_id=${channelId}"/>
 <id>yt:channel:${channelId.slice(2)}</id>
 <yt:channelId>${channelId.slice(2)}</yt:channelId>
 <title>${title}</title>
 <published>2009-08-31T17:07:41+00:00</published>
${entries
  .map(
    (e) => ` <entry>
  <id>yt:video:${e.id}</id>
  <yt:videoId>${e.id}</yt:videoId>
  <yt:channelId>${channelId}</yt:channelId>
  <title>${e.title}</title>
  <link rel="alternate" href="https://www.youtube.com/${e.short ? 'shorts/' : 'watch?v='}${e.id}"/>
  <published>${e.published}</published>
  <media:group>
   <media:title>${e.title}</media:title>
   <media:thumbnail url="https://i3.ytimg.com/vi/${e.id}/hqdefault.jpg" width="480" height="360"/>
   <media:description>${e.description ?? ''}</media:description>
  </media:group>
 </entry>`
  )
  .join('\n')}
</feed>`
}

// ---- pure parsing ----
assert.deepEqual(parseChannelInput(BASED_CAMP), { kind: 'id', channelId: BASED_CAMP })
assert.deepEqual(parseChannelInput(`https://www.youtube.com/channel/${BASED_CAMP}/videos`), { kind: 'id', channelId: BASED_CAMP })
assert.deepEqual(parseChannelInput(`https://www.youtube.com/feeds/videos.xml?channel_id=${BASED_CAMP}`), {
  kind: 'id',
  channelId: BASED_CAMP
})
for (const raw of ['@SimoneandMalcolm', 'youtube.com/@SimoneandMalcolm', 'https://m.youtube.com/@SimoneandMalcolm/videos', 'SimoneandMalcolm']) {
  assert.deepEqual(parseChannelInput(raw), { kind: 'page', url: 'https://www.youtube.com/@SimoneandMalcolm' }, raw)
}
assert.deepEqual(parseChannelInput('https://www.youtube.com/c/Foo'), { kind: 'page', url: 'https://www.youtube.com/c/Foo' })
assert.throws(() => parseChannelInput(''), /Enter a channel/)
assert.throws(() => parseChannelInput('https://vimeo.com/foo'), /Not a YouTube channel/)
assert.throws(() => parseChannelInput('https://www.youtube.com/watch?v=abc'), /Not a YouTube channel/)

assert.equal(
  channelIdFromPage(`<html><link rel="canonical" href="https://www.youtube.com/channel/${BASED_CAMP}"></html>`),
  BASED_CAMP
)
assert.equal(channelIdFromPage(`{"externalId":"${BASED_CAMP}"}`), BASED_CAMP)
assert.equal(channelIdFromPage('<html>nothing</html>'), null)

const parsed = parseChannelFeed(
  feedXml(BASED_CAMP, 'Based Camp with Simone &amp; Malcolm Collins', [
    { id: 'aaa', title: 'Kids &amp; &quot;AI&quot; &#39;toys&#39;', published: '2026-11-19T13:00:00+00:00', description: 'Line 1\nLine &lt;2&gt;' },
    { id: 'sss', title: 'A short', published: '2026-11-18T13:00:00+00:00', short: true }
  ])
)
assert.equal(parsed.channelId, BASED_CAMP)
assert.equal(parsed.title, 'Based Camp with Simone & Malcolm Collins')
assert.equal(parsed.videos.length, 2)
assert.equal(parsed.videos[0].title, `Kids & "AI" 'toys'`)
assert.equal(parsed.videos[0].description, 'Line 1\nLine <2>')
assert.equal(parsed.videos[0].publishedAt, '2026-11-19T13:00:00.000Z')
assert.equal(parsed.videos[0].url, 'https://www.youtube.com/watch?v=aaa')
assert.equal(parsed.videos[0].thumbnailUrl, 'https://i3.ytimg.com/vi/aaa/hqdefault.jpg')
assert.equal(parsed.videos[0].isShort, false)
assert.equal(parsed.videos[1].isShort, true)
assert.throws(() => parseChannelFeed('<html>consent</html>'), /Not a YouTube feed/)

// ---- repository + fake network ----
const dir = mkdtempSync(join(tmpdir(), 'forge-desk-watch-'))
try {
  const db = openDatabase(join(dir, 'test.db'))
  const watch = new WatchRepository(db)

  // Migration 6 seeds Based Camp, with nothing listed yet.
  let list = watch.getWatchList()
  assert.deepEqual(list.channels.map((c) => [c.channelId, c.hideShorts]), [[BASED_CAMP, true]])
  assert.equal(list.unwatched.length, 0)
  const seededAt = list.channels[0].addedAt
  assert.match(seededAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) // same format as toISOString
  watch.removeChannel(BASED_CAMP)
  assert.equal(watch.listChannels().length, 0)

  // Fake YouTube: feeds and channel pages served from these maps; `offline` makes fetch throw.
  const feeds = new Map<string, string>()
  const pages = new Map<string, string>()
  let offline = false
  const fakeFetch: FetchLike = async (url) => {
    if (offline) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    const id = new URL(url).searchParams.get('channel_id')
    const body = id ? feeds.get(id) : pages.get(url)
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => body ?? '' }
  }

  const t0 = new Date('2026-11-19T12:00:00.000Z')
  const before = '2026-11-18T09:00:00+00:00'
  const after = (h: number): string => new Date(t0.getTime() + h * 3_600_000).toISOString()

  // Add by @handle: resolved through the channel page; current videos count as seen ("starts empty").
  pages.set('https://www.youtube.com/@SimoneandMalcolm', `<link rel="canonical" href="https://www.youtube.com/channel/${BASED_CAMP}">`)
  feeds.set(BASED_CAMP, feedXml(BASED_CAMP, 'Based Camp', [{ id: 'old1', title: 'Old 1', published: before }]))
  const ch = await watch.addChannelFromInput('@SimoneandMalcolm', { fetch: fakeFetch, now: t0 })
  assert.equal(ch.channelId, BASED_CAMP)
  assert.equal(ch.title, 'Based Camp')
  assert.equal(ch.url, 'https://www.youtube.com/@SimoneandMalcolm')
  assert.equal(ch.hideShorts, true)
  assert.equal(watch.getVideo('old1')!.status, 'seen')
  assert.equal(watch.unwatchedCount(), 0)
  await assert.rejects(watch.addChannelFromInput(BASED_CAMP, { fetch: fakeFetch }), /Already following/)
  await assert.rejects(watch.addChannelFromInput('@nobody', { fetch: fakeFetch }), /404/)

  // Second channel by URL, Shorts shown.
  feeds.set(OTHER, feedXml(OTHER, 'Other', []))
  await watch.addChannelFromInput(`https://www.youtube.com/channel/${OTHER}`, { fetch: fakeFetch, now: t0, hideShorts: false })

  // New videos arrive. Shorts are hidden for Based Camp only.
  feeds.set(
    BASED_CAMP,
    feedXml(BASED_CAMP, 'Based Camp', [
      { id: 'new2', title: 'New 2', published: after(2) },
      { id: 'new1', title: 'New 1', published: after(1), description: 'About new 1' },
      { id: 'bcShort', title: 'BC short', published: after(1), short: true },
      { id: 'old1', title: 'Old 1 (renamed)', published: before }
    ])
  )
  feeds.set(OTHER, feedXml(OTHER, 'Other', [{ id: 'oShort', title: 'Other short', published: after(3), short: true }]))
  let res = await watch.checkFeeds({ fetch: fakeFetch, now: new Date(after(4)) })
  assert.equal(res.errors.length, 0)
  assert.equal(res.newVideos, 4) // new2, new1, bcShort (stored, but hidden), oShort
  list = watch.getWatchList()
  assert.deepEqual(list.unwatched.map((v) => v.videoId), ['oShort', 'new2', 'new1']) // newest first
  assert.equal(watch.unwatchedCount(), 3)
  assert.equal(list.unwatched[2].description, 'About new 1')
  assert.equal(list.unwatched[2].channelTitle, 'Based Camp')
  assert.equal(watch.getVideo('old1')!.title, 'Old 1 (renamed)') // details refresh, status stays
  assert.equal(watch.getVideo('old1')!.status, 'seen')
  assert.equal(watch.getChannel(BASED_CAMP)!.unwatchedCount, 2)
  watch.setHideShorts(BASED_CAMP, false)
  assert.equal(watch.unwatchedCount(), 4)
  watch.setHideShorts(BASED_CAMP, true)

  // Re-checking doesn't duplicate.
  res = await watch.checkFeeds({ fetch: fakeFetch, now: new Date(after(5)) })
  assert.equal(res.newVideos, 0)

  // Mark watched / undo.
  const [w] = watch.markWatched(['new1'], new Date(after(6)))
  assert.equal(w.status, 'watched')
  list = watch.getWatchList()
  assert.deepEqual(list.unwatched.map((v) => v.videoId), ['oShort', 'new2'])
  assert.deepEqual(list.recentlyWatched.map((v) => v.videoId), ['new1'])
  assert.equal(watch.markUnwatched('new1').status, 'unwatched')
  assert.equal(watch.getWatchList().recentlyWatched.length, 0)
  assert.throws(() => watch.markWatched(['nope']), /not on the watch list/)
  // A video that's watched stays watched when the feed is checked again.
  watch.markWatched(['new1'], new Date(after(6)))
  await watch.checkFeeds({ fetch: fakeFetch, now: new Date(after(7)) })
  assert.equal(watch.getVideo('new1')!.status, 'watched')

  // Nothing expires: unwatched videos stay after they drop out of the feed.
  feeds.set(BASED_CAMP, feedXml(BASED_CAMP, 'Based Camp', []))
  await watch.checkFeeds({ fetch: fakeFetch, now: new Date(after(8)) })
  assert.ok(watch.getWatchList().unwatched.some((v) => v.videoId === 'new2'))

  // Offline: errors recorded per channel, list untouched, cleared by the next good check.
  offline = true
  const okAt = watch.getChannel(BASED_CAMP)!.lastCheckedAt
  res = await watch.checkFeeds({ fetch: fakeFetch })
  assert.equal(res.errors.length, 2)
  assert.match(res.errors[0].error, /offline/)
  assert.match(watch.getChannel(BASED_CAMP)!.lastError!, /ENOTFOUND/)
  assert.equal(watch.getChannel(BASED_CAMP)!.lastCheckedAt, okAt)
  assert.equal(watch.unwatchedCount(), 2)
  await assert.rejects(watch.addChannelFromInput('@Someone', { fetch: fakeFetch }), /offline/)
  offline = false
  await watch.checkFeeds({ fetch: fakeFetch })
  assert.equal(watch.getChannel(BASED_CAMP)!.lastError, null)

  // Recently watched keeps the last WATCH_RECENT_LIMIT.
  const many = Array.from({ length: WATCH_RECENT_LIMIT + 5 }, (_, i) => ({
    id: `bulk${String(i).padStart(2, '0')}`,
    title: `Bulk ${i}`,
    published: after(10 + i)
  }))
  feeds.set(OTHER, feedXml(OTHER, 'Other', many))
  await watch.checkFeeds({ fetch: fakeFetch, now: new Date(after(40)) })
  many.forEach((m, i) => watch.markWatched([m.id], new Date(after(50 + i))))
  const recent = watch.getWatchList().recentlyWatched
  assert.equal(recent.length, WATCH_RECENT_LIMIT)
  assert.equal(recent[0].videoId, many.at(-1)!.id) // most recently watched first

  // Removing a channel takes its videos with it.
  watch.removeChannel(OTHER)
  assert.equal(watch.getVideo('oShort'), null)
  assert.throws(() => watch.removeChannel(OTHER), /Not following/)
  assert.throws(() => watch.addChannel({ channelId: 'bad', title: 'x', url: 'x' }), /Invalid YouTube channel id/)

  db.close()
  console.log('watch-smoke: all checks passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
