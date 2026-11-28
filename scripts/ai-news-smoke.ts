// AI News (Forge #326), in plain Node against a temp database, a fake fetch (RSS + Atom feeds, a
// dead feed) and a fake SummaryClient (no network, no API key). Part of `npm run test:watch`.
// Covers: feed parsing (RSS 2.0, Atom, CDATA / entities / HTML snippets, old articles skipped),
// default feeds seeded once, grouping (2 outlets → 1 card, a new story → a new card, a late article
// joins its card), card text written by the model (only titles + snippets sent), Got it / Save /
// Mute / restore persisting, Add to Idea Vault, the monthly cap (no API call, "paused"), no key
// (headlines only), a dead feed recorded while the rest go on, the morning schedule, and the Brief card.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AI_NEWS_PAUSED_CAP,
  AI_NEWS_PAUSED_NO_KEY,
  AiNewsRepository,
  AiNewsRunner,
  DEFAULT_AI_NEWS_FEEDS,
  IdeaRepository,
  TaskRepository,
  WatchRepository,
  openDatabase,
  parseNewsFeed,
  type SummaryClient,
  type SummaryRequest
} from '../src/shared/db/index.ts'
import { BriefService } from '../src/shared/brief/index.ts'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const dir = mkdtempSync(join(tmpdir(), 'forge-ai-news-'))
const db = openDatabase(join(dir, 'news.db'))
const watch = new WatchRepository(db)
const repo = new AiNewsRepository(db, watch)
const ideas = new IdeaRepository(db)
let clock = new Date('2026-11-27T15:00:00Z').getTime()
const now = (): Date => new Date(clock)
const hoursAgo = (h: number): string => new Date(clock - h * 3_600_000).toUTCString()

// Two test feeds instead of the defaults.
for (const f of repo.listFeeds()) repo.removeFeed(f.id)
const rss = repo.addFeed('https://outlet-a.example/ai/feed', 'Outlet A')
const atom = repo.addFeed('https://outlet-b.example/atom.xml', 'Outlet B')
repo.addFeed('https://gone.example/feed', 'Gone')

