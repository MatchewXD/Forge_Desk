// YouTube helpers beyond the RSS feed, for "Summarize" channels and complete catch-up (Forge #166):
// - transcripts from YouTube captions (manual or auto-generated), via yt-dlp when it's installed,
//   else from the caption track listed on the public watch page;
// - a video's details (title, date, length) for videos missing from the RSS feed;
// - a channel's recent uploads (newest first), to backfill when the feed (latest 15) has a gap.
// Public pages only: no API key, no sign-in. Node-only (node:child_process for yt-dlp).
import { execFile } from 'node:child_process'
import { WatchError, decodeEntities, type FeedVideo, type FetchLike } from './watch-feed.ts'

/** One caption cue. */
export interface TranscriptCue {
  /** Start, in seconds */
  start: number
  /** Duration, in seconds */
  dur: number
  text: string
}

export interface Transcript {
  cues: TranscriptCue[]
  /** BCP-47-ish language code of the track */
  language: string
  /** Auto-generated (speech recognition) rather than uploaded by the channel */
  auto: boolean
  /** 'yt-dlp' or 'youtube' (the watch page's caption track) */
  source: string
  /** Video length in seconds, if the source said */
  durationSeconds: number | null
}

/** Runs yt-dlp with the given arguments. Null = yt-dlp isn't available. */
export type YtDlpRunner = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

const FETCH_TIMEOUT_MS = 20_000
const PAGE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ForgeDesk/0.1',
  'Accept-Language': 'en',
  Cookie: 'CONSENT=YES+1'
}

export function watchUrl(videoId: string, seconds?: number): string {
  const t = seconds !== undefined && seconds > 0 ? `&t=${Math.floor(seconds)}s` : ''
  return `https://www.youtube.com/watch?v=${videoId}${t}`
}

// ---------- yt-dlp ----------

let ytDlpProbe: Promise<YtDlpRunner | null> | null = null

/**
 * yt-dlp, if installed: YTDLP_PATH, else `yt-dlp` on PATH. Probed once (`--version`) and cached.
 * Optional: everything works without it, through the public watch page.
 */
export function findYtDlp(): Promise<YtDlpRunner | null> {
  ytDlpProbe ??= (async () => {
    const bin = process.env.YTDLP_PATH || 'yt-dlp'
    const run: YtDlpRunner = (args) =>
      new Promise((resolve) => {
        execFile(bin, args, { timeout: 120_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : -1) : 0
          resolve({ code, stdout: String(stdout), stderr: String(stderr) })
        })
      })
    try {
      const r = await run(['--version'])
      return r.code === 0 ? run : null
    } catch {
      return null
    }
  })()
  return ytDlpProbe
}

// ---------- transcripts ----------

/** Parse YouTube's json3 caption format ({ events: [{ tStartMs, dDurationMs, segs: [{ utf8 }] }] }). */
export function parseJson3(text: string): TranscriptCue[] {
  let data: { events?: { tStartMs?: number; dDurationMs?: number; segs?: { utf8?: string }[] }[] }
  try {
    data = JSON.parse(text) as typeof data
  } catch {
    throw new WatchError('YouTube returned an unreadable transcript')
  }
  const cues: TranscriptCue[] = []
  for (const e of data.events ?? []) {
    if (!e.segs) continue
    const t = e.segs
      .map((s) => s.utf8 ?? '')
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
    if (!t) continue
    cues.push({ start: (e.tStartMs ?? 0) / 1000, dur: (e.dDurationMs ?? 0) / 1000, text: t })
  }
  return cues
}

interface Track {
  language: string
  auto: boolean
  url: string
}

/** Prefer English uploaded captions, then English auto, then any uploaded, then the original-language auto track. */
export function pickTrack(tracks: Track[]): Track | null {
  const en = (t: Track): boolean => /^en\b|^en-/i.test(t.language)
  return (
    tracks.find((t) => en(t) && !t.auto) ??
    tracks.find((t) => t.auto && /^en-orig$/i.test(t.language)) ??
    tracks.find((t) => t.auto && /^en$/i.test(t.language)) ??
    tracks.find((t) => en(t) && t.auto) ??
    tracks.find((t) => !t.auto) ??
    tracks.find((t) => t.auto && /-orig$/i.test(t.language)) ??
    tracks[0] ??
    null
  )
}

