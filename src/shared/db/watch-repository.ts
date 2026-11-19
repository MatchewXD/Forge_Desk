import type { DatabaseSync } from 'node:sqlite'
import {
  WATCH_RECENT_LIMIT,
  type AddWatchChannelInput,
  type WatchChannel,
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
    patreonLastError: r.patreon_last_error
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
    watchedAt: r.watched_at
  }
}

// A video is listed when unwatched, unless it's a Short from a channel that hides them, or a
// Patreon copy of an episode that is surely on YouTube too (watch it there).
const VISIBLE = `NOT (v.is_short = 1 AND c.hide_shorts = 1) AND NOT (v.source = 'patreon' AND v.match_sure = 1)`
const VIDEO_SELECT = `SELECT v.*, c.title AS channel_title FROM watch_videos v
  JOIN watch_channels c ON c.channel_id = v.channel_id`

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
 * Rules: a channel "starts empty" — videos published before it was added are stored as `seen`
 * and never listed (likewise Patreon episodes published before its Patreon feed was linked). Newer
 * videos become `unwatched` and stay until marked watched (nothing expires). The last
 * WATCH_RECENT_LIMIT watched ones are listed for Undo.
 *
 * YouTube is preferred: a Patreon episode surely matched to a YouTube video (watch-match.ts) is
 * hidden and follows that video's watched state; an unsure match lists both, linked (`twin`).
 */
export class WatchRepository {
  private db: DatabaseSync
  private secrets: WatchSecretStore | null

  constructor(db: DatabaseSync, opts: WatchRepositoryOptions = {}) {
    this.db = db
    this.secrets = opts.secrets ?? null
  }

  listChannels(): WatchChannel[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM watch_videos v WHERE v.channel_id = c.channel_id
           AND v.status = 'unwatched' AND ${VISIBLE}) AS unwatched_count
         FROM watch_channels c ORDER BY c.title COLLATE NOCASE, c.id`
      )
      .all() as unknown as ChannelRow[]
    return rows.map(toChannel)
  }

  getChannel(channelId: string): WatchChannel | null {
    return this.listChannels().find((c) => c.channelId === channelId) ?? null
  }

  getWatchList(): WatchList {
    const unwatched = this.db
      .prepare(`${VIDEO_SELECT} WHERE v.status = 'unwatched' AND ${VISIBLE} ORDER BY v.published_at DESC, v.video_id`)
      .all() as unknown as VideoRow[]
    const recent = this.db
      .prepare(
        `${VIDEO_SELECT} WHERE v.status = 'watched' AND NOT (v.source = 'patreon' AND v.match_sure = 1)
         ORDER BY v.watched_at DESC, v.video_id LIMIT ?`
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
      recentlyWatched: recent.map((r) => toVideo(r)),
      channels: this.listChannels()
    }
  }

  unwatchedCount(): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM watch_videos v JOIN watch_channels c ON c.channel_id = v.channel_id
         WHERE v.status = 'unwatched' AND ${VISIBLE}`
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
    if (this.getChannel(channelId)) throw new WatchError(`Already following ${this.getChannel(channelId)!.title}`)
    const at = now.toISOString()
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO watch_channels (channel_id, title, url, hide_shorts, added_at) VALUES (?, ?, ?, ?, ?)`
        )
        .run(channelId, input.title.trim() || channelId, input.url.trim(), input.hideShorts === false ? 0 : 1, at)
      if (videos.length) this.ingest(channelId, videos, now)
    })
    return this.getChannel(channelId)!
  }

  /** Stop following a channel; its videos (incl. watched history and Patreon episodes) go with it. */
  removeChannel(channelId: string): void {
    this.requireChannel(channelId)
    this.db.prepare('DELETE FROM watch_channels WHERE channel_id = ?').run(channelId)
    this.secrets?.deletePatreonUrl(channelId)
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

  /** Undo "mark watched": back on the list. */
  markUnwatched(videoId: string): WatchVideo {
    if (!this.getVideo(videoId)) throw new WatchError(`Video ${videoId} is not on the watch list`)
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

  /** Resolve a channel URL / @handle, then follow it with its current videos as already seen. */
  async addChannelFromInput(
    raw: string,
    opts: { hideShorts?: boolean; fetch?: FetchLike; now?: Date } = {}
  ): Promise<WatchChannel> {
    const { channelId, url, feed } = await resolveChannel(raw, opts.fetch)
    const existing = this.getChannel(channelId)
    if (existing) throw new WatchError(`Already following ${existing.title}`)
    return this.addChannel(
      { channelId, title: feed.title || channelId, url, hideShorts: opts.hideShorts },
      feed.videos,
      opts.now
    )
  }

  /**
   * Fetch every channel's feed (and its Patreon feed, when linked) and ingest it. A failing feed
   * doesn't stop the others. Without a secret store, Patreon feeds are skipped.
   */
  async checkFeeds(opts: { fetch?: FetchLike; now?: Date } = {}): Promise<WatchCheckResult> {
    const result: WatchCheckResult = { checkedAt: (opts.now ?? new Date()).toISOString(), newVideos: 0, errors: [] }
    const fail = (c: WatchChannel, source: WatchSource, err: unknown): void => {
      const error = err instanceof Error ? err.message : String(err)
      if (this.getChannel(c.channelId)) this.recordCheckError(c.channelId, error, source)
      result.errors.push({ channelId: c.channelId, title: source === 'patreon' ? `${c.title} (Patreon)` : c.title, error })
    }
    for (const c of this.listChannels()) {
      try {
        const feed = await fetchChannelFeed(c.channelId, opts.fetch)
        if (!this.getChannel(c.channelId)) continue // removed while we were fetching
        result.newVideos += this.ingest(c.channelId, feed.videos, opts.now ?? new Date())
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