const rssDoc = (items: { title: string; guid: string; at: string; desc?: string }[]): string =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Outlet A</title>${items
    .map((i) => `<item><title><![CDATA[${i.title}]]></title><link>https://outlet-a.example/${i.guid}</link><guid>${i.guid}</guid><pubDate>${i.at}</pubDate><description>${i.desc ?? '&lt;p&gt;Some &amp;amp; text&lt;/p&gt;'}</description></item>`)
    .join('')}</channel></rss>`
const atomDoc = (entries: { title: string; id: string; at: string }[]): string =>
  `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Outlet B</title>${entries
    .map((e) => `<entry><title type="html">${e.title}</title><link rel="alternate" href="https://outlet-b.example/${e.id}"/><id>urn:${e.id}</id><published>${new Date(e.at).toISOString()}</published><summary>${e.title} summary</summary></entry>`)
    .join('')}</feed>`

let feeds: Record<string, string> = {}
const fakeFetch = async (url: string) => {
  if (url.includes('gone.example')) return { ok: false, status: 404, text: async () => 'not found' }
  const body = feeds[url]
  if (!body) throw new Error(`no fake for ${url}`)
  return { ok: true, status: 200, text: async () => body }
}

const calls: SummaryRequest[] = []
const fakeClient: SummaryClient = {
  async complete(req) {
    calls.push(req)
    if (req.schema && JSON.stringify(req.schema).includes('item_ids')) {
      // Group by a keyword in the title: "Claude" stories together, "Video" stories together.
      const ids = [...req.prompt.matchAll(/<article id="(\d+)"[^>]*>\n([^\n]*)/g)].map((m) => ({ id: Number(m[1]), title: m[2] }))
      const existing = [...req.prompt.matchAll(/<story id="(\d+)">([^\n<]*)/g)].map((m) => ({ id: Number(m[1]), title: m[2] }))
      const key = (t: string): string => (/claude/i.test(t) ? 'claude' : /video/i.test(t) ? 'video' : t)
      const groups = new Map<string, { topic_id: number; title: string; item_ids: number[] }>()
      for (const a of ids) {
        const k = key(a.title)
        const known = existing.find((e) => key(e.title) === k)
        const g = groups.get(k) ?? { topic_id: known?.id ?? 0, title: known?.title ?? a.title, item_ids: [] }
        g.item_ids.push(a.id)
        groups.set(k, g)
      }
      return { json: { groups: [...groups.values()] }, inputTokens: 1000, outputTokens: 200 }
    }
    const stories = [...req.prompt.matchAll(/<story id="(\d+)">\n<article outlet="[^"]*">([^\n<]*)/g)].map((m) => ({ id: Number(m[1]), title: m[2] }))
    return {
      json: {
        cards: stories.map((s) => ({
          topic_id: s.id,
          title: `Card: ${s.title.slice(0, 40)}`,
          summary: 'A new thing happened. It matters. More details. Even more.',
          why_it_matters: 'Useful for a small game studio.',
          tags: ['Models', 'Bogus tag']
        }))
      },
      inputTokens: 800,
      outputTokens: 300
    }
  }
}
let keySet = true
const runner = new AiNewsRunner({ repo, watch, getClient: async () => (keySet ? fakeClient : null), fetch: fakeFetch as never, now })

try {
  console.log('ai-news-smoke')

  await test('feed parsing: RSS 2.0 and Atom, CDATA / entities / HTML stripped, links and dates', () => {
    const r = parseNewsFeed(rssDoc([{ title: 'Claude 6 &amp; friends', guid: 'g1', at: hoursAgo(1), desc: '&lt;p&gt;Big &lt;b&gt;news&lt;/b&gt; &amp;amp; more&lt;/p&gt;' }]))
    assert.equal(r.title, 'Outlet A')
    assert.deepEqual([r.items[0].title, r.items[0].url, r.items[0].snippet], ['Claude 6 & friends', 'https://outlet-a.example/g1', 'Big news & more'])
    assert.ok(r.items[0].publishedAt?.endsWith('Z'))
    const a = parseNewsFeed(atomDoc([{ title: 'Video model X', id: 'e1', at: hoursAgo(2) }]))
    assert.deepEqual([a.title, a.items[0].url, a.items[0].guid], ['Outlet B', 'https://outlet-b.example/e1', 'urn:e1'])
    assert.throws(() => parseNewsFeed('<html><body>nope</body></html>'), /not an RSS or Atom feed/)
  })

  await test('the default feeds are seeded once (removing them is remembered)', () => {
    assert.ok(DEFAULT_AI_NEWS_FEEDS.length >= 8)
    assert.deepEqual(new AiNewsRepository(db, watch).listFeeds().map((f) => f.title), ['Outlet A', 'Outlet B', 'Gone'])
    assert.throws(() => repo.addFeed('ftp://x'), /http/)
    assert.throws(() => repo.addFeed('https://outlet-a.example/ai/feed'), /already/)
  })

  await test('2 outlets on one story → 1 card; another story → its own card; the model writes the text', async () => {
    feeds = {
      [rss.url]: rssDoc([
        { title: 'Anthropic ships Claude 6', guid: 'a1', at: hoursAgo(3) },
        { title: 'A very old story', guid: 'old', at: hoursAgo(200) }
      ]),
      [atom.url]: atomDoc([
        { title: 'Claude 6 arrives with agents', id: 'b1', at: hoursAgo(2) },
        { title: 'New video model generates 3D scenes', id: 'b2', at: hoursAgo(1) }
      ])
    }
    const r = await runner.run()
    assert.equal(r.added, 3, 'the 200-hour-old article is skipped')
    assert.equal(r.newCards, 2)
    assert.equal(r.summarized, 2)
    assert.equal(r.paused, null)
    assert.deepEqual(r.feedErrors.map((e) => e.feed), ['Gone'], 'a dead feed is recorded, the rest go on')
    assert.match(repo.listFeeds().find((f) => f.title === 'Gone')!.lastError ?? '', /404/)
    const cards = repo.listCards()
    assert.equal(cards.length, 2)
    const claude = cards.find((c) => c.sources.length === 2)!
    assert.ok(claude, 'one card with both outlets')
    assert.deepEqual(claude.sources.map((s) => s.outlet).sort(), ['Outlet A', 'Outlet B'])
    assert.match(claude.summary ?? '', /A new thing happened/)
    assert.deepEqual(claude.tags, ['Models'], 'unknown tags dropped')
    // Only article titles / snippets reached the model.
    const sent = calls.map((c) => c.prompt).join('\n')
    assert.ok(!sent.includes('news.db') && !sent.includes('Matt'), 'no local data in prompts')
    // Usage counts toward the Watch List's monthly cap.
    assert.ok(watch.getSummaryStats(now()).monthSpentUsd > 0)
  })

  await test('a late article joins its card (+1 source) instead of a duplicate', async () => {
    clock += 3_600_000
    feeds[rss.url] = rssDoc([
      { title: 'Anthropic ships Claude 6', guid: 'a1', at: hoursAgo(4) },
      { title: 'Hands-on with Claude 6', guid: 'a2', at: hoursAgo(0.5) }
    ])
    const before = repo.listCards().length
    const r = await runner.run()
    assert.equal(r.added, 1)
    assert.equal(r.newCards, 0)
    const cards = repo.listCards()
    assert.equal(cards.length, before)
    assert.equal(cards.find((c) => /claude/i.test(c.sources.map((s) => s.title).join(' ')))!.sources.length, 3)
  })

  await test('Got it / Save / Mute / restore persist; Add to Idea Vault makes one idea', () => {
    const [a, b] = repo.listCards()
    repo.setSaved(a.id, true)
    repo.gotIt(a.id)
    assert.ok(!repo.listCards().some((c) => c.id === a.id), 'Got it archives')
    assert.ok(repo.listSaved().some((c) => c.id === a.id), 'still on the Saved list')
    repo.mute(b.id)
    const fresh = new AiNewsRepository(db, watch)
    assert.equal(fresh.getCard(a.id).status, 'archived')
    assert.equal(fresh.getCard(b.id).status, 'muted')
    assert.equal(fresh.getCard(a.id).saved, true)
    repo.restore(a.id)
    const withIdea = repo.addToIdeas(a.id, ideas)
    assert.ok(withIdea.ideaId)
    assert.equal(repo.addToIdeas(a.id, ideas).ideaId, withIdea.ideaId, 'only once')
    const idea = ideas.getIdea(withIdea.ideaId!)!
    assert.equal(idea.inbox, true)
    assert.match(idea.body, /\*\*Sources:\*\*/)
    repo.restore(b.id)
  })

  await test('a muted story stays muted when new articles join it', async () => {
    const video = repo.listCards().find((c) => /video/i.test(c.sources[0].title))!
    repo.mute(video.id)
    clock += 3_600_000
    feeds[atom.url] = atomDoc([{ title: 'Another video model story', id: 'b3', at: hoursAgo(0.2) }])
    await runner.run()
    assert.equal(repo.getCard(video.id).status, 'muted')
    assert.equal(repo.getCard(video.id).sources.length, 2)
    assert.ok(!repo.listCards().some((c) => c.id === video.id))
    repo.restore(video.id)
  })

  await test('monthly cap reached → no API call, "AI News paused", headlines only', async () => {
    watch.setSummarySettings({ monthlyCapUsd: 0 })
    clock += 3_600_000
    feeds[rss.url] = rssDoc([{ title: 'EU passes new AI rules', guid: 'a3', at: hoursAgo(0.1) }])
    const n = calls.length
    const r = await runner.run()
    assert.equal(calls.length, n, 'no API call')
    assert.equal(r.paused, AI_NEWS_PAUSED_CAP)
    assert.equal(repo.overview().paused, AI_NEWS_PAUSED_CAP)
    const card = repo.listCards().find((c) => c.sources.some((s) => s.title === 'EU passes new AI rules'))!
    assert.ok(card, 'grouped by the keyword fallback')
    assert.equal(card.summary, null, 'headline only')
    watch.setSummarySettings({ monthlyCapUsd: 5 })
  })

  await test('no API key → headlines only; once the key is back the cards get their text', async () => {
    keySet = false
    clock += 3_600_000
    feeds[atom.url] = atomDoc([{ title: 'Startup raises money for robots', id: 'b4', at: hoursAgo(0.1) }])
    const r = await runner.run()
    assert.equal(r.paused, AI_NEWS_PAUSED_NO_KEY)
    assert.equal(repo.listCards().find((c) => c.sources.some((s) => s.title === 'Startup raises money for robots'))!.summary, null)
    keySet = true
    clock += 3_600_000
    const r2 = await runner.run()
    assert.equal(r2.paused, null)
    assert.ok(r2.summarized >= 2, 'the waiting cards get written')
    assert.ok(repo.listCards().every((c) => c.summary))
  })

  await test('the morning refresh is due once a day after 5 AM local; the Brief takes the top 3', () => {
    repo.markRun(new Date(2026, 10, 27, 6, 0), null)
    assert.equal(repo.dailyDue(new Date(2026, 10, 27, 20, 0)), false, 'already ran this morning')
    assert.equal(repo.dailyDue(new Date(2026, 10, 28, 4, 0)), false, 'not before 5 AM')
    assert.equal(repo.dailyDue(new Date(2026, 10, 28, 5, 1)), true)
    assert.ok(repo.top(3).length <= 3)
    assert.deepEqual(repo.top(3).map((c) => c.id), repo.listCards().slice(0, 3).map((c) => c.id))
  })

  await test('the Brief shows an "AI News" card with the top 3 new stories (links to the page)', async () => {
    const brief = new BriefService(db, { tasks: new TaskRepository(db), watch, aiNews: repo })
    const b = await brief.getBrief({ now: now() })
    const card = b.cards.find((c) => c.id === 'ai-news')!
    assert.ok(card, JSON.stringify(b.cards.map((c) => c.id)))
    assert.equal(card.page, 'news')
    assert.equal(card.lines.length, Math.min(3, repo.listCards().length))
    assert.ok(card.lines.every((l) => l.url?.startsWith('https://')))
  })

  console.log(`ai-news-smoke: ${passed} passed`)
} finally {
  db.close()
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows may still hold the file
  }
}
