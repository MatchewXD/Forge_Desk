// Watch List "Hot topics" (Forge #200), in plain Node against a temp database with fake videos and
// summaries and a mocked Anthropic API (a fake SummaryClient, and a fake fetch under the real SDK
// client for the web search request). No network, no real API calls.
//   npm run test:watch   (runs this after watch-summary-smoke.ts)
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HOT_TOPIC_DETECT_MODEL,
  HotTopicRepository,
  HotTopicsRunner,
  SummaryApiError,
  TaskRepository,
  WEB_SEARCH_COST_USD,
  WatchRepository,
  heuristicGroups,
  openDatabase,
  parseTopicGroups,
  summaryCost,
  type SummaryClient,
  type SummaryRequest,
  type SummaryResponse
} from '../src/shared/db/index.ts'
import { BriefService, briefToText } from '../src/shared/brief/index.ts'
import { AnthropicSummaryClient } from '../src/shared/db/watch-anthropic.ts'

const T0 = Date.UTC(2026, 10, 10, 12, 0, 0)
const H = (n: number): Date => new Date(T0 + n * 3600_000)
const chId = (n: number): string => `UC${String(n).padStart(22, 'x')}`

const dir = mkdtempSync(join(tmpdir(), 'forge-topics-'))
let failures = 0
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (err) {
    failures++
    console.error(`FAIL ${name}\n`, err)
  }
}

interface Env {
  db: ReturnType<typeof openDatabase>
  watch: WatchRepository
  topics: HotTopicRepository
  now: { t: Date }
  addVideo(channel: number, id: string, title: string, hour: number, description?: string): void
}

let envSeq = 0
const dbs: ReturnType<typeof openDatabase>[] = []
function makeEnv(channels = 5): Env {
  const db = openDatabase(join(dir, `t${++envSeq}.db`))
  dbs.push(db)
  const watch = new WatchRepository(db)
  const topics = new HotTopicRepository(db, watch)
  for (let i = 1; i <= channels; i++) {
    watch.addChannel({ channelId: chId(i), title: `Channel ${i}`, url: `https://www.youtube.com/channel/${chId(i)}` }, [], H(-100))
  }
  return {
    db,
    watch,
    topics,
    now: { t: H(0) },
    addVideo(channel, id, title, hour, description = `About ${title}`) {
      watch.ingest(
        chId(channel),
        [
          {
            videoId: id,
            title,
            description,
            url: `https://www.youtube.com/watch?v=${id}`,
            thumbnailUrl: null,
            publishedAt: H(hour).toISOString(),
            isShort: false
          }
        ],
        H(hour)
      )
    }
  }
}

/** A fake API: grouping answers come from `group`, research answers are fixed text. */
function fakeClient(group: (req: SummaryRequest) => unknown): SummaryClient & { calls: SummaryRequest[] } {
  const calls: SummaryRequest[] = []
  return {
    calls,
    async complete(req: SummaryRequest): Promise<SummaryResponse> {
      calls.push(req)
      if (req.webSearch) {
        return {
          json: null,
          text: '**What happened:** A thing happened on Nov 9. **Disputed or unknown:** the price (rumor).',
          sources: [{ title: 'Example News', url: 'https://news.example/a' }],
          webSearches: 3,
          inputTokens: 20_000,
          outputTokens: 600
        }
      }
      return { json: group(req), inputTokens: 3000, outputTokens: 400 }
    }
  }
}

/** Video ids in a grouping prompt, in order. */
function idsIn(req: SummaryRequest): string[] {
  return [...req.prompt.matchAll(/<video id="([^"]+)"/g)].map((m) => m[1])
}

function runner(env: Env, client: SummaryClient | null): HotTopicsRunner {
  return new HotTopicsRunner({ topics: env.topics, watch: env.watch, getClient: async () => client, now: () => env.now.t })
}

