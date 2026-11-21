// VideoRepository (Forge #180): "time spent vs views" per YouTube video. Videos are linked to a
// time category (e.g. the imported Clockify project "Arc Raiders: DPS Guide") and/or a Forge Desk
// item; public stats come from the YouTube Data API (youtube-api.ts, fetched by the caller) and one
// snapshot per local day is kept for growth over time. Shared by the app and the MCP server.
import type { DatabaseSync } from 'node:sqlite'
import { toLocalDateString } from './dates.ts'
import { titleSimilarity, normalizeTitle } from './watch-match.ts'
import {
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
  type VideoHistoryPoint,
  type VideoRefreshResult,
  type VideoStat,
  type VideoStatsList,
  type VideoStatsQuery,
  type VideoUpdateInput
} from './video-model.ts'
import type { YouTubeStatsResult } from './youtube-api.ts'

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
    const all = this.build(rows, now)
    const groups = [...new Set(all.map((v) => v.group))].sort((a, b) => a.localeCompare(b))
    const videos = query.group ? all.filter((v) => v.group === query.group) : all
    videos.sort((a, b) => (b.viewsPerHour ?? -1) - (a.viewsPerHour ?? -1) || (b.views ?? -1) - (a.views ?? -1) || a.id - b.id)
    return {
      videos,
      groups,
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
          .prepare('INSERT INTO video_stats (video_id, category_id, task_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
          .run(videoId, link.categoryId ?? null, link.taskId ?? null, iso, iso)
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
        trackedSeconds: tracked,
        viewsPerHour: viewsPerHour(r.views, tracked),
        likesPer1k: likesPer1k(r.likes, r.views),
        daysSincePublish: Number.isNaN(published) ? null : Math.max(0, Math.floor((now.getTime() - published) / DAY_MS)),
        group: cat?.client || r.channel_title || VIDEO_NO_GROUP,
        suggestion
      }
    })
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
