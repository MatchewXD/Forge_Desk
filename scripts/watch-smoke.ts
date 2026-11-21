// Watch List smoke test, in plain Node against a temp database and a fake fetch (no network):
//   npm run test:watch
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FileWatchSecrets,
  MemoryWatchSecrets,
  WatchRepository,
  WATCH_RECENT_LIMIT,
  ONE_TIME_BACKFILL_SINCE,
  matchEpisodes,
  normalizeTitle,
  parsePatreonFeed,
  titleSimilarity,
  validatePatreonFeedUrl,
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

interface PatreonItem {
  guid: string
  title: string
  /** RFC 822 date, as in Patreon's feed ('' = missing) */
  published: string
  /** enclosure MIME type */
  media?: string
  /** description (raw XML content) */
  html?: string
}

/** A Patreon-style (podcast RSS 2.0) feed. Links are https://www.patreon.com/posts/<guid>. */
function patreonXml(items: PatreonItem[]): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
 <channel>
  <title>Based Camp (Patreon)</title>
  <link>https://www.patreon.com/basedcamp</link>
  <atom:link href="https://www.patreon.com/rss/basedcamp?auth=x" rel="self"/>
  <itunes:image href="https://c10.patreonusercontent.com/channel.jpg"/>
${items
  .map(
    (i) => `  <item>
   <title>${i.title}</title>
   <link>https://www.patreon.com/posts/${i.guid}</link>
   <guid isPermaLink="false">${i.guid}</guid>
   ${i.published ? `<pubDate>${i.published}</pubDate>` : ''}
   <description>${i.html ?? ''}</description>
   ${i.media ? `<enclosure url="https://c10.patreonusercontent.com/${i.guid}.bin" length="1" type="${i.media}"/>` : ''}
   <itunes:image href="https://c10.patreonusercontent.com/${i.guid}.jpg"/>
  </item>`
  )
  .join('\n')}
 </channel>
