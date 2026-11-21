// Video Stats (Forge #180; followed channels Forge #209): types and pure helpers for "time spent vs views" per YouTube video.
// Renderer-safe: no Node or DB imports.

/** Stats are re-fetched when the last fetch is at least this old (while the app is open). */
export const VIDEO_REFRESH_HOURS = 24
/** Group used when a video has neither a linked client nor a channel title yet. */
export const VIDEO_NO_GROUP = 'Unsorted'
/** A suggested time category needs at least this title similarity (0..1). */
export const VIDEO_SUGGEST_MIN_SCORE = 0.5
export const VIDEO_NOTE_MAX = 5000

export interface VideoStat {
  id: number
  /** YouTube video id (11 characters) */
  videoId: string
  url: string
  /** '' until the first fetch */
  title: string
  channelId: string | null
  channelTitle: string
  thumbnailUrl: string | null
  publishedAt: string | null
  durationSeconds: number | null
  views: number | null
  likes: number | null
  comments: number | null
  statsUpdatedAt: string | null
  /** Last fetch problem for this video (e.g. "Not found or private") */
  lastError: string | null
  categoryId: number | null
  /** "Client › Project" of the linked time category */
  categoryLabel: string | null
  categoryClient: string | null
  taskId: number | null
  taskTitle: string | null
  /** Ancestors above the linked item, vision first */
  taskPath: string[]
  concept: string
  thumbnailIdea: string
  notes: string
  createdAt: string
  /** true = a Short, false = a normal video, null = unknown (Forge #209) */
  isShort: boolean | null
  /** 'manual' = added by link, 'channel' = imported from a followed channel */
  source: 'manual' | 'channel'
  /** The followed channel this video belongs to (its YouTube channel is followed), else null */
  followedChannelId: number | null
  // ---- computed ----
  /** Time spent: entries of the linked category plus entries on the linked item and everything under it (no double counting) */
  trackedSeconds: number
  /** null when no time is linked */
  viewsPerHour: number | null
  /** Likes per 1,000 views; null without views */
  likesPer1k: number | null
  /** Whole days since publishing; null before the first fetch */
  daysSincePublish: number | null
  /** Filter group: the followed channel's group, else the linked category's client, else the channel title, else "Unsorted" */
  group: string
  /** For a video with no time linked: the best-matching time category by title */
  suggestion: { categoryId: number; label: string; score: number } | null
}

export interface VideoHistoryPoint {
  /** Local date YYYY-MM-DD (one snapshot per day, the last fetch of the day wins) */
  day: string
  views: number | null
  likes: number | null
  comments: number | null
}

export interface VideoStatsSummary {
  count: number
  /** Videos with both time and views (the ones the correlation uses) */
  withTimeAndViews: number
  totalSeconds: number
  totalViews: number
  /** Total views / total hours of the videos with both */
  viewsPerHour: number | null
  medianViewsPerHour: number | null
  /** Pearson correlation of log(hours) vs log(views) over the videos with both; null below 3 videos */
  logCorrelation: number | null
}

/** A YouTube channel followed on Video Stats (Forge #209): all its uploads are tracked. */
export interface VideoChannel {
  id: number
  /** YouTube channel id (UC…) */
  channelId: string
  title: string
  /** Group name set by Matt ('' = the channel title) */
  groupName: string
  /** The group its videos are listed under */
  group: string
  url: string
  /** Shorts are hidden from the list, table, chart and summary (still tracked) */
  hideShorts: boolean
  addedAt: string
  /** Last successful uploads check */
  lastSyncedAt: string | null
  lastError: string | null
  videoCount: number
  shortsCount: number
}

export interface VideoChannelUpdateInput {
  hideShorts?: boolean
  /** '' = use the channel title */
  groupName?: string
}

export interface VideoChannelSyncResult {
  /** Channels checked */
  checked: number
  /** New videos added to the list */
  added: number
  /** Videos that were already in the list (e.g. added by hand), kept as they are */
  existing: number
  /** Per-channel failures ("Title: message") */
  errors: string[]
}

export interface VideoStatsList {
  videos: VideoStat[]
  /** Every group (for the filter), sorted */
  groups: string[]
  /** Followed channels (Forge #209) */
  channels: VideoChannel[]
  /** Shorts left out because their channel hides Shorts */
  hiddenShorts: number
  summary: VideoStatsSummary
  /** Last time a refresh ran (any outcome) */
  lastRefreshAt: string | null
  lastRefreshError: string | null
}

export interface VideoStatsQuery {
  group?: string
}

export interface VideoUpdateInput {
  /** null unlinks */
  categoryId?: number | null
  /** null unlinks */
  taskId?: number | null
  concept?: string
  thumbnailIdea?: string
  notes?: string
}

export interface VideoAddResult {
  added: VideoStat[]
  /** Already in the list */
  existing: string[]
  /** Lines that aren't a YouTube video link or id */
  invalid: string[]
}

