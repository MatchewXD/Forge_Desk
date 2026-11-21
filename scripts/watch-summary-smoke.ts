// Watch List "Summarize" channels (Forge #166), in plain Node against a temp database, a fake
// YouTube (fake fetch: feeds, watch pages, caption tracks) and a mocked Anthropic API (a fake
// SummaryClient, and a fake fetch under the real SDK client). No network, no real API calls.
//   npm run test:watch   (runs this after watch-smoke.ts)
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  MemoryKeyStore,
  SummaryApiError,
  WATCH_SUMMARY_MAX_ATTEMPTS,
  WATCH_TRANSCRIPT_MAX_ATTEMPTS,
  WatchRepository,
  WatchSummarizer,
  WindowsCredentialStore,
  captionTracksFromPage,
  chunkParagraphs,
  estimateSummaryCost,
  openDatabase,
  parseJson3,
  pickTrack,
  summarizeTranscript,
  summaryCost,
  summaryRetryDelayMs,
  transcriptText,
  type FetchLike,
  type SummaryClient,
  type SummaryRequest,
  type TranscriptCue,
  type YtDlpRunner
} from '../src/shared/db/index.ts'
import { AnthropicSummaryClient, validateApiKey } from '../src/shared/db/watch-anthropic.ts'

const BASED_CAMP = 'UCKl1rNF6tE8waTadKDiYKmg'
const H = (n: number): string => new Date(Date.UTC(2026, 10, 1, 0, 0, 0) + n * 3600_000).toISOString()

// ---------- a fake YouTube ----------

interface FakeVideo {
  id: string
  title: string
  published: string
  /** caption cues; undefined = no captions on the page */
  cues?: TranscriptCue[]
  /** the transcript request fails */
  captionsDown?: boolean
}

function feedXml(channelId: string, videos: FakeVideo[]): string {
  return `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
<yt:channelId>${channelId.slice(2)}</yt:channelId><title>Fake channel</title>
${videos
  .map(
    (v) => `<entry><yt:videoId>${v.id}</yt:videoId><title>${v.title}</title>
<link rel="alternate" href="https://www.youtube.com/watch?v=${v.id}"/><published>${v.published}</published>
<media:group><media:description>about ${v.title}</media:description></media:group></entry>`
  )
  .join('\n')}</feed>`
}

function watchPage(v: FakeVideo): string {
  const tracks = v.cues
    ? `"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=${v.id}\\u0026lang=de","languageCode":"de","kind":"asr"},{"baseUrl":"https://www.youtube.com/api/timedtext?v=${v.id}\\u0026lang=en","languageCode":"en","kind":"asr","name":{"simpleText":"English (auto-generated)"}}],`
    : ''
  return `<html><head><title>${v.title} - YouTube</title><meta name="title" content="${v.title}">
<meta itemprop="datePublished" content="${v.published}"></head><body><script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"OK"},"captions":{"playerCaptionsTracklistRenderer":{${tracks}"audioTracks":[]}},"videoDetails":{"videoId":"${v.id}","lengthSeconds":"1800","shortDescription":"Line one\\nLine \\"two\\""}};</script></body></html>`
}

function json3(cues: TranscriptCue[]): string {
  return JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 1000, id: 1 }, // window event without segs
      ...cues.map((c) => ({ tStartMs: c.start * 1000, dDurationMs: c.dur * 1000, segs: [{ utf8: c.text }] }))
    ]
  })
}

