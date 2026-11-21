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

/** The track URL without its `fmt` (YouTube then answers with its plain timedtext XML). */
function withoutFmt(url: string): string {
  const u = new URL(url)
  u.searchParams.delete('fmt')
  return u.toString()
}

/**
 * A caption URL YouTube won't serve without a "proof of origin" token (`exp=xpe`). Since 2025 the
 * web watch page lists only these: fetching one answers 200 with an empty body (Forge #213).
 */
export function needsPoToken(url: string): boolean {
  try {
    return (new URL(url).searchParams.get('exp') ?? '').split(',').includes('xpe')
  } catch {
    return false
  }
}

function xmlText(s: string): string {
  // Captions are often double-escaped (`&amp;#39;`) and may carry <font>/<b> tags.
  return decodeEntities(decodeEntities(s.replace(/<[^>]*>/g, '')))
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function attr(attrs: string, name: string): string | null {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? null
}

/**
 * Parse YouTube's XML caption formats: the plain timedtext one (`<text start="1.2" dur="3.4">`,
 * seconds) and srv3 (`<p t="1200" d="3400">`, milliseconds).
 */
export function parseTimedTextXml(xml: string): TranscriptCue[] {
  const cues: TranscriptCue[] = []
  for (const m of xml.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) {
    const text = xmlText(m[2])
    if (!text) continue
    cues.push({ start: Number(attr(m[1], 'start') ?? 0), dur: Number(attr(m[1], 'dur') ?? 0), text })
  }
  if (cues.length) return cues
  for (const m of xml.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)) {
    const text = xmlText(m[2])
    if (!text) continue
    cues.push({ start: Number(attr(m[1], 't') ?? 0) / 1000, dur: Number(attr(m[1], 'd') ?? 0) / 1000, text })
  }
  if (!cues.length && !/<(transcript|timedtext)\b/.test(xml)) throw new WatchError('YouTube returned an unreadable transcript')
  return cues
}

/** json3 or one of the XML formats, whichever the body is. */
export function parseCaptions(body: string): TranscriptCue[] {
  return body.trimStart().startsWith('<') ? parseTimedTextXml(body) : parseJson3(body)
}

const EMPTY_TRANSCRIPT = 'YouTube returned an empty transcript (it may be blocking automated requests)'
/** Waits before re-asking for a caption track that came back empty. */
const EMPTY_RETRY_MS = [1_000, 3_000]

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Fetch and parse one caption track; an empty answer is asked again with a short backoff. */
async function cuesFrom(
  fetchImpl: FetchLike,
  url: string,
  sleep: (ms: number) => Promise<void>
): Promise<TranscriptCue[]> {
  for (let attempt = 0; ; attempt++) {
    const body = await get(fetchImpl, url, 'the transcript')
    if (body.trim()) return parseCaptions(body)
    if (attempt >= EMPTY_RETRY_MS.length) throw new WatchError(EMPTY_TRANSCRIPT)
    await sleep(EMPTY_RETRY_MS[attempt])
  }
}

// The innertube player API as the Android app calls it: its caption tracks don't need a PO token
// (the approach youtube-transcript-api and yt-dlp use). Public endpoint, no sign-in, no cookies.
const ANDROID_VERSION = '20.10.38'
const INNERTUBE_HEADERS = {
  'User-Agent': `com.google.android.youtube/${ANDROID_VERSION} (Linux; U; Android 14) gzip`,
  'Content-Type': 'application/json',
  'Accept-Language': 'en',
  'X-YouTube-Client-Name': '3',
  'X-YouTube-Client-Version': ANDROID_VERSION,
  Origin: 'https://www.youtube.com'
}

interface PlayerResponse {
  status: string
  reason: string | null
  tracks: Track[]
  durationSeconds: number | null
}

/** Read an innertube player response (also what the watch page embeds as ytInitialPlayerResponse). */
export function parsePlayerResponse(json: unknown): PlayerResponse {
  const j = (json ?? {}) as {
    playabilityStatus?: { status?: string; reason?: string }
    captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: unknown[] } }
    videoDetails?: { lengthSeconds?: string }
  }
  const raw = j.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []
  const tracks = raw
    .filter((t): t is { baseUrl: string; languageCode?: string; kind?: string } =>
      typeof (t as { baseUrl?: unknown })?.baseUrl === 'string'
    )
    .map((t) => ({ language: t.languageCode ?? '', auto: t.kind === 'asr', url: t.baseUrl }))
  const len = Number(j.videoDetails?.lengthSeconds)
  return {
    status: j.playabilityStatus?.status ?? '',
    reason: j.playabilityStatus?.reason ?? null,
    tracks,
    durationSeconds: Number.isFinite(len) && len > 0 ? len : null
  }
}

