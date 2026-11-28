// AI News (Forge #326): AiNewsRepository (feeds, articles, story cards and their rules) and
// AiNewsRunner (fetch the feeds, group new articles into stories, write the cards). The model is
// reached through the same SummaryClient as the Watch List summaries, and every call is logged in
// watch_api_usage (purpose 'ai_news'), so it counts toward the same monthly cap. Only article titles
// and snippets from public feeds go to the model: never anything of Matt's.
import type { DbLike } from './db-like.ts'
import { TaskError } from './repository.ts'
import { HOT_TOPIC_DETECT_MODEL, summaryCost } from './model.ts'
import {
  AI_NEWS_BRIEF_CARDS,
  AI_NEWS_MAX_AGE_HOURS,
  AI_NEWS_MORNING_HOUR,
  AI_NEWS_TAGS,
  DEFAULT_AI_NEWS_FEEDS,
  type AiNewsCard,
  type AiNewsFeed,
  type AiNewsOverview,
  type AiNewsRunResult,
  type AiNewsStatus,
  type AiNewsTag
} from './ai-news-model.ts'
import {
  NEWS_CARD_SCHEMA,
  NEWS_CARD_SYSTEM,
  NEWS_GROUP_SCHEMA,
  NEWS_GROUP_SYSTEM,
  buildNewsCardPrompt,
  buildNewsGroupPrompt,
  heuristicNewsGroups,
  parseNewsCards,
  parseNewsFeed,
  parseNewsGroups,
  type NewsCandidate,
  type NewsFeedItem,
  type NewsGroup,
  type NewsTopicContext
} from './ai-news.ts'
import { SummaryApiError, estimateTokens, type SummaryClient } from './watch-summary.ts'
import type { WatchRepository } from './watch-repository.ts'
import type { IdeaRepository } from './ideas.ts'
import type { FetchLike } from './watch-feed.ts'

const SEEDED_KEY = 'aiNews.seeded'
const LAST_RUN_KEY = 'aiNews.lastRunAt'
const PAUSED_KEY = 'aiNews.paused'
/** New articles per grouping call / stories per card-writing call. */
const GROUP_BATCH = 40
const CARD_BATCH = 10
export const AI_NEWS_PAUSED_CAP = 'AI News paused: monthly cap reached'
export const AI_NEWS_PAUSED_NO_KEY = 'No summaries: add your Anthropic API key under Watch List › Summaries (headlines only until then)'

interface TopicRow {
  id: number
  title: string
  summary: string | null
  why: string | null
  tags: string
  status: AiNewsStatus
  saved: number
  idea_id: number | null
  last_item_at: string
  summarized_at: string | null
  created_at: string
}

export class AiNewsRepository {
  private readonly db: DbLike
  private readonly watch: WatchRepository

  constructor(db: DbLike, watch: WatchRepository) {
    this.db = db
    this.watch = watch
    this.seed()
  }