function makeYouTube(): {
  fetch: FetchLike
  feed: FakeVideo[]
  all: Map<string, FakeVideo>
  uploads: string[]
  urls: string[]
  offline: { on: boolean }
} {
  const feed: FakeVideo[] = []
  const all = new Map<string, FakeVideo>()
  const uploads: string[] = [] // newest first, the channel's Videos tab
  const urls: string[] = []
  const offline = { on: false }
  const ok = (body: string): Awaited<ReturnType<FetchLike>> => ({ ok: true, status: 200, text: async () => body })
  const fetch: FetchLike = async (url) => {
    urls.push(url)
    if (offline.on) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    const u = new URL(url)
    if (u.pathname === '/feeds/videos.xml') return ok(feedXml(u.searchParams.get('channel_id')!, feed))
    if (u.pathname.endsWith('/videos')) {
      return ok(`<html>${uploads.map((id) => `{"videoId":"${id}","title":"x"},{"videoId":"${id}"}`).join(',')}</html>`)
    }
    if (u.pathname === '/watch') {
      const v = all.get(u.searchParams.get('v')!)
      return v ? ok(watchPage(v)) : { ok: false, status: 404, text: async () => '' }
    }
    if (u.pathname === '/api/timedtext') {
      assert.equal(u.searchParams.get('fmt'), 'json3')
      assert.equal(u.searchParams.get('lang'), 'en', 'English track preferred over the German one')
      const v = all.get(u.searchParams.get('v')!)!
      if (v.captionsDown) return { ok: false, status: 429, text: async () => '' }
      return ok(json3(v.cues ?? []))
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  return { fetch, feed, all, uploads, urls, offline }
}

const cues = (n: number, every = 5): TranscriptCue[] =>
  Array.from({ length: n }, (_, i) => ({ start: i * every, dur: every, text: `sentence number ${i}` }))

// ---------- a mocked Anthropic API (SummaryClient) ----------

class FakeClient implements SummaryClient {
  requests: SummaryRequest[] = []
  fail: SummaryApiError | null = null
  async complete(req: SummaryRequest) {
    this.requests.push(req)
    if (this.fail) throw this.fail
    const part = /part (\d+) of (\d+)/.exec(req.prompt)
    return {
      json: {
        tldr: part ? `Part ${part[1]} notes.` : 'The video explains things. It concludes well.',
        key_points: part ? [`Point from part ${part[1]}`] : ['First point', 'Second point', '  '],
        moments: [
          { seconds: 65, label: 'An interesting claim' },
          { seconds: 5, label: 'The start' },
          { seconds: 999_999, label: 'Past the end (dropped)' }
        ]
      },
      inputTokens: 2_000,
      outputTokens: 400
    }
  }
}

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-summary-'))
try {
  // ---------- parsing and picking captions ----------
  assert.deepEqual(parseJson3(json3([{ start: 1.5, dur: 2, text: 'hello\nworld' }])), [{ start: 1.5, dur: 2, text: 'hello world' }])
  assert.throws(() => parseJson3('<html>'), /unreadable/)
  const page = watchPage({ id: 'abcdefghijk', title: 'T', published: H(0), cues: cues(2) })
  const tracks = captionTracksFromPage(page)
  assert.deepEqual(tracks.map((t) => [t.language, t.auto]), [['de', true], ['en', true]])
  assert.ok(tracks[1].url.includes('lang=en') && !tracks[1].url.includes('\\u0026'))
  assert.equal(captionTracksFromPage('<html>no player</html>').length, 0)
  const tr = (language: string, auto: boolean) => ({ language, auto, url: language })
  assert.equal(pickTrack([tr('de', false), tr('en', true), tr('en-GB', false)])!.language, 'en-GB') // English uploaded first
  assert.equal(pickTrack([tr('fr', true), tr('en', true), tr('en-orig', true)])!.language, 'en-orig')
  assert.equal(pickTrack([tr('fr', true), tr('de-orig', true)])!.language, 'de-orig') // original language
  assert.equal(pickTrack([]), null)

  // ---------- transcript text, chunking, cost ----------
  const paras = transcriptText([
    { start: 0, dur: 2, text: 'Hello there' },
    { start: 2, dur: 2, text: 'Hello there' }, // rolling-caption repeat
    { start: 10, dur: 2, text: 'second line' },
    { start: 31, dur: 2, text: 'later' },
    { start: 3725, dur: 2, text: 'much later' }
  ])
  assert.deepEqual(paras, ['[0:00] Hello there second line', '[0:31] later', '[1:02:05] much later'])
  assert.deepEqual(chunkParagraphs(['aaaa', 'bbbb', 'cccc'], 9), ['aaaa\nbbbb', 'cccc'])
  assert.equal(summaryCost('claude-haiku-5-5', 50_000, 0), 0.005)
  assert.equal(summaryCost('claude-haiku-5-5', 0, 1_000_000), 0.5)
  assert.equal(summaryCost('claude-haiku-5-5', 200_000, 0), 0.1) // long-context price ($0.50/M) above 100K
  assert.equal(summaryCost('claude-sonnet-5-5', 1_000_000, 1_000_000), 12)
  assert.equal(summaryCost('claude-opus-5-5', 1_000_000, 0), 4)
  assert.ok(estimateSummaryCost('claude-haiku-5-5', cues(720)) < 0.01) // an hour of captions: under a cent

  // ---------- summarizeTranscript: one call, or chunks + combine ----------
  {
    const client = new FakeClient()
    const calls: number[] = []
    const r = await summarizeTranscript(
      client,
      'claude-haiku-5-5',
      { title: 'A talk', channel: 'Chan', publishedAt: H(0), durationSeconds: 600 },
      cues(100),
      (c) => calls.push(c.costUsd)
    )
    assert.equal(client.requests.length, 1)
    assert.match(client.requests[0].prompt, /<transcript>\n\[0:00\] sentence number 0/)
    assert.match(client.requests[0].prompt, /"A talk" by Chan \(published 2026-11-01, length 10:00\)/)
    assert.equal(client.requests[0].model, 'claude-haiku-5-5')
    assert.deepEqual(r.keyPoints, ['First point', 'Second point']) // blanks dropped
    assert.deepEqual(r.moments, [
      { seconds: 5, label: 'The start' },
      { seconds: 65, label: 'An interesting claim' }
    ]) // sorted, past-the-end dropped
    assert.equal(calls.length, 1)
    assert.ok(Math.abs(calls[0] - summaryCost('claude-haiku-5-5', 2000, 400)) < 1e-12)

    // A long transcript (> one chunk): notes per part, then one combining call.
    const long: TranscriptCue[] = Array.from({ length: 4000 }, (_, i) => ({ start: i * 3, dur: 3, text: 'word '.repeat(30) + i }))
    const client2 = new FakeClient()
    const r2 = await summarizeTranscript(client2, 'claude-haiku-5-5', { title: 'Long', channel: 'C', publishedAt: H(0), durationSeconds: null }, long, () => undefined)
    assert.ok(client2.requests.length >= 3, `chunked: ${client2.requests.length} calls`)
    const n = client2.requests.length - 1
    assert.match(client2.requests[0].prompt, new RegExp(`part 1 of ${n}`))
    assert.match(client2.requests[n].prompt, /notes on each part/)
    assert.match(client2.requests[n].prompt, /Point from part 2/)
    assert.equal(r2.tldr, 'The video explains things. It concludes well.')
    for (const req of client2.requests) assert.ok(req.prompt.length < 220_000)

    // An empty summary is an error; a refused call's tokens are still reported.
    const empty: SummaryClient = { complete: async () => ({ json: { tldr: '', key_points: [], moments: [] }, inputTokens: 1, outputTokens: 1 }) }
    await assert.rejects(summarizeTranscript(empty, 'claude-haiku-5-5', { title: 't', channel: 'c', publishedAt: H(0), durationSeconds: null }, cues(3), () => undefined), /empty summary/)
    const refused: SummaryClient = {
      complete: async () => {
        throw new SummaryApiError('refusal', 'Claude declined', { inputTokens: 500, outputTokens: 10 })
      }
    }
    const seen: number[] = []
    await assert.rejects(
      summarizeTranscript(refused, 'claude-haiku-5-5', { title: 't', channel: 'c', publishedAt: H(0), durationSeconds: null }, cues(3), (c) => seen.push(c.inputTokens)),
      /declined/
    )
    assert.deepEqual(seen, [500])
  }

  // ---------- the real SDK client against a mocked API (fake fetch) ----------
  {
    const KEY = 'sk-ant-api03-' + 'x'.repeat(40)
    assert.equal(validateApiKey(`  ${KEY} `), KEY)
    assert.throws(() => validateApiKey('sk-proj-123'), /starts with "sk-ant-"/)
    const sent: { url: string; body: any; headers: Headers }[] = []
    let reply: { status: number; body: unknown } = { status: 200, body: {} }
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) })
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } })
    }) as typeof globalThis.fetch
    const api = new AnthropicSummaryClient(KEY, { fetch: fakeFetch, maxRetries: 0 })
    const message = (text: string, stop = 'end_turn') => ({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content: [{ type: 'text', text }],
      stop_reason: stop,
      stop_sequence: null,
      usage: { input_tokens: 1234, output_tokens: 321 }
    })
    reply = { status: 200, body: message(JSON.stringify({ tldr: 'Hi.', key_points: ['a'], moments: [] })) }
    const res = await api.complete({ model: 'claude-haiku-5-5', system: 'sys', prompt: 'hello', maxTokens: 8000 })
    assert.deepEqual(res, { json: { tldr: 'Hi.', key_points: ['a'], moments: [] }, inputTokens: 1234, outputTokens: 321 })
    assert.match(sent[0].url, /\/v1\/messages$/)
    assert.ok(sent[0].headers.get('x-api-key') === KEY || sent[0].headers.get('authorization') === `Bearer ${KEY}`)
    assert.equal(sent[0].body.model, 'claude-haiku-5-5')
    assert.equal(sent[0].body.system, 'sys')
    assert.deepEqual(sent[0].body.messages, [{ role: 'user', content: 'hello' }])
    assert.equal(sent[0].body.output_config.effort, 'low')
    assert.equal(sent[0].body.output_config.format.type, 'json_schema')
    assert.deepEqual(sent[0].body.output_config.format.schema.required, ['tldr', 'key_points', 'moments'])

    reply = { status: 200, body: message('', 'refusal') }
    await assert.rejects(api.complete({ model: 'm', system: 's', prompt: 'p', maxTokens: 10 }), (e: unknown) => {
      assert.ok(e instanceof SummaryApiError && e.kind === 'refusal')
      assert.deepEqual(e.usage, { inputTokens: 1234, outputTokens: 321 })
      return true
    })
    reply = { status: 200, body: message('not json') }
    await assert.rejects(api.complete({ model: 'm', system: 's', prompt: 'p', maxTokens: 10 }), /isn't JSON/)
    const kindOf = async (status: number, type: string): Promise<string> => {
      reply = { status, body: { type: 'error', error: { type, message: 'nope' } } }
      try {
        await api.complete({ model: 'm', system: 's', prompt: 'p', maxTokens: 10 })
        return 'none'
      } catch (e) {
        assert.ok(e instanceof SummaryApiError)
        assert.ok(!e.message.includes(KEY), 'the key never appears in an error')
        return e.kind
      }
    }
    assert.equal(await kindOf(401, 'authentication_error'), 'auth')
    assert.equal(await kindOf(429, 'rate_limit_error'), 'rate')
    assert.equal(await kindOf(529, 'overloaded_error'), 'rate')
    assert.equal(await kindOf(400, 'invalid_request_error'), 'other')
    reply = { status: 200, body: { id: 'claude-haiku-5-5', type: 'model', display_name: 'Haiku', created_at: '2026-01-01T00:00:00Z' } }
    await api.verify('claude-haiku-5-5')
    assert.match(sent.at(-1)!.url, /\/v1\/models\/claude-haiku-5-5$/)
    reply = { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } }
    await assert.rejects(api.verify('claude-haiku-5-5'), /rejected the API key/)
  }

  // ---------- repository + queue, end to end ----------
  {
    const db = openDatabase(join(dir, 'summary.db'))
    const repo = new WatchRepository(db)
    db.prepare('UPDATE watch_channels SET added_at = ?').run(H(0))
    const yt = makeYouTube()
    const add = (v: FakeVideo, inFeed = true): void => {
      yt.all.set(v.id, v)
      if (inFeed) yt.feed.unshift(v)
      yt.uploads.unshift(v.id)
    }
    const ytdlp = null // no yt-dlp in tests: the watch-page path
    let now = new Date(H(100))
    const client = new FakeClient()
    const keys = new MemoryKeyStore()
    const progress: string[] = []
    const summarizer = new WatchSummarizer({
      repo,
      getClient: async () => {
        const k = await keys.get()
        return k ? client : null
      },
      fetch: yt.fetch,
      ytdlp,
      now: () => now,
      onProgress: (p) => {
        if (p.running && p.currentTitle) progress.push(`${p.done + 1}/${p.total} ${p.currentTitle}`)
      }
    })

    // Default: Watch mode. New videos go on the Watch List, nothing is queued.
    assert.equal(repo.getChannel(BASED_CAMP)!.mode, 'watch')
    add({ id: 'aaaaaaaaaaa', title: 'Watch mode video', published: H(10), cues: cues(50) })
    await repo.checkFeeds({ fetch: yt.fetch, now, ytdlp })
    let wl = repo.getWatchList()
    assert.deepEqual(wl.unwatched.map((v) => v.videoId), ['aaaaaaaaaaa'])
    assert.equal(wl.unwatched[0].summary, null)
    assert.equal((await summarizer.run()).total, 0)

    // Switch to Summarize: unwatched videos are queued and leave the Watch List for the Read list.
    repo.setChannelMode(BASED_CAMP, 'summarize', now)
    wl = repo.getWatchList()
    assert.deepEqual([wl.unwatched.length, wl.toRead.map((v) => v.videoId)], [0, ['aaaaaaaaaaa']])
    assert.equal(wl.toRead[0].summary!.status, 'pending')
    assert.equal(wl.summaries.pending, 1)
    assert.throws(() => repo.setChannelMode(BASED_CAMP, 'binge' as never), /Unknown mode/)

    // No API key: nothing is spent, the queue says why.
    let p = await summarizer.run()
    assert.equal(p.stopped, 'no_key')
    assert.equal(client.requests.length, 0)
    await keys.set('sk-ant-test')

    // New videos on a Summarize channel are queued at ingest: one with captions, one old one without,
    // one fresh one without (captions may still come), a Short (hidden), and a Patreon-less channel.
    now = new Date(H(200))
    add({ id: 'bbbbbbbbbbb', title: 'Has captions', published: H(150), cues: cues(200) })
    add({ id: 'ccccccccccc', title: 'Never had captions', published: H(120) })
    add({ id: 'ddddddddddd', title: 'Brand new, no captions yet', published: H(199) })
    await repo.checkFeeds({ fetch: yt.fetch, now, ytdlp })
    assert.equal(repo.getWatchList().toRead.length, 4)

    p = await summarizer.run()
    assert.equal(p.stopped, null)
    assert.equal(p.running, false)
    assert.equal(p.done, 4)
    assert.deepEqual(progress.slice(-4).map((x) => x.split(' ')[0]), ['1/4', '2/4', '3/4', '4/4'])
    assert.match(progress.at(-4)!, /Brand new/) // newest first
    wl = repo.getWatchList()
    const byId = new Map([...wl.toRead, ...wl.unwatched].map((v) => [v.videoId, v]))
    // Summarized: on the Read list with TL;DR, points, timestamp links, length, cost.
    const s = byId.get('bbbbbbbbbbb')!.summary!
    assert.equal(s.status, 'done')
    assert.equal(s.tldr, 'The video explains things. It concludes well.')
    assert.deepEqual(s.keyPoints, ['First point', 'Second point'])
    assert.deepEqual(s.moments.map((m) => m.url), [
      'https://www.youtube.com/watch?v=bbbbbbbbbbb&t=5s',
      'https://www.youtube.com/watch?v=bbbbbbbbbbb&t=65s'
    ])
    assert.equal(s.durationSeconds, 1800) // from the page's lengthSeconds
    assert.equal(s.transcriptSource, 'youtube')
    assert.equal(s.model, 'claude-haiku-5-5')
    assert.ok(Math.abs(s.costUsd - summaryCost('claude-haiku-5-5', 2000, 400)) < 1e-12)
    // No captions on an older video: a normal Watch List card, "No transcript available".
    assert.ok(wl.unwatched.some((v) => v.videoId === 'ccccccccccc'))
    assert.equal(byId.get('ccccccccccc')!.summary!.status, 'no_transcript')
    // No captions yet on a fresh upload: stays on the Read list and is retried in a few hours.
    const fresh = byId.get('ddddddddddd')!.summary!
    assert.equal(fresh.status, 'pending')
    assert.match(fresh.lastError!, /No captions yet/)
    assert.equal(fresh.nextAttemptAt, new Date(now.getTime() + 3 * 3600_000).toISOString())
    assert.equal(repo.dueSummaryCount(now), 0)
    // Spending: per summary and for the month.
    assert.equal(wl.summaries.monthSummaries, 2)
    assert.ok(Math.abs(wl.summaries.monthSpentUsd - 2 * summaryCost('claude-haiku-5-5', 2000, 400)) < 1e-12)
    assert.ok(Math.abs(wl.summaries.avgCostPerSummaryUsd! - summaryCost('claude-haiku-5-5', 2000, 400)) < 1e-12)
    assert.equal(wl.summaries.month, '2026-11')

    // Mark read / Undo, like the Watch List.
    repo.markWatched(['bbbbbbbbbbb'], now)
    wl = repo.getWatchList()
    assert.ok(!wl.toRead.some((v) => v.videoId === 'bbbbbbbbbbb'))
    assert.deepEqual(wl.recentlyRead.map((v) => v.videoId), ['bbbbbbbbbbb'])
    assert.ok(!wl.recentlyWatched.some((v) => v.videoId === 'bbbbbbbbbbb'))
    repo.markUnwatched('bbbbbbbbbbb')
    assert.ok(repo.getWatchList().toRead.some((v) => v.videoId === 'bbbbbbbbbbb'))

    // Failures retry later with growing waits, then give up (failed, with Try again).
    assert.equal(summaryRetryDelayMs(1), 10 * 60_000)
    assert.equal(summaryRetryDelayMs(2), 30 * 60_000)
    assert.equal(summaryRetryDelayMs(20), 24 * 3600_000)
    now = new Date(H(300))
    add({ id: 'eeeeeeeeeee', title: 'Flaky captions', published: H(290), cues: cues(10), captionsDown: true })
    await repo.checkFeeds({ fetch: yt.fetch, now, ytdlp })
    // A transcript YouTube keeps refusing: retried with growing waits, then (Forge #213) marked
    // no_transcript so it shows on the Watch List instead of waiting on the Read list forever.
    for (let i = 1; i <= WATCH_TRANSCRIPT_MAX_ATTEMPTS; i++) {
      await summarizer.run()
      const e = repo.getVideo('eeeeeeeeeee')!.summary!
      assert.equal(e.attempts, i)
      assert.match(e.lastError!, /YouTube answered 429/)
      assert.equal(e.status, i < WATCH_TRANSCRIPT_MAX_ATTEMPTS ? 'pending' : 'no_transcript')
      if (e.nextAttemptAt) now = new Date(e.nextAttemptAt)
    }
    assert.ok(WATCH_TRANSCRIPT_MAX_ATTEMPTS < WATCH_SUMMARY_MAX_ATTEMPTS)
    assert.match(repo.getVideo('eeeeeeeeeee')!.summary!.lastError!, /Gave up on the transcript after 5 tries/)
    assert.ok(repo.getWatchList().unwatched.some((v) => v.videoId === 'eeeeeeeeeee'))
    yt.all.get('eeeeeeeeeee')!.captionsDown = false
    repo.retrySummary('eeeeeeeeeee')
    await summarizer.run()
    assert.equal(repo.getVideo('eeeeeeeeeee')!.summary!.status, 'done')

    // An API error on one video: recorded, retried later; others continue. Never throws.
    now = new Date(H(400))
    add({ id: 'fffffffffff', title: 'API trouble', published: H(390), cues: cues(10) })
    await repo.checkFeeds({ fetch: yt.fetch, now, ytdlp })
    client.fail = new SummaryApiError('other', 'Anthropic API error 400: bad', { inputTokens: 100, outputTokens: 0 })
    const spentBefore = repo.getSummaryStats(now).monthSpentUsd
    await summarizer.run()
    assert.equal(repo.getVideo('fffffffffff')!.summary!.attempts, 1)
    assert.ok(repo.getSummaryStats(now).monthSpentUsd > spentBefore, 'a billed failed call counts toward the cap')
    // Rate limit: no attempt counted, the run stops, retried in 15 min.
    now = new Date(H(401))
    client.fail = new SummaryApiError('rate', 'Anthropic rate limit reached; trying again later')
    p = await summarizer.run()
    assert.equal(p.stopped, 'rate')
    assert.equal(repo.getVideo('fffffffffff')!.summary!.attempts, 1)
    // Rejected key: the run stops, nothing is counted against the video.
    now = new Date(H(402))
    client.fail = new SummaryApiError('auth', 'Anthropic rejected the API key (401).')
    p = await summarizer.run()
    assert.deepEqual([p.stopped, p.message], ['auth', 'Anthropic rejected the API key (401).'])
    assert.equal(repo.getVideo('fffffffffff')!.summary!.attempts, 1)
    client.fail = null

    // The monthly cap: stops before spending past it, shows a notice, resumes when raised.
    repo.setSummarySettings({ monthlyCapUsd: 0.0001 })
    p = await summarizer.run()
    assert.equal(p.stopped, 'cap')
    assert.match(p.message!, /Monthly spending cap of \$0\.00 reached/)
    assert.equal(repo.getSummaryStats(now).capReached, true)
    assert.equal(repo.getVideo('fffffffffff')!.summary!.status, 'pending')
    // A cap that the next summary would go over also stops it (estimate before spending).
    const spent = repo.getSummaryStats(now).monthSpentUsd
    repo.setSummarySettings({ monthlyCapUsd: Math.ceil((spent + 0.000001) * 1e4) / 1e4 })
    assert.equal(repo.getSummaryStats(now).capReached, false) // raising the cap clears the notice
    p = await summarizer.run()
    assert.equal(p.stopped, 'cap')
    // Next month the cap starts over.
    assert.equal(repo.getSummaryStats(new Date(2026, 11, 2)).capReached, false)
    repo.setSummarySettings({ monthlyCapUsd: 5, model: 'claude-sonnet-5-5' })
    await summarizer.run()
    const f = repo.getVideo('fffffffffff')!.summary!
    assert.equal(f.status, 'done')
    assert.equal(f.model, 'claude-sonnet-5-5')
    assert.equal(client.requests.at(-1)!.model, 'claude-sonnet-5-5')
    assert.throws(() => repo.setSummarySettings({ model: 'gpt-5' }), /Unknown model/)
    assert.throws(() => repo.setSummarySettings({ monthlyCapUsd: -1 }), /between \$0 and \$1000/)
    assert.equal(repo.getSummaryStats().model, 'claude-sonnet-5-5')

    // Back to Watch mode: summarized videos return to the Watch List (with their summary).
    repo.setChannelMode(BASED_CAMP, 'watch', now)
    wl = repo.getWatchList()
    assert.equal(wl.toRead.length, 0)
    assert.equal(wl.unwatched.find((v) => v.videoId === 'fffffffffff')!.summary!.status, 'done')
    repo.setChannelMode(BASED_CAMP, 'summarize', now)

    // ---------- catch-up: more than 15 videos since the last check ----------
    const lastOk = repo.getChannel(BASED_CAMP)!.lastCheckedAt!
    now = new Date(H(1000))
    const burst: FakeVideo[] = []
    for (let i = 0; i < 20; i++) {
      const id = `burst${String(i).padStart(6, '0')}`
      const v = { id, title: `Burst ${i}`, published: H(500 + i * 10), cues: cues(5) }
      burst.push(v)
      yt.all.set(id, v)
      yt.uploads.unshift(id)
    }
    yt.feed.length = 0
    yt.feed.push(...burst.slice(5).reverse()) // the feed only has the newest 15
    // A failing backfill fails the check (last_checked_at stays, so it is tried again).
    yt.all.delete('burst000003')
    let r = await repo.checkFeeds({ fetch: yt.fetch, now, ytdlp })
    assert.match(r.errors[0].error, /YouTube answered 404/)
    assert.equal(repo.getChannel(BASED_CAMP)!.lastCheckedAt, lastOk)
    assert.equal(repo.getVideo('burst000019'), null)
    yt.all.set('burst000003', burst[3])
    r = await repo.checkFeeds({ fetch: yt.fetch, now, ytdlp })
    assert.deepEqual(r.errors, [])
    assert.equal(r.newVideos, 20)
    for (const v of burst) assert.equal(repo.getVideo(v.id)!.status, 'unwatched', v.id)
    assert.equal(repo.getVideo('burst000002')!.title, 'Burst 2') // details from the watch page
    assert.equal(repo.getVideo('burst000002')!.publishedAt, H(520))
    assert.equal(repo.getVideo('burst000002')!.description, 'Line one\nLine "two"')
    assert.equal(repo.getVideo('burst000002')!.summary!.status, 'pending') // queued like the rest
    // No gap (a known video in the feed): the uploads list isn't fetched.
    const before = yt.urls.length
    await repo.checkFeeds({ fetch: yt.fetch, now: new Date(H(1001)), ytdlp })
    assert.ok(!yt.urls.slice(before).some((u) => u.endsWith('/videos')))
    // yt-dlp is used when present (flat playlist for the uploads list, -J for captions).
    const ytCalls: string[][] = []
    const fakeYtDlp: YtDlpRunner = async (args) => {
      ytCalls.push(args)
      if (args.includes('--flat-playlist')) return { code: 0, stdout: JSON.stringify({ entries: [{ id: 'x' }] }), stderr: '' }
      return {
        code: 0,
        stdout: JSON.stringify({
          duration: 61.4,
          subtitles: {},
          automatic_captions: { en: [{ ext: 'vtt', url: 'https://x/vtt' }, { ext: 'json3', url: 'https://www.youtube.com/api/timedtext?v=burst000019&lang=en' }] }
        }),
        stderr: ''
      }
    }
    const { fetchTranscript, listChannelUploads } = await import('../src/shared/db/index.ts')
    assert.deepEqual(await listChannelUploads(BASED_CAMP, { fetch: yt.fetch, ytdlp: fakeYtDlp }), ['x'])
    const t = await fetchTranscript('burst000019', { fetch: yt.fetch, ytdlp: fakeYtDlp })
    assert.deepEqual([t!.source, t!.durationSeconds, t!.cues.length], ['yt-dlp', 61, 5])
    assert.ok(ytCalls[1].includes('--skip-download'))
    // Offline: the transcript fetch fails as a retryable error, not "no transcript".
    yt.offline.on = true
    await assert.rejects(fetchTranscript('burst000019', { fetch: yt.fetch, ytdlp: null }), /Couldn't reach YouTube/)
    yt.offline.on = false

    // Removing the channel removes its summaries; the spending log stays for the cap.
    const usageRows = (db.prepare('SELECT COUNT(*) AS n FROM watch_api_usage').get() as { n: number }).n
    repo.removeChannel(BASED_CAMP)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM watch_summaries').get() as { n: number }).n, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM watch_api_usage').get() as { n: number }).n, usageRows)
    // The API key is never in the database.
    const dump = JSON.stringify(['app_settings', 'watch_api_usage'].map((tb) => db.prepare(`SELECT * FROM ${tb}`).all()))
    assert.ok(!dump.includes('sk-ant'))
    db.close()
  }

  // ---------- backfill (Forge #210): backfilled videos of a Summarize channel keep to the cap ----------
  {
    const db = openDatabase(join(dir, 'backfill.db'))
    const repo = new WatchRepository(db)
    const yt = makeYouTube()
    const now = new Date(H(100))
    for (let i = 0; i < 4; i++) {
      const v = { id: `bfill${String(i).padStart(6, '0')}`, title: `Backfilled ${i}`, published: H(90 + i), cues: cues(20) }
      yt.all.set(v.id, v)
      yt.feed.unshift(v)
    }
    db.prepare('UPDATE watch_channels SET added_at = ?, mode = ?').run(H(100), 'summarize')
    await repo.checkFeeds({ fetch: yt.fetch, now, ytdlp: null })
    assert.equal(repo.getWatchList().toRead.length, 0) // out before the channel was added: seen
    const client = new FakeClient()
    const summarizer = new WatchSummarizer({
      repo,
      getClient: async () => client,
      fetch: yt.fetch,
      ytdlp: null,
      now: () => now
    })
    const r = await repo.pullRecentVideos(BASED_CAMP, { hours: 48, fetch: yt.fetch, ytdlp: null, now })
    assert.equal(r.added, 4)
    assert.equal(repo.getSummaryStats(now).pending, 4)
    // At the cap nothing is summarized (and nothing spent); the videos wait on the Read list.
    repo.setSummarySettings({ monthlyCapUsd: 0 })
    let p = await summarizer.run()
    assert.equal(p.stopped, 'cap')
    assert.equal(client.requests.length, 0)
    assert.equal(repo.getSummaryStats(now).monthSpentUsd, 0)
    assert.equal(repo.getWatchList().toRead.length, 4)
    // Below the cap they are summarized and counted like any other summary.
    repo.setSummarySettings({ monthlyCapUsd: 5 })
    p = await summarizer.run()
    assert.deepEqual([p.stopped, p.done], [null, 4])
    const stats = repo.getSummaryStats(now)
    assert.equal(stats.monthSummaries, 4)
    assert.ok(Math.abs(stats.monthSpentUsd - 4 * summaryCost('claude-haiku-5-5', 2000, 400)) < 1e-12)
    // Pulling again doesn't queue (or pay for) anything twice.
    assert.equal((await repo.pullRecentVideos(BASED_CAMP, { hours: 48, fetch: yt.fetch, ytdlp: null, now })).added, 0)
    assert.equal(repo.getSummaryStats(now).pending, 0)
    db.close()
  }

  // ---------- key stores ----------
  {
    const mem = new MemoryKeyStore()
    assert.equal(await mem.get(), null)
    await mem.set('sk-ant-x')
    assert.equal(await mem.get(), 'sk-ant-x')
    await mem.delete()
    assert.equal(await mem.get(), null)
    assert.throws(() => new WindowsCredentialStore("bad'name"), /Invalid credential name/)
    if (process.platform === 'win32') {
      // A real round trip through Windows Credential Manager, under a throwaway name.
      const store = new WindowsCredentialStore(`ForgeDesk/test-${randomUUID()}`)
      try {
        assert.equal(await store.get(), null)
        const secret = 'sk-ant-test-' + randomUUID() + "-quote'\"$`"
        await store.set(secret)
        assert.equal(await store.get(), secret)
        await store.delete()
        assert.equal(await store.get(), null)
        await store.delete() // deleting a missing one is fine
      } finally {
        await store.delete().catch(() => undefined)
      }
    }
  }

  console.log('watch-summary-smoke: all checks passed')
} finally {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* a failed check may leave the DB open; don't hide its error */
  }
}