async function fetchPlayer(fetchImpl: FetchLike, videoId: string, apiKey: string | null): Promise<PlayerResponse> {
  const url = `https://www.youtube.com/youtubei/v1/player?prettyPrint=false${apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''}`
  let res: Awaited<ReturnType<FetchLike>>
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: INNERTUBE_HEADERS,
      body: JSON.stringify({
        context: { client: { clientName: 'ANDROID', clientVersion: ANDROID_VERSION, androidSdkVersion: 34, hl: 'en', gl: 'US' } },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code
    throw new WatchError(`Couldn't reach YouTube for the captions list (${cause ?? (err instanceof Error ? err.message : String(err))})`)
  }
  if (!res.ok) throw new WatchError(`YouTube answered ${res.status} for the captions list`)
  try {
    return parsePlayerResponse(JSON.parse(await res.text()))
  } catch {
    throw new WatchError('YouTube returned an unreadable captions list')
  }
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
  opts: { fetch?: FetchLike; ytdlp?: YtDlpRunner | null; sleep?: (ms: number) => Promise<void> } = {}
): Promise<Transcript | null> {
  const fetchImpl = opts.fetch ?? globalThis.fetch
  const sleep = opts.sleep ?? sleepMs
  const ytdlp = opts.ytdlp === undefined ? await findYtDlp() : opts.ytdlp
  const errors: string[] = []
  /** A source that saw the player data and found no caption tracks */
  let noCaptions = false
  let durationSeconds: number | null = null

  const tryTrack = async (track: Track, url: string, source: string): Promise<Transcript | null> => {
    try {
      const cues = await cuesFrom(fetchImpl, url, sleep)
      if (!cues.length) {
        errors.push(EMPTY_TRANSCRIPT)
        return null
      }
      return { cues, language: track.language, auto: track.auto, source, durationSeconds }
    } catch (err) {
      if (!(err instanceof WatchError)) throw err
      errors.push(err.message)
      return null
    }
  }

  // 1. yt-dlp, when installed.
  if (ytdlp) {
    const r = await ytdlp(['-J', '--skip-download', '--no-warnings', '--no-playlist', watchUrl(videoId)])
    if (r.code === 0) {
      type YtDlpInfo = Parameters<typeof tracksFromYtDlp>[0] & { duration?: number }
      let info: YtDlpInfo | null = null
      try {
        info = JSON.parse(r.stdout) as YtDlpInfo
      } catch {
        /* fall through to YouTube itself */
      }
      if (info) {
        if (typeof info.duration === 'number') durationSeconds = Math.round(info.duration)
        const track = pickTrack(tracksFromYtDlp(info))
        if (!track) noCaptions = true
        else {
          const t = await tryTrack(track, withJson3(track.url), 'yt-dlp')
          if (t) return t
        }
      }
    }
    // yt-dlp failed (outdated, blocked, empty track...): fall through to YouTube itself.
  }

  // 2. The watch page: the player's API key, the length, and its own (web) caption tracks.
  let html: string | null = null
  try {
    html = await get(fetchImpl, watchUrl(videoId), 'the video page')
  } catch (err) {
    if (!(err instanceof WatchError)) throw err
    errors.push(err.message)
  }
  const apiKey = html ? (/"INNERTUBE_API_KEY":"([\w-]+)"/.exec(html)?.[1] ?? null) : null
  const length = html ? /"lengthSeconds":"(\d+)"/.exec(html) : null
  if (length && durationSeconds === null) durationSeconds = Number(length[1])

  // 3. The innertube player as the Android app: tracks that work without a PO token.
  try {
    const player = await fetchPlayer(fetchImpl, videoId, apiKey)
    if (durationSeconds === null) durationSeconds = player.durationSeconds
    if (player.status === 'OK') {
      const usable = player.tracks.filter((t) => !needsPoToken(t.url))
      const track = pickTrack(usable)
      if (track) {
        const t = await tryTrack(track, withoutFmt(track.url), 'youtube-player')
        if (t) return t
      } else if (!player.tracks.length) noCaptions = true
    } else {
      errors.push(`YouTube's player said ${player.status || 'nothing'}${player.reason ? ` (${player.reason})` : ''}`)
    }
  } catch (err) {
    if (!(err instanceof WatchError)) throw err
    errors.push(err.message)
  }

  // 4. The watch page's own track (fine for tracks that don't need a PO token).
  if (html) {
    const pageTracks = captionTracksFromPage(html)
    const track = pickTrack(pageTracks)
    if (track) {
      if (needsPoToken(track.url)) errors.push(EMPTY_TRANSCRIPT)
      else {
        const t = await tryTrack(track, withJson3(track.url), 'youtube')
        if (t) return t
      }
    } else if (html.includes('"playabilityStatus"')) noCaptions = true
    // A page without player data isn't proof there are no captions.
  }

  // No captions anywhere, and nothing that has captions failed: the video has none.
  if (noCaptions && !errors.some((e) => e === EMPTY_TRANSCRIPT || /transcript/.test(e))) return null
  if (!errors.length) throw new WatchError("Couldn't read the YouTube video page")
  // The most telling error: an empty/unreadable transcript beats a side path's failure.
  throw new WatchError(errors.find((e) => /transcript/.test(e)) ?? errors.find((e) => /reach YouTube/.test(e)) ?? errors[0])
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
