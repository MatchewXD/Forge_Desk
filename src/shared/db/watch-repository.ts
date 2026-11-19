import type { DatabaseSync } from 'node:sqlite'
import {
  WATCH_RECENT_LIMIT,
  type AddWatchChannelInput,
  type WatchChannel,
  type WatchCheckResult,
  type WatchList,
  type WatchVideo,
  type WatchVideoStatus
} from './model.ts'
import { WatchError, fetchChannelFeed, resolveChannel, type FeedVideo, type FetchLike } from './watch-feed.ts'

interface ChannelRow {
  id: number
  channel_id: string
  title: string
  url: string
  hide_shorts: number
  added_at: string
  last_checked_at: string | null
  last_error: string | null
  unwatched_count: number
}

interface VideoRow {
  video_id: string
  channel_id: string
  channel_title: string
  title: string
  description: string
  url: string
  thumbnail_url: string | null
  published_at: string
  is_short: number
  status: WatchVideoStatus
  first_seen_at: string
  watched_at: string | null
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
    unwatchedCount: r.unwatched_count
  }
}

function toVideo(r: VideoRow): WatchVideo {
  return {
    videoId: r.video_id,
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

// A video is listed when unwatched, unless it's a Short from a channel that hides them.
const VISIBLE = `NOT (v.is_short = 1 AND c.hide_shorts = 1)`
const VIDEO_SELECT = `SELECT v.*, c.title AS channel_title FROM watch_videos v
  JOIN watch_channels c ON c.channel_id = v.channel_id`

/**
 * Watch List reads/writes and rules, shared by the app (which also runs the feed checks) and the
 * MCP server (get_watch_list / mark_watched).
 *
 * Rules: a channel "starts empty" — videos published before it was added are stored as `seen`
 * and never listed. Newer videos become `unwatched` and stay until marked watched (nothing
 * expires). The last WATCH_RECENT_LIMIT watched ones are listed for Undo.
 */
export class WatchRepository {
  private db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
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
      .prepare(`${VIDEO_SELECT} WHERE v.status = 'watched' ORDER BY v.watched_at DESC, v.video_id LIMIT ?`)
      .all(WATCH_RECENT_LIMIT) as unknown as VideoRow[]
    return { unwatched: unwatched.map(toVideo), recentlyWatched: recent.map(toVideo), channels: this.listChannels() }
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

  /** Stop following a channel; its videos (incl. watched history) go with it. */
  removeChannel(channelId: string): void {
    this.requireChannel(channelId)
    this.db.prepare('DELETE FROM watch_channels WHERE channel_id = ?').run(channelId)
  }

  setHideShorts(channelId: string, hide: boolean): WatchChannel {
    this.requireChannel(channelId)
    this.db.prepare('UPDATE watch_channels SET hide_shorts = ? WHERE channel_id = ?').run(hide ? 1 : 0, channelId)
    return this.getChannel(channelId)!
  }

  /**
   * Record a successful feed check. New videos published after the channel was added become
   * unwatched (older ones: seen). Known videos keep their status; their details are refreshed.
   * Returns how many became unwatched.
   */
  ingest(channelId: string, videos: FeedVideo[], now: Date = new Date()): number {
    const channel = this.requireChannel(channelId)
    const at = now.toISOString()
    return this.tx(() => {
      let added = 0
      const exists = this.db.prepare('SELECT status FROM watch_videos WHERE video_id = ?')
      const insert = this.db.prepare(
        `INSERT INTO watch_videos (video_id, channel_id, title, description, url, thumbnail_url, published_at,
           is_short, status, first_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      return added
    })
  }

  /** A failed check (e.g. offline). Keeps last_checked_at as the last successful one. */
  recordCheckError(channelId: string, error: string): void {
    this.db.prepare('UPDATE watch_channels SET last_error = ? WHERE channel_id = ?').run(error, channelId)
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
      for (const id of videoIds) stmt.run(at, id)
    })
    return videoIds.map((id) => this.getVideo(id)!)
  }

  /** Undo "mark watched": back on the list. */
  markUnwatched(videoId: string): WatchVideo {
    if (!this.getVideo(videoId)) throw new WatchError(`Video ${videoId} is not on the watch list`)
    this.db.prepare(`UPDATE watch_videos SET status = 'unwatched', watched_at = NULL WHERE video_id = ?`).run(videoId)
    return this.getVideo(videoId)!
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

  /** Fetch every channel's feed and ingest it. A failing channel doesn't stop the others. */
  async checkFeeds(opts: { fetch?: FetchLike; now?: Date } = {}): Promise<WatchCheckResult> {
    const result: WatchCheckResult = { checkedAt: (opts.now ?? new Date()).toISOString(), newVideos: 0, errors: [] }
    for (const c of this.listChannels()) {
      try {
        const feed = await fetchChannelFeed(c.channelId, opts.fetch)
        if (!this.getChannel(c.channelId)) continue // removed while we were fetching
        result.newVideos += this.ingest(c.channelId, feed.videos, opts.now ?? new Date())
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        if (this.getChannel(c.channelId)) this.recordCheckError(c.channelId, error)
        result.errors.push({ channelId: c.channelId, title: c.title, error })
      }
    }
    return result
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
