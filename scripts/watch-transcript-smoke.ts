// Watch List transcripts (Forge #213): YouTube's web watch page now lists only caption tracks that
// need a "proof of origin" token (`exp=xpe`) and answers them with an empty 200 body. The fix asks
// the innertube player as the Android app (tracks without that token, plain timedtext XML), re-asks
// an empty track with a short backoff, and the summarizer gives up after a few tries (no_transcript).
// Fixtures in scripts/fixtures/youtube/ follow the real responses' shape (trimmed, ids/signatures
// faked). No network, no real API calls.
//   npm run test:watch   (runs this after watch-summary-smoke.ts)
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WATCH_TRANSCRIPT_MAX_ATTEMPTS,
  WatchRepository,
  WatchSummarizer,
  captionTracksFromPage,
  fetchTranscript,
  needsPoToken,
  openDatabase,
  parseCaptions,
  parsePlayerResponse,
  parseTimedTextXml,
  type FetchLike,
  type SummaryClient
} from '../src/shared/db/index.ts'

const FIX = join(import.meta.dirname, 'fixtures', 'youtube')
const fixture = (name: string): string => readFileSync(join(FIX, name), 'utf8')
const PAGE = fixture('watch-page-po-token.html')
const PLAYER = fixture('player-android.json')
const TIMEDTEXT = fixture('timedtext.xml')
const SRV3 = fixture('srv3.xml')
const VIDEO = 'jzq2ZtclmA4'

interface Call {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
}

/** A fake YouTube that behaves like the real one did on Nov 21 2026 (PO-token tracks come back empty). */
function makeYouTube(opts: { player?: () => { status: number; body: string }; timedtext?: (u: URL) => string } = {}) {
  const calls: Call[] = []
  const ok = (body: string) => ({ ok: true, status: 200, text: async () => body })
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body })
    const u = new URL(url)
    if (u.pathname === '/watch') return ok(PAGE)
    if (u.pathname === '/youtubei/v1/player') {
      const r = opts.player?.() ?? { status: 200, body: PLAYER }
      return { ok: r.status < 400, status: r.status, text: async () => r.body }
    }
    if (u.pathname === '/api/timedtext') {
      if (u.searchParams.get('exp') === 'xpe') return ok('') // the bug: 200, empty body
      return ok(opts.timedtext?.(u) ?? TIMEDTEXT)
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  return { fetch, calls }
}

const noSleep = async (): Promise<void> => undefined

