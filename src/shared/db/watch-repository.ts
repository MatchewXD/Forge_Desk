import type { DbLike } from './db-like.ts'
import {
  type WatchLaterItem,
  type WatchLaterYoutubeStatus,
  DEFAULT_SUMMARY_CAP_USD,
  DEFAULT_WATCH_BACKFILL_HOURS,
  WATCH_BACKFILL_MAX_HOURS,
  DEFAULT_SUMMARY_MODEL,
  SUMMARY_MODELS,
  WATCH_CHANNEL_MODES,
  WATCH_RECENT_LIMIT,
  WATCH_SUMMARY_MAX_ATTEMPTS,
  type AddWatchChannelInput,
  type WatchBackfillResult,
  type WatchChannel,
  type WatchChannelMode,
  type WatchSummary,
  type WatchSummaryStats,
  type WatchSummaryStatus,
  type WatchCheckResult,
  type WatchList,
  type WatchSource,
  type WatchTwin,
  type WatchVideo,
  type WatchVideoStatus
} from './model.ts'
import { WatchError, fetchChannelFeed, resolveChannel, type FeedVideo, type FetchLike } from './watch-feed.ts'
import { matchEpisodes } from './watch-match.ts'
import { fetchPatreonFeed, validatePatreonFeedUrl, type PatreonEpisode } from './watch-patreon.ts'
import type { WatchSecretStore } from './watch-secrets.ts'
import type { SummaryCall, SummaryResult } from './watch-summary.ts'
import { fetchVideoInfo, listChannelUploads, watchUrl, type YtDlpRunner } from './watch-youtube.ts'

/** YouTube's channel feed lists only the latest this-many videos. */
export const WATCH_FEED_SIZE = 15
/** At most this many missing videos are fetched one by one in a catch-up backfill. */
const BACKFILL_MAX = 50

const SETTING_MODEL = 'watch.summaryModel'
const SETTING_CAP = 'watch.monthlyCapUsd'
const SETTING_CAP_HIT = 'watch.capHitMonth'
const SETTING_BACKFILL_HOURS = 'watch.backfillHours'
const SETTING_ONE_TIME_BACKFILL = 'watch.oneTimeBackfill210'

/**
 * Forge #210's one-time backfill: videos of the channels followed when it shipped, published since
 * Fri Nov 20 2026, 00:00 Pacific (PST = UTC-8).
 */
export const ONE_TIME_BACKFILL_SINCE = '2026-11-20T08:00:00.000Z'
/** A database first opened long after that (e.g. a fresh install) skips the one-time backfill. */
const ONE_TIME_BACKFILL_UNTIL_MS = Date.parse(ONE_TIME_BACKFILL_SINCE) + 14 * 24 * 3600_000

/** Options for the network calls that read YouTube. */
interface YouTubeOpts {
  fetch?: FetchLike
  ytdlp?: YtDlpRunner | null
  now?: Date
}

interface ChannelRow {
  id: number
  channel_id: string
  title: string
  url: string
  hide_shorts: number
  added_at: string
  last_checked_at: string | null
  last_error: string | null
  patreon_added_at: string | null
  patreon_last_checked_at: string | null
  patreon_last_error: string | null
  mode: WatchChannelMode
  unwatched_count: number
}

interface VideoRow {
  video_id: string
  channel_id: string
  channel_title: string
  source: WatchSource
  media: string | null
  title: string
  description: string
  url: string
  thumbnail_url: string | null
  published_at: string
  is_short: number
  status: WatchVideoStatus
  first_seen_at: string
  watched_at: string | null
  match_video_id: string | null
  match_sure: number
  s_status: WatchSummaryStatus | null
  s_attempts: number | null
  s_next_attempt_at: string | null
  s_last_error: string | null
  s_tldr: string | null
  s_key_points: string | null
  s_moments: string | null
  s_duration_seconds: number | null
  s_transcript_source: string | null
  s_model: string | null
  s_cost_usd: number | null
  s_queued_at: string | null
  s_summarized_at: string | null
}

/** A video waiting for its summary (handed to the summarizer). */
export interface SummaryJob {
  video: WatchVideo
  attempts: number
}

function parseJsonArray<T>(text: string | null): T[] {
  if (!text) return []
  try {
    const v = JSON.parse(text) as unknown
    return Array.isArray(v) ? (v as T[]) : []
  } catch {
    return []
  }
}

function toSummary(r: VideoRow): WatchSummary | null {
  if (!r.s_status) return null
  return {
    status: r.s_status,
    tldr: r.s_tldr,
    keyPoints: parseJsonArray<string>(r.s_key_points),
    moments: parseJsonArray<{ seconds: number; label: string }>(r.s_moments).map((m) => ({
      seconds: m.seconds,
      label: m.label,
      url: watchUrl(r.video_id, m.seconds)
    })),
    durationSeconds: r.s_duration_seconds,
    transcriptSource: r.s_transcript_source,
    model: r.s_model,
    costUsd: r.s_cost_usd ?? 0,
    attempts: r.s_attempts ?? 0,
    lastError: r.s_last_error,
    nextAttemptAt: r.s_next_attempt_at,
    queuedAt: r.s_queued_at ?? '',
    summarizedAt: r.s_summarized_at
  }
}

/** Local calendar month of a date (YYYY-MM) and its start as an ISO timestamp. */
function monthOf(now: Date): { key: string; startIso: string } {
  const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  return { key, startIso: new Date(now.getFullYear(), now.getMonth(), 1).toISOString() }
}

/** Wait before retry n (1-based): 10 min, 30 min, 1.5 h, 4.5 h, … capped at a day. */
export function summaryRetryDelayMs(attempts: number): number {
  return Math.min(24 * 3600_000, 10 * 60_000 * 3 ** Math.max(0, attempts - 1))
}

function toChannel(r: ChannelRow): WatchChannel {
  return {
    id: r.id,
    channelId: r.channel_id,
    title: r.title,
    url: r.url,
    hideShorts: r.hide_shorts === 1,
    addedAt: r.added_at,
    lastCheckedAt: r.last_checked_at,
    lastError: r.last_error,
    unwatchedCount: r.unwatched_count,
    hasPatreon: r.patreon_added_at !== null,
    patreonAddedAt: r.patreon_added_at,
    patreonLastCheckedAt: r.patreon_last_checked_at,
    patreonLastError: r.patreon_last_error,
    mode: r.mode ?? 'watch'
  }
}

function toVideo(r: VideoRow, twin: WatchTwin | null = null): WatchVideo {
  return {
    videoId: r.video_id,
    source: r.source,
    media: r.media,
    twin,
    channelId: r.channel_id,
    channelTitle: r.channel_title,
    title: r.title,
    description: r.description,
    url: r.url,
    thumbnailUrl: r.thumbnail_url,
    publishedAt: r.published_at,
    isShort: r.is_short === 1,
    status: r.status,
    firstSeenAt: r.first_seen_at,
    watchedAt: r.watched_at,
    summary: toSummary(r)
  }
}

