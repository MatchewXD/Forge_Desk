// Watch List "Hot topics" (Forge #200): the model side. One cheap grouping call puts recent videos
// into topics; a hot World/News topic gets one research call with Anthropic's web search tool.
// No Electron, no SDK: the API is reached through the same SummaryClient as the summaries, and
// every call counts toward the summaries' monthly cap.
import {
  HOT_TOPIC_DETECT_MODEL,
  HOT_TOPIC_MAX_SEARCHES,
  WEB_SEARCH_COST_USD,
  summaryCost,
  type WatchTopicKind
} from './model.ts'
import type { WatchRepository } from './watch-repository.ts'
import { SummaryApiError, estimateTokens, type SummaryClient } from './watch-summary.ts'
import type { HotTopicRepository, ResearchJob, TopicCandidate, TopicContext, TopicGroup } from './watch-topics.ts'
import { titleTokens } from './watch-match.ts'

/** At most this many new videos per grouping call (more = another call). */
export const TOPIC_BATCH_SIZE = 60
const MAX_BATCHES = 3

export const TOPIC_SCHEMA = {
  type: 'object',
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          topic_id: { type: 'integer' },
          title: { type: 'string' },
          gist: { type: 'string' },
          kind: { type: 'string', enum: ['world', 'fun'] },
          video_ids: { type: 'array', items: { type: 'string' } }
        },
        required: ['topic_id', 'title', 'gist', 'kind', 'video_ids'],
        additionalProperties: false
      }
    }
  },
  required: ['groups'],
  additionalProperties: false
} as const

const TOPIC_SYSTEM = `You sort a viewer's new YouTube videos into topics, so that when several channels cover the same event the viewer gets one briefing instead of many videos.
A topic is one specific event, release, story or controversy (e.g. "NVIDIA launches the RTX 6090", "EU passes the AI Liability Act", "Streamer X banned on Twitch"), not a broad theme like "gaming" or "politics". Two videos share a topic only if they are clearly about the same specific thing.
Classify each topic:
- "world": real-world news: politics, economy, the tech industry, science, disasters, laws, company news.
- "fun": community and entertainment: memes, creator drama, game moments, reactions, personal vlogs.
Titles are short and neutral (under 10 words). The gist is 1-2 neutral sentences on what happened, no opinions.`

/** The grouping prompt: recent topics the videos may join, then the new videos. */
export function buildTopicPrompt(existing: TopicContext[], videos: TopicCandidate[]): string {
  const topics = existing.length
    ? existing
        .map((t) => `<topic id="${t.id}" kind="${t.kind ?? 'unknown'}">${t.title}\n${t.videoTitles.map((v) => `- ${v}`).join('\n')}</topic>`)
        .join('\n')
    : '(none)'
  const list = videos
    .map(
      (v) =>
        `<video id="${v.videoId}" channel="${v.channelTitle.replace(/"/g, "'")}" published="${v.publishedAt.slice(0, 16)}">\n${v.title}${
          v.text ? `\n${v.text}` : ''
        }\n</video>`
    )
    .join('\n')
  return `Recent topics (new videos about the same thing should join them):
${topics}

New videos:
${list}

Return JSON with "groups": put every new video id in exactly one group. To add videos to a recent topic, use its id as "topic_id" (repeat its title). For a new topic use "topic_id": 0. A video about something nobody else covers gets a group of its own.`
}

/** Turn the model's answer into groups (unknown ids are dropped later by applyGroups). */
export function parseTopicGroups(json: unknown): TopicGroup[] {
  const groups = (json as { groups?: unknown })?.groups
  if (!Array.isArray(groups)) throw new SummaryApiError('other', 'The topic grouping had no groups')
  const str = (x: unknown): string => (typeof x === 'string' ? x.trim() : '')
  return groups.map((g) => {
    const o = (g ?? {}) as Record<string, unknown>
    const id = Number(o.topic_id)
    const kind = o.kind === 'world' || o.kind === 'fun' ? (o.kind as WatchTopicKind) : null
    return {
      topicId: Number.isInteger(id) && id > 0 ? id : null,
      title: str(o.title),
      gist: str(o.gist),
      kind,
      videoIds: Array.isArray(o.video_ids) ? o.video_ids.map(str).filter(Boolean) : []
    }
  })
}

// Words that say nothing about the topic.
const STOP = new Set([
  'this', 'that', 'what', 'when', 'where', 'why', 'how', 'who', 'are', 'was', 'were', 'has', 'have', 'had', 'its', 'not',
  'but', 'you', 'your', 'they', 'just', 'about', 'from', 'will', 'into', 'more', 'new', 'now', 'out', 'get', 'got', 'all',
  'react', 'reacts', 'reaction', 'reacting', 'live', 'stream', 'news', 'update', 'today', 'week', 'official', 'trailer',
  'shorts', 'clip', 'clips', 'highlights', 'vod', 'part', 'every', 'really', 'everyone', 'actually', 'finally'
])