await test('3 channels on the same Fun/Community topic → hot; 2 → not', async () => {
  const env = makeEnv()
  env.addVideo(1, 'gpu1aaaaaaa', 'Game X speedrun record broken', 1)
  env.addVideo(2, 'gpu2aaaaaaa', 'That Game X speedrun is insane', 2)
  env.addVideo(3, 'meme1aaaaaa', 'Cat meme compilation', 3)
  env.now.t = H(4)
  const client = fakeClient((req) => {
    const ids = idsIn(req)
    return {
      groups: [
        { topic_id: 0, title: 'Game X speedrun record', gist: 'A new world record.', kind: 'fun', video_ids: ids.filter((i) => i.startsWith('gpu')) },
        { topic_id: 0, title: 'Cat memes', gist: '', kind: 'fun', video_ids: ids.filter((i) => i.startsWith('meme')) }
      ]
    }
  })
  let res = await runner(env, client).run()
  assert.equal(res.grouped, 3)
  assert.equal(res.heuristic, false)
  assert.deepEqual(res.newHot, [], 'two channels is not enough for a fun topic')
  assert.equal(env.topics.listHot(env.now.t).length, 0)
  assert.equal(client.calls.length, 1)
  assert.equal(client.calls[0].model, HOT_TOPIC_DETECT_MODEL)
  assert.ok(client.calls[0].schema, 'the grouping call uses a JSON schema')

  // Nothing new: no API call at all.
  res = await runner(env, client).run()
  assert.equal(res.grouped, 0)
  assert.equal(client.calls.length, 1)

  // A third channel joins the existing topic (same id), which makes it hot.
  const speedrun = env.topics.recentTopics(env.now.t).find((t) => t.title === 'Game X speedrun record')!
  assert.ok(client.calls.length === 1 && speedrun)
  env.addVideo(3, 'gpu3aaaaaaa', 'Reacting to the Game X world record', 5)
  env.now.t = H(6)
  const join = fakeClient((req) => {
    assert.match(req.prompt, new RegExp(`<topic id="${speedrun.id}"`), 'recent topics are offered to join')
    return { groups: [{ topic_id: speedrun.id, title: 'Game X speedrun record', gist: '', kind: 'fun', video_ids: idsIn(req) }] }
  })
  res = await runner(env, join).run()
  assert.deepEqual(res.newHot, [speedrun.id])
  const hot = env.topics.listHot(env.now.t)
  assert.equal(hot.length, 1)
  assert.equal(hot[0].id, speedrun.id, 'the new video joined the existing topic instead of making a new one')
  assert.equal(hot[0].channelCount, 3)
  assert.equal(hot[0].videos.length, 3)
  assert.equal(hot[0].kind, 'fun')
  assert.equal(hot[0].research.status, 'none', 'Fun/Community topics are never researched')
  assert.equal(join.calls.filter((c) => c.webSearch).length, 0)
  assert.equal(hot[0].gist, 'A new world record.')
})

await test('World/News: hot at 2 channels, researched once with web search, sorted first; cost counts toward the cap', async () => {
  const env = makeEnv()
  env.addVideo(1, 'nv1aaaaaaaa', 'NVIDIA launches RTX 6090', 1)
  env.addVideo(2, 'nv2aaaaaaaa', 'RTX 6090 price leaked?', 2)
  env.addVideo(3, 'fun1aaaaaaa', 'Drama A', 1)
  env.addVideo(4, 'fun2aaaaaaa', 'Drama A again', 2)
  env.addVideo(5, 'fun3aaaaaaa', 'Drama A part 3', 2)
  env.now.t = H(3)
  const client = fakeClient((req) => {
    const ids = idsIn(req)
    return {
      groups: [
        { topic_id: 0, title: 'NVIDIA RTX 6090 launch', gist: 'NVIDIA announced a GPU.', kind: 'world', video_ids: ids.filter((i) => i.startsWith('nv')) },
        { topic_id: 0, title: 'Drama A', gist: 'Creators argue.', kind: 'fun', video_ids: ids.filter((i) => i.startsWith('fun')) }
      ]
    }
  })
  const res = await runner(env, client).run()
  assert.equal(res.newHot.length, 2)
  assert.equal(res.researched.length, 1)
  const research = client.calls.filter((c) => c.webSearch)
  assert.equal(research.length, 1, 'one research call, for the World/News topic only')
  assert.equal(research[0].webSearch!.maxUses, 5)
  assert.match(research[0].prompt, /Channel 1/)
  assert.match(research[0].prompt, /150-250 word/)
  assert.match(research[0].system, /rumor/)
  const hot = env.topics.listHot(env.now.t)
  assert.deepEqual(hot.map((t) => t.kind), ['world', 'fun'], 'World/News first')
  assert.equal(hot[0].research.status, 'done')
  assert.match(hot[0].research.briefing!, /What happened/)
  assert.deepEqual(hot[0].research.sources, [{ title: 'Example News', url: 'https://news.example/a' }])
  const researchCost = summaryCost('claude-haiku-5-5', 20_000, 600) + 3 * WEB_SEARCH_COST_USD
  assert.ok(Math.abs(hot[0].research.costUsd - researchCost) < 1e-9, 'the topic carries its research cost')
  const groupCost = summaryCost(HOT_TOPIC_DETECT_MODEL, 3000, 400)
  const spent = env.watch.getSummaryStats(env.now.t).monthSpentUsd
  assert.ok(Math.abs(spent - (researchCost + groupCost)) < 1e-9, 'both calls count toward the monthly cap')
  const usage = env.db.prepare('SELECT purpose, topic_id, web_searches FROM watch_api_usage ORDER BY id').all() as {
    purpose: string
    topic_id: number | null
    web_searches: number
  }[]
  assert.deepEqual(usage.map((u) => u.purpose), ['topics', 'research'])
  assert.equal(usage[1].topic_id, hot[0].id)
  assert.equal(usage[1].web_searches, 3)
  const stats = env.topics.getStats(env.now.t)
  assert.equal(stats.monthResearched, 1)
  assert.equal(stats.researchedToday, 1)
  assert.ok(Math.abs(stats.avgCostPerTopicUsd! - researchCost) < 1e-9)
  assert.ok(stats.lastRunAt)

  // Researched once: another run doesn't research it again.
  await runner(env, client).run()
  assert.equal(client.calls.filter((c) => c.webSearch).length, 1)
})