// A video is listed when unwatched, unless it's a Short from a channel that hides them, or a
// Patreon copy of an episode that is surely on YouTube too (watch it there).
const VISIBLE = `NOT (v.is_short = 1 AND c.hide_shorts = 1) AND NOT (v.source = 'patreon' AND v.match_sure = 1)`
const VIDEO_SELECT = `SELECT v.*, c.title AS channel_title,
    s.status AS s_status, s.attempts AS s_attempts, s.next_attempt_at AS s_next_attempt_at, s.last_error AS s_last_error,
    s.tldr AS s_tldr, s.key_points AS s_key_points, s.moments AS s_moments, s.duration_seconds AS s_duration_seconds,
    s.transcript_source AS s_transcript_source, s.model AS s_model, s.cost_usd AS s_cost_usd,
    s.queued_at AS s_queued_at, s.summarized_at AS s_summarized_at
  FROM watch_videos v
  JOIN watch_channels c ON c.channel_id = v.channel_id
  LEFT JOIN watch_summaries s ON s.video_id = v.video_id`
// On the Read list (not the Watch List): a Summarize channel's video that has, or is waiting for, a
// summary. No transcript = a normal Watch List card. Back on the Watch List if the channel goes back to Watch.
const READ = `(c.mode = 'summarize' AND COALESCE(s.status, '') IN ('pending','done','failed'))`
/** Watch later (Forge #328): the saved list lives in app_settings `watch.later` (JSON array). */
export const WATCH_LATER_KEY = 'watch.later'
// Saved videos stay unwatched but leave the Watch List / Read list and the counts.
const LATER_IDS = `(SELECT json_extract(j.value, '$.videoId') FROM app_settings a, json_each(a.value) j WHERE a.key = '${WATCH_LATER_KEY}')`
// …and so does an unsure Patreon / YouTube twin of a saved video (Forge #337).
const NOT_LATER = `(v.video_id NOT IN ${LATER_IDS} AND COALESCE(v.match_video_id, '') NOT IN ${LATER_IDS}
  AND v.video_id NOT IN (SELECT t.match_video_id FROM watch_videos t WHERE t.match_video_id IS NOT NULL AND t.video_id IN ${LATER_IDS}))`

interface LaterEntry {
  videoId: string
  savedAt: string
  youtube: WatchLaterYoutubeStatus
  youtubeError: string | null
}
// A queued summary whose next try is due (bound parameter: now).
const DUE = `s.status = 'pending' AND (s.next_attempt_at IS NULL OR s.next_attempt_at <= ?)
  AND c.mode = 'summarize' AND v.status = 'unwatched'`

export interface WatchRepositoryOptions {
  /**
   * Where private links (the Patreon RSS link) are kept. Only the app passes one; without it,
   * Patreon feeds can't be linked or checked (the MCP server only reads what the app stored).
   */
  secrets?: WatchSecretStore
}

/**
 * Watch List reads/writes and rules, shared by the app (which also runs the feed checks) and the
 * MCP server (get_watch_list / mark_watched).
 *
 * Rules: videos published before a channel was added are stored as `seen` and never listed
 * (likewise Patreon episodes published before its Patreon feed was linked), except the ones a
 * backfill puts on the list (addRecent: the last 48 h when adding it, or "Pull recent videos"). Newer
 * videos become `unwatched` and stay until marked watched (nothing expires). The last
 * WATCH_RECENT_LIMIT watched ones are listed for Undo.
 *
 * YouTube is preferred: a Patreon episode surely matched to a YouTube video (watch-match.ts) is
 * hidden and follows that video's watched state; an unsure match lists both, linked (`twin`).
 */
export class WatchRepository {
  private db: DbLike
  private secrets: WatchSecretStore | null

  constructor(db: DbLike, opts: WatchRepositoryOptions = {}) {
    this.db = db
    this.secrets = opts.secrets ?? null
  }