function keywords(title: string): Set<string> {
  return new Set(titleTokens(title).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d{1,2}$/.test(w)))
}

/**
 * Grouping without the model (no API key, or the cap is reached): a video joins the topic whose
 * titles share at least two distinctive words with its title. Topics made this way are unclassified
 * (kind null), so they need the Fun/Community threshold to be hot and are never researched.
 */
export function heuristicGroups(existing: TopicContext[], videos: TopicCandidate[]): TopicGroup[] {
  const groups: { topicId: number | null; title: string; words: Set<string>; videoIds: string[] }[] = existing.map((t) => ({
    topicId: t.id,
    title: t.title,
    words: new Set(t.videoTitles.flatMap((v) => [...keywords(v)])),
    videoIds: []
  }))
  for (const v of videos) {
    const words = keywords(v.title)
    let best: (typeof groups)[number] | null = null
    let bestCommon = 1
    for (const g of groups) {
      let common = 0
      for (const w of words) if (g.words.has(w)) common++
      if (common > bestCommon) {
        best = g
        bestCommon = common
      }
    }
    if (best) {
      best.videoIds.push(v.videoId)
      for (const w of words) best.words.add(w)
    } else {
      groups.push({ topicId: null, title: v.title, words, videoIds: [v.videoId] })
    }
  }
  return groups.filter((g) => g.videoIds.length).map((g) => ({ topicId: g.topicId, title: g.title, gist: '', kind: null, videoIds: g.videoIds }))
}

/** Rough cost of a grouping call, for the cap check. */
export function estimateTopicCost(existing: TopicContext[], videos: TopicCandidate[]): number {
  const chars = buildTopicPrompt(existing, videos).length + TOPIC_SYSTEM.length
  return summaryCost(HOT_TOPIC_DETECT_MODEL, estimateTokens(chars), 200 + videos.length * 40)
}

const RESEARCH_SYSTEM = `You write short, neutral news briefings for a viewer who follows several YouTube creators. Several of them covered the same event; the viewer wants one briefing instead of watching every video.
Use web search to check the facts against reliable sources. Be strictly factual and neutral: no editorializing, no opinions of your own, no taking sides.
Clearly separate what is verified from what is only reported, claimed or rumored: mark anything unconfirmed with "(rumor)" or "(unconfirmed)".`

export function buildResearchPrompt(job: ResearchJob): string {
  const coverage = job.coverage
    .map((c) => `<video channel="${c.channelTitle.replace(/"/g, "'")}" published="${c.publishedAt.slice(0, 10)}">\n${c.title}${c.text ? `\n${c.text}` : ''}\n</video>`)
    .join('\n')
  return `Topic: ${job.topic.title}
${job.topic.gist}

What the creators said (from their video titles, descriptions and summaries):
${coverage}

Write a 150-250 word briefing in Markdown with these short sections, each a "**Bold label:**" followed by a few sentences:
**What happened:** the facts, with when it happened (dates).
**Why it matters:**
**What the creators are saying:** how the channels' takes differ (name the channels).
**Disputed or unknown:** what is contested, unconfirmed or still open.
Mark rumors as such. Don't add a title or a list of sources: the sources are collected from your citations.`
}

/** Rough cost of a research call (search results are input tokens too), for the cap check. */
export function estimateResearchCost(model: string): number {
  return summaryCost(model, 40_000, 2_500) + HOT_TOPIC_MAX_SEARCHES * WEB_SEARCH_COST_USD
}

export type HotTopicsStop = 'disabled' | 'no_key' | 'cap' | 'daily_limit' | 'rate' | 'auth'

export interface HotTopicsRunResult {
  /** Videos placed into topics in this run */
  grouped: number
  /** Grouped without the model (no key / cap) */
  heuristic: boolean
  /** Topics that became hot */
  newHot: number[]
  /** Topics researched */
  researched: number[]
  stopped: HotTopicsStop | null
  message: string | null
}

export interface HotTopicsDeps {
  topics: HotTopicRepository
  watch: WatchRepository
  /** The API client, or null when no API key is set */
  getClient: () => Promise<SummaryClient | null>
  now?: () => Date
}

const NOTE_NO_KEY = 'Not researched: add your Anthropic API key under Watch List › Summaries.'
const NOTE_CAP = 'Not researched: the monthly spending cap for summaries is reached.'
const NOTE_DAILY = 'Not researched yet: today’s limit of researched topics is reached (tomorrow, or raise it in Settings).'

/**
 * Detect hot topics and research them. Runs after each summary run (so new summaries are read) and
 * on the app's timer; does nothing (no API call) when there's nothing new. One run at a time.
 */
export class HotTopicsRunner {
  private deps: HotTopicsDeps
  private current: Promise<HotTopicsRunResult> | null = null

  constructor(deps: HotTopicsDeps) {
    this.deps = deps
  }