await test('cap reached → no research call (and no grouping call): topics still found by title, without a briefing', async () => {
  const env = makeEnv()
  env.watch.setSummarySettings({ monthlyCapUsd: 0 })
  env.addVideo(1, 'a1aaaaaaaaa', 'Valve announces Half-Life 3 release date', 1)
  env.addVideo(2, 'a2aaaaaaaaa', 'Half-Life 3 release date is real', 2)
  env.addVideo(3, 'a3aaaaaaaaa', 'My thoughts: Half-Life 3 release', 2)
  env.addVideo(4, 'b1aaaaaaaaa', 'Cooking pasta at home', 2)
  env.now.t = H(3)
  const client = fakeClient(() => assert.fail('no grouping call while the cap is reached'))
  const res = await runner(env, client).run()
  assert.equal(client.calls.length, 0, 'no API call at all')
  assert.equal(res.heuristic, true)
  const hot = env.topics.listHot(env.now.t)
  assert.equal(hot.length, 1, 'three channels with matching titles are grouped without the model')
  assert.equal(hot[0].channelCount, 3)
  assert.equal(hot[0].kind, null)
  assert.equal(hot[0].research.status, 'none')

  // A World/News topic waiting while the cap is reached: queued, with a note, no call.
  env.db.prepare(`UPDATE watch_topics SET kind = 'world', research_status = 'pending' WHERE id = ?`).run(hot[0].id)
  const res2 = await runner(env, client).run()
  assert.equal(res2.stopped, 'cap')
  assert.equal(client.calls.length, 0)
  const t = env.topics.getTopic(hot[0].id)!
  assert.equal(t.research.status, 'pending')
  assert.match(t.research.note!, /cap/)
})

await test('no API key → topics found by title; World/News research waits with a note', async () => {
  const env = makeEnv()
  env.addVideo(1, 'c1aaaaaaaaa', 'Supreme Court ruling on loot boxes', 1)
  env.addVideo(2, 'c2aaaaaaaaa', 'Loot boxes Supreme Court ruling explained', 2)
  env.addVideo(3, 'c3aaaaaaaaa', 'Supreme Court loot boxes ruling reaction', 2)
  env.now.t = H(3)
  const res = await runner(env, null).run()
  assert.equal(res.heuristic, true)
  const hot = env.topics.listHot(env.now.t)
  assert.equal(hot.length, 1)
  assert.equal(hot[0].videos.length, 3)
  env.db.prepare(`UPDATE watch_topics SET kind = 'world', research_status = 'pending' WHERE id = ?`).run(hot[0].id)
  const res2 = await runner(env, null).run()
  assert.equal(res2.stopped, 'no_key')
  assert.match(env.topics.getTopic(hot[0].id)!.research.note!, /API key/)
})