  listChannels(): WatchChannel[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM watch_videos v WHERE v.channel_id = c.channel_id
           AND v.status = 'unwatched' AND ${VISIBLE} AND ${NOT_LATER}) AS unwatched_count
         FROM watch_channels c WHERE c.removed_at IS NULL ORDER BY c.title COLLATE NOCASE, c.id`
      )
      .all() as unknown as ChannelRow[]
    return rows.map(toChannel)
  }

  getChannel(channelId: string): WatchChannel | null {
    return this.listChannels().find((c) => c.channelId === channelId) ?? null
  }

  getWatchList(): WatchList {
    const unwatched = this.db
      .prepare(
        `${VIDEO_SELECT} WHERE v.status = 'unwatched' AND ${VISIBLE} AND ${NOT_LATER} AND NOT ${READ} ORDER BY v.published_at DESC, v.video_id`
      )
      .all() as unknown as VideoRow[]
    const toRead = this.db
      .prepare(`${VIDEO_SELECT} WHERE v.status = 'unwatched' AND ${VISIBLE} AND ${NOT_LATER} AND ${READ} ORDER BY v.published_at DESC, v.video_id`)
      .all() as unknown as VideoRow[]
    const recent = (read: boolean): VideoRow[] =>
      this.db
        .prepare(
          `${VIDEO_SELECT} WHERE v.status = 'watched' AND NOT (v.source = 'patreon' AND v.match_sure = 1)
           AND ${read ? '' : 'NOT '}${READ} ORDER BY v.watched_at DESC, v.video_id LIMIT ?`
        )
        .all(WATCH_RECENT_LIMIT) as unknown as VideoRow[]

    // Unsure Patreon/YouTube pairs where both are on the list: link them to each other.
    const listed = new Map(unwatched.map((r) => [r.video_id, r]))
    const twins = new Map<string, WatchTwin>()
    const asTwin = (r: VideoRow): WatchTwin => ({ videoId: r.video_id, source: r.source, title: r.title, url: r.url })
    for (const r of unwatched) {
      if (r.source !== 'patreon' || !r.match_video_id || r.match_sure) continue
      const yt = listed.get(r.match_video_id)
      if (!yt) continue
      twins.set(r.video_id, asTwin(yt))
      twins.set(yt.video_id, asTwin(r))
    }
    return {
      unwatched: unwatched.map((r) => toVideo(r, twins.get(r.video_id) ?? null)),
      watchLater: this.listWatchLater(),
      toRead: toRead.map((r) => toVideo(r)),
      recentlyWatched: recent(false).map((r) => toVideo(r)),
      recentlyRead: recent(true).map((r) => toVideo(r)),
      channels: this.listChannels(),
      summaries: this.getSummaryStats(),
      backfillHours: this.getBackfillHours()
    }
  }

  unwatchedCount(): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM watch_videos v JOIN watch_channels c ON c.channel_id = v.channel_id
         WHERE v.status = 'unwatched' AND ${VISIBLE} AND ${NOT_LATER}`
      )
      .get() as { n: number }
    return r.n
  }

  getVideo(videoId: string): WatchVideo | null {
    const r = this.db.prepare(`${VIDEO_SELECT} WHERE v.video_id = ?`).get(videoId) as unknown as VideoRow | undefined
    return r ? toVideo(r) : null
  }

  /**
   * Follow a channel. `videos` (its current feed) are recorded with the channel's added time, so
   * everything already published counts as seen.
   */
  addChannel(input: AddWatchChannelInput, videos: FeedVideo[] = [], now: Date = new Date()): WatchChannel {
    const channelId = input.channelId.trim()
    if (!/^UC[A-Za-z0-9_-]{22}$/.test(channelId)) throw new WatchError(`Invalid YouTube channel id: ${channelId}`)
    this.refuseDuplicate(channelId)
    const mode = input.mode ?? 'watch'
    if (!(WATCH_CHANNEL_MODES as readonly string[]).includes(mode)) throw new WatchError(`Unknown mode: ${mode}`)
    const at = now.toISOString()
    const title = input.title.trim() || channelId
    const hide = input.hideShorts === false ? 0 : 1
    this.tx(() => {
      // A channel removed earlier keeps its row (for its watched history): follow it again from now.
      const removed = this.db.prepare('SELECT 1 FROM watch_channels WHERE channel_id = ?').get(channelId)
      if (removed) {
        this.db
          .prepare(
            `UPDATE watch_channels SET title = ?, url = ?, hide_shorts = ?, mode = ?, added_at = ?, removed_at = NULL,
               last_checked_at = NULL, last_error = NULL, patreon_added_at = NULL, patreon_last_checked_at = NULL,
               patreon_last_error = NULL
             WHERE channel_id = ?`
          )
          .run(title, input.url.trim(), hide, mode, at, channelId)
      } else {
        this.db
          .prepare(
            `INSERT INTO watch_channels (channel_id, title, url, hide_shorts, mode, added_at) VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(channelId, title, input.url.trim(), hide, mode, at)
      }
      if (videos.length) this.ingest(channelId, videos, now)
    })
    return this.getChannel(channelId)!
  }

  /**
   * Stop following a channel. Its watched / read videos stay as history (Recently watched / read);
   * its other videos (unwatched, seen, queued summaries) and its Patreon link go. The channel row is
   * kept, marked removed, so adding it again later "starts empty" from then.
   */
  removeChannel(channelId: string, now: Date = new Date()): void {
    this.requireChannel(channelId)
    this.tx(() => {
      this.db.prepare(`DELETE FROM watch_videos WHERE channel_id = ? AND status != 'watched'`).run(channelId)
      this.db
        .prepare(
          `UPDATE watch_channels SET removed_at = ?, patreon_added_at = NULL, patreon_last_checked_at = NULL,
             patreon_last_error = NULL WHERE channel_id = ?`
        )
        .run(now.toISOString(), channelId)
    })
    this.secrets?.deletePatreonUrl(channelId)
  }

  private refuseDuplicate(channelId: string): void {
    const existing = this.getChannel(channelId)
    if (existing) {
      throw new WatchError(
        `Already following ${existing.title} (${existing.mode === 'summarize' ? 'Summarize' : 'Watch'} mode), so nothing was changed`
      )
    }
  }

  setHideShorts(channelId: string, hide: boolean): WatchChannel {
    this.requireChannel(channelId)
    this.db.prepare('UPDATE watch_channels SET hide_shorts = ? WHERE channel_id = ?').run(hide ? 1 : 0, channelId)
    return this.getChannel(channelId)!
  }

  /**
   * Record a successful YouTube feed check. New videos published after the channel was added
   * become unwatched (older ones: seen). Known videos keep their status; their details are
   * refreshed. Returns how many became unwatched.
   */
  ingest(channelId: string, videos: FeedVideo[], now: Date = new Date()): number {
    const channel = this.requireChannel(channelId)
    const at = now.toISOString()
    return this.tx(() => {
      let added = 0
      const exists = this.db.prepare('SELECT status FROM watch_videos WHERE video_id = ?')
      const insert = this.db.prepare(
        `INSERT INTO watch_videos (video_id, channel_id, source, title, description, url, thumbnail_url, published_at,
           is_short, status, first_seen_at) VALUES (?, ?, 'youtube', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      const update = this.db.prepare(
        `UPDATE watch_videos SET title = ?, description = ?, url = ?, thumbnail_url = ?, is_short = ?
         WHERE video_id = ?`
      )
      for (const v of videos) {
        if (exists.get(v.videoId)) {
          update.run(v.title, v.description, v.url, v.thumbnailUrl, v.isShort ? 1 : 0, v.videoId)
          continue
        }
        const status: WatchVideoStatus = v.publishedAt > channel.addedAt ? 'unwatched' : 'seen'
        insert.run(
          v.videoId, channelId, v.title, v.description, v.url, v.thumbnailUrl, v.publishedAt,
          v.isShort ? 1 : 0, status, at
        )
        if (status === 'unwatched') added++
      }
      this.db
        .prepare('UPDATE watch_channels SET last_checked_at = ?, last_error = NULL WHERE channel_id = ?')
        .run(at, channelId)
      if (channel.hasPatreon) this.rematch(channelId)
      if (channel.mode === 'summarize') this.enqueueSummaries(now)
      return added
    })
  }

  /**
   * Record a successful Patreon feed check: like ingest(), with "starts empty" counted from when
   * the Patreon feed was linked. Then re-matches the channel's Patreon episodes to its YouTube
   * videos. Returns how many Patreon episodes became unwatched (including ones hidden because
   * they're on YouTube).
   */
  ingestPatreon(channelId: string, episodes: PatreonEpisode[], now: Date = new Date()): number {
    const channel = this.requireChannel(channelId)
    if (!channel.patreonAddedAt) throw new WatchError(`${channel.title} has no Patreon feed`)
    const since = channel.patreonAddedAt
    const at = now.toISOString()
    return this.tx(() => {
      let added = 0
      const exists = this.db.prepare('SELECT channel_id FROM watch_videos WHERE video_id = ?')
      const insert = this.db.prepare(
        `INSERT INTO watch_videos (video_id, channel_id, source, media, title, description, url, thumbnail_url,
           published_at, is_short, status, first_seen_at) VALUES (?, ?, 'patreon', ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      const update = this.db.prepare(
        `UPDATE watch_videos SET title = ?, description = ?, url = ?, thumbnail_url = ?, media = ? WHERE video_id = ?`
      )
      for (const e of episodes) {
        const known = exists.get(e.videoId) as { channel_id: string } | undefined
        if (known) {
          if (known.channel_id === channelId) update.run(e.title, e.description, e.url, e.thumbnailUrl, e.media, e.videoId)
          continue
        }
        const status: WatchVideoStatus = e.publishedAt > since ? 'unwatched' : 'seen'
        insert.run(e.videoId, channelId, e.media, e.title, e.description, e.url, e.thumbnailUrl, e.publishedAt, status, at)
        if (status === 'unwatched') added++
      }
      this.db
        .prepare('UPDATE watch_channels SET patreon_last_checked_at = ?, patreon_last_error = NULL WHERE channel_id = ?')
        .run(at, channelId)
      this.rematch(channelId)
      return added
    })
  }

  /**
   * Backfill (Forge #210): put a channel's YouTube videos published after `since` on the list, as
   * if they had come out after the channel was added. Unknown ones are added as unwatched; ones
   * stored as `seen` (out before the channel was added) become unwatched. Videos already listed or
   * watched are left alone, so this never duplicates anything and can be run again safely. Same
   * rules as a feed check afterwards: Shorts of a hide_shorts channel stay hidden, Patreon twins
   * are re-matched (a sure twin already watched on Patreon marks the video watched), and a
   * Summarize channel's new videos are queued for summaries (the queue keeps to the monthly cap).
   * Returns how many went on the list (hidden Shorts not counted).
   */
  addRecent(channelId: string, videos: FeedVideo[], since: string, now: Date = new Date()): number {
    const channel = this.requireChannel(channelId)
    const sinceMs = Date.parse(since)
    if (!Number.isFinite(sinceMs)) throw new WatchError(`Not a date: ${since}`)
    const at = now.toISOString()
    return this.tx(() => {
      const listedIds: string[] = []
      const known = this.db.prepare('SELECT channel_id, source, status FROM watch_videos WHERE video_id = ?')
      const insert = this.db.prepare(
        `INSERT INTO watch_videos (video_id, channel_id, source, title, description, url, thumbnail_url, published_at,
           is_short, status, first_seen_at) VALUES (?, ?, 'youtube', ?, ?, ?, ?, ?, ?, 'unwatched', ?)`
      )
      const promote = this.db.prepare(
        `UPDATE watch_videos SET status = 'unwatched', first_seen_at = ? WHERE video_id = ? AND status = 'seen'`
      )
      const handled = new Set<string>()
      for (const v of videos) {
        if (handled.has(v.videoId) || !(Date.parse(v.publishedAt) > sinceMs)) continue
        handled.add(v.videoId)
        const row = known.get(v.videoId) as { channel_id: string; source: string; status: WatchVideoStatus } | undefined
        if (!row) {
          insert.run(
            v.videoId, channelId, v.title, v.description, v.url, v.thumbnailUrl, v.publishedAt, v.isShort ? 1 : 0, at
          )
          listedIds.push(v.videoId)
        } else if (row.channel_id === channelId && row.source === 'youtube' && row.status === 'seen') {
          if (Number(promote.run(at, v.videoId).changes) > 0) listedIds.push(v.videoId)
        }
      }
      if (channel.hasPatreon) this.rematch(channelId)
      if (channel.mode === 'summarize') this.enqueueSummaries(now)
      // Counted after re-matching: one whose sure Patreon twin was already watched isn't listed.
      const stillListed = this.db.prepare(
        `SELECT 1 FROM watch_videos v JOIN watch_channels c ON c.channel_id = v.channel_id
         WHERE v.video_id = ? AND v.status = 'unwatched' AND ${VISIBLE}`
      )
      return listedIds.filter((id) => stillListed.get(id)).length
    })
  }

  /** Hours of recent videos a newly added channel brings along (0 = starts empty). */
  getBackfillHours(): number {
    const text = this.getSetting(SETTING_BACKFILL_HOURS)
    const n = text === null ? NaN : Number(text)
    return Number.isInteger(n) && n >= 0 && n <= WATCH_BACKFILL_MAX_HOURS ? n : DEFAULT_WATCH_BACKFILL_HOURS
  }

  setBackfillHours(hours: number): number {
    if (!Number.isInteger(hours) || hours < 0 || hours > WATCH_BACKFILL_MAX_HOURS) {
      throw new WatchError(`Recent videos on add must be a whole number of hours from 0 to ${WATCH_BACKFILL_MAX_HOURS}`)
    }
    this.setSetting(SETTING_BACKFILL_HOURS, String(hours))
    return hours
  }

  /** A failed check (e.g. offline). Keeps last_checked_at as the last successful one. */
  recordCheckError(channelId: string, error: string, source: WatchSource = 'youtube'): void {
    const col = source === 'patreon' ? 'patreon_last_error' : 'last_error'
    this.db.prepare(`UPDATE watch_channels SET ${col} = ? WHERE channel_id = ?`).run(error, channelId)
  }

  /** Mark videos watched: they leave the list and go to Recently watched. Returns them. */
  markWatched(videoIds: string[], now: Date = new Date()): WatchVideo[] {
    if (!videoIds.length) throw new WatchError('No video ids given')
    for (const id of videoIds) if (!this.getVideo(id)) throw new WatchError(`Video ${id} is not on the watch list`)
    const at = now.toISOString()
    this.tx(() => {
      const stmt = this.db.prepare(
        `UPDATE watch_videos SET status = 'watched', watched_at = ? WHERE video_id = ? AND status != 'watched'`
      )
      for (const id of videoIds) for (const v of [id, ...this.sureTwins(id)]) stmt.run(at, v)
    })
    return videoIds.map((id) => this.getVideo(id)!)
  }

  // ---------- Watch later (Forge #328) ----------

  private laterEntries(): LaterEntry[] {
    const raw = this.getSetting(WATCH_LATER_KEY)
    if (!raw) return []
    try {
      const v = JSON.parse(raw) as LaterEntry[]
      return Array.isArray(v) ? v.filter((e) => e && typeof e.videoId === 'string') : []
    } catch {
      return []
    }
  }

  private saveLater(entries: LaterEntry[]): void {
    this.setSetting(WATCH_LATER_KEY, JSON.stringify(entries))
  }

  /** The Watch later list in Matt's order (videos that are gone or watched elsewhere are dropped). */
  listWatchLater(): WatchLaterItem[] {
    const out: WatchLaterItem[] = []
    for (const e of this.laterEntries()) {
      const video = this.getVideo(e.videoId)
      if (!video || video.status === 'watched') continue
      out.push({ video, savedAt: e.savedAt, youtube: e.youtube, youtubeError: e.youtubeError })
    }
    return out
  }

  /** Watch later: save a video (it leaves the Watch List). At the end of the list; saving again is a no-op. */
  saveForLater(videoId: string, now: Date = new Date()): WatchLaterItem {
    const video = this.getVideo(videoId)
    if (!video) throw new WatchError(`Video ${videoId} is not on the watch list`)
    if (video.status === 'watched') throw new WatchError('That video is already watched')
    this.tx(() => {
      const entries = this.laterEntries()
      if (!entries.some((e) => e.videoId === videoId)) {
        entries.push({ videoId, savedAt: now.toISOString(), youtube: 'none', youtubeError: null })
        this.saveLater(entries)
      }
      // A saved video counts as on the list again (e.g. a "seen" one saved from history).
      this.db.prepare(`UPDATE watch_videos SET status = 'unwatched' WHERE video_id = ? AND status = 'seen'`).run(videoId)
    })
    return this.listWatchLater().find((i) => i.video.videoId === videoId)!
  }

  /** Record the YouTube playlist result for a saved video. */
  setWatchLaterYoutube(videoId: string, status: WatchLaterYoutubeStatus, error: string | null = null): void {
    this.tx(() => {
      const entries = this.laterEntries()
      const e = entries.find((x) => x.videoId === videoId)
      if (!e) return
      e.youtube = status
      e.youtubeError = status === 'failed' ? (error ?? 'unknown error') : null
      this.saveLater(entries)
    })
  }

  /** Watched from Watch later: marked watched (with its sure twin) and off the list. */
  watchLaterWatched(videoId: string, now: Date = new Date()): WatchVideo {
    const [v] = this.markWatched([videoId], now)
    this.dropLater(videoId)
    return v
  }

  /** Remove from Watch later without watching it: off the list and hidden (not counted, not watched). */
  removeWatchLater(videoId: string): void {
    this.tx(() => {
      this.dropLater(videoId)
      this.db.prepare(`UPDATE watch_videos SET status = 'seen' WHERE video_id = ? AND status = 'unwatched'`).run(videoId)
    })
  }

  private dropLater(videoId: string): void {
    this.saveLater(this.laterEntries().filter((e) => e.videoId !== videoId))
  }

  /** Put the saved videos in this order (ids not on the list are ignored; missing ones keep their place at the end). */
  reorderWatchLater(videoIds: string[]): WatchLaterItem[] {
    this.tx(() => {
      const entries = this.laterEntries()
      const byId = new Map(entries.map((e) => [e.videoId, e]))
      const ordered = videoIds.map((id) => byId.get(id)).filter((e): e is LaterEntry => !!e)
      const rest = entries.filter((e) => !videoIds.includes(e.videoId))
      this.saveLater([...ordered, ...rest])
    })
    return this.listWatchLater()
  }

  /** Undo "mark watched": back on the list. */
  markUnwatched(videoId: string): WatchVideo {
    const video = this.getVideo(videoId)
    if (!video) throw new WatchError(`Video ${videoId} is not on the watch list`)
    if (!this.getChannel(video.channelId)) {
      throw new WatchError(`${video.channelTitle} is no longer followed; add the channel again to put its videos back`)
    }
    this.tx(() => {
      const stmt = this.db.prepare(`UPDATE watch_videos SET status = 'unwatched', watched_at = NULL WHERE video_id = ?`)
      for (const v of [videoId, ...this.sureTwins(videoId)]) stmt.run(v)
    })
    return this.getVideo(videoId)!
  }

  /**
   * Link a Patreon feed (the member's private RSS link) to a channel. The feed is fetched first, so
   * a wrong link is refused before anything is stored. The link goes only to the secret store.
   * Linking it the first time "starts empty": episodes already out count as seen. Replacing the
   * link (e.g. a new one from Patreon) keeps the original start.
   */
  async setPatreonFeed(
    channelId: string,
    rawUrl: string,
    opts: { fetch?: FetchLike; now?: Date } = {}
  ): Promise<WatchChannel> {
    const secrets = this.requireSecrets()
    this.requireChannel(channelId)
    const url = validatePatreonFeedUrl(rawUrl)
    const feed = await fetchPatreonFeed(url, opts.fetch)
    const channel = this.requireChannel(channelId) // still followed after the fetch
    const now = opts.now ?? new Date()
    secrets.setPatreonUrl(channelId, url)
    if (!channel.patreonAddedAt) {
      this.db.prepare('UPDATE watch_channels SET patreon_added_at = ? WHERE channel_id = ?').run(now.toISOString(), channelId)
    }
    this.ingestPatreon(channelId, feed.episodes, now)
    return this.getChannel(channelId)!
  }

  /** Unlink the Patreon feed: forget the link and the channel's Patreon episodes. */
  removePatreonFeed(channelId: string): WatchChannel {
    this.requireChannel(channelId)
    this.secrets?.deletePatreonUrl(channelId)
    this.tx(() => {
      this.db.prepare(`DELETE FROM watch_videos WHERE channel_id = ? AND source = 'patreon'`).run(channelId)
      this.db
        .prepare(
          `UPDATE watch_channels SET patreon_added_at = NULL, patreon_last_checked_at = NULL, patreon_last_error = NULL
           WHERE channel_id = ?`
        )
        .run(channelId)
    })
    return this.getChannel(channelId)!
  }

  // ---------- network (used by the app; async) ----------

  /**
   * Resolve a channel URL / @handle, then follow it. Its videos from the last `backfillHours`
   * (default: the setting, 48 h) go on the list (Forge #210); older ones count as already seen.
   */
  async addChannelFromInput(
    raw: string,
    opts: { hideShorts?: boolean; mode?: WatchChannelMode; backfillHours?: number } & YouTubeOpts = {}
  ): Promise<WatchChannel> {
    const now = opts.now ?? new Date()
    const hours = opts.backfillHours ?? this.getBackfillHours()
    if (!Number.isInteger(hours) || hours < 0 || hours > WATCH_BACKFILL_MAX_HOURS) {
      throw new WatchError(`backfill hours must be a whole number from 0 to ${WATCH_BACKFILL_MAX_HOURS}`)
    }
    const { channelId, url, feed } = await resolveChannel(raw, opts.fetch)
    this.refuseDuplicate(channelId)
    const since = new Date(now.getTime() - hours * 3600_000).toISOString()
    let extra: FeedVideo[] = []
    if (hours > 0) {
      try {
        extra = await this.recentUploads(channelId, feed.videos, since, opts)
      } catch {
        // Only the part past the feed's 15 videos is lost; "Pull recent videos" can try again.
      }
    }
    this.refuseDuplicate(channelId) // still not followed after the fetches
    const channel = this.addChannel(
      { channelId, title: feed.title || channelId, url, hideShorts: opts.hideShorts, mode: opts.mode },
      feed.videos,
      now
    )
    if (hours === 0) return channel
    this.addRecent(channelId, [...feed.videos, ...extra], since, now)
    return this.getChannel(channelId)!
  }

  /**
   * "Pull recent videos" (Forge #210): fetch a followed channel's feed (and, when all of its 15
   * videos are in the window, walk its uploads for older ones) and put the videos published in the
   * last `hours` (default: the setting) — or since `since` — on the list. See addRecent().
   */
  async pullRecentVideos(
    channelId: string,
    opts: { hours?: number; since?: string } & YouTubeOpts = {}
  ): Promise<WatchBackfillResult> {
    const c = this.requireChannel(channelId)
    const now = opts.now ?? new Date()
    let since: string
    if (opts.since !== undefined) {
      const t = Date.parse(opts.since)
      if (!Number.isFinite(t)) throw new WatchError(`Not a date: ${opts.since}`)
      since = new Date(t).toISOString()
    } else {
      // The setting may be 0 ("new channels start empty"); pulling still means the default window.
      const hours = opts.hours ?? (this.getBackfillHours() || DEFAULT_WATCH_BACKFILL_HOURS)
      if (!Number.isFinite(hours) || hours <= 0 || hours > WATCH_BACKFILL_MAX_HOURS) {
        throw new WatchError(`hours must be more than 0 and at most ${WATCH_BACKFILL_MAX_HOURS}`)
      }
      since = new Date(now.getTime() - hours * 3600_000).toISOString()
    }
    const feed = await fetchChannelFeed(channelId, opts.fetch)
    const extra = await this.recentUploads(channelId, feed.videos, since, opts)
    this.requireChannel(channelId) // still followed after the fetches
    const added = this.addRecent(channelId, [...feed.videos, ...extra], since, now)
    return { channelId, title: c.title, since, added }
  }

  /**
   * The window may reach further back than the feed (it holds only the latest 15): when every feed
   * video is inside it, walk the channel's uploads (newest first) past the feed until one published
   * at or before `since` (at most BACKFILL_MAX fetched). Known videos are taken from the DB.
   */
  private async recentUploads(
    channelId: string,
    feed: FeedVideo[],
    since: string,
    opts: YouTubeOpts
  ): Promise<FeedVideo[]> {
    if (feed.length < WATCH_FEED_SIZE) return []
    const sinceMs = Date.parse(since)
    if (feed.some((v) => !(Date.parse(v.publishedAt) > sinceMs))) return []
    const inFeed = new Set(feed.map((v) => v.videoId))
    const extra: FeedVideo[] = []
    let fetched = 0
    for (const id of await listChannelUploads(channelId, { fetch: opts.fetch, ytdlp: opts.ytdlp })) {
      if (inFeed.has(id)) continue
      const stored = this.getVideo(id)
      let video: FeedVideo
      if (stored) {
        const { videoId, title, description, url, thumbnailUrl, publishedAt, isShort } = stored
        video = { videoId, title, description, url, thumbnailUrl, publishedAt, isShort }
      } else {
        if (fetched >= BACKFILL_MAX) break
        fetched++
        const { durationSeconds: _d, ...info } = await fetchVideoInfo(id, { fetch: opts.fetch })
        video = info
      }
      if (!(Date.parse(video.publishedAt) > sinceMs)) break
      extra.push(video)
    }
    return extra
  }

  /**
   * Forge #210's one-time backfill, run once by the app after a feed check: every followed
   * channel's videos published since ONE_TIME_BACKFILL_SINCE that aren't listed yet go on the list
   * (see addRecent: nothing duplicated, watched stays watched). Marked done once every channel
   * succeeded (a failing one, e.g. offline, is tried again next check; re-running is harmless).
   * A database first opened more than two weeks later skips it. Returns the videos added, or null
   * when there was nothing to do.
   */
  async runOneTimeBackfill(opts: YouTubeOpts = {}): Promise<{ added: number; errors: string[] } | null> {
    if (this.getSetting(SETTING_ONE_TIME_BACKFILL)) return null
    const now = opts.now ?? new Date()
    if (now.getTime() > ONE_TIME_BACKFILL_UNTIL_MS) {
      this.setSetting(SETTING_ONE_TIME_BACKFILL, `skipped ${now.toISOString()}`)
      return null
    }
    let added = 0
    const errors: string[] = []
    for (const c of this.listChannels()) {
      try {
        added += (await this.pullRecentVideos(c.channelId, { ...opts, since: ONE_TIME_BACKFILL_SINCE })).added
      } catch (err) {
        if (this.getChannel(c.channelId)) errors.push(`${c.title}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (!errors.length) this.setSetting(SETTING_ONE_TIME_BACKFILL, `done ${now.toISOString()}`)
    return { added, errors }
  }

  /**
   * Fetch every channel's feed (and its Patreon feed, when linked) and ingest it. A failing feed
   * doesn't stop the others. Without a secret store, Patreon feeds are skipped.
   */
  async checkFeeds(opts: { fetch?: FetchLike; now?: Date; ytdlp?: YtDlpRunner | null } = {}): Promise<WatchCheckResult> {
    const result: WatchCheckResult = { checkedAt: (opts.now ?? new Date()).toISOString(), newVideos: 0, errors: [] }
    const fail = (c: WatchChannel, source: WatchSource, err: unknown): void => {
      const error = err instanceof Error ? err.message : String(err)
      if (this.getChannel(c.channelId)) this.recordCheckError(c.channelId, error, source)
      result.errors.push({ channelId: c.channelId, title: source === 'patreon' ? `${c.title} (Patreon)` : c.title, error })
    }
    for (const c of this.listChannels()) {
      try {
        const feed = await fetchChannelFeed(c.channelId, opts.fetch)
        // The feed holds only the latest 15: if all of them are new, older new ones may be missing.
        const extra = await this.backfill(c, feed.videos, opts)
        if (!this.getChannel(c.channelId)) continue // removed while we were fetching
        result.newVideos += this.ingest(c.channelId, [...feed.videos, ...extra], opts.now ?? new Date())
      } catch (err) {
        fail(c, 'youtube', err)
      }
      if (!c.hasPatreon || !this.secrets) continue
      try {
        const url = this.secrets.getPatreonUrl(c.channelId)
        if (!url) throw new WatchError('The Patreon RSS link is missing. Paste it again under Channels.')
        const feed = await fetchPatreonFeed(url, opts.fetch)
        if (!this.getChannel(c.channelId)?.hasPatreon) continue // unlinked while we were fetching
        const before = this.unwatchedCount()
        this.ingestPatreon(c.channelId, feed.episodes, opts.now ?? new Date())
        result.newVideos += Math.max(0, this.unwatchedCount() - before)
      } catch (err) {
        fail(c, 'patreon', err)
      }
    }
    return result
  }

  /**
   * Catch-up: when every video in the feed is new and even the oldest is newer than the last
   * successful check (e.g. the PC was off for a while), videos published in between may have
   * dropped out of the feed. Walk the channel's uploads (newest first) past the feed's videos
   * until a known video, or one published before the last check, and fetch each missing one.
   * Throws on failure, so the check fails and last_checked_at stays put (tried again next time).
   */
  private async backfill(
    c: WatchChannel,
    feed: FeedVideo[],
    opts: { fetch?: FetchLike; ytdlp?: YtDlpRunner | null }
  ): Promise<FeedVideo[]> {
    const since = c.lastCheckedAt
    if (!since || feed.length < WATCH_FEED_SIZE) return []
    const known = this.db.prepare('SELECT 1 FROM watch_videos WHERE video_id = ?')
    if (feed.some((v) => known.get(v.videoId))) return []
    if (feed.some((v) => v.publishedAt <= since)) return []
    const inFeed = new Set(feed.map((v) => v.videoId))
    const extra: FeedVideo[] = []
    for (const id of await listChannelUploads(c.channelId, { fetch: opts.fetch, ytdlp: opts.ytdlp })) {
      if (inFeed.has(id)) continue
      if (known.get(id) || extra.length >= BACKFILL_MAX) break
      const info = await fetchVideoInfo(id, { fetch: opts.fetch })
      if (info.publishedAt <= since) break
      const { durationSeconds: _d, ...video } = info
      extra.push(video)
    }
    return extra
  }

  // ---------- summaries (Summarize channels) ----------

  /** Watch (Watch List) or Summarize (summaries on the Read list). Switching to Summarize queues its unwatched videos. */
  setChannelMode(channelId: string, mode: WatchChannelMode, now: Date = new Date()): WatchChannel {
    this.requireChannel(channelId)
    if (!(WATCH_CHANNEL_MODES as readonly string[]).includes(mode)) throw new WatchError(`Unknown mode: ${mode}`)
    this.tx(() => {
      this.db.prepare('UPDATE watch_channels SET mode = ? WHERE channel_id = ?').run(mode, channelId)
      if (mode === 'summarize') this.enqueueSummaries(now)
    })
    return this.getChannel(channelId)!
  }

  /**
   * Queue a summary for every unwatched YouTube video of a Summarize channel that has none yet
   * (Shorts of a channel that hides them are skipped; Patreon episodes have no YouTube captions).
   */
  enqueueSummaries(now: Date = new Date()): number {
    return Number(
      this.db
        .prepare(
          `INSERT INTO watch_summaries (video_id, status, queued_at)
           SELECT v.video_id, 'pending', ? FROM watch_videos v JOIN watch_channels c ON c.channel_id = v.channel_id
           WHERE c.mode = 'summarize' AND v.source = 'youtube' AND v.status = 'unwatched'
             AND NOT (v.is_short = 1 AND c.hide_shorts = 1)
             AND NOT EXISTS (SELECT 1 FROM watch_summaries s WHERE s.video_id = v.video_id)`
        )
        .run(now.toISOString()).changes
    )
  }

  /** The next summary that is due (newest video first), or null. */
  nextSummaryJob(now: Date = new Date()): SummaryJob | null {
    const r = this.db
      .prepare(`${VIDEO_SELECT} WHERE ${DUE} ORDER BY v.published_at DESC, v.video_id LIMIT 1`)
      .get(now.toISOString()) as unknown as VideoRow | undefined
    return r ? { video: toVideo(r), attempts: r.s_attempts ?? 0 } : null
  }

  /** How many summaries are due now. */
  dueSummaryCount(now: Date = new Date()): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM watch_videos v JOIN watch_channels c ON c.channel_id = v.channel_id
         JOIN watch_summaries s ON s.video_id = v.video_id WHERE ${DUE}`
      )
      .get(now.toISOString()) as { n: number }
    return r.n
  }

  /** Log one Anthropic API call's cost (counts toward the monthly cap even if the summary fails). */
  recordApiUsage(videoId: string | null, call: SummaryCall, now: Date = new Date()): void {
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO watch_api_usage (at, video_id, model, input_tokens, output_tokens, cost_usd, purpose, topic_id,
             web_searches) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          now.toISOString(), videoId, call.model, call.inputTokens, call.outputTokens, call.costUsd,
          call.purpose ?? 'summary', call.topicId ?? null, call.webSearches ?? 0
        )
      if (videoId) {
        this.db.prepare('UPDATE watch_summaries SET cost_usd = cost_usd + ? WHERE video_id = ?').run(call.costUsd, videoId)
      }
    })
  }

  saveSummary(
    videoId: string,
    result: SummaryResult,
    info: { model: string; durationSeconds: number | null; transcriptSource: string | null },
    now: Date = new Date()
  ): void {
    this.db
      .prepare(
        `UPDATE watch_summaries SET status = 'done', tldr = ?, key_points = ?, moments = ?, duration_seconds = ?,
           transcript_source = ?, model = ?, last_error = NULL, next_attempt_at = NULL, summarized_at = ?,
           attempts = attempts + 1
         WHERE video_id = ?`
      )
      .run(
        result.tldr,
        JSON.stringify(result.keyPoints),
        JSON.stringify(result.moments),
        info.durationSeconds,
        info.transcriptSource,
        info.model,
        now.toISOString(),
        videoId
      )
  }

  /**
   * The video has no captions (or YouTube wouldn't hand them over after WATCH_TRANSCRIPT_MAX_ATTEMPTS
   * tries; `reason` says why): it stays a normal Watch List card, marked "No transcript available".
   */
  markNoTranscript(
    videoId: string,
    durationSeconds: number | null = null,
    now: Date = new Date(),
    reason: string | null = null
  ): void {
    this.db
      .prepare(
        `UPDATE watch_summaries SET status = 'no_transcript', last_error = ?, next_attempt_at = NULL,
           attempts = attempts + ?, duration_seconds = COALESCE(?, duration_seconds), summarized_at = ? WHERE video_id = ?`
      )
      .run(reason, reason ? 1 : 0, durationSeconds, now.toISOString(), videoId)
  }

  /**
   * A summary attempt failed: try again later (growing waits), or give up (failed) after
   * WATCH_SUMMARY_MAX_ATTEMPTS. countAttempt=false (rate limit, offline) just waits `retryInMs`.
   */
  recordSummaryFailure(
    videoId: string,
    error: string,
    opts: { now?: Date; countAttempt?: boolean; retryInMs?: number } = {}
  ): WatchSummaryStatus {
    const now = opts.now ?? new Date()
    const row = this.db.prepare('SELECT attempts FROM watch_summaries WHERE video_id = ?').get(videoId) as
      | { attempts: number }
      | undefined
    if (!row) throw new WatchError(`Video ${videoId} has no summary queued`)
    const attempts = row.attempts + (opts.countAttempt === false ? 0 : 1)
    const giveUp = attempts >= WATCH_SUMMARY_MAX_ATTEMPTS
    const wait = opts.retryInMs ?? summaryRetryDelayMs(attempts)
    const next = giveUp ? null : new Date(now.getTime() + wait).toISOString()
    this.db
      .prepare('UPDATE watch_summaries SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ? WHERE video_id = ?')
      .run(giveUp ? 'failed' : 'pending', attempts, error, next, videoId)
    return giveUp ? 'failed' : 'pending'
  }

  /**
   * One time (Forge #213): summaries stuck on "YouTube returned an empty transcript" before the
   * transcript fix are tried again now, from a fresh attempt count. Returns how many were reset.
   */
  retryEmptyTranscriptsOnce(): number {
    const key = 'watch.summary.emptyTranscriptRetry213'
    if (this.getSetting(key)) return 0
    let n = 0
    this.tx(() => {
      n = Number(
        this.db
          .prepare(
            `UPDATE watch_summaries SET status = 'pending', attempts = 0, last_error = NULL, next_attempt_at = NULL
             WHERE status IN ('pending', 'failed') AND last_error LIKE 'YouTube returned an empty transcript%'`
          )
          .run().changes
      )
      this.setSetting(key, new Date().toISOString())
    })
    return n
  }

  /** Try a failed (or waiting) summary again now. */
  retrySummary(videoId: string): WatchVideo {
    const v = this.getVideo(videoId)
    if (!v) throw new WatchError(`Video ${videoId} is not on the watch list`)
    if (!v.summary) throw new WatchError(`${v.title} has no summary queued`)
    this.db
      .prepare(
        `UPDATE watch_summaries SET status = 'pending', attempts = 0, last_error = NULL, next_attempt_at = NULL
         WHERE video_id = ?`
      )
      .run(videoId)
    return this.getVideo(videoId)!
  }

  private getSetting(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
    return r?.value ?? null
  }

  private setSetting(key: string, value: string | null): void {
    if (value === null) {
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
    } else {
      this.db
        .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, value)
    }
  }

  /** Summary model, monthly cap and this month's spending. */
  getSummaryStats(now: Date = new Date()): WatchSummaryStats {
    const { key, startIso } = monthOf(now)
    const model = this.getSetting(SETTING_MODEL) ?? DEFAULT_SUMMARY_MODEL
    const capText = this.getSetting(SETTING_CAP)
    const monthlyCapUsd = capText !== null && Number.isFinite(Number(capText)) ? Number(capText) : DEFAULT_SUMMARY_CAP_USD
    const spent = this.db
      .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM watch_api_usage WHERE at >= ?')
      .get(startIso) as { c: number }
    const done = (since: string): { n: number; c: number } =>
      this.db
        .prepare(
          `SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS c FROM watch_summaries
           WHERE status = 'done' AND summarized_at >= ?`
        )
        .get(since) as { n: number; c: number }
    const month = done(startIso)
    const all = month.n ? month : done('')
    const pending = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM watch_summaries s JOIN watch_videos v ON v.video_id = s.video_id
         JOIN watch_channels c ON c.channel_id = v.channel_id
         WHERE s.status = 'pending' AND c.mode = 'summarize' AND v.status = 'unwatched'`
      )
      .get() as { n: number }
    return {
      model,
      monthlyCapUsd,
      month: key,
      monthSpentUsd: spent.c,
      monthSummaries: month.n,
      avgCostPerSummaryUsd: all.n ? all.c / all.n : null,
      capReached: this.getSetting(SETTING_CAP_HIT) === key,
      pending: pending.n
    }
  }

  /** Change the model and/or the monthly cap (USD, 0–1000). Changing either clears "cap reached". */
  setSummarySettings(patch: { model?: string; monthlyCapUsd?: number }): WatchSummaryStats {
    if (patch.model !== undefined && !SUMMARY_MODELS.some((m) => m.id === patch.model)) {
      throw new WatchError(`Unknown model: ${patch.model}`)
    }
    const cap = patch.monthlyCapUsd
    if (cap !== undefined && (typeof cap !== 'number' || !Number.isFinite(cap) || cap < 0 || cap > 1000)) {
      throw new WatchError('The monthly cap must be between $0 and $1000')
    }
    this.tx(() => {
      if (patch.model !== undefined) this.setSetting(SETTING_MODEL, patch.model)
      if (cap !== undefined) this.setSetting(SETTING_CAP, String(Math.round(cap * 10_000) / 10_000))
      this.setSetting(SETTING_CAP_HIT, null)
    })
    return this.getSummaryStats()
  }

  /** The cap stopped summarizing this month (shown as a notice until next month or a higher cap). */
  markCapReached(now: Date = new Date()): void {
    this.setSetting(SETTING_CAP_HIT, monthOf(now).key)
  }

  // ---------- matching ----------

  /**
   * Re-match a channel's Patreon episodes to its YouTube videos (Shorts left out). A Patreon
   * episode already watched there marks its sure YouTube twin watched too, so it isn't listed again.
   */
  private rematch(channelId: string): void {
    const rows = this.db
      .prepare(
        `SELECT video_id, source, title, published_at, status, watched_at FROM watch_videos
         WHERE channel_id = ? AND (source = 'patreon' OR is_short = 0)`
      )
      .all(channelId) as unknown as Pick<VideoRow, 'video_id' | 'source' | 'title' | 'published_at' | 'status' | 'watched_at'>[]
    const ep = (r: (typeof rows)[number]): { id: string; title: string; publishedAt: string } => ({
      id: r.video_id,
      title: r.title,
      publishedAt: r.published_at
    })
    const patreon = rows.filter((r) => r.source === 'patreon')
    if (!patreon.length) return
    const matches = matchEpisodes(patreon.map(ep), rows.filter((r) => r.source === 'youtube').map(ep))
    const set = this.db.prepare('UPDATE watch_videos SET match_video_id = ?, match_sure = ? WHERE video_id = ?')
    const watch = this.db.prepare(
      `UPDATE watch_videos SET status = 'watched', watched_at = ? WHERE video_id = ? AND status = 'unwatched'`
    )
    for (const p of patreon) {
      const m = matches.get(p.video_id)
      set.run(m?.videoId ?? null, m?.sure ? 1 : 0, p.video_id)
      if (m?.sure && p.status === 'watched') watch.run(p.watched_at ?? new Date().toISOString(), m.videoId)
    }
  }

  /** The other copies of a video that are surely the same episode. */
  private sureTwins(videoId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT video_id FROM watch_videos WHERE source = 'patreon' AND match_sure = 1 AND match_video_id = ?
         UNION SELECT match_video_id FROM watch_videos WHERE video_id = ? AND source = 'patreon' AND match_sure = 1
           AND match_video_id IS NOT NULL`
      )
      .all(videoId, videoId) as { video_id: string }[]
    return rows.map((r) => r.video_id)
  }

  private requireSecrets(): WatchSecretStore {
    if (!this.secrets) throw new WatchError('Patreon feeds can only be linked in the Forge Desk app')
    return this.secrets
  }

  private requireChannel(channelId: string): WatchChannel {
    const c = this.getChannel(channelId)
    if (!c) throw new WatchError(`Not following channel ${channelId}`)
    return c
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