</rss>`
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

  // Add by @handle: resolved through the channel page; with no backfill window (0 h) current videos
  // count as seen ("starts empty"). The 48 h default is tested under "Backfill" below.
  pages.set('https://www.youtube.com/@SimoneandMalcolm', `<link rel="canonical" href="https://www.youtube.com/channel/${BASED_CAMP}">`)
  feeds.set(BASED_CAMP, feedXml(BASED_CAMP, 'Based Camp', [{ id: 'old1', title: 'Old 1', published: before }]))
  const ch = await watch.addChannelFromInput('@SimoneandMalcolm', { fetch: fakeFetch, now: t0, backfillHours: 0 })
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

  // Removing a channel (Forge #199) drops its unwatched / seen videos but keeps the watched history.
  assert.equal(watch.getVideo('oShort')!.status, 'unwatched')
  watch.removeChannel(OTHER)
  assert.equal(watch.getVideo('oShort'), null)
  assert.ok(!watch.listChannels().some((c) => c.channelId === OTHER))
  assert.equal(watch.getWatchList().recentlyWatched.length, WATCH_RECENT_LIMIT) // still listed
  assert.equal(watch.getVideo(many.at(-1)!.id)!.status, 'watched')
  assert.equal(watch.getVideo(many.at(-1)!.id)!.channelTitle, 'Other')
  assert.throws(() => watch.markUnwatched(many.at(-1)!.id), /no longer followed/)
  assert.throws(() => watch.removeChannel(OTHER), /Not following/)
  assert.throws(() => watch.setChannelMode(OTHER, 'summarize'), /Not following/)
  // Following it again (here in Summarize mode, no backfill) starts empty from then; the history stays watched.
  feeds.set(OTHER, feedXml(OTHER, 'Other', [{ id: 'oOld', title: 'Already out', published: after(60) }, ...many]))
  const again = await watch.addChannelFromInput(OTHER, {
    fetch: fakeFetch,
    now: new Date(after(80)),
    mode: 'summarize',
    backfillHours: 0
  })
  assert.deepEqual([again.mode, again.hideShorts, again.addedAt, again.lastCheckedAt !== null], ['summarize', true, after(80), true])
  assert.equal(watch.getVideo('oOld')!.status, 'seen')
  assert.equal(watch.getVideo(many[0].id)!.status, 'watched')
  assert.equal(watch.getChannel(OTHER)!.unwatchedCount, 0) // nothing old comes back
  await assert.rejects(
    watch.addChannelFromInput(OTHER, { fetch: fakeFetch }),
    /^WatchError: Already following Other \(Summarize mode\), so nothing was changed$/
  )
  watch.removeChannel(OTHER)
  assert.throws(() => watch.addChannel({ channelId: OTHER, title: 'x', url: 'x', mode: 'loud' as never }), /Unknown mode/)
  assert.throws(() => watch.addChannel({ channelId: 'bad', title: 'x', url: 'x' }), /Invalid YouTube channel id/)

  db.close()

  // ---------- Patreon (second source; YouTube preferred) ----------
  {
    const TOKEN = 'SECRET-auth-token-123'
    const PATREON_URL = `https://www.patreon.com/rss/basedcamp?auth=${TOKEN}`

    // Pure: parsing a podcast-style RSS 2.0 feed.
    const p = parsePatreonFeed(
      patreonXml([
        { guid: 'g1', title: 'Saturday Q&amp;A', published: 'Sat, 21 Nov 2026 15:00:00 GMT', media: 'audio/mpeg', html: '<![CDATA[<p>Hello <b>you</b></p><p>Line 2 &amp; more</p>]]>' },
        { guid: 'g2', title: 'Video post', published: 'Sun, 22 Nov 2026 15:00:00 +0000', media: 'video/mp4' },
        { guid: 'g3', title: 'No media', published: 'Mon, 23 Nov 2026 15:00:00 GMT' },
        { guid: 'g4', title: 'No date', published: '' }
      ])
    )
    assert.equal(p.title, 'Based Camp (Patreon)')
    assert.deepEqual(p.episodes.map((e) => [e.videoId, e.media]), [['patreon:g1', 'audio'], ['patreon:g2', 'video'], ['patreon:g3', null]])
    assert.equal(p.episodes[0].title, 'Saturday Q&A')
    assert.equal(p.episodes[0].description, 'Hello you\nLine 2 & more')
    assert.equal(p.episodes[0].url, 'https://www.patreon.com/posts/g1')
    assert.equal(p.episodes[0].publishedAt, '2026-11-21T15:00:00.000Z')
    assert.equal(p.episodes[0].thumbnailUrl, 'https://c10.patreonusercontent.com/g1.jpg')
    assert.throws(() => parsePatreonFeed('<html>login</html>'), /Not an RSS feed/)

    // The link is checked, and error messages never repeat it.
    assert.equal(validatePatreonFeedUrl(`  ${PATREON_URL} `), PATREON_URL)
    for (const bad of ['', 'not a link', `http://www.patreon.com/rss/x?auth=${TOKEN}`, `https://evil.example/rss?auth=${TOKEN}`]) {
      assert.throws(() => validatePatreonFeedUrl(bad), (err: Error) => !err.message.includes(TOKEN), bad)
    }

    // Pure: title matching.
    assert.equal(normalizeTitle('[Patreon Early Access] Why Elites Fear Pronatalism!'), normalizeTitle('Why Elites FEAR Pronatalism'))
    assert.ok(titleSimilarity('The Future of Schools: Kids and Tech', 'Kids, Tech, and the Future of Schools (extended)') > 0.8)
    assert.equal(titleSimilarity('Totally different', 'Nothing alike here'), 0)
    const m = matchEpisodes(
      [
        { id: 'p1', title: 'Ad-free: Same Show', publishedAt: '2026-11-20T00:00:00.000Z' },
        { id: 'p2', title: 'Same Show', publishedAt: '2026-11-20T00:00:00.000Z' }, // only one gets the video
        { id: 'p3', title: 'Same words, long ago', publishedAt: '2025-01-01T00:00:00.000Z' }
      ],
      [
        { id: 'y1', title: 'Same Show', publishedAt: '2026-11-22T00:00:00.000Z' },
        { id: 'y3', title: 'Same words, long ago', publishedAt: '2026-11-22T00:00:00.000Z' }
      ]
    )
    assert.deepEqual(m.get('p1'), { videoId: 'y1', sure: true })
    assert.equal(m.has('p2'), false)
    assert.equal(m.has('p3'), false) // too far apart

    // Repository, with a fake YouTube + Patreon.
    const pdb = openDatabase(join(dir, 'patreon.db'))
    const secrets = new MemoryWatchSecrets()
    const repo = new WatchRepository(pdb, { secrets })
    repo.removeChannel(BASED_CAMP) // re-added below at a fixed time
    const ytFeed: Entry[] = []
    let patreonItems: PatreonItem[] = []
    let patreonStatus = 200
    let patreonOffline = false
    const fetchUrls: string[] = []
    const fake: FetchLike = async (url) => {
      fetchUrls.push(url)
      if (url.startsWith('https://www.patreon.com/')) {
        if (patreonOffline) throw Object.assign(new TypeError(`fetch failed for ${url}`), { cause: { code: 'ECONNRESET' } })
        return { ok: patreonStatus === 200, status: patreonStatus, text: async () => patreonXml(patreonItems) }
      }
      return { ok: true, status: 200, text: async () => feedXml(BASED_CAMP, 'Based Camp', ytFeed) }
    }
    const h = (n: number): string => new Date(t0.getTime() + n * 3_600_000).toISOString()
    const rfc = (n: number): string => new Date(t0.getTime() + n * 3_600_000).toUTCString()
    repo.addChannel({ channelId: BASED_CAMP, title: 'Based Camp', url: 'https://www.youtube.com/@SimoneandMalcolm' }, [], t0)

    // Only the app (with a secret store) can link Patreon.
    await assert.rejects(new WatchRepository(pdb).setPatreonFeed(BASED_CAMP, PATREON_URL, { fetch: fake }), /only be linked in the Forge Desk app/)
    // A link that doesn't work is refused and nothing is stored; the error doesn't contain it.
    patreonStatus = 401
    await assert.rejects(repo.setPatreonFeed(BASED_CAMP, PATREON_URL, { fetch: fake }), (err: Error) =>
      /may have expired/.test(err.message) && !err.message.includes(TOKEN)
    )
    assert.equal(repo.getChannel(BASED_CAMP)!.hasPatreon, false)
    assert.equal(secrets.getPatreonUrl(BASED_CAMP), null)
    patreonStatus = 200

    // Linking "starts empty": episodes already out are seen.
    patreonItems = [{ guid: 'old', title: 'Old weekend show', published: rfc(1) }]
    const linkedAt = new Date(h(2))
    let ch = await repo.setPatreonFeed(BASED_CAMP, PATREON_URL, { fetch: fake, now: linkedAt })
    assert.equal(ch.hasPatreon, true)
    assert.equal(ch.patreonAddedAt, linkedAt.toISOString())
    assert.equal(secrets.getPatreonUrl(BASED_CAMP), PATREON_URL)
    assert.equal(repo.getVideo('patreon:old')!.status, 'seen')
    assert.equal(repo.unwatchedCount(), 0)

    // New shows on both sources.
    ytFeed.push(
      { id: 'yA', title: 'Why Elites Fear Pronatalism', published: h(30) },
      { id: 'yB', title: 'The Future of Schools: Kids and Tech', published: h(20 + 5 * 24) }
    )
    patreonItems = [
      { guid: 'dup', title: '[Patreon Early Access] Why Elites Fear Pronatalism!', published: rfc(28) }, // sure
      { guid: 'weekend', title: 'Saturday Q&amp;A: Simone answers your questions', published: rfc(40), media: 'audio/mpeg' }, // Patreon-only
      { guid: 'unsure', title: 'Kids, Tech, and the Future of Schools (extended)', published: rfc(20) }, // 5 days apart
      { guid: 'old', title: 'Old weekend show', published: rfc(1) }
    ]
    const res = await repo.checkFeeds({ fetch: fake, now: new Date(h(200)) })
    assert.deepEqual(res.errors, [])
    let wl = repo.getWatchList()
    assert.deepEqual(
      wl.unwatched.map((v) => [v.videoId, v.source]),
      [['yB', 'youtube'], ['patreon:weekend', 'patreon'], ['yA', 'youtube'], ['patreon:unsure', 'patreon']]
    ) // the sure Patreon copy of yA is hidden
    assert.equal(repo.unwatchedCount(), 4)
    assert.equal(repo.getChannel(BASED_CAMP)!.unwatchedCount, 4)
    const byId = new Map(wl.unwatched.map((v) => [v.videoId, v]))
    const weekend = byId.get('patreon:weekend')!
    assert.equal(weekend.url, 'https://www.patreon.com/posts/weekend')
    assert.equal(weekend.media, 'audio')
    assert.equal(weekend.title, 'Saturday Q&A: Simone answers your questions')
    assert.equal(weekend.twin, null)
    assert.equal(byId.get('yA')!.twin, null) // sure match: only the YouTube one is shown
    assert.deepEqual(byId.get('yB')!.twin, {
      videoId: 'patreon:unsure',
      source: 'patreon',
      title: 'Kids, Tech, and the Future of Schools (extended)',
      url: 'https://www.patreon.com/posts/unsure'
    })
    assert.equal(byId.get('patreon:unsure')!.twin!.videoId, 'yB')
    assert.equal(repo.getVideo('patreon:dup')!.status, 'unwatched') // stored, just not listed

    // Watching the YouTube copy takes its hidden Patreon twin along (and Undo brings both back).
    repo.markWatched(['yA'], new Date(h(201)))
    assert.equal(repo.getVideo('patreon:dup')!.status, 'watched')
    assert.deepEqual(repo.getWatchList().recentlyWatched.map((v) => v.videoId), ['yA']) // no duplicate
    repo.markUnwatched('yA')
    assert.equal(repo.getVideo('patreon:dup')!.status, 'unwatched')
    // Patreon-only episodes are marked watched like any other.
    repo.markWatched(['patreon:weekend'], new Date(h(202)))
    assert.ok(!repo.getWatchList().unwatched.some((v) => v.videoId === 'patreon:weekend'))

    // Watched on Patreon first (early access), then it comes out on YouTube: not listed again.
    patreonItems.push({ guid: 'early', title: 'Big Announcement', published: rfc(210) })
    await repo.checkFeeds({ fetch: fake, now: new Date(h(211)) })
    repo.markWatched(['patreon:early'], new Date(h(212)))
    ytFeed.push({ id: 'yC', title: 'Big announcement', published: h(260) })
    await repo.checkFeeds({ fetch: fake, now: new Date(h(261)) })
    assert.equal(repo.getVideo('yC')!.status, 'watched')
    wl = repo.getWatchList()
    assert.ok(!wl.unwatched.some((v) => v.videoId === 'yC' || v.videoId === 'patreon:early'))
    assert.equal(wl.recentlyWatched.filter((v) => v.videoId === 'patreon:early').length, 0) // shown once, as YouTube

    // The secret link is nowhere but the secret store: not in the DB, the list or any message.
    const dump = JSON.stringify(
      ['watch_channels', 'watch_videos', 'app_settings'].map((t) => pdb.prepare(`SELECT * FROM ${t}`).all())
    )
    assert.ok(!dump.includes(TOKEN), 'token stored in the database')
    assert.ok(!JSON.stringify(repo.getWatchList()).includes(TOKEN))
    assert.ok(fetchUrls.includes(PATREON_URL)) // ...but it is what gets fetched

    // A failing Patreon feed: recorded separately, YouTube keeps working, no link in the error.
    patreonOffline = true
    let r = await repo.checkFeeds({ fetch: fake, now: new Date(h(270)) })
    assert.deepEqual(r.errors.map((e) => e.title), ['Based Camp (Patreon)'])
    assert.match(r.errors[0].error, /Couldn't reach Patreon \(ECONNRESET\)/)
    assert.ok(!r.errors[0].error.includes(TOKEN))
    ch = repo.getChannel(BASED_CAMP)!
    assert.ok(ch.patreonLastError && !ch.patreonLastError.includes(TOKEN))
    assert.equal(ch.lastError, null)
    patreonOffline = false
    patreonStatus = 500
    r = await repo.checkFeeds({ fetch: fake, now: new Date(h(271)) })
    assert.match(r.errors[0].error, /Patreon answered 500/)
    patreonStatus = 200
    await repo.checkFeeds({ fetch: fake, now: new Date(h(272)) })
    assert.equal(repo.getChannel(BASED_CAMP)!.patreonLastError, null)

    // Without a secret store (the MCP server), Patreon isn't fetched; a lost link is reported.
    const before = fetchUrls.length
    assert.deepEqual((await new WatchRepository(pdb).checkFeeds({ fetch: fake })).errors, [])
    assert.ok(!fetchUrls.slice(before).includes(PATREON_URL))
    r = await new WatchRepository(pdb, { secrets: new MemoryWatchSecrets() }).checkFeeds({ fetch: fake })
    assert.match(r.errors[0].error, /link is missing/)

    // Unlink: link and Patreon episodes are forgotten; re-linking starts empty again.
    ch = repo.removePatreonFeed(BASED_CAMP)
    assert.equal(ch.hasPatreon, false)
    assert.equal(secrets.getPatreonUrl(BASED_CAMP), null)
    assert.equal(repo.getVideo('patreon:unsure'), null)
    assert.equal(repo.getVideo('yB')!.status, 'unwatched') // YouTube untouched
    await repo.setPatreonFeed(BASED_CAMP, PATREON_URL, { fetch: fake, now: new Date(h(300)) })
    assert.equal(repo.getVideo('patreon:weekend')!.status, 'seen')
    // Removing the channel forgets the link too.
    repo.removeChannel(BASED_CAMP)
    assert.equal(secrets.getPatreonUrl(BASED_CAMP), null)
    pdb.close()

    // The file store: next to the DB, removed when empty.
    const sdir = join(dir, 'secrets')
    const file = new FileWatchSecrets(sdir)
    assert.equal(file.path, join(sdir, 'watch-secrets.json'))
    assert.equal(file.getPatreonUrl(BASED_CAMP), null)
    file.setPatreonUrl(BASED_CAMP, PATREON_URL)
    assert.equal(new FileWatchSecrets(sdir).getPatreonUrl(BASED_CAMP), PATREON_URL)
    assert.ok(existsSync(file.path))
    file.deletePatreonUrl(BASED_CAMP)
    assert.equal(file.getPatreonUrl(BASED_CAMP), null)
    assert.ok(!existsSync(file.path))
  }

  // ---------- Backfill (Forge #210): recent videos when adding, "Pull recent videos", one-time ----------
  {
    const bdb = openDatabase(join(dir, 'backfill.db'))
    const secrets = new MemoryWatchSecrets()
    const repo = new WatchRepository(bdb, { secrets })
    repo.removeChannel(BASED_CAMP)
    const A = 'UCbackfillAAAAAAAAAAAAAA'
    const B = 'UCbackfillBBBBBBBBBBBBBB'
    const FULL = 'UCbackfillCCCCCCCCCCCCCC'
    const now = new Date('2026-11-21T15:00:00.000Z') // Sat 7 AM Pacific
    const ago = (h: number): string => new Date(now.getTime() - h * 3_600_000).toISOString()
    // Fake YouTube: feeds, the channels' Videos tabs (uploads, newest first) and watch pages; Patreon RSS.
    const feeds = new Map<string, Entry[]>()
    const uploads = new Map<string, string[]>()
    const pagesById = new Map<string, Entry>()
    let patreon: PatreonItem[] = []
    const urls: string[] = []
    let down = false
    const fake: FetchLike = async (url) => {
      urls.push(url)
      if (down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
      const ok = (body: string): Awaited<ReturnType<FetchLike>> => ({ ok: true, status: 200, text: async () => body })
      const u = new URL(url)
      if (u.hostname === 'www.patreon.com') return ok(patreonXml(patreon))
      if (u.pathname === '/feeds/videos.xml') {
        const id = u.searchParams.get('channel_id')!
        return ok(feedXml(id, `Channel ${id.slice(-1)}`, feeds.get(id) ?? []))
      }
      const tab = /^\/channel\/(UC[\w-]{22})\/videos$/.exec(u.pathname)
      if (tab) return ok((uploads.get(tab[1]) ?? []).map((id) => `{"videoId":"${id}"}`).join(','))
      const page = u.pathname === '/watch' ? pagesById.get(u.searchParams.get('v')!) : undefined
      if (page) return ok(`<meta name="title" content="${page.title}"><meta itemprop="datePublished" content="${page.published}">`)
      return { ok: false, status: 404, text: async () => '' }
    }
    const yt = { fetch: fake, ytdlp: null, now }
    const rows = (channelId: string): number =>
      (bdb.prepare('SELECT COUNT(*) AS n FROM watch_videos WHERE channel_id = ?').get(channelId) as { n: number }).n

    // Adding a channel brings its last 48 h along (the default setting); older ones are seen. The
    // window is "published after now - 48 h"; a hidden Short is stored but not listed or counted.
    assert.equal(repo.getWatchList().backfillHours, 48)
    feeds.set(A, [
      { id: 'aRecent0001', title: 'One hour old', published: ago(1) },
      { id: 'aShort00001', title: 'A Short', published: ago(2), short: true },
      { id: 'aRecent0002', title: 'Yesterday', published: ago(47) },
      { id: 'aEdge000001', title: 'Exactly 48 h', published: ago(48) },
      { id: 'aOld0000001', title: 'Older', published: ago(49) }
    ])
    let ch = await repo.addChannelFromInput(A, yt)
    assert.equal(ch.unwatchedCount, 2)
    assert.deepEqual(repo.getWatchList().unwatched.map((v) => v.videoId), ['aRecent0001', 'aRecent0002'])
    assert.deepEqual(
      ['aShort00001', 'aEdge000001', 'aOld0000001'].map((id) => repo.getVideo(id)!.status),
      ['unwatched', 'seen', 'seen']
    )
    assert.equal(repo.getVideo('aRecent0002')!.firstSeenAt, now.toISOString())
    assert.ok(!urls.some((x) => x.endsWith('/videos')), 'a feed with room to spare: the uploads list is not needed')

    // A Patreon episode watched before its YouTube upload was listed (a sure twin).
    patreon = [{ guid: 'twin', title: 'The twin episode', published: new Date(Date.parse(ago(55))).toUTCString(), media: 'audio/mpeg' }]
    await repo.setPatreonFeed(A, 'https://www.patreon.com/rss/a?auth=x', { fetch: fake, now: new Date(ago(100)) })
    repo.markWatched(['patreon:twin'], now)

    // "Pull recent videos" over 72 h: the older ones go on the list; the watched one stays watched,
    // listed ones aren't duplicated, and the YouTube twin of the watched Patreon episode comes in watched.
    repo.markWatched(['aRecent0001'], now)
    feeds.get(A)!.push({ id: 'aTwin000001', title: 'The twin episode', published: ago(56) })
    const before = rows(A)
    let r = await repo.pullRecentVideos(A, { ...yt, hours: 72 })
    assert.deepEqual(r, { channelId: A, title: 'Channel A', since: ago(72), added: 2 })
    assert.deepEqual(repo.getWatchList().unwatched.map((v) => v.videoId), ['aRecent0002', 'aEdge000001', 'aOld0000001'])
    assert.equal(repo.getVideo('aRecent0001')!.status, 'watched')
    assert.equal(repo.getVideo('aTwin000001')!.status, 'watched')
    assert.equal(rows(A), before + 1) // only the twin was new
    // Running it again changes nothing.
    r = await repo.pullRecentVideos(A, { ...yt, hours: 72 })
    assert.equal(r.added, 0)
    assert.equal(rows(A), before + 1)
    await assert.rejects(repo.pullRecentVideos(OTHER, yt), /Not following/)
    await assert.rejects(repo.pullRecentVideos(A, { ...yt, hours: 0 }), /more than 0/)
    await assert.rejects(repo.pullRecentVideos(A, { ...yt, hours: 337 }), /at most 336/)
    await assert.rejects(repo.pullRecentVideos(A, { ...yt, since: 'soon' }), /Not a date/)
    // Offline: an error, nothing changed.
    down = true
    await assert.rejects(repo.pullRecentVideos(A, yt), /offline/)
    down = false

    // The setting: 0 = new channels start empty; pulling then still uses a window (48 h by default).
    assert.equal(repo.setBackfillHours(0), 0)
    assert.equal(repo.getWatchList().backfillHours, 0)
    for (const bad of [-1, 337, 1.5, NaN]) assert.throws(() => repo.setBackfillHours(bad), /whole number of hours from 0 to 336/)
    feeds.set(B, [
      { id: 'bRecent0001', title: 'B one hour old', published: ago(1) },
      { id: 'bFriday0001', title: 'B Friday 1 AM Pacific', published: '2026-11-20T09:00:00.000Z' },
      { id: 'bThursday01', title: 'B Thursday 11:59 PM Pacific', published: '2026-11-20T07:59:00.000Z' }
    ])
    ch = await repo.addChannelFromInput(B, yt)
    assert.equal(ch.unwatchedCount, 0)
    await assert.rejects(repo.addChannelFromInput(FULL, { ...yt, backfillHours: -1 }), /whole number/)
    r = await repo.pullRecentVideos(B, { ...yt, hours: 2 })
    assert.equal(r.added, 1)
    assert.equal(repo.getVideo('bFriday0001')!.status, 'seen')
    repo.setBackfillHours(48)

    // More than the feed's 15 videos in the window: the uploads are walked (newest first) until one
    // published before the window; a Summarize channel's backfilled videos are queued for summaries.
    const fullFeed = Array.from({ length: 15 }, (_, i) => ({
      id: `cFeed${String(i).padStart(6, '0')}`,
      title: `Feed ${i}`,
      published: ago(i + 1)
    }))
    const extra = [
      { id: 'cExtra00001', title: 'Extra 1', published: ago(30) },
      { id: 'cExtra00002', title: 'Extra 2', published: ago(40) },
      { id: 'cOld0000001', title: 'Before the window', published: ago(60) },
      { id: 'cNever00001', title: 'Never fetched', published: ago(70) }
    ]
    feeds.set(FULL, fullFeed)
    uploads.set(FULL, [...fullFeed, ...extra].map((v) => v.id))
    for (const v of extra) pagesById.set(v.id, v)
    ch = await repo.addChannelFromInput(FULL, { ...yt, mode: 'summarize' })
    assert.equal(ch.unwatchedCount, 17)
    assert.equal(repo.getVideo('cExtra00002')!.title, 'Extra 2') // details from the watch page
    assert.equal(repo.getVideo('cOld0000001'), null)
    assert.ok(!urls.some((x) => x.includes('cNever00001')))
    let wl = repo.getWatchList()
    assert.equal(wl.toRead.filter((v) => v.channelId === FULL).length, 17)
    assert.ok(wl.toRead.every((v) => v.summary?.status === 'pending'))
    assert.equal(wl.summaries.pending, 17)
    // A failing watch page doesn't stop the add (only the part past the feed is missing).
    repo.removeChannel(FULL)
    pagesById.delete('cExtra00001')
    ch = await repo.addChannelFromInput(FULL, yt)
    assert.equal(ch.unwatchedCount, 15)
    for (const v of extra) pagesById.set(v.id, v)

    // The one-time backfill: since Fri Nov 20, 00:00 Pacific, for every followed channel; retried
    // while a channel fails; then never again.
    assert.equal(ONE_TIME_BACKFILL_SINCE, '2026-11-20T08:00:00.000Z')
    assert.match(
      new Date(ONE_TIME_BACKFILL_SINCE).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
      /^11\/20\/2026, 12:00:00\sAM$/
    )
    down = true
    let once = await repo.runOneTimeBackfill(yt)
    assert.equal(once!.errors.length, 3)
    assert.equal(repo.getVideo('bFriday0001')!.status, 'seen')
    down = false
    once = await repo.runOneTimeBackfill(yt)
    assert.deepEqual(once, { added: 2, errors: [] }) // B's Friday video + FULL's Extra 1 (Extra 2 is from Thursday)
    assert.equal(repo.getVideo('bFriday0001')!.status, 'unwatched')
    assert.equal(repo.getVideo('bThursday01')!.status, 'seen')
    assert.equal(repo.getVideo('aRecent0001')!.status, 'watched')
    assert.equal(repo.getVideo('cExtra00001')!.status, 'unwatched')
    assert.equal(repo.getVideo('cExtra00002'), null)
    const fetches = urls.length
    assert.equal(await repo.runOneTimeBackfill(yt), null)
    assert.equal(urls.length, fetches)
    bdb.close()

    // A database first opened long after it shipped skips it (nothing fetched), for good.
    const ldb = openDatabase(join(dir, 'late.db'))
    const late = new WatchRepository(ldb)
    assert.equal(await late.runOneTimeBackfill({ ...yt, now: new Date('2026-12-10T00:00:00Z') }), null)
    assert.equal(await late.runOneTimeBackfill(yt), null)
    assert.equal(urls.length, fetches)
    ldb.close()
  }

  console.log('watch-smoke: all checks passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