await test('daily research limit, then the limit setting', async () => {
  const env = makeEnv()
  env.topics.setSettings({ maxResearchPerDay: 1 })
  env.addVideo(1, 'w1aaaaaaaaa', 'Election result A', 1)
  env.addVideo(2, 'w2aaaaaaaaa', 'Election result A analysis', 1)
  env.addVideo(3, 'x1aaaaaaaaa', 'Earthquake B', 2)
  env.addVideo(4, 'x2aaaaaaaaa', 'Earthquake B update', 2)
  env.now.t = H(3)
  const client = fakeClient((req) => {
    const ids = idsIn(req)
    return {
      groups: [
        { topic_id: 0, title: 'Election A', gist: 'g', kind: 'world', video_ids: ids.filter((i) => i.startsWith('w')) },
        { topic_id: 0, title: 'Earthquake B', gist: 'g', kind: 'world', video_ids: ids.filter((i) => i.startsWith('x')) }
      ]
    }
  })
  const res = await runner(env, client).run()
  assert.equal(res.researched.length, 1)
  assert.equal(res.stopped, 'daily_limit')
  const waiting = env.topics.listHot(env.now.t).find((t) => t.research.status === 'pending')!
  assert.match(waiting.research.note!, /today/)
  assert.throws(() => env.topics.setSettings({ maxResearchPerDay: 50 }), /0 to 20/)
  assert.throws(() => env.topics.setSettings({ worldMinChannels: 1 }), /2 to 10/)
  // Next day: researched.
  env.now.t = H(30)
  const res2 = await runner(env, client).run()
  assert.equal(res2.researched.length, 1)
})

await test('summaries feed the grouping; a pending summary is waited for; old videos are left out', async () => {
  const env = makeEnv()
  env.watch.setChannelMode(chId(1), 'summarize', H(0))
  env.addVideo(1, 's1aaaaaaaaa', 'Weekly show', 1)
  env.addVideo(2, 'o1aaaaaaaaa', 'Old video', -80)
  env.now.t = H(2)
  assert.deepEqual(env.topics.candidates(env.now.t).map((c) => c.videoId), [], 'pending summary: wait; >72 h old: skip')
  env.watch.saveSummary('s1aaaaaaaaa', { tldr: 'They discuss the RTX 6090.', keyPoints: ['Price is $1999'], moments: [] }, {
    model: 'claude-haiku-5-5',
    durationSeconds: 600,
    transcriptSource: 'youtube'
  })
  const c = env.topics.candidates(env.now.t)
  assert.equal(c.length, 1)
  assert.match(c[0].text, /RTX 6090.*1999/)
  // After 6 h a still-pending summary no longer holds the video back.
  env.watch.setChannelMode(chId(2), 'summarize', H(0))
  env.addVideo(2, 's2aaaaaaaaa', 'Another show', 1)
  env.now.t = H(8)
  assert.ok(env.topics.candidates(env.now.t).some((x) => x.videoId === 's2aaaaaaaaa'))
})

