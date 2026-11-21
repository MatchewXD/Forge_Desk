// Watch List "Hot topics" (Forge #200): recent videos from every followed channel grouped into
// topics, so an event many channels talk about becomes one short briefing on the Brief.
// This file is the DB side (reads, writes, rules); the model calls are in watch-topic-ai.ts.
import type { DatabaseSync } from 'node:sqlite'
import {
  DEFAULT_HOT_FUN_MIN_CHANNELS,
  DEFAULT_HOT_MAX_RESEARCH_PER_DAY,
  DEFAULT_HOT_WORLD_MIN_CHANNELS,
  HOT_TOPIC_SHOW_DAYS,
  WATCH_TOPIC_KINDS,
  WATCH_TOPIC_WINDOW_HOURS,
  type HotTopic,
  type HotTopicSettings,
  type HotTopicSource,
  type HotTopicStats,
  type HotTopicVideo,
  type WatchTopicKind,
  type WatchTopicResearchStatus,
  type WatchTopicStatus,
  type WatchVideoStatus
} from './model.ts'
import { WatchError } from './watch-feed.ts'
import type { WatchRepository } from './watch-repository.ts'
import type { SummaryCall } from './watch-summary.ts'

const SETTING_ENABLED = 'watch.hotTopics.enabled'
const SETTING_WORLD_MIN = 'watch.hotTopics.worldMinChannels'
const SETTING_FUN_MIN = 'watch.hotTopics.funMinChannels'
const SETTING_MAX_PER_DAY = 'watch.hotTopics.maxResearchPerDay'
const SETTING_LAST_RUN = 'watch.hotTopics.lastRunAt'

/** A Summarize channel's video waits this long for its summary before it's grouped without one. */
const SUMMARY_WAIT_MS = 6 * 3600_000
const HOUR_MS = 3600_000

/** A recent video not in a topic yet, with the text the grouping call reads. */
export interface TopicCandidate {
  videoId: string
  channelId: string
  channelTitle: string
  title: string
  /** Summary TL;DR + key points when summarized, else the (shortened) description */
  text: string
  publishedAt: string
}

/** A recent topic new videos may join (incl. dismissed / muted ones, so they don't come back as new). */
export interface TopicContext {
  id: number
  title: string
  kind: WatchTopicKind | null
  videoTitles: string[]
}

/** One group from the grouping step: an existing topic (`topicId`) or a new one (null). */
export interface TopicGroup {
  topicId: number | null
  title: string
  gist: string
  kind: WatchTopicKind | null
  videoIds: string[]
}

/** A hot topic waiting for its research briefing. */
export interface ResearchJob {
  topic: HotTopic
  /** The creators' takes: per video, channel + title + summary or description */
  coverage: TopicCandidate[]
}

interface TopicRow {
  id: number
  title: string
  gist: string
  kind: WatchTopicKind | null
  status: WatchTopicStatus
  hot_at: string | null
  research_status: WatchTopicResearchStatus
  briefing: string | null
  sources: string
  research_cost_usd: number
  research_error: string | null
  researched_at: string | null
  created_at: string
  updated_at: string
}

interface TopicVideoRow {
  topic_id: number
  video_id: string
  channel_id: string
  channel_title: string
  title: string
  url: string
  published_at: string
  status: WatchVideoStatus
  mode: string
}

interface CandidateRow {
  video_id: string
  channel_id: string
  channel_title: string
  title: string
  description: string
  published_at: string
  s_status: string | null
  s_queued_at: string | null
  s_tldr: string | null
  s_key_points: string | null
}

// Same visibility rule as the Watch List: hidden Shorts and sure Patreon copies don't count.
const VISIBLE = `NOT (v.is_short = 1 AND c.hide_shorts = 1) AND NOT (v.source = 'patreon' AND v.match_sure = 1)`

function windowStart(now: Date): string {
  return new Date(now.getTime() - WATCH_TOPIC_WINDOW_HOURS * HOUR_MS).toISOString()
}