// ---------- parsing the recorded shapes ----------
{
  const pageTracks = captionTracksFromPage(PAGE)
  assert.equal(pageTracks.length, 1)
  assert.ok(needsPoToken(pageTracks[0].url), 'the web page track needs a PO token')
  const player = parsePlayerResponse(JSON.parse(PLAYER))
  assert.deepEqual([player.status, player.durationSeconds, player.tracks.length], ['OK', 1342, 1])
  assert.deepEqual([player.tracks[0].language, player.tracks[0].auto], ['en', true])
  assert.ok(!needsPoToken(player.tracks[0].url), 'the Android track does not')
  assert.ok(!needsPoToken('not a url'))
  assert.deepEqual(parsePlayerResponse({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm' } }), {
    status: 'LOGIN_REQUIRED',
    reason: 'Sign in to confirm',
    tracks: [],
    durationSeconds: null
  })

  assert.deepEqual(parseTimedTextXml(TIMEDTEXT), [
    { start: 0.16, dur: 3.2, text: 'all right chat so' },
    { start: 1.92, dur: 4.08, text: `today we're looking at this "news"` },
    { start: 3.36, dur: 2.64, text: 'and men & women' },
    { start: 64.5, dur: 3.1, text: `let's see what he says` }
  ])
  assert.deepEqual(parseTimedTextXml(SRV3), [
    { start: 0.16, dur: 3.2, text: 'all right chat' },
    { start: 64.5, dur: 3.1, text: `let's see` }
  ])
  assert.deepEqual(parseTimedTextXml('<?xml version="1.0"?><transcript></transcript>'), [])
  assert.throws(() => parseTimedTextXml('<html>sorry</html>'), /unreadable/)
  assert.equal(parseCaptions('{"events":[{"tStartMs":1000,"dDurationMs":500,"segs":[{"utf8":"hi"}]}]}')[0].text, 'hi')
  assert.equal(parseCaptions(TIMEDTEXT).length, 4)
}

// ---------- fetchTranscript: the PO-token page track is skipped, the Android track is used ----------
{
  const yt = makeYouTube()
  const t = await fetchTranscript(VIDEO, { fetch: yt.fetch, ytdlp: null, sleep: noSleep })
  assert.ok(t)
  assert.deepEqual([t.source, t.language, t.auto, t.durationSeconds, t.cues.length], ['youtube-player', 'en', true, 1342, 4])
  const post = yt.calls.find((c) => c.method === 'POST')!
  assert.match(post.url, /^https:\/\/www\.youtube\.com\/youtubei\/v1\/player\?prettyPrint=false&key=AIzaSyFakeKeyForTests_0123456789abcdef$/)
  const body = JSON.parse(post.body!)
  assert.deepEqual([body.videoId, body.context.client.clientName], [VIDEO, 'ANDROID'])
  assert.equal(post.headers['X-YouTube-Client-Name'], '3')
  assert.match(post.headers['User-Agent'], /^com\.google\.android\.youtube\//)
  for (const c of yt.calls) assert.ok(!/cookie/i.test(Object.keys(c.headers).join(',')) || c.headers.Cookie === 'CONSENT=YES+1', 'no login cookies')
  const caption = yt.calls.find((c) => c.url.includes('/api/timedtext'))!
  assert.equal(new URL(caption.url).searchParams.get('fmt'), null, 'srv3 dropped: plain timedtext XML')
  assert.ok(!yt.calls.some((c) => c.url.includes('exp=xpe')), 'the PO-token track is never fetched')
}

// An empty answer is asked again with a backoff (1 s, 3 s), then reported as empty.
{
  let n = 0
  const waits: number[] = []
  const sleep = async (ms: number): Promise<void> => {
    waits.push(ms)
  }
  const yt = makeYouTube({ timedtext: () => (++n < 3 ? '' : TIMEDTEXT) })
  const t = await fetchTranscript(VIDEO, { fetch: yt.fetch, ytdlp: null, sleep })
  assert.equal(t!.cues.length, 4)
  assert.deepEqual(waits, [1000, 3000])

  waits.length = 0
  const empty = makeYouTube({ timedtext: () => '' })
  await assert.rejects(fetchTranscript(VIDEO, { fetch: empty.fetch, ytdlp: null, sleep }), /empty transcript/)
  assert.deepEqual(waits, [1000, 3000])
}

// The player refuses (bot check) and the page only has PO-token tracks: an error, not "no captions".
{
  const yt = makeYouTube({
    player: () => ({ status: 200, body: JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you're not a bot" } }) })
  })
  await assert.rejects(fetchTranscript(VIDEO, { fetch: yt.fetch, ytdlp: null, sleep: noSleep }), /empty transcript/)
  const down = makeYouTube({ player: () => ({ status: 500, body: '' }) })
  await assert.rejects(fetchTranscript(VIDEO, { fetch: down.fetch, ytdlp: null, sleep: noSleep }), /empty transcript/)
}

// A video the player says has no captions at all: null ("No transcript available").
{
  const noCaps = JSON.stringify({ playabilityStatus: { status: 'OK' }, videoDetails: { lengthSeconds: '60' } })
  const yt = makeYouTube({ player: () => ({ status: 200, body: noCaps }) })
  const page = PAGE.replace(/"captions":\{.*?"defaultAudioTrackIndex":0\}\},/, '')
  assert.ok(!page.includes('captionTracks'))
  const fetch: FetchLike = async (url, init) =>
    new URL(url).pathname === '/watch' ? { ok: true, status: 200, text: async () => page } : yt.fetch(url, init)
  assert.equal(await fetchTranscript(VIDEO, { fetch, ytdlp: null, sleep: noSleep }), null)
}

// yt-dlp's track comes back empty: fall through to the Android player instead of failing.
{
  const yt = makeYouTube()
  const ytdlp = async () => ({
    code: 0,
    stdout: JSON.stringify({ duration: 1342, automatic_captions: { en: [{ ext: 'json3', url: PAGE.match(/https:\/\/www\.youtube\.com\/api\/timedtext[^"]*/)![0].replace(/\\u0026/g, '&') }] } }),
    stderr: ''
  })
  const t = await fetchTranscript(VIDEO, { fetch: yt.fetch, ytdlp, sleep: noSleep })
  assert.deepEqual([t!.source, t!.cues.length], ['youtube-player', 4])
}

// ---------- the summarizer: stuck videos are re-run once, and give up to the Watch List ----------
const dir = mkdtempSync(join(tmpdir(), 'forge-desk-transcript-'))
try {
  const db = openDatabase(join(dir, 'transcript.db'))
  const repo = new WatchRepository(db)
  const channel = (db.prepare('SELECT channel_id FROM watch_channels LIMIT 1').get() as { channel_id: string }).channel_id
  db.prepare(`UPDATE watch_channels SET mode = 'summarize'`).run()
  const now0 = new Date('2026-11-21T21:00:00Z')
  const insert = (id: string, attempts: number, error: string): void => {
    db.prepare(
      `INSERT INTO watch_videos (video_id, channel_id, title, url, thumbnail_url, published_at, first_seen_at, status, source)
       VALUES (?, ?, ?, ?, '', ?, ?, 'unwatched', 'youtube')`
    ).run(id, channel, `Video ${id}`, `https://www.youtube.com/watch?v=${id}`, '2026-11-21T09:00:00Z', now0.toISOString())
    db.prepare(
      `INSERT INTO watch_summaries (video_id, status, attempts, last_error, next_attempt_at, queued_at) VALUES (?, 'pending', ?, ?, ?, ?)`
    ).run(id, attempts, error, '2026-11-22T01:00:00Z', now0.toISOString())
  }
  // The four stuck videos from Nov 21 (attempts 4, 4, 4, 2), plus one stuck for another reason.
  const EMPTY = 'YouTube returned an empty transcript (it may be blocking automated requests)'
  insert('MQQSUAxKxpA', 4, EMPTY)
  insert(VIDEO, 4, EMPTY)
  insert('EWofNB4poFI', 4, EMPTY)
  insert('7Guz4LGG4_Q', 2, EMPTY)
  insert('otherxxxxxx', 1, 'YouTube answered 503 for the transcript')
  assert.equal(repo.dueSummaryCount(now0), 0, 'all waiting before the fix')

  const client: SummaryClient = {
    complete: async () => ({ json: { tldr: 'A summary.', key_points: ['k'], moments: [] }, inputTokens: 1000, outputTokens: 100 })
  }
  let now = now0
  const yt = makeYouTube()
  const summarizer = new WatchSummarizer({ repo, getClient: async () => client, fetch: yt.fetch, ytdlp: null, sleep: noSleep, now: () => now })
  const p = await summarizer.run()
  assert.equal(p.done, 4, 'the four stuck videos were re-run at once')
  for (const id of ['MQQSUAxKxpA', VIDEO, 'EWofNB4poFI', '7Guz4LGG4_Q']) {
    const s = repo.getVideo(id)!.summary!
    assert.deepEqual([s.status, s.transcriptSource, s.lastError], ['done', 'youtube-player', null], id)
  }
  assert.equal(repo.getVideo('otherxxxxxx')!.summary!.status, 'pending', 'other errors keep their schedule')
  assert.equal(repo.retryEmptyTranscriptsOnce(), 0, 'only once')

  // YouTube refuses every transcript: retried with growing waits, then no_transcript (Watch List).
  insert('blockedxxxx', 0, '')
  db.prepare(`UPDATE watch_summaries SET last_error = NULL, next_attempt_at = NULL WHERE video_id = 'blockedxxxx'`).run()
  const blocked = makeYouTube({ timedtext: () => '' })
  const s2 = new WatchSummarizer({ repo, getClient: async () => client, fetch: blocked.fetch, ytdlp: null, sleep: noSleep, now: () => now })
  const waits: number[] = []
  for (let i = 1; i <= WATCH_TRANSCRIPT_MAX_ATTEMPTS; i++) {
    await s2.run()
    const s = repo.getVideo('blockedxxxx')!.summary!
    assert.equal(s.attempts, i)
    if (i < WATCH_TRANSCRIPT_MAX_ATTEMPTS) {
      assert.equal(s.status, 'pending')
      assert.match(s.lastError!, /empty transcript/)
      const wait = Date.parse(s.nextAttemptAt!) - now.getTime()
      waits.push(wait)
      now = new Date(s.nextAttemptAt!)
    } else {
      assert.equal(s.status, 'no_transcript')
      assert.match(s.lastError!, /Gave up on the transcript after 5 tries: YouTube returned an empty transcript/)
      assert.equal(s.nextAttemptAt, null)
    }
  }
  for (let i = 1; i < waits.length; i++) assert.ok(waits[i] > waits[i - 1], `growing waits: ${waits}`)
  const wl = repo.getWatchList()
  assert.ok(wl.unwatched.some((v) => v.videoId === 'blockedxxxx'), 'shows on the Watch List')
  assert.ok(!wl.toRead.some((v) => v.videoId === 'blockedxxxx'), 'not stuck on the Read list')
  db.close()
  console.log('watch-transcript-smoke: all checks passed')
} finally {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* a failed check may leave the DB open */
  }
}