await test('Got it (marks its videos watched / read), Mute, Undo; the Brief shows hot topics first', async () => {
  const env = makeEnv()
  env.watch.setChannelMode(chId(3), 'summarize', H(0))
  env.addVideo(1, 'g1aaaaaaaaa', 'Big launch event', 1)
  env.addVideo(2, 'g2aaaaaaaaa', 'Big launch event recap', 1)
  env.addVideo(3, 'g3aaaaaaaaa', 'Big launch event thoughts', 2)
  env.watch.markWatched(['g2aaaaaaaaa'], H(2))
  env.watch.saveSummary('g3aaaaaaaaa', { tldr: 'Thoughts on the launch.', keyPoints: [], moments: [] }, {
    model: 'claude-haiku-5-5',
    durationSeconds: 300,
    transcriptSource: 'youtube'
  })
  env.now.t = H(3)
  const client = fakeClient((req) => ({
    groups: [{ topic_id: 0, title: 'Big launch', gist: 'Something launched.', kind: 'fun', video_ids: idsIn(req) }]
  }))
  await runner(env, client).run()
  const [topic] = env.topics.listHot(env.now.t)
  assert.ok(topic)
  assert.deepEqual(
    topic.videos.map((v) => [v.videoId, v.status, v.summarized]).sort(),
    [
      ['g1aaaaaaaaa', 'unwatched', false],
      ['g2aaaaaaaaa', 'watched', false],
      ['g3aaaaaaaaa', 'unwatched', true]
    ]
  )

  const brief = new BriefService(env.db, {
    tasks: new TaskRepository(env.db),
    watch: env.watch,
    hotTopics: { listHot: (now) => env.topics.listHot(now) }
  })
  const b = await brief.getBrief({ now: env.now.t })
  assert.equal(b.hotTopics.length, 1)
  assert.match(briefToText(b, env.now.t.getTime()), /Hot topics: 1\n- \[Fun\/Community\] Big launch: Something launched\. \(Channel 1, Channel 2, Channel 3\)|Hot topics: 1\n- \[Fun\/Community\] Big launch: Something launched\. \(/)

  const out = env.topics.dismiss(topic.id, { markVideos: true, now: env.now.t })
  assert.deepEqual(out.markedVideoIds.sort(), ['g1aaaaaaaaa', 'g3aaaaaaaaa'], 'only the unwatched ones')
  assert.equal(env.watch.getVideo('g1aaaaaaaaa')!.status, 'watched')
  assert.equal(env.watch.getVideo('g3aaaaaaaaa')!.status, 'watched', 'the Summarize channel video is marked read')
  assert.equal(env.topics.listHot(env.now.t).length, 0)
  assert.equal(env.topics.listHot(env.now.t, { includeHidden: true }).length, 1)
  assert.equal((await brief.getBrief({ now: env.now.t })).hotTopics.length, 0)

  env.topics.restore(topic.id, env.now.t)
  assert.equal(env.topics.listHot(env.now.t).length, 1)
  env.topics.mute(topic.id, env.now.t)
  assert.equal(env.topics.listHot(env.now.t).length, 0)
  // A muted topic keeps catching its new videos, so it doesn't come back as a new topic.
  env.addVideo(4, 'g4aaaaaaaaa', 'Big launch event part 2', 4)
  env.now.t = H(5)
  const join = fakeClient((req) => {
    assert.match(req.prompt, new RegExp(`<topic id="${topic.id}"`), 'muted topics are offered to join too')
    return { groups: [{ topic_id: topic.id, title: 'Big launch', gist: '', kind: 'fun', video_ids: idsIn(req) }] }
  })
  await runner(env, join).run()
  assert.equal(env.topics.getTopic(topic.id)!.videos.length, 4)
  assert.equal(env.topics.listHot(env.now.t).length, 0)
  // A week after its newest video, a hot topic leaves the Brief.
  env.topics.restore(topic.id, env.now.t)
  assert.equal(env.topics.listHot(H(24 * 8)).length, 0)
  assert.throws(() => env.topics.dismiss(9999), /No hot topic/)
})

await test('grouping answers are cleaned: unknown ids ignored, left-out videos get their own topic', async () => {
  const env = makeEnv()
  env.addVideo(1, 'u1aaaaaaaaa', 'One', 1)
  env.addVideo(2, 'u2aaaaaaaaa', 'Two', 1)
  env.now.t = H(2)
  const client = fakeClient(() => ({
    groups: [{ topic_id: 777, title: 'Bogus existing id', gist: '', kind: 'world', video_ids: ['u1aaaaaaaaa', 'nope'] }]
  }))
  await runner(env, client).run()
  const rows = env.db.prepare('SELECT topic_id, video_id FROM watch_topic_videos ORDER BY video_id').all() as {
    topic_id: number
    video_id: string
  }[]
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].topic_id, 777)
  assert.notEqual(rows[0].topic_id, rows[1].topic_id)
  assert.deepEqual(parseTopicGroups({ groups: [{ topic_id: 0, title: ' T ', gist: 'g', kind: 'odd', video_ids: [' a '] }] }), [
    { topicId: null, title: 'T', gist: 'g', kind: null, videoIds: ['a'] }
  ])
  assert.throws(() => parseTopicGroups({}), SummaryApiError)

  // A grouping answer that isn't usable falls back to title matching (no crash, nothing lost).
  env.addVideo(3, 'u3aaaaaaaaa', 'Three', 3)
  env.now.t = H(4)
  const bad = fakeClient(() => ({ nothing: true }))
  const res = await runner(env, bad).run()
  assert.equal(res.heuristic, true)
  assert.equal(res.grouped, 1)
  // Rate limited: try again next run instead of grouping roughly.
  env.addVideo(4, 'u4aaaaaaaaa', 'Four', 4)
  env.now.t = H(5)
  const limited: SummaryClient = {
    complete: async () => {
      throw new SummaryApiError('rate', 'Anthropic rate limit reached; trying again later')
    }
  }
  const res2 = await runner(env, limited).run()
  assert.equal(res2.stopped, 'rate')
  assert.equal(res2.grouped, 0)
  assert.equal(env.topics.candidates(env.now.t).length, 1)
})

