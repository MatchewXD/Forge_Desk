// VideoRepository (Forge #180): "time spent vs views" per YouTube video. Videos are linked to a
// time category (e.g. the imported Clockify project "Arc Raiders: DPS Guide") and/or a Forge Desk
// item; public stats come from the YouTube Data API (youtube-api.ts, fetched by the caller) and one
// snapshot per local day is kept for growth over time. Shared by the app and the MCP server.
import type { DatabaseSync } from 'node:sqlite'
import { toLocalDateString } from './dates.ts'
import { titleSimilarity, normalizeTitle } from './watch-match.ts'
import {
  VIDEO_CHANNEL_GROUP_MAX,
  VIDEO_NO_GROUP,
  VIDEO_NOTE_MAX,
  VIDEO_REFRESH_HOURS,
  VIDEO_SUGGEST_MIN_SCORE,
  likesPer1k,
  parseYouTubeVideoId,
  summarizeVideos,
  viewsPerHour,
  youTubeWatchUrl,
  type VideoAddResult,
  type VideoChannel,
  type VideoChannelSyncResult,
  type VideoChannelUpdateInput,
  type VideoHistoryPoint,
  type VideoRefreshResult,
  type VideoStat,
  type VideoStatsList,
  type VideoStatsQuery,
  type VideoUpdateInput
} from './video-model.ts'
import { channelShortsPlaylistId, type YouTubeChannelData, type YouTubeStatsResult } from './youtube-api.ts'

/**
 * The network side of following channels (Forge #209), passed in by the caller (the main process
 * holds the API key): a playlist's video ids, newest first, or null when YouTube has no such playlist.
 * `stopAfterPage` lets the walk end once a whole page is already known.
 */
export interface VideoChannelSource {
  playlistIds(playlistId: string, stopAfterPage?: (pageIds: string[]) => boolean): Promise<string[] | null>
}

interface ChannelRow {
  id: number
  channel_id: string
  title: string
  group_name: string
  url: string
  uploads_playlist_id: string
  hide_shorts: number
  added_at: string
  last_synced_at: string | null
  last_error: string | null
}

export class VideoError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VideoError'
  }
}

interface VideoRow {
  id: number
  video_id: string
  title: string
  channel_id: string | null
  channel_title: string
  thumbnail_url: string | null
  published_at: string | null
  duration_seconds: number | null
  views: number | null
  likes: number | null
  comments: number | null
  stats_updated_at: string | null
  last_error: string | null
  category_id: number | null
  task_id: number | null
  concept: string
  thumbnail_idea: string
  notes: string
  created_at: string
  updated_at: string
  is_short: number | null
  source: 'manual' | 'channel'
}

interface CategoryLite {
  id: number
  client: string
  name: string
}

const LAST_REFRESH_KEY = 'videos.lastRefreshAt'
const LAST_REFRESH_ERROR_KEY = 'videos.lastRefreshError'
const DAY_MS = 86_400_000
const SECS_SQL = "MAX(0, ROUND((julianday(COALESCE(te.ended_at, ?)) - julianday(te.started_at)) * 86400))"

/** A followed channel's group: the name Matt gave it, else its title. */
const channelGroup = (c: { group_name: string; title: string }): string => c.group_name || c.title

const categoryLabel = (c: { client: string; name: string }): string => (c.client ? `${c.client} › ${c.name}` : c.name)