function localDayStart(now: Date): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString()
}

function monthStart(now: Date): string {
  return new Date(now.getFullYear(), now.getMonth(), 1).toISOString()
}

function parseSources(text: string): HotTopicSource[] {
  try {
    const v = JSON.parse(text) as unknown
    return Array.isArray(v) ? (v as HotTopicSource[]).filter((s) => s && typeof s.url === 'string') : []
  } catch {
    return []
  }
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function candidateText(r: CandidateRow): string {
  if (r.s_status === 'done' && r.s_tldr) {
    let points: string[] = []
    try {
      points = JSON.parse(r.s_key_points ?? '[]') as string[]
    } catch {
      /* none */
    }
    return clip([r.s_tldr, ...points.slice(0, 5)].join(' '), 900)
  }
  return clip(r.description, 300)
}

export class HotTopicRepository {
  private db: DatabaseSync
  private watch: WatchRepository

  constructor(db: DatabaseSync, watch: WatchRepository) {
    this.db = db
    this.watch = watch
  }

  // ---------- settings ----------

  getSettings(): HotTopicSettings {
    const num = (key: string, def: number): number => {
      const v = Number(this.getSetting(key))
      return this.getSetting(key) !== null && Number.isFinite(v) ? v : def
    }
    return {
      enabled: this.getSetting(SETTING_ENABLED) !== '0',
      worldMinChannels: num(SETTING_WORLD_MIN, DEFAULT_HOT_WORLD_MIN_CHANNELS),
      funMinChannels: num(SETTING_FUN_MIN, DEFAULT_HOT_FUN_MIN_CHANNELS),
      maxResearchPerDay: num(SETTING_MAX_PER_DAY, DEFAULT_HOT_MAX_RESEARCH_PER_DAY)
    }
  }

  setSettings(patch: Partial<HotTopicSettings>): HotTopicSettings {
    const int = (v: number | undefined, min: number, max: number, label: string): void => {
      if (v !== undefined && (!Number.isInteger(v) || v < min || v > max)) {
        throw new WatchError(`${label} must be a whole number from ${min} to ${max}`)
      }
    }
    int(patch.worldMinChannels, 2, 10, 'World/News channels')
    int(patch.funMinChannels, 2, 10, 'Fun/Community channels')
    int(patch.maxResearchPerDay, 0, 20, 'Researched topics per day')
    this.tx(() => {
      if (patch.enabled !== undefined) this.setSetting(SETTING_ENABLED, patch.enabled ? '1' : '0')
      if (patch.worldMinChannels !== undefined) this.setSetting(SETTING_WORLD_MIN, String(patch.worldMinChannels))
      if (patch.funMinChannels !== undefined) this.setSetting(SETTING_FUN_MIN, String(patch.funMinChannels))
      if (patch.maxResearchPerDay !== undefined) this.setSetting(SETTING_MAX_PER_DAY, String(patch.maxResearchPerDay))
    })
    return this.getSettings()
  }

  getStats(now: Date = new Date()): HotTopicStats {
    const month = monthStart(now)
    const researched = (since: string): { n: number; c: number } =>
      this.db
        .prepare(
          `SELECT COUNT(*) AS n, COALESCE(SUM(research_cost_usd), 0) AS c FROM watch_topics
           WHERE research_status = 'done' AND researched_at >= ?`
        )
        .get(since) as { n: number; c: number }
    const m = researched(month)
    const all = m.n ? m : researched('')
    const spent = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS c FROM watch_api_usage WHERE at >= ? AND purpose IN ('topics','research')`
      )
      .get(month) as { c: number }
    return {
      settings: this.getSettings(),
      monthResearched: m.n,
      monthSpentUsd: spent.c,
      avgCostPerTopicUsd: all.n ? all.c / all.n : null,
      researchedToday: this.researchedToday(now),
      lastRunAt: this.getSetting(SETTING_LAST_RUN)
    }
  }

  markRun(now: Date = new Date()): void {
    this.setSetting(SETTING_LAST_RUN, now.toISOString())
  }

  // ---------- grouping ----------

  /**
   * Recent videos (published in the last WATCH_TOPIC_WINDOW_HOURS, any channel and mode, any
   * status) that aren't in a topic yet, oldest first. A Summarize channel's video waits up to
   * SUMMARY_WAIT_MS for its summary, so the grouping can read it.
   */
  candidates(now: Date = new Date()): TopicCandidate[] {
    const rows = this.db
      .prepare(
        `SELECT v.video_id, v.channel_id, c.title AS channel_title, v.title, v.description, v.published_at,
           s.status AS s_status, s.queued_at AS s_queued_at, s.tldr AS s_tldr, s.key_points AS s_key_points
         FROM watch_videos v JOIN watch_channels c ON c.channel_id = v.channel_id
         LEFT JOIN watch_summaries s ON s.video_id = v.video_id
         WHERE c.removed_at IS NULL AND v.published_at >= ? AND ${VISIBLE}
           AND NOT EXISTS (SELECT 1 FROM watch_topic_videos t WHERE t.video_id = v.video_id)
         ORDER BY v.published_at, v.video_id`
      )
      .all(windowStart(now)) as unknown as CandidateRow[]
    const waitUntil = now.getTime() - SUMMARY_WAIT_MS
    return rows
      .filter((r) => !(r.s_status === 'pending' && r.s_queued_at && Date.parse(r.s_queued_at) > waitUntil))
      .map((r) => ({
        videoId: r.video_id,
        channelId: r.channel_id,
        channelTitle: r.channel_title,
        title: r.title,
        text: candidateText(r),
        publishedAt: r.published_at
      }))
  }

  /** Topics with a video in the window: what new videos can join. */
  recentTopics(now: Date = new Date()): TopicContext[] {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.title, t.kind, v.title AS video_title FROM watch_topics t
         JOIN watch_topic_videos tv ON tv.topic_id = t.id JOIN watch_videos v ON v.video_id = tv.video_id
         WHERE t.id IN (SELECT tv2.topic_id FROM watch_topic_videos tv2 JOIN watch_videos v2 ON v2.video_id = tv2.video_id
                        WHERE v2.published_at >= ?)
         ORDER BY t.id, v.published_at DESC`
      )
      .all(windowStart(now)) as { id: number; title: string; kind: WatchTopicKind | null; video_title: string }[]
    const out = new Map<number, TopicContext>()
    for (const r of rows) {
      const t = out.get(r.id) ?? { id: r.id, title: r.title, kind: r.kind, videoTitles: [] }
      if (t.videoTitles.length < 4) t.videoTitles.push(r.video_title)
      out.set(r.id, t)
    }
    return [...out.values()]
  }

  /**
   * Store a grouping: videos join the existing topic they were put in (its id is kept, so a topic
   * grows instead of being made again) or a new topic. Only candidates are placed (unknown or
   * already placed ids are ignored), and a candidate left out gets a topic of its own, so it isn't
   * sent again. Then hotness is re-checked. Returns the ids of topics that just became hot.
   */
  applyGroups(groups: TopicGroup[], candidates: TopicCandidate[], now: Date = new Date()): number[] {
    const at = now.toISOString()
    const byId = new Map(candidates.map((c) => [c.videoId, c]))
    const placed = new Set<string>()
    const known = new Set(this.recentTopics(now).map((t) => t.id))
    this.tx(() => {
      const isPlaced = this.db.prepare('SELECT 1 FROM watch_topic_videos WHERE video_id = ?')
      const add = this.db.prepare('INSERT INTO watch_topic_videos (video_id, topic_id, added_at) VALUES (?, ?, ?)')
      const touch = this.db.prepare(
        'UPDATE watch_topics SET updated_at = ?, kind = COALESCE(kind, ?), gist = CASE WHEN gist = \'\' THEN ? ELSE gist END WHERE id = ?'
      )
      const create = this.db.prepare(
        `INSERT INTO watch_topics (title, gist, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`
      )
      const place = (g: TopicGroup): void => {
        const ids = [...new Set(g.videoIds)].filter((id) => byId.has(id) && !placed.has(id) && !isPlaced.get(id))
        if (!ids.length) return
        let topicId = g.topicId !== null && known.has(g.topicId) ? g.topicId : null
        const kind = g.kind && (WATCH_TOPIC_KINDS as readonly string[]).includes(g.kind) ? g.kind : null
        if (topicId === null) {
          const title = clip(g.title || byId.get(ids[0])!.title, 120)
          topicId = Number(create.run(title, clip(g.gist, 400), kind, at, at).lastInsertRowid)
          known.add(topicId)
        } else {
          touch.run(at, kind, clip(g.gist, 400), topicId)
        }
        for (const id of ids) {
          add.run(id, topicId, at)
          placed.add(id)
        }
      }
      for (const g of groups) place(g)
      for (const c of candidates) {
        if (!placed.has(c.videoId)) place({ topicId: null, title: c.title, gist: '', kind: null, videoIds: [c.videoId] })
      }
    })
    return this.recomputeHot(now)
  }

  /**
   * A topic becomes hot when enough different channels covered it within the window: the World/News
   * threshold (default 2) for world topics, the Fun/Community one (default 3) for the rest. Once hot
   * it stays hot. A new active World/News hot topic is queued for research. Returns the new hot ids.
   */
  recomputeHot(now: Date = new Date()): number[] {
    const s = this.getSettings()
    const rows = this.db
      .prepare(
        `SELECT t.id, t.kind, t.status, COUNT(DISTINCT v.channel_id) AS channels FROM watch_topics t
         JOIN watch_topic_videos tv ON tv.topic_id = t.id JOIN watch_videos v ON v.video_id = tv.video_id
         WHERE t.hot_at IS NULL AND v.published_at >= ? GROUP BY t.id`
      )
      .all(windowStart(now)) as { id: number; kind: WatchTopicKind | null; status: WatchTopicStatus; channels: number }[]
    const hot: number[] = []
    this.tx(() => {
      const mark = this.db.prepare('UPDATE watch_topics SET hot_at = ?, research_status = ?, updated_at = ? WHERE id = ?')
      for (const r of rows) {
        const min = r.kind === 'world' ? s.worldMinChannels : s.funMinChannels
        if (r.channels < min) continue
        const research = r.kind === 'world' && r.status === 'active' ? 'pending' : 'none'
        mark.run(now.toISOString(), research, now.toISOString(), r.id)
        hot.push(r.id)
      }
    })
    return hot
  }

  // ---------- reading ----------

  getTopic(id: number): HotTopic | null {
    const r = this.db.prepare('SELECT * FROM watch_topics WHERE id = ?').get(id) as unknown as TopicRow | undefined
    return r ? this.toTopics([r])[0] : null
  }

  /**
   * Hot topics for the Brief and MCP: active (not dismissed or muted), with a video in the last
   * HOT_TOPIC_SHOW_DAYS days. World/News first, then the most recently hot.
   */
  listHot(now: Date = new Date(), opts: { includeHidden?: boolean } = {}): HotTopic[] {
    const since = new Date(now.getTime() - HOT_TOPIC_SHOW_DAYS * 24 * HOUR_MS).toISOString()
    const rows = this.db
      .prepare(
        `SELECT t.* FROM watch_topics t WHERE t.hot_at IS NOT NULL ${opts.includeHidden ? '' : "AND t.status = 'active'"}
           AND EXISTS (SELECT 1 FROM watch_topic_videos tv JOIN watch_videos v ON v.video_id = tv.video_id
                       WHERE tv.topic_id = t.id AND v.published_at >= ?)
         ORDER BY CASE WHEN t.kind = 'world' THEN 0 ELSE 1 END, t.hot_at DESC, t.id DESC`
      )
      .all(since) as unknown as TopicRow[]
    return this.toTopics(rows)
  }

  private toTopics(rows: TopicRow[]): HotTopic[] {
    if (!rows.length) return []
    const ids = rows.map((r) => r.id)
    const vids = this.db
      .prepare(
        `SELECT tv.topic_id, v.video_id, v.channel_id, c.title AS channel_title, v.title, v.url, v.published_at, v.status, c.mode
         FROM watch_topic_videos tv JOIN watch_videos v ON v.video_id = tv.video_id
         JOIN watch_channels c ON c.channel_id = v.channel_id
         WHERE tv.topic_id IN (${ids.map(() => '?').join(',')}) ORDER BY v.published_at DESC, v.video_id`
      )
      .all(...ids) as unknown as TopicVideoRow[]
    return rows.map((r) => {
      const videos: HotTopicVideo[] = vids
        .filter((v) => v.topic_id === r.id)
        .map((v) => ({
          videoId: v.video_id,
          channelId: v.channel_id,
          channelTitle: v.channel_title,
          title: v.title,
          url: v.url,
          publishedAt: v.published_at,
          status: v.status,
          summarized: v.mode === 'summarize'
        }))
      return {
        id: r.id,
        title: r.title,
        gist: r.gist,
        kind: r.kind,
        status: r.status,
        hotAt: r.hot_at,
        channelCount: new Set(videos.map((v) => v.channelId)).size,
        videos,
        research: {
          status: r.research_status,
          briefing: r.briefing,
          sources: parseSources(r.sources),
          costUsd: r.research_cost_usd,
          researchedAt: r.researched_at,
          note: r.research_error
        },
        createdAt: r.created_at,
        updatedAt: r.updated_at
      }
    })
  }

  // ---------- Got it / Mute ----------

  /**
   * "Got it": the topic leaves the Brief. With `markVideos`, its unwatched videos are marked
   * watched (Summarize channels' ones: read) in the same step. Returns the ids that were marked.
   */
  dismiss(id: number, opts: { markVideos?: boolean; now?: Date } = {}): { topic: HotTopic; markedVideoIds: string[] } {
    const topic = this.requireTopic(id)
    const now = opts.now ?? new Date()
    const marked = opts.markVideos ? topic.videos.filter((v) => v.status === 'unwatched').map((v) => v.videoId) : []
    this.tx(() => {
      this.setStatus(id, 'dismissed', now)
      if (marked.length) this.watch.markWatched(marked, now)
    })
    return { topic: this.getTopic(id)!, markedVideoIds: marked }
  }

  /** Mute: never shown again, and not researched; new videos about it still join it (so it stays quiet). */
  mute(id: number, now: Date = new Date()): HotTopic {
    this.requireTopic(id)
    this.tx(() => {
      this.setStatus(id, 'muted', now)
      this.db
        .prepare(`UPDATE watch_topics SET research_status = 'none' WHERE id = ? AND research_status = 'pending'`)
        .run(id)
    })
    return this.getTopic(id)!
  }

  /** Undo Got it / Mute: back on the Brief (a World/News topic without a briefing is queued again). */
  restore(id: number, now: Date = new Date()): HotTopic {
    const t = this.requireTopic(id)
    this.tx(() => {
      this.setStatus(id, 'active', now)
      if (t.hotAt && t.kind === 'world' && t.research.status === 'none') {
        this.db.prepare(`UPDATE watch_topics SET research_status = 'pending' WHERE id = ?`).run(id)
      }
    })
    return this.getTopic(id)!
  }

  private setStatus(id: number, status: WatchTopicStatus, now: Date): void {
    const at = now.toISOString()
    this.db.prepare('UPDATE watch_topics SET status = ?, status_at = ?, updated_at = ? WHERE id = ?').run(status, at, at, id)
  }

  // ---------- research bookkeeping ----------

  /** The next hot World/News topic waiting for its briefing (most recently hot first), with its coverage. */
  nextResearchJob(): ResearchJob | null {
    const r = this.db
      .prepare(
        `SELECT * FROM watch_topics WHERE hot_at IS NOT NULL AND status = 'active' AND kind = 'world'
           AND research_status = 'pending' ORDER BY hot_at DESC, id DESC LIMIT 1`
      )
      .get() as unknown as TopicRow | undefined
    if (!r) return null
    const topic = this.toTopics([r])[0]
    const rows = this.db
      .prepare(
        `SELECT v.video_id, v.channel_id, c.title AS channel_title, v.title, v.description, v.published_at,
           s.status AS s_status, s.queued_at AS s_queued_at, s.tldr AS s_tldr, s.key_points AS s_key_points
         FROM watch_topic_videos tv JOIN watch_videos v ON v.video_id = tv.video_id
         JOIN watch_channels c ON c.channel_id = v.channel_id LEFT JOIN watch_summaries s ON s.video_id = v.video_id
         WHERE tv.topic_id = ? ORDER BY v.published_at LIMIT 12`
      )
      .all(r.id) as unknown as CandidateRow[]
    return {
      topic,
      coverage: rows.map((c) => ({
        videoId: c.video_id,
        channelId: c.channel_id,
        channelTitle: c.channel_title,
        title: c.title,
        text: candidateText(c),
        publishedAt: c.published_at
      }))
    }
  }

  /** Topics researched since local midnight (the daily limit). */
  researchedToday(now: Date = new Date()): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM watch_topics WHERE research_status = 'done' AND researched_at >= ?`)
      .get(localDayStart(now)) as { n: number }
    return r.n
  }

  /** Log an API call for hot topics: it counts toward the summaries' monthly cap (and the topic's cost). */
  recordCall(call: SummaryCall, now: Date = new Date()): void {
    this.tx(() => {
      this.watch.recordApiUsage(null, call, now)
      if (call.topicId) {
        this.db
          .prepare('UPDATE watch_topics SET research_cost_usd = research_cost_usd + ? WHERE id = ?')
          .run(call.costUsd, call.topicId)
      }
    })
  }

  saveResearch(id: number, briefing: string, sources: HotTopicSource[], now: Date = new Date()): void {
    const at = now.toISOString()
    this.db
      .prepare(
        `UPDATE watch_topics SET research_status = 'done', briefing = ?, sources = ?, research_error = NULL,
           researched_at = ?, updated_at = ? WHERE id = ?`
      )
      .run(briefing, JSON.stringify(sources.slice(0, 10)), at, at, id)
  }

  /** Research failed for good (refused, bad answer): shown without a briefing, with the reason. */
  recordResearchFailure(id: number, error: string, now: Date = new Date()): void {
    this.db
      .prepare(`UPDATE watch_topics SET research_status = 'failed', research_error = ?, updated_at = ? WHERE id = ?`)
      .run(error, now.toISOString(), id)
  }

  /** Not researched yet (no key, cap, daily limit, offline): every queued topic shows this note and stays queued. */
  notePending(note: string | null): void {
    this.db.prepare(`UPDATE watch_topics SET research_error = ? WHERE research_status = 'pending'`).run(note)
  }

  /** Try a failed briefing again. */
  retryResearch(id: number): HotTopic {
    const t = this.requireTopic(id)
    if (t.kind !== 'world' || !t.hotAt) throw new WatchError('Only hot World/News topics get a research briefing')
    this.db.prepare(`UPDATE watch_topics SET research_status = 'pending', research_error = NULL WHERE id = ?`).run(id)
    return this.getTopic(id)!
  }

  // ---------- helpers ----------

  private requireTopic(id: number): HotTopic {
    const t = this.getTopic(id)
    if (!t) throw new WatchError(`No hot topic ${id}`)
    return t
  }

  private getSetting(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
    return r?.value ?? null
  }

  private setSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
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
}
