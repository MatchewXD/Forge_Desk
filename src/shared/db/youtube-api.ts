// YouTube Data API v3 reader for Video Stats (Forge #180). Read-only: GET requests to
// https://www.googleapis.com/youtube/v3/videos only, with the user's API key as the `key` query
// parameter (that's how Data API keys work). The key is passed in by the caller (the Electron main
// process reads it from Windows Credential Manager) and never appears in an error message or log:
// every message is built here, and any text from Google is scrubbed of it. No database access.
import { parseIsoDuration } from './video-model.ts'

export const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3'
/** Generic credential name of the YouTube Data API key in Windows Credential Manager. */
export const YOUTUBE_CREDENTIAL_TARGET = 'ForgeDesk/YouTubeApiKey'
/** The videos endpoint takes up to 50 ids per call (1 quota unit each call). */
const BATCH = 50

export type YouTubeFetch = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
}>

export class YouTubeApiError extends Error {
  /** 'auth' = key refused / API not enabled; 'quota' = daily quota used up; 'network'; 'other' */
  readonly kind: 'auth' | 'quota' | 'network' | 'other'
  constructor(kind: 'auth' | 'quota' | 'network' | 'other', message: string) {
    super(message)
    this.name = 'YouTubeApiError'
    this.kind = kind
  }
}

/** What the API tells us about one video. */
export interface YouTubeVideoData {
  videoId: string
  title: string
  channelId: string | null
  channelTitle: string
  thumbnailUrl: string | null
  publishedAt: string | null
  durationSeconds: number | null
  /** null when the owner hides the count */
  views: number | null
  likes: number | null
  comments: number | null
}

export interface YouTubeStatsResult {
  videos: YouTubeVideoData[]
  /** Requested ids YouTube didn't return (deleted, private, wrong id) */
  missing: string[]
}

/** Trim and sanity-check a pasted key (Google API keys are ~39 characters, usually "AIza…"). */
export function checkYouTubeKey(raw: string): string {
  const key = (raw ?? '').trim()
  if (!key) throw new YouTubeApiError('auth', 'Paste your YouTube Data API key first')
  if (!/^[A-Za-z0-9_-]{30,60}$/.test(key)) {
    throw new YouTubeApiError('auth', "That doesn't look like a Google API key (it's usually 39 characters starting with \"AIza\")")
  }
  return key
}

const toInt = (v: unknown): number | null => {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n) : null
}

interface ApiItem {
  id?: string
  snippet?: {
    title?: string
    channelId?: string
    channelTitle?: string
    publishedAt?: string
    thumbnails?: Record<string, { url?: string } | undefined>
  }
  contentDetails?: { duration?: string }
  statistics?: { viewCount?: string; likeCount?: string; commentCount?: string }
}

function toVideo(item: ApiItem): YouTubeVideoData | null {
  if (!item.id) return null
  const sn = item.snippet ?? {}
  const th = sn.thumbnails ?? {}
  const thumb = th.medium?.url ?? th.high?.url ?? th.default?.url ?? null
  const published = sn.publishedAt && !Number.isNaN(Date.parse(sn.publishedAt)) ? new Date(sn.publishedAt).toISOString() : null
  return {
    videoId: item.id,
    title: sn.title ?? '',
    channelId: sn.channelId ?? null,
    channelTitle: sn.channelTitle ?? '',
    thumbnailUrl: thumb,
    publishedAt: published,
    durationSeconds: parseIsoDuration(item.contentDetails?.duration),
    views: toInt(item.statistics?.viewCount),
    likes: toInt(item.statistics?.likeCount),
    comments: toInt(item.statistics?.commentCount)
  }
}

const scrub = (text: string, key: string): string => (key ? text.split(key).join('[key]') : text)

async function getJson(url: string, key: string, fetchFn: YouTubeFetch): Promise<unknown> {
  let res: Awaited<ReturnType<YouTubeFetch>>
  try {
    res = await fetchFn(url, { headers: { Accept: 'application/json' } })
  } catch (err) {
    const code = (err as { cause?: { code?: string } })?.cause?.code
    throw new YouTubeApiError('network', `Couldn't reach YouTube${code ? ` (${code})` : ''}. Check your connection.`)
  }
  let body: unknown = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  if (res.ok) return body
  const err = (body as { error?: { message?: string; errors?: { reason?: string }[] } } | null)?.error
  const reason = err?.errors?.[0]?.reason ?? ''
  const detail = err?.message ? scrub(String(err.message), key).replace(/<[^>]*>/g, '').slice(0, 200) : ''
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded' || reason === 'rateLimitExceeded') {
    throw new YouTubeApiError('quota', 'The YouTube Data API daily quota is used up. Stats refresh again tomorrow.')
  }
  if (reason === 'keyInvalid' || reason === 'keyExpired' || res.status === 401 || (res.status === 400 && /api key/i.test(detail))) {
    throw new YouTubeApiError('auth', 'YouTube refused the API key. Check it in Google Cloud Console › APIs & Services › Credentials.')
  }
  if (res.status === 403) {
    throw new YouTubeApiError(
      'auth',
      `YouTube said no (403${reason ? `, ${reason}` : ''}). Make sure "YouTube Data API v3" is enabled for the key's project and the key isn't restricted to other APIs.`
    )
  }
  throw new YouTubeApiError('other', `YouTube answered ${res.status}${detail ? `: ${detail}` : ''}`)
}

const videosUrl = (ids: string[], key: string, part: string): string =>
  `${YOUTUBE_API_BASE}/videos?part=${encodeURIComponent(part)}&id=${ids.map(encodeURIComponent).join(',')}&maxResults=${BATCH}&key=${encodeURIComponent(key)}`

/** Public stats of these videos: title, channel, publish date, duration, views, likes, comments. */
export async function fetchYouTubeStats(key: string, ids: string[], fetchFn: YouTubeFetch = fetch as unknown as YouTubeFetch): Promise<YouTubeStatsResult> {
  const unique = [...new Set(ids)]
  const videos: YouTubeVideoData[] = []
  for (let i = 0; i < unique.length; i += BATCH) {
    const batch = unique.slice(i, i + BATCH)
    const body = (await getJson(videosUrl(batch, key, 'snippet,contentDetails,statistics'), key, fetchFn)) as { items?: ApiItem[] } | null
    for (const item of body?.items ?? []) {
      const v = toVideo(item)
      if (v) videos.push(v)
    }
  }
  const found = new Set(videos.map((v) => v.videoId))
  return { videos, missing: unique.filter((id) => !found.has(id)) }
}

/** Check a key with one cheap call (1 quota unit); throws YouTubeApiError when it's refused. */
export async function verifyYouTubeKey(key: string, fetchFn: YouTubeFetch = fetch as unknown as YouTubeFetch): Promise<void> {
  await getJson(videosUrl(['dQw4w9WgXcQ'], key, 'id'), key, fetchFn)
}