async function get(fetchImpl: FetchLike, url: string, what: string): Promise<string> {
  let res: Awaited<ReturnType<FetchLike>>
  try {
    res = await fetchImpl(url, { headers: PAGE_HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code
    throw new WatchError(`Couldn't reach YouTube for ${what} (${cause ?? (err instanceof Error ? err.message : String(err))})`)
  }
  if (!res.ok) throw new WatchError(`YouTube answered ${res.status} for ${what}`)
  return res.text()
}

/** The JSON value that follows `"key":` in a page (an array or object), or null. */
function jsonAfter(html: string, key: string): unknown {
  const i = html.indexOf(`"${key}":`)
  if (i < 0) return null
  let j = i + key.length + 3
  const open = html[j]
  if (open !== '[' && open !== '{') return null
  const close = open === '[' ? ']' : '}'
  let depth = 0
  let inStr = false
  for (; j < html.length; j++) {
    const ch = html[j]
    if (inStr) {
      if (ch === '\\') j++
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === open) depth++
    else if (ch === close && --depth === 0) {
      try {
        return JSON.parse(html.slice(i + key.length + 3, j + 1))
      } catch {
        return null
      }
    }
  }
  return null
}

/** Caption tracks listed on a watch page. */
export function captionTracksFromPage(html: string): Track[] {
  const raw = jsonAfter(html, 'captionTracks')
  if (!Array.isArray(raw)) return []
  return raw
    .filter((t): t is { baseUrl: string; languageCode?: string; kind?: string } => typeof t?.baseUrl === 'string')
    .map((t) => ({ language: t.languageCode ?? '', auto: t.kind === 'asr', url: t.baseUrl }))
}

function withJson3(url: string): string {
  const u = new URL(url)
  u.searchParams.set('fmt', 'json3')
  return u.toString()
}

async function cuesFrom(fetchImpl: FetchLike, url: string): Promise<TranscriptCue[]> {
  const body = await get(fetchImpl, withJson3(url), 'the transcript')
  if (!body.trim()) throw new WatchError('YouTube returned an empty transcript (it may be blocking automated requests)')
  return parseJson3(body)
}

/** yt-dlp -J: caption tracks (json3 URLs) and the video length. */
function tracksFromYtDlp(info: {
  subtitles?: Record<string, { ext?: string; url?: string }[]>
  automatic_captions?: Record<string, { ext?: string; url?: string }[]>
}): Track[] {
  const out: Track[] = []
  const add = (map: typeof info.subtitles, auto: boolean): void => {
    for (const [language, formats] of Object.entries(map ?? {})) {
      if (language === 'live_chat') continue
      const f = formats.find((x) => x.ext === 'json3' && x.url) ?? formats.find((x) => x.url)
      if (f?.url) out.push({ language, auto, url: f.url })
    }
  }
  add(info.subtitles, false)
  add(info.automatic_captions, true)
  return out
}

/**
 * The video's transcript from its YouTube captions, or null when it has none ("No transcript
 * available"). Network/YouTube problems throw WatchError (try again later).
 */
export async function fetchTranscript(
  videoId: string,
  opts: { fetch?: FetchLike; ytdlp?: YtDlpRunner | null } = {}
): Promise<Transcript | null> {
  const fetchImpl = opts.fetch ?? globalThis.fetch
  const ytdlp = opts.ytdlp === undefined ? await findYtDlp() : opts.ytdlp
  if (ytdlp) {
    const r = await ytdlp(['-J', '--skip-download', '--no-warnings', '--no-playlist', watchUrl(videoId)])
    if (r.code === 0) {
      const info = JSON.parse(r.stdout) as Parameters<typeof tracksFromYtDlp>[0] & { duration?: number }
      const track = pickTrack(tracksFromYtDlp(info))
      if (!track) return null
      return {
        cues: await cuesFrom(fetchImpl, track.url),
        language: track.language,
        auto: track.auto,
        source: 'yt-dlp',
        durationSeconds: typeof info.duration === 'number' ? Math.round(info.duration) : null
      }
    }
    // yt-dlp failed (outdated, blocked...): fall through to the watch page.
  }
  const html = await get(fetchImpl, watchUrl(videoId), 'the video page')
  const track = pickTrack(captionTracksFromPage(html))
  const length = /"lengthSeconds":"(\d+)"/.exec(html)
  if (!track) {
    // A page without player data isn't proof there are no captions.
    if (!html.includes('"playabilityStatus"')) throw new WatchError("Couldn't read the YouTube video page")
    return null
  }
  return {
    cues: await cuesFrom(fetchImpl, track.url),
    language: track.language,
    auto: track.auto,
    source: 'youtube',
    durationSeconds: length ? Number(length[1]) : null
  }
}

// ---------- video details + channel uploads (catch-up backfill) ----------

/** Title, date, description and length of one video, from its public watch page. */
export async function fetchVideoInfo(
  videoId: string,
  opts: { fetch?: FetchLike } = {}
): Promise<FeedVideo & { durationSeconds: number | null }> {
  const html = await get(opts.fetch ?? globalThis.fetch, watchUrl(videoId), 'the video page')
  const title =
    /<meta name="title" content="([^"]*)"/.exec(html)?.[1] ?? /<title>([\s\S]*?)(?: - YouTube)?<\/title>/.exec(html)?.[1]
  const date =
    /<meta itemprop="(?:datePublished|uploadDate)" content="([^"]+)"/.exec(html)?.[1] ??
    /"publishDate":"([^"]+)"/.exec(html)?.[1] ??
    /"uploadDate":"([^"]+)"/.exec(html)?.[1]
  const time = date ? Date.parse(date) : NaN
  if (!title || !Number.isFinite(time)) throw new WatchError(`Couldn't read the details of video ${videoId}`)
  const desc = /"shortDescription":("(?:[^"\\]|\\.)*")/.exec(html)?.[1]
  let description = ''
  try {
    description = desc ? (JSON.parse(desc) as string) : ''
  } catch {
    /* keep empty */
  }
  const length = /"lengthSeconds":"(\d+)"/.exec(html)
  return {
    videoId,
    title: decodeEntities(title).trim(),
    description,
    url: watchUrl(videoId),
    thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    publishedAt: new Date(time).toISOString(),
    isShort: false,
    durationSeconds: length ? Number(length[1]) : null
  }
}