  run(): Promise<HotTopicsRunResult> {
    this.current ??= this.work().finally(() => {
      this.current = null
    })
    return this.current
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  /** Room under the monthly cap for a call estimated at `estimate`. */
  private capAllows(estimate: number): boolean {
    const s = this.deps.watch.getSummaryStats(this.now())
    return !s.capReached && s.monthSpentUsd + estimate <= s.monthlyCapUsd
  }

  private async work(): Promise<HotTopicsRunResult> {
    const { topics, watch } = this.deps
    const result: HotTopicsRunResult = { grouped: 0, heuristic: false, newHot: [], researched: [], stopped: null, message: null }
    if (!topics.getSettings().enabled) return { ...result, stopped: 'disabled' }
    let client: SummaryClient | null | undefined
    const getClient = async (): Promise<SummaryClient | null> => {
      if (client === undefined) client = await this.deps.getClient()
      return client
    }

    // 1. Group new videos (one cheap call per batch).
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const candidates = topics.candidates(this.now()).slice(0, TOPIC_BATCH_SIZE)
      if (!candidates.length) break
      const existing = topics.recentTopics(this.now())
      let groups: TopicGroup[] | null = null
      const c = await getClient()
      if (c && this.capAllows(estimateTopicCost(existing, candidates))) {
        try {
          const res = await c.complete({
            model: HOT_TOPIC_DETECT_MODEL,
            system: TOPIC_SYSTEM,
            prompt: buildTopicPrompt(existing, candidates),
            maxTokens: 8_000,
            schema: TOPIC_SCHEMA as unknown as Record<string, unknown>
          })
          topics.recordCall(this.call(HOT_TOPIC_DETECT_MODEL, res.inputTokens, res.outputTokens, 0, 'topics', null))
          groups = parseTopicGroups(res.json)
        } catch (err) {
          if (err instanceof SummaryApiError && err.usage) {
            topics.recordCall(this.call(HOT_TOPIC_DETECT_MODEL, err.usage.inputTokens, err.usage.outputTokens, 0, 'topics', null))
          }
          // Temporary trouble: try again next run rather than grouping these videos roughly for good.
          if (err instanceof SummaryApiError && (err.kind === 'rate' || err.kind === 'auth')) {
            result.stopped = err.kind
            result.message = err.message
            break
          }
          groups = null
        }
      }
      if (!groups) {
        groups = heuristicGroups(existing, candidates)
        result.heuristic = true
      }
      result.newHot.push(...topics.applyGroups(groups, candidates, this.now()))
      result.grouped += candidates.length
    }
    result.newHot.push(...topics.recomputeHot(this.now()))

    // 2. Research hot World/News topics (one web-search call each, a few per day).
    if (!result.stopped) {
      for (;;) {
        const job = topics.nextResearchJob()
        if (!job) break
        const settings = topics.getSettings()
        if (topics.researchedToday(this.now()) >= settings.maxResearchPerDay) {
          topics.notePending(NOTE_DAILY)
          result.stopped = 'daily_limit'
          break
        }
        const c = await getClient()
        if (!c) {
          topics.notePending(NOTE_NO_KEY)
          result.stopped = 'no_key'
          break
        }
        const model = watch.getSummaryStats(this.now()).model
        if (!this.capAllows(estimateResearchCost(model))) {
          topics.notePending(NOTE_CAP)
          result.stopped = 'cap'
          break
        }
        try {
          const res = await c.complete({
            model,
            system: RESEARCH_SYSTEM,
            prompt: buildResearchPrompt(job),
            maxTokens: 8_000,
            webSearch: { maxUses: HOT_TOPIC_MAX_SEARCHES },
            effort: 'medium'
          })
          topics.recordCall(this.call(model, res.inputTokens, res.outputTokens, res.webSearches ?? 0, 'research', job.topic.id))
          const briefing = (res.text ?? '').trim()
          if (!briefing) throw new SummaryApiError('other', 'The model returned an empty briefing')
          topics.saveResearch(job.topic.id, briefing, res.sources ?? [], this.now())
          result.researched.push(job.topic.id)
        } catch (err) {
          if (err instanceof SummaryApiError && err.usage) {
            topics.recordCall(this.call(model, err.usage.inputTokens, err.usage.outputTokens, 0, 'research', job.topic.id))
          }
          const message = err instanceof Error ? err.message : String(err)
          if (err instanceof SummaryApiError && (err.kind === 'rate' || err.kind === 'auth')) {
            topics.notePending(`Not researched yet: ${message}`)
            result.stopped = err.kind
            result.message = message
            break
          }
          topics.recordResearchFailure(job.topic.id, `Research failed: ${message}`, this.now())
        }
      }
    }
    topics.markRun(this.now())
    return result
  }

  private call(
    model: string,
    inputTokens: number,
    outputTokens: number,
    webSearches: number,
    purpose: 'topics' | 'research',
    topicId: number | null
  ) {
    return {
      model,
      inputTokens,
      outputTokens,
      webSearches,
      purpose,
      topicId,
      costUsd: summaryCost(model, inputTokens, outputTokens) + webSearches * WEB_SEARCH_COST_USD
    }
  }
}