  private tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private setting(key: string): string | null {
    return (this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null
  }

  private setSetting(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
    else this.db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  /** The default feeds, once per DB (removing one later is remembered). */
  private seed(): void {
    if (this.setting(SEEDED_KEY)) return
    this.tx(() => {
      const now = new Date().toISOString()
      for (const f of DEFAULT_AI_NEWS_FEEDS) {
        this.db.prepare('INSERT INTO ai_news_feeds (url, title, added_at) VALUES (?, ?, ?) ON CONFLICT(url) DO NOTHING').run(f.url, f.title, now)
      }
      this.setSetting(SEEDED_KEY, '1')
    })
  }

  // ----- feeds -----

  listFeeds(): AiNewsFeed[] {
    const rows = this.db
      .prepare(
        `SELECT f.*, (SELECT COUNT(*) FROM ai_news_items i WHERE i.feed_id = f.id) AS items FROM ai_news_feeds f ORDER BY f.id`
      )
      .all() as { id: number; title: string; url: string; added_at: string; last_checked_at: string | null; last_error: string | null; items: number }[]
    return rows.map((r) => ({ id: r.id, title: r.title, url: r.url, addedAt: r.added_at, lastCheckedAt: r.last_checked_at, lastError: r.last_error, items: r.items }))
  }

  /** Follow a feed (an http(s) RSS / Atom address). The next refresh reads it. */
  addFeed(url: string, title = ''): AiNewsFeed {
    const u = url.trim()
    let parsed: URL
    try {
      parsed = new URL(u)
    } catch {
      throw new TaskError('That isn’t a web address')
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new TaskError('Use an http(s) feed address')
    if (this.db.prepare('SELECT 1 FROM ai_news_feeds WHERE url = ?').get(u)) throw new TaskError('That feed is already on the list')
    const r = this.db.prepare('INSERT INTO ai_news_feeds (url, title, added_at) VALUES (?, ?, ?)').run(u, title.trim() || parsed.hostname, new Date().toISOString())
    return this.listFeeds().find((f) => f.id === Number(r.lastInsertRowid))!
  }

  /** Stop following a feed; its articles go, cards keep the others' sources. */
  removeFeed(id: number): void {
    this.db.prepare('DELETE FROM ai_news_feeds WHERE id = ?').run(id)
  }

  recordFeedCheck(id: number, now: Date, error: string | null, title?: string): void {
    this.db
      .prepare(`UPDATE ai_news_feeds SET last_checked_at = ?, last_error = ?, title = CASE WHEN title = '' AND ? <> '' THEN ? ELSE title END WHERE id = ?`)
      .run(now.toISOString(), error, title ?? '', title ?? '', id)
  }

  /** New articles of a feed (unknown guids, at most AI_NEWS_MAX_AGE_HOURS old). Returns how many. */
  ingest(feedId: number, items: NewsFeedItem[], now: Date): number {
    const oldest = now.getTime() - AI_NEWS_MAX_AGE_HOURS * 3_600_000
    let n = 0
    this.tx(() => {
      for (const it of items) {
        const at = it.publishedAt ?? now.toISOString()
        if (Date.parse(at) < oldest) continue
        const r = this.db
          .prepare(
            `INSERT INTO ai_news_items (feed_id, guid, title, url, snippet, published_at, first_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(feed_id, guid) DO NOTHING`
          )
          .run(feedId, it.guid, it.title, it.url, it.snippet, at, now.toISOString())
        n += Number(r.changes)
      }
    })
    return n
  }

  // ----- grouping -----

  /** Articles not in a story yet, newest first. */
  candidates(limit = GROUP_BATCH): NewsCandidate[] {
    return (
      this.db
        .prepare(
          `SELECT i.id, i.title, i.snippet, i.published_at, f.title AS outlet FROM ai_news_items i JOIN ai_news_feeds f ON f.id = i.feed_id
           WHERE i.topic_id IS NULL ORDER BY i.published_at DESC LIMIT ?`
        )
        .all(limit) as { id: number; title: string; snippet: string; published_at: string; outlet: string }[]
    ).map((r) => ({ itemId: r.id, title: r.title, snippet: r.snippet, outlet: r.outlet, publishedAt: r.published_at }))
  }

  /** Stories of the last week (any status, so a muted / archived story isn't made again). */
  recentTopics(now: Date): NewsTopicContext[] {
    const since = new Date(now.getTime() - 7 * 86_400_000).toISOString()
    const topics = this.db.prepare('SELECT id, title FROM ai_news_topics WHERE last_item_at >= ? ORDER BY last_item_at DESC LIMIT 80').all(since) as { id: number; title: string }[]
    return topics.map((t) => ({
      id: t.id,
      title: t.title,
      articleTitles: (this.db.prepare('SELECT title FROM ai_news_items WHERE topic_id = ? ORDER BY published_at DESC LIMIT 4').all(t.id) as { title: string }[]).map((r) => r.title)
    }))
  }

  /**
   * Put articles into stories. A known topic id gets the articles ("+N sources"; it keeps its status,
   * so an archived or muted story doesn't come back); otherwise a new story. Articles the groups left
   * out become stories of their own, so they aren't sent again. Returns the new story ids.
   */
  applyGroups(groups: NewsGroup[], candidates: NewsCandidate[], now: Date): number[] {
    const byId = new Map(candidates.map((c) => [c.itemId, c]))
    const placed = new Set<number>()
    const created: number[] = []
    this.tx(() => {
      const known = new Set((this.db.prepare('SELECT id FROM ai_news_topics').all() as { id: number }[]).map((r) => r.id))
      const place = (topicId: number, itemIds: number[]): void => {
        for (const id of itemIds) this.db.prepare('UPDATE ai_news_items SET topic_id = ? WHERE id = ?').run(topicId, id)
        const last = (this.db.prepare('SELECT MAX(published_at) AS m FROM ai_news_items WHERE topic_id = ?').get(topicId) as { m: string }).m
        this.db.prepare('UPDATE ai_news_topics SET last_item_at = ?, updated_at = ? WHERE id = ?').run(last, now.toISOString(), topicId)
      }
      const newTopic = (title: string, firstAt: string): number => {
        const r = this.db
          .prepare('INSERT INTO ai_news_topics (title, last_item_at, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run(title.slice(0, 200), firstAt, now.toISOString(), now.toISOString())
        const id = Number(r.lastInsertRowid)
        created.push(id)
        return id
      }
      for (const g of groups) {
        const ids = g.itemIds.filter((id) => byId.has(id) && !placed.has(id))
        if (!ids.length) continue
        ids.forEach((id) => placed.add(id))
        const topicId = g.topicId && known.has(g.topicId) ? g.topicId : newTopic(g.title || byId.get(ids[0])!.title, byId.get(ids[0])!.publishedAt)
        place(topicId, ids)
      }
      for (const c of candidates) if (!placed.has(c.itemId)) place(newTopic(c.title, c.publishedAt), [c.itemId])
    })
    return created
  }

  /** Stories that still need their card text (newest first). */
  unsummarized(limit = CARD_BATCH): { topicId: number; articles: { title: string; snippet: string; outlet: string }[] }[] {
    const topics = this.db
      .prepare(`SELECT id FROM ai_news_topics WHERE summary IS NULL AND status = 'active' ORDER BY last_item_at DESC LIMIT ?`)
      .all(limit) as { id: number }[]
    return topics.map((t) => ({
      topicId: t.id,
      articles: this.db
        .prepare('SELECT i.title, i.snippet, f.title AS outlet FROM ai_news_items i JOIN ai_news_feeds f ON f.id = i.feed_id WHERE i.topic_id = ? ORDER BY i.published_at')
        .all(t.id) as { title: string; snippet: string; outlet: string }[]
    }))
  }

  saveCard(topicId: number, c: { title: string; summary: string; whyItMatters: string; tags: AiNewsTag[] }, now: Date): void {
    this.db
      .prepare(`UPDATE ai_news_topics SET title = ?, summary = ?, why = ?, tags = ?, summarized_at = ?, updated_at = ? WHERE id = ?`)
      .run(c.title || '(untitled)', c.summary, c.whyItMatters, JSON.stringify(c.tags), now.toISOString(), now.toISOString(), topicId)
  }

  recordCall(model: string, inputTokens: number, outputTokens: number, now: Date): void {
    this.watch.recordApiUsage(null, { model, inputTokens, outputTokens, costUsd: summaryCost(model, inputTokens, outputTokens), purpose: 'ai_news' }, now)
  }

  // ----- reading -----

  private card(r: TopicRow): AiNewsCard {
    const sources = (
      this.db
        .prepare(
          `SELECT i.id, i.title, i.url, i.published_at, f.title AS outlet FROM ai_news_items i JOIN ai_news_feeds f ON f.id = i.feed_id
           WHERE i.topic_id = ? ORDER BY i.published_at DESC`
        )
        .all(r.id) as { id: number; title: string; url: string; published_at: string; outlet: string }[]
    ).map((s) => ({ itemId: s.id, title: s.title, url: s.url, outlet: s.outlet, publishedAt: s.published_at }))
    let tags: AiNewsTag[] = []
    try {
      tags = (JSON.parse(r.tags) as string[]).filter((t): t is AiNewsTag => (AI_NEWS_TAGS as readonly string[]).includes(t))
    } catch {
      tags = []
    }
    return {
      id: r.id,
      title: r.title,
      summary: r.summary,
      whyItMatters: r.why,
      tags,
      status: r.status,
      saved: r.saved === 1,
      date: r.last_item_at,
      createdAt: r.created_at,
      sources,
      ideaId: r.idea_id
    }
  }

  getCard(id: number): AiNewsCard {
    const r = this.db.prepare('SELECT * FROM ai_news_topics WHERE id = ?').get(id) as unknown as TopicRow | undefined
    if (!r) throw new TaskError(`AI News card ${id} not found`)
    return this.card(r)
  }

  /** New cards (active), newest first; cards whose every article is gone are left out. */
  listCards(limit = 60): AiNewsCard[] {
    return (this.db.prepare(`SELECT * FROM ai_news_topics WHERE status = 'active' ORDER BY last_item_at DESC LIMIT ?`).all(limit) as unknown as TopicRow[])
      .map((r) => this.card(r))
      .filter((c) => c.sources.length)
  }

  listSaved(): AiNewsCard[] {
    return (this.db.prepare('SELECT * FROM ai_news_topics WHERE saved = 1 ORDER BY last_item_at DESC').all() as unknown as TopicRow[]).map((r) => this.card(r))
  }

  /** The Brief's top cards: new (active), unsaved-or-saved, newest first. */
  top(n = AI_NEWS_BRIEF_CARDS): AiNewsCard[] {
    return this.listCards(n)
  }

  overview(): AiNewsOverview {
    return { cards: this.listCards(), saved: this.listSaved(), feeds: this.listFeeds(), lastRunAt: this.setting(LAST_RUN_KEY), paused: this.setting(PAUSED_KEY) }
  }

  // ----- actions -----

  private setStatus(id: number, status: AiNewsStatus): AiNewsCard {
    this.getCard(id)
    this.db.prepare('UPDATE ai_news_topics SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id)
    return this.getCard(id)
  }

  /** Got it: off the new list (a later article on the same story doesn't bring it back). */
  gotIt(id: number): AiNewsCard {
    return this.setStatus(id, 'archived')
  }

  /** Never show this story again (new articles still join it, silently). */
  mute(id: number): AiNewsCard {
    return this.setStatus(id, 'muted')
  }

  /** Undo Got it / Mute. */
  restore(id: number): AiNewsCard {
    return this.setStatus(id, 'active')
  }

  setSaved(id: number, saved: boolean): AiNewsCard {
    this.getCard(id)
    this.db.prepare('UPDATE ai_news_topics SET saved = ?, updated_at = ? WHERE id = ?').run(saved ? 1 : 0, new Date().toISOString(), id)
    return this.getCard(id)
  }

  /** Add to Idea Vault: an idea in the Inbox with the card's text and source links. */
  addToIdeas(id: number, ideas: IdeaRepository): AiNewsCard {
    const c = this.getCard(id)
    if (c.ideaId) return c
    const body = [
      c.summary ?? '(no summary)',
      c.whyItMatters ? `\n**Why it matters:** ${c.whyItMatters}` : '',
      '\n**Sources:**',
      ...c.sources.map((s) => `- [${s.outlet}: ${s.title}](${s.url})`)
    ].join('\n')
    const idea = ideas.createIdea({ title: c.title, body, tags: ['ai-news', ...c.tags.map((t) => t.toLowerCase())], inbox: true, addedBy: 'claude' })
    this.db.prepare('UPDATE ai_news_topics SET idea_id = ?, updated_at = ? WHERE id = ?').run(idea.id, new Date().toISOString(), id)
    return this.getCard(id)
  }

  // ----- runs -----

  lastRunAt(): string | null {
    return this.setting(LAST_RUN_KEY)
  }

  markRun(now: Date, paused: string | null): void {
    this.setSetting(LAST_RUN_KEY, now.toISOString())
    this.setSetting(PAUSED_KEY, paused)
  }

  /** The morning refresh: due once a day, after AI_NEWS_MORNING_HOUR local time. */
  dailyDue(now: Date): boolean {
    const last = this.setting(LAST_RUN_KEY)
    const morning = new Date(now)
    morning.setHours(AI_NEWS_MORNING_HOUR, 0, 0, 0)
    if (now < morning) morning.setDate(morning.getDate() - 1)
    return !last || Date.parse(last) < morning.getTime()
  }
}

export interface AiNewsRunnerDeps {
  repo: AiNewsRepository
  watch: WatchRepository
  getClient: () => Promise<SummaryClient | null>
  fetch?: FetchLike
  now?: () => Date
}

/** Fetch the feeds, group new articles into stories, write the cards. One run at a time. */
export class AiNewsRunner {
  private readonly d: AiNewsRunnerDeps
  private current: Promise<AiNewsRunResult> | null = null

  constructor(d: AiNewsRunnerDeps) {
    this.d = d
  }

  run(): Promise<AiNewsRunResult> {
    this.current ??= this.work().finally(() => {
      this.current = null
    })
    return this.current
  }

  private now(): Date {
    return this.d.now?.() ?? new Date()
  }

  private capAllows(estimate: number): boolean {
    const s = this.d.watch.getSummaryStats(this.now())
    return !s.capReached && s.monthSpentUsd + estimate <= s.monthlyCapUsd
  }

  private async work(): Promise<AiNewsRunResult> {
    const { repo } = this.d
    const fetchImpl = this.d.fetch ?? (globalThis.fetch as unknown as FetchLike)
    const result: AiNewsRunResult = { fetched: 0, added: 0, newCards: 0, summarized: 0, paused: null, feedErrors: [] }

    // 1. Feeds: each one on its own (a dead feed records its error and the rest go on).
    for (const f of repo.listFeeds()) {
      const now = this.now()
      try {
        const ctl = new AbortController()
        const t = setTimeout(() => ctl.abort(), 20_000)
        let text: string
        try {
          const res = await fetchImpl(f.url, { headers: { 'User-Agent': 'ForgeDesk/1.0 (AI News feed reader)', Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' }, signal: ctl.signal })
          if (!res.ok) throw new Error(`the feed answered ${res.status}`)
          text = await res.text()
        } finally {
          clearTimeout(t)
        }
        const feed = parseNewsFeed(text)
        result.fetched++
        result.added += repo.ingest(f.id, feed.items, now)
        repo.recordFeedCheck(f.id, now, null, feed.title)
      } catch (err) {
        const msg = err instanceof Error ? (err.name === 'AbortError' ? 'no answer within 20 s' : err.message) : String(err)
        repo.recordFeedCheck(f.id, now, msg)
        result.feedErrors.push({ feed: f.title, error: msg })
      }
    }

    let client: SummaryClient | null | undefined
    const getClient = async (): Promise<SummaryClient | null> => {
      if (client === undefined) client = await this.d.getClient()
      return client
    }
    const model = HOT_TOPIC_DETECT_MODEL

    // 2. Group new articles into stories (the model, else the keyword fallback).
    for (let batch = 0; batch < 3; batch++) {
      const candidates = repo.candidates()
      if (!candidates.length) break
      const existing = repo.recentTopics(this.now())
      let groups: NewsGroup[] | null = null
      const c = await getClient()
      const prompt = buildNewsGroupPrompt(existing, candidates)
      if (!c) result.paused = 'no_key'
      else if (!this.capAllows(summaryCost(model, estimateTokens(prompt.length + 1500), 2_000))) result.paused = 'cap'
      else {
        try {
          const res = await c.complete({ model, system: NEWS_GROUP_SYSTEM, prompt, maxTokens: 6_000, schema: NEWS_GROUP_SCHEMA as unknown as Record<string, unknown> })
          repo.recordCall(model, res.inputTokens, res.outputTokens, this.now())
          groups = parseNewsGroups(res.json)
        } catch (err) {
          if (err instanceof SummaryApiError && err.usage) repo.recordCall(model, err.usage.inputTokens, err.usage.outputTokens, this.now())
          if (err instanceof SummaryApiError && (err.kind === 'rate' || err.kind === 'auth')) {
            result.paused = err.kind === 'auth' ? 'no_key' : null
            break // try again next run
          }
          groups = null
        }
      }
      groups ??= heuristicNewsGroups(existing, candidates)
      result.newCards += repo.applyGroups(groups, candidates, this.now()).length
    }

    // 3. Card text for stories that have none yet.
    if (!result.paused) {
      for (let batch = 0; batch < 3; batch++) {
        const jobs = repo.unsummarized()
        if (!jobs.length) break
        const c = await getClient()
        if (!c) {
          result.paused = 'no_key'
          break
        }
        const prompt = buildNewsCardPrompt(jobs)
        if (!this.capAllows(summaryCost(model, estimateTokens(prompt.length + 1500), 300 * jobs.length + 500))) {
          result.paused = 'cap'
          break
        }
        try {
          const res = await c.complete({ model, system: NEWS_CARD_SYSTEM, prompt, maxTokens: 8_000, schema: NEWS_CARD_SCHEMA as unknown as Record<string, unknown> })
          repo.recordCall(model, res.inputTokens, res.outputTokens, this.now())
          const cards = parseNewsCards(res.json)
          const wanted = new Set(jobs.map((j) => j.topicId))
          for (const card of cards) {
            if (!wanted.has(card.topicId)) continue
            repo.saveCard(card.topicId, card, this.now())
            result.summarized++
          }
          if (!cards.length) break
        } catch (err) {
          if (err instanceof SummaryApiError && err.usage) repo.recordCall(model, err.usage.inputTokens, err.usage.outputTokens, this.now())
          break
        }
      }
    }
    const paused = result.paused === 'cap' ? AI_NEWS_PAUSED_CAP : result.paused === 'no_key' ? AI_NEWS_PAUSED_NO_KEY : null
    result.paused = paused
    repo.markRun(this.now(), paused)
    return result
  }
}