export interface VideoRefreshResult {
  /** Videos updated */
  updated: number
  /** Ids YouTube didn't return (deleted / private) */
  missing: string[]
  /** Set when the whole refresh failed (no key, quota, offline …) */
  error: string | null
  /** false = nothing was due (and not forced) */
  ran: boolean
}

export const VIDEO_CHANNEL_GROUP_MAX = 80

const ID_RE = /^[A-Za-z0-9_-]{11}$/

/**
 * The 11-character id from a YouTube link or a bare id: watch?v=, youtu.be/, /shorts/, /live/,
 * /embed/, /v/, m. and music. hosts. null when it isn't one.
 */
export function parseYouTubeVideoId(input: string): string | null {
  const s = (input ?? '').trim()
  if (!s) return null
  if (ID_RE.test(s)) return s
  let url: URL
  try {
    url = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`)
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '')
  let id: string | null = null
  if (host === 'youtu.be') id = url.pathname.split('/')[1] ?? null
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') id = url.searchParams.get('v')
    else {
      const m = /^\/(shorts|live|embed|v)\/([^/?#]+)/.exec(url.pathname)
      id = m ? m[2] : null
    }
  }
  return id && ID_RE.test(id) ? id : null
}

export const youTubeWatchUrl = (videoId: string): string => `https://www.youtube.com/watch?v=${videoId}`

/** ISO 8601 duration (YouTube's "PT1H2M3S", "P1DT2H") to seconds; null if it isn't one. */
export function parseIsoDuration(value: string | null | undefined): number | null {
  if (!value) return null
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value)
  if (!m || value === 'P' || value.endsWith('T')) return null
  const [d, h, mi, s] = [m[1], m[2], m[3], m[4]].map((x) => (x ? Number(x) : 0))
  return Math.round(d * 86400 + h * 3600 + mi * 60 + s)
}

/** Views per hour of work; null without time or views. */
export function viewsPerHour(views: number | null, seconds: number): number | null {
  if (views === null || seconds <= 0) return null
  return views / (seconds / 3600)
}

export function likesPer1k(likes: number | null, views: number | null): number | null {
  if (likes === null || views === null || views <= 0) return null
  return (likes / views) * 1000
}

/** Pearson correlation; null with fewer than 3 points or no spread. */
export function pearson(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length)
  if (n < 3) return null
  let mx = 0
  let my = 0
  for (let i = 0; i < n; i++) {
    mx += xs[i]
    my += ys[i]
  }
  mx /= n
  my /= n
  let sxy = 0
  let sxx = 0
  let syy = 0
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx
    const dy = ys[i] - my
    sxy += dx * dy
    sxx += dx * dx
    syy += dy * dy
  }
  if (sxx === 0 || syy === 0) return null
  return sxy / Math.sqrt(sxx * syy)
}

export function median(values: number[]): number | null {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** Summary over a list of videos (the filtered list, so it follows the group filter). */
export function summarizeVideos(videos: VideoStat[]): VideoStatsSummary {
  const both = videos.filter((v) => v.trackedSeconds > 0 && v.views !== null && v.views > 0)
  const totalSeconds = videos.reduce((s, v) => s + v.trackedSeconds, 0)
  const totalViews = videos.reduce((s, v) => s + (v.views ?? 0), 0)
  const bothSeconds = both.reduce((s, v) => s + v.trackedSeconds, 0)
  const bothViews = both.reduce((s, v) => s + (v.views ?? 0), 0)
  return {
    count: videos.length,
    withTimeAndViews: both.length,
    totalSeconds,
    totalViews,
    viewsPerHour: viewsPerHour(both.length ? bothViews : null, bothSeconds),
    medianViewsPerHour: median(both.map((v) => v.viewsPerHour ?? 0)),
    logCorrelation: pearson(
      both.map((v) => Math.log10(v.trackedSeconds / 3600)),
      both.map((v) => Math.log10(v.views ?? 1))
    )
  }
}

/** 1234 -> "1.2K", 1234567 -> "1.2M" */
export function formatCompact(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '–'
  const abs = Math.abs(n)
  if (abs >= 1e9) return `${trim1(n / 1e9)}B`
  if (abs >= 1e6) return `${trim1(n / 1e6)}M`
  if (abs >= 1e4) return `${Math.round(n / 1e3)}K`
  if (abs >= 1e3) return `${trim1(n / 1e3)}K`
  return abs < 10 && !Number.isInteger(n) ? n.toFixed(1) : String(Math.round(n))
}

const trim1 = (x: number): string => x.toFixed(1).replace(/\.0$/, '')

/** "How strong" words for a correlation, for the page and the MCP answer. */
export function describeCorrelation(r: number | null): string {
  if (r === null) return 'not enough videos with both time and views yet (need 3)'
  const a = Math.abs(r)
  const strength = a >= 0.7 ? 'strong' : a >= 0.4 ? 'moderate' : a >= 0.2 ? 'weak' : 'no clear'
  const dir = a < 0.2 ? '' : r > 0 ? ' positive' : ' negative'
  return `${strength}${dir} link between hours and views (r = ${r.toFixed(2)}, log scale)`
}