await test('heuristicGroups: two shared distinctive words join a topic', () => {
  const groups = heuristicGroups(
    [{ id: 5, title: 'Switch 2 price', kind: null, videoTitles: ['Nintendo Switch 2 price revealed'] }],
    [
      { videoId: 'a', channelId: 'c', channelTitle: 'C', title: 'The Switch 2 price is WILD', text: '', publishedAt: '' },
      { videoId: 'b', channelId: 'c', channelTitle: 'C', title: 'Mechanical keyboard build', text: '', publishedAt: '' },
      { videoId: 'c', channelId: 'c', channelTitle: 'C', title: 'Reacting to my mechanical keyboard build', text: '', publishedAt: '' }
    ]
  )
  assert.deepEqual(
    groups.map((g) => [g.topicId, g.videoIds]),
    [
      [5, ['a']],
      [null, ['b', 'c']]
    ]
  )
})

await test('real SDK client: web search tool per model, pause_turn continued, citations become sources', async () => {
  const KEY = 'sk-ant-api03-' + 'x'.repeat(40)
  const sent: { body: Record<string, any> }[] = []
  const replies: unknown[] = []
  const fakeFetch = (async (_input: unknown, init?: RequestInit) => {
    sent.push({ body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify(replies.shift()), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  const api = new AnthropicSummaryClient(KEY, { fetch: fakeFetch, maxRetries: 0 })
  const msg = (content: unknown[], stop: string, searches: number) => ({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 100, server_tool_use: { web_search_requests: searches } }
  })
  replies.push(
    msg([{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'rtx 6090' } }], 'pause_turn', 1),
    msg(
      [
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_2',
          content: [{ type: 'web_search_result', title: 'Found', url: 'https://found.example', encrypted_content: 'x', page_age: null }]
        },
        {
          type: 'text',
          text: 'NVIDIA launched it on Nov 9.',
          citations: [
            { type: 'web_search_result_location', url: 'https://cited.example/1', title: 'Cited', cited_text: 'x', encrypted_index: 'y' },
            { type: 'web_search_result_location', url: 'https://cited.example/1', title: 'Cited', cited_text: 'x', encrypted_index: 'y' }
          ]
        },
        { type: 'text', text: ' Price unconfirmed (rumor).' }
      ],
      'end_turn',
      2
    )
  )
  const res = await api.complete({ model: 'claude-haiku-5-5', system: 's', prompt: 'p', maxTokens: 8000, webSearch: { maxUses: 5 } })
  assert.equal(res.text, 'NVIDIA launched it on Nov 9. Price unconfirmed (rumor).')
  assert.deepEqual(res.sources, [{ title: 'Cited', url: 'https://cited.example/1' }])
  assert.equal(res.webSearches, 3)
  assert.equal(res.inputTokens, 2000)
  assert.equal(res.outputTokens, 200)
  assert.equal(sent.length, 2, 'pause_turn is continued')
  assert.deepEqual(sent[0].body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }])
  assert.equal(sent[0].body.output_config.format, undefined, 'no JSON schema with web search')
  assert.equal(sent[1].body.messages.length, 2)
  assert.equal(sent[1].body.messages[1].role, 'assistant')

  replies.push(msg([{ type: 'text', text: 'Brief.' }], 'end_turn', 0))
  await api.complete({ model: 'claude-sonnet-5-5', system: 's', prompt: 'p', maxTokens: 8000, webSearch: { maxUses: 2 }, effort: 'medium' })
  assert.equal(sent[2].body.tools[0].type, 'web_search_20260209')
  assert.equal(sent[2].body.output_config.effort, 'medium')

  // A grouping call passes its own schema.
  replies.push(msg([{ type: 'text', text: '{"groups":[]}' }], 'end_turn', 0))
  const g = await api.complete({ model: 'claude-haiku-5-5', system: 's', prompt: 'p', maxTokens: 100, schema: { type: 'object' } })
  assert.deepEqual(g.json, { groups: [] })
  assert.deepEqual(sent[3].body.output_config.format.schema, { type: 'object' })
})

for (const db of dbs) db.close()
rmSync(dir, { recursive: true, force: true })
if (failures) {
  console.error(`\n${failures} hot-topic test(s) failed`)
  process.exit(1)
}
console.log('\nAll hot-topic tests passed')