/**
 * The channel's recent regular uploads, newest first (video ids). yt-dlp --flat-playlist when
 * available (up to `limit`), else the ids on the channel's public Videos tab (about 30).
 */
export async function listChannelUploads(
  channelId: string,
  opts: { fetch?: FetchLike; ytdlp?: YtDlpRunner | null; limit?: number } = {}
): Promise<string[]> {
  const limit = opts.limit ?? 100
  const url = `https://www.youtube.com/channel/${channelId}/videos`
  const ytdlp = opts.ytdlp === undefined ? await findYtDlp() : opts.ytdlp
  if (ytdlp) {
    const r = await ytdlp(['--flat-playlist', '-J', '--no-warnings', '--playlist-end', String(limit), url])
    if (r.code === 0) {
      const info = JSON.parse(r.stdout) as { entries?: { id?: string }[] }
      const ids = (info.entries ?? []).map((e) => e.id).filter((x): x is string => typeof x === 'string')
      if (ids.length) return ids
    }
  }
  const html = await get(opts.fetch ?? globalThis.fetch, url, "the channel's videos")
  const ids: string[] = []
  for (const m of html.matchAll(/"videoId":"([\w-]{11})"/g)) if (!ids.includes(m[1])) ids.push(m[1])
  return ids.slice(0, limit)
}