/** How well a video title matches a category name: Dice on words, or 0.9 when one contains the other. */
export function videoTitleScore(videoTitle: string, categoryName: string): number {
  const a = normalizeTitle(videoTitle)
  const b = normalizeTitle(categoryName)
  if (!a || !b) return 0
  if (a === b) return 1
  const sim = titleSimilarity(videoTitle, categoryName)
  const contains = b.split(' ').length >= 2 && (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `))
  return Math.max(sim, contains ? 0.9 : 0)
}

export class VideoRepository {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  // ---------- reading ----------

  /** Every video with its time and computed stats, most views per hour first; plus groups and a summary. */
  list(query: VideoStatsQuery = {}, now: Date = new Date()): VideoStatsList {
    const rows = this.db.prepare('SELECT * FROM video_stats ORDER BY id').all() as unknown as VideoRow[]
    const hiding = new Set(this.channelRows().filter((c) => c.hide_shorts).map((c) => c.channel_id))
    const shown = rows.filter((r) => !(r.is_short === 1 && r.channel_id !== null && hiding.has(r.channel_id)))
    const all = this.build(shown, now)
    const groups = [...new Set(all.map((v) => v.group))].sort((a, b) => a.localeCompare(b))
    const videos = query.group ? all.filter((v) => v.group === query.group) : all
    videos.sort((a, b) => (b.viewsPerHour ?? -1) - (a.viewsPerHour ?? -1) || (b.views ?? -1) - (a.views ?? -1) || a.id - b.id)
    return {
      videos,
      groups,
      channels: this.listChannels(),
      hiddenShorts: rows.length - shown.length,
      summary: summarizeVideos(videos),
      lastRefreshAt: this.setting(LAST_REFRESH_KEY),
      lastRefreshError: this.setting(LAST_REFRESH_ERROR_KEY)
    }
  }

  get(id: number, now: Date = new Date()): VideoStat | null {
    const row = this.db.prepare('SELECT * FROM video_stats WHERE id = ?').get(id) as VideoRow | undefined
    return row ? this.build([row], now)[0] : null
  }

  /** The daily snapshots of one video, oldest first. */
  history(id: number): VideoHistoryPoint[] {
    this.require(id)
    return (
      this.db
        .prepare('SELECT day, views, likes, comments FROM video_stats_history WHERE video_id = ? ORDER BY day')
        .all(id) as { day: string; views: number | null; likes: number | null; comments: number | null }[]
    ).map((r) => ({ day: r.day, views: r.views, likes: r.likes, comments: r.comments }))
  }

  // ---------- writing ----------

  /** Add videos by link or id (one per entry; blank lines ignored). Stats come with the next refresh. */
  add(inputs: string[], link: { categoryId?: number | null; taskId?: number | null } = {}, now: Date = new Date()): VideoAddResult {
    const result: VideoAddResult = { added: [], existing: [], invalid: [] }
    if (link.categoryId != null) this.requireCategory(link.categoryId)
    if (link.taskId != null) this.requireTask(link.taskId)
    const ids: number[] = []
    this.tx(() => {
      for (const raw of inputs.flatMap((s) => String(s ?? '').split(/[\s,]+/))) {
        const line = raw.trim()
        if (!line) continue
        const videoId = parseYouTubeVideoId(line)
        if (!videoId) {
          result.invalid.push(line)
          continue
        }
        const found = this.db.prepare('SELECT id FROM video_stats WHERE video_id = ?').get(videoId)
        if (found) {
          if (!result.existing.includes(videoId)) result.existing.push(videoId)
          continue
        }
        const iso = now.toISOString()
        const res = this.db
          .prepare('INSERT INTO video_stats (video_id, category_id, task_id, is_short, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(videoId, link.categoryId ?? null, link.taskId ?? null, /\/shorts\//i.test(line) ? 1 : null, iso, iso)
        ids.push(Number(res.lastInsertRowid))
      }
    })
    result.added = ids.map((id) => this.get(id, now)!)
    return result
  }

  /** Link to a time category / item (null unlinks) and edit the notes. */
  update(id: number, patch: VideoUpdateInput, now: Date = new Date()): VideoStat {
    const cur = this.require(id)
    let categoryId = cur.category_id
    let taskId = cur.task_id
    if (patch.categoryId !== undefined) categoryId = patch.categoryId === null ? null : this.requireCategory(patch.categoryId).id
    if (patch.taskId !== undefined) taskId = patch.taskId === null ? null : this.requireTask(patch.taskId)
    const text = (v: string | undefined, old: string, what: string): string => {
      if (v === undefined) return old
      const t = String(v).trim()
      if (t.length > VIDEO_NOTE_MAX) throw new VideoError(`${what} is at most ${VIDEO_NOTE_MAX} characters`)
      return t
    }
    this.db
      .prepare(
        'UPDATE video_stats SET category_id = ?, task_id = ?, concept = ?, thumbnail_idea = ?, notes = ?, updated_at = ? WHERE id = ?'
      )
      .run(
        categoryId,
        taskId,
        text(patch.concept, cur.concept, 'Concept'),
        text(patch.thumbnailIdea, cur.thumbnail_idea, 'Thumbnail idea'),
        text(patch.notes, cur.notes, 'Notes'),
        now.toISOString(),
        id
      )
    return this.get(id, now)!
  }

  /** Remove a video and its history (the time entries are untouched). */
  remove(id: number): void {
    this.require(id)
    this.db.prepare('DELETE FROM video_stats WHERE id = ?').run(id)
  }

  // ---------- followed channels (Forge #209) ----------

  listChannels(): VideoChannel[] {
    const counts = new Map(
      (
        this.db
          .prepare(
            `SELECT channel_id, count(*) AS n, SUM(CASE WHEN is_short = 1 THEN 1 ELSE 0 END) AS shorts
             FROM video_stats WHERE channel_id IS NOT NULL GROUP BY channel_id`
          )
          .all() as { channel_id: string; n: number; shorts: number }[]
      ).map((r) => [r.channel_id, r])
    )
    return this.channelRows().map((c) => this.toChannel(c, counts.get(c.channel_id)))
  }

  getChannel(id: number): VideoChannel | null {
    return this.listChannels().find((c) => c.id === id) ?? null
  }

  /**
   * Follow a channel (details already fetched from YouTube). Its uploads come in with syncChannels().
   * The group starts as the time-category client most of the channel's existing videos are linked to,
   * else the channel title. Following a channel twice is refused.
   */
  addChannel(info: YouTubeChannelData & { url?: string }, now: Date = new Date()): VideoChannel {
    if (!/^UC[A-Za-z0-9_-]{22}$/.test(info.channelId)) throw new VideoError(`Not a YouTube channel id: ${info.channelId}`)
    const dup = this.db.prepare('SELECT title FROM video_channels WHERE channel_id = ?').get(info.channelId) as { title: string } | undefined
    if (dup) throw new VideoError(`${dup.title || info.channelId} is already followed`)
    const client = this.db
      .prepare(
        `SELECT c.client AS client, count(*) AS n FROM video_stats v JOIN time_categories c ON c.id = v.category_id
         WHERE v.channel_id = ? AND c.client <> '' GROUP BY c.client ORDER BY n DESC, c.client LIMIT 1`
      )
      .get(info.channelId) as { client: string } | undefined
    const url = info.url || (info.handle ? `https://www.youtube.com/${info.handle}` : `https://www.youtube.com/channel/${info.channelId}`)
    const res = this.db
      .prepare(
        'INSERT INTO video_channels (channel_id, title, group_name, url, uploads_playlist_id, added_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(info.channelId, info.title, client?.client ?? '', url, info.uploadsPlaylistId, now.toISOString())
    return this.getChannel(Number(res.lastInsertRowid))!
  }

  updateChannel(id: number, patch: VideoChannelUpdateInput): VideoChannel {
    const cur = this.requireChannel(id)
    let group = cur.group_name
    if (patch.groupName !== undefined) {
      group = String(patch.groupName).trim()
      if (group.length > VIDEO_CHANNEL_GROUP_MAX) throw new VideoError(`Group name is at most ${VIDEO_CHANNEL_GROUP_MAX} characters`)
    }
    const hide = patch.hideShorts === undefined ? cur.hide_shorts : patch.hideShorts ? 1 : 0
    this.db.prepare('UPDATE video_channels SET group_name = ?, hide_shorts = ? WHERE id = ?').run(group, hide, id)
    return this.getChannel(id)!
  }

  /**
   * Stop following a channel. Its videos stay unless `removeVideos`; even then only the ones the
   * channel imported that have no time link and no notes are removed (videos added by hand, or ones
   * Matt linked or wrote notes on, are kept). Time entries are never touched.
   */
  removeChannel(id: number, opts: { removeVideos?: boolean } = {}): { removedVideos: number; keptVideos: number } {
    const ch = this.requireChannel(id)
    return this.tx(() => {
      let removed = 0
      if (opts.removeVideos) {
        removed = Number(
          this.db
            .prepare(
              `DELETE FROM video_stats WHERE channel_id = ? AND source = 'channel' AND category_id IS NULL AND task_id IS NULL
                 AND concept = '' AND thumbnail_idea = '' AND notes = ''`
            )
            .run(ch.channel_id).changes
        )
      }
      const kept = (this.db.prepare('SELECT count(*) AS n FROM video_stats WHERE channel_id = ?').get(ch.channel_id) as { n: number }).n
      this.db.prepare('DELETE FROM video_channels WHERE id = ?').run(id)
      return { removedVideos: removed, keptVideos: kept }
    })
  }

  /** Followed channels whose uploads were last checked at least VIDEO_REFRESH_HOURS ago (all with force). */
  channelsDue(now: Date = new Date(), force = false): number[] {
    const cutoff = new Date(now.getTime() - VIDEO_REFRESH_HOURS * 3_600_000).toISOString()
    return this.channelRows()
      .filter((c) => force || c.last_synced_at === null || c.last_synced_at <= cutoff)
      .map((c) => c.id)
  }

  /**
   * Store a channel's uploads: every id not in the list yet is added (source 'channel'); a video
   * already there (e.g. added by hand) keeps its row, notes and time links and only gets its channel
   * and Short flag filled in. `shortIds` = the channel's Shorts (null = unknown: Short flags untouched).
   */
  importChannelVideos(
    channelId: number,
    uploadIds: string[],
    shortIds: string[] | null,
    now: Date = new Date()
  ): { added: number; existing: number } {
    const ch = this.requireChannel(channelId)
    const shorts = shortIds ? new Set(shortIds) : null
    const iso = now.toISOString()
    let added = 0
    let existing = 0
    this.tx(() => {
      const find = this.db.prepare('SELECT id, is_short FROM video_stats WHERE video_id = ?')
      const insert = this.db.prepare(
        `INSERT INTO video_stats (video_id, channel_id, is_short, source, created_at, updated_at) VALUES (?, ?, ?, 'channel', ?, ?)`
      )
      const fill = this.db.prepare('UPDATE video_stats SET channel_id = COALESCE(channel_id, ?), is_short = ?, updated_at = ? WHERE id = ?')
      for (const videoId of new Set(uploadIds)) {
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue
        const short = shorts ? (shorts.has(videoId) ? 1 : 0) : null
        const row = find.get(videoId) as { id: number; is_short: number | null } | undefined
        if (row) {
          existing++
          // A Short stays a Short; unknown becomes known.
          const next = row.is_short === 1 || short === 1 ? 1 : (row.is_short ?? short)
          fill.run(ch.channel_id, next, iso, row.id)
        } else {
          insert.run(videoId, ch.channel_id, short, iso, iso)
          added++
        }
      }
      this.db.prepare('UPDATE video_channels SET last_synced_at = ?, last_error = NULL WHERE id = ?').run(iso, ch.id)
    })
    return { added, existing }
  }

  /**
   * Check followed channels for uploads (the due ones, all with force, or one with `channelId`) and
   * add the new ones; their stats come with the next refresh(). The first check walks every upload;
   * later ones stop at the first page that is already fully known. A failing channel records its
   * error and the others go on; nothing is thrown.
   */
  async syncChannels(
    source: VideoChannelSource,
    opts: { force?: boolean; channelId?: number; now?: Date } = {}
  ): Promise<VideoChannelSyncResult> {
    const now = opts.now ?? new Date()
    const ids = opts.channelId !== undefined ? [this.requireChannel(opts.channelId).id] : this.channelsDue(now, opts.force)
    const result: VideoChannelSyncResult = { checked: 0, added: 0, existing: 0, errors: [] }
    for (const id of ids) {
      const ch = this.db.prepare('SELECT * FROM video_channels WHERE id = ?').get(id) as ChannelRow | undefined
      if (!ch) continue // removed meanwhile
      result.checked++
      try {
        const first = ch.last_synced_at === null
        const known = new Set((this.db.prepare('SELECT video_id FROM video_stats').all() as { video_id: string }[]).map((r) => r.video_id))
        const knownShorts = new Set(
          (this.db.prepare('SELECT video_id FROM video_stats WHERE is_short = 1').all() as { video_id: string }[]).map((r) => r.video_id)
        )
        const uploads = await source.playlistIds(ch.uploads_playlist_id, first ? undefined : (page) => page.every((v) => known.has(v)))
        const shorts = await source.playlistIds(
          channelShortsPlaylistId(ch.channel_id),
          first ? undefined : (page) => page.every((v) => knownShorts.has(v))
        )
        if (!this.db.prepare('SELECT 1 FROM video_channels WHERE id = ?').get(id)) continue // removed while fetching
        // No Shorts playlist = no Shorts on the channel (unless the uploads couldn't be read either).
        const res = this.importChannelVideos(ch.id, uploads ?? [], uploads === null && shorts === null ? null : (shorts ?? []), now)
        result.added += res.added
        result.existing += res.existing
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.db.prepare('UPDATE video_channels SET last_error = ? WHERE id = ?').run(msg, id)
        result.errors.push(`${ch.title || ch.channel_id}: ${msg}`)
      }
    }
    return result
  }

  // ---------- refreshing ----------

  /** YouTube ids whose stats are missing or older than VIDEO_REFRESH_HOURS (all of them with force). */
  dueForRefresh(now: Date = new Date(), force = false): string[] {
    const cutoff = new Date(now.getTime() - VIDEO_REFRESH_HOURS * 3_600_000).toISOString()
    const rows = (
      force
        ? this.db.prepare('SELECT video_id FROM video_stats ORDER BY id').all()
        : this.db.prepare('SELECT video_id FROM video_stats WHERE stats_updated_at IS NULL OR stats_updated_at <= ? ORDER BY id').all(cutoff)
    ) as { video_id: string }[]
    return rows.map((r) => r.video_id)
  }

  /** Store fetched stats: update each video and keep one snapshot per local day. */
  applyStats(result: YouTubeStatsResult, now: Date = new Date()): number {
    const iso = now.toISOString()
    const day = toLocalDateString(now)
    let updated = 0
    this.tx(() => {
      for (const v of result.videos) {
        const row = this.db.prepare('SELECT id FROM video_stats WHERE video_id = ?').get(v.videoId) as { id: number } | undefined
        if (!row) continue
        this.db
          .prepare(
            `UPDATE video_stats SET title = ?, channel_id = ?, channel_title = ?, thumbnail_url = ?, published_at = ?,
               duration_seconds = ?, views = ?, likes = ?, comments = ?, stats_updated_at = ?, last_error = NULL, updated_at = ?
             WHERE id = ?`
          )
          .run(v.title, v.channelId, v.channelTitle, v.thumbnailUrl, v.publishedAt, v.durationSeconds, v.views, v.likes, v.comments, iso, iso, row.id)
        this.db
          .prepare(
            `INSERT INTO video_stats_history (video_id, day, fetched_at, views, likes, comments) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (video_id, day) DO UPDATE SET fetched_at = excluded.fetched_at, views = excluded.views,
               likes = excluded.likes, comments = excluded.comments`
          )
          .run(row.id, day, iso, v.views, v.likes, v.comments)
        updated++
      }
      for (const videoId of result.missing) {
        // Counted as checked, so a deleted/private video isn't asked for again until tomorrow.
        this.db
          .prepare('UPDATE video_stats SET last_error = ?, stats_updated_at = ?, updated_at = ? WHERE video_id = ?')
          .run('YouTube returned nothing for this video (deleted, private or a wrong id)', iso, iso, videoId)
      }
    })
    return updated
  }

  /**
   * Fetch and store the stats of the videos that are due (or all, with force). `fetchStats` does the
   * network call (the caller holds the API key); a failure is recorded and returned, never thrown.
   */
  async refresh(
    fetchStats: (ids: string[]) => Promise<YouTubeStatsResult>,
    opts: { force?: boolean; now?: Date } = {}
  ): Promise<VideoRefreshResult> {
    const now = opts.now ?? new Date()
    const ids = this.dueForRefresh(now, opts.force)
    if (!ids.length) return { updated: 0, missing: [], error: null, ran: false }
    this.setSetting(LAST_REFRESH_KEY, now.toISOString())
    try {
      const res = await fetchStats(ids)
      const updated = this.applyStats(res, now)
      this.setSetting(LAST_REFRESH_ERROR_KEY, null)
      return { updated, missing: res.missing, error: null, ran: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.setSetting(LAST_REFRESH_ERROR_KEY, msg)
      return { updated: 0, missing: [], error: msg, ran: true }
    }
  }

  // ---------- helpers ----------

  private build(rows: VideoRow[], now: Date): VideoStat[] {
    const nowIso = now.toISOString()
    const categories = new Map(
      (this.db.prepare('SELECT id, client, name FROM time_categories').all() as unknown as CategoryLite[]).map((c) => [c.id, c])
    )
    const tasks = new Map(
      (this.db.prepare('SELECT id, parent_id, title FROM tasks').all() as { id: number; parent_id: number | null; title: string }[]).map((t) => [
        t.id,
        t
      ])
    )
    // Categories already used by a video aren't suggested for another one.
    const taken = new Set(
      (this.db.prepare('SELECT category_id FROM video_stats WHERE category_id IS NOT NULL').all() as { category_id: number }[]).map(
        (r) => r.category_id
      )
    )
    const followed = new Map(this.channelRows().map((c) => [c.channel_id, c]))
    const secsStmt = this.db.prepare(
      `SELECT COALESCE(SUM(${SECS_SQL}), 0) AS secs FROM time_entries te
       WHERE (? IS NOT NULL AND te.category_id = ?)
          OR (? IS NOT NULL AND COALESCE(te.task_id, (SELECT c.task_id FROM time_categories c WHERE c.id = te.category_id)) IN (
                WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT t.id FROM tasks t JOIN sub ON t.parent_id = sub.id)
                SELECT id FROM sub))`
    )
    return rows.map((r) => {
      const cat = r.category_id !== null ? categories.get(r.category_id) : undefined
      const task = r.task_id !== null ? tasks.get(r.task_id) : undefined
      const path: string[] = []
      for (let p = task?.parent_id ?? null; p !== null; ) {
        const t = tasks.get(p)
        if (!t) break
        path.unshift(t.title)
        p = t.parent_id
      }
      const tracked =
        r.category_id === null && r.task_id === null
          ? 0
          : (secsStmt.get(nowIso, r.category_id, r.category_id, r.task_id, r.task_id) as { secs: number }).secs
      let suggestion: VideoStat['suggestion'] = null
      if (r.category_id === null && r.task_id === null && r.title) {
        for (const c of categories.values()) {
          if (taken.has(c.id)) continue
          const score = videoTitleScore(r.title, c.name)
          if (score >= VIDEO_SUGGEST_MIN_SCORE && (!suggestion || score > suggestion.score)) {
            suggestion = { categoryId: c.id, label: categoryLabel(c), score: Math.round(score * 100) / 100 }
          }
        }
      }
      const published = r.published_at ? Date.parse(r.published_at) : NaN
      const ch = r.channel_id !== null ? followed.get(r.channel_id) : undefined
      return {
        id: r.id,
        videoId: r.video_id,
        url: youTubeWatchUrl(r.video_id),
        title: r.title,
        channelId: r.channel_id,
        channelTitle: r.channel_title,
        thumbnailUrl: r.thumbnail_url,
        publishedAt: r.published_at,
        durationSeconds: r.duration_seconds,
        views: r.views,
        likes: r.likes,
        comments: r.comments,
        statsUpdatedAt: r.stats_updated_at,
        lastError: r.last_error,
        categoryId: cat ? cat.id : null,
        categoryLabel: cat ? categoryLabel(cat) : null,
        categoryClient: cat ? cat.client || null : null,
        taskId: task ? task.id : null,
        taskTitle: task ? task.title : null,
        taskPath: path,
        concept: r.concept,
        thumbnailIdea: r.thumbnail_idea,
        notes: r.notes,
        createdAt: r.created_at,
        isShort: r.is_short === null ? null : r.is_short === 1,
        source: r.source,
        followedChannelId: ch ? ch.id : null,
        trackedSeconds: tracked,
        viewsPerHour: viewsPerHour(r.views, tracked),
        likesPer1k: likesPer1k(r.likes, r.views),
        daysSincePublish: Number.isNaN(published) ? null : Math.max(0, Math.floor((now.getTime() - published) / DAY_MS)),
        group: (ch && channelGroup(ch)) || cat?.client || r.channel_title || VIDEO_NO_GROUP,
        suggestion
      }
    })
  }

  private channelRows(): ChannelRow[] {
    return this.db.prepare('SELECT * FROM video_channels ORDER BY id').all() as unknown as ChannelRow[]
  }

  private requireChannel(id: number): ChannelRow {
    const c = this.db.prepare('SELECT * FROM video_channels WHERE id = ?').get(id) as ChannelRow | undefined
    if (!c) throw new VideoError(`Followed channel ${id} not found`)
    return c
  }

  private toChannel(c: ChannelRow, count?: { n: number; shorts: number }): VideoChannel {
    return {
      id: c.id,
      channelId: c.channel_id,
      title: c.title,
      groupName: c.group_name,
      group: channelGroup(c) || VIDEO_NO_GROUP,
      url: c.url,
      hideShorts: c.hide_shorts === 1,
      addedAt: c.added_at,
      lastSyncedAt: c.last_synced_at,
      lastError: c.last_error,
      videoCount: count?.n ?? 0,
      shortsCount: count?.shorts ?? 0
    }
  }

  private require(id: number): VideoRow {
    const r = this.db.prepare('SELECT * FROM video_stats WHERE id = ?').get(id) as VideoRow | undefined
    if (!r) throw new VideoError(`Video ${id} not found`)
    return r
  }

  private requireCategory(id: number): CategoryLite {
    const c = this.db.prepare('SELECT id, client, name FROM time_categories WHERE id = ?').get(id) as CategoryLite | undefined
    if (!c) throw new VideoError(`Time category ${id} not found`)
    return c
  }

  private requireTask(id: number): number {
    const t = this.db.prepare('SELECT id FROM tasks WHERE id = ?').get(id) as { id: number } | undefined
    if (!t) throw new VideoError(`Item ${id} not found`)
    return t.id
  }

  private setting(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
    return r?.value ?? null
  }

  private setSetting(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
    else this.db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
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
