// YouTube channel feeds for the Watch List: parse what the user typed, resolve it to a channel id,
// fetch and parse the public RSS (Atom) feed. No API key or sign-in: only public pages.
// Uses the global fetch (Node >= 18 and Electron's main process); pass a fake one in tests.

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal; method?: string; body?: string }
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

export interface FeedVideo {
  videoId: string
  title: string
  description: string
  url: string
  thumbnailUrl: string | null
  /** ISO timestamp (normalized with toISOString) */
  publishedAt: string
  isShort: boolean
}

export interface ChannelFeed {
  channelId: string
  title: string
  videos: FeedVideo[]
}

/** What the user typed, classified: a channel id we can use directly, or a page to look it up from. */
export type ChannelInput = { kind: 'id'; channelId: string } | { kind: 'page'; url: string }

export class WatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WatchError'
  }
}

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/
const FETCH_TIMEOUT_MS = 15_000
// Without a consent cookie, EU visitors get a cookie-consent page instead of the channel page.
const PAGE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ForgeDesk/0.1',
  'Accept-Language': 'en',
  Cookie: 'CONSENT=YES+1'
}

export function feedUrl(channelId: string): string {
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`
}

/**
 * Classify a channel URL, @handle or channel id. Accepts e.g. `UC…`, `@SimoneandMalcolm`,
 * `youtube.com/@name`, `https://www.youtube.com/channel/UC…`, `/c/name`, `/user/name`, a feed URL.
 */
export function parseChannelInput(raw: string): ChannelInput {
  const input = raw.trim()
  if (!input) throw new WatchError('Enter a channel URL or @handle')
  if (CHANNEL_ID.test(input)) return { kind: 'id', channelId: input }
  if (/^@[\w.-]+$/.test(input)) return { kind: 'page', url: `https://www.youtube.com/${input}` }

  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`)
  } catch {
    throw new WatchError(`Not a YouTube channel URL or @handle: ${input}`)
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, '')
  if (host !== 'youtube.com') {
    // A bare word ("SimoneandMalcolm") parses as a hostname; treat it as a handle.
    if (/^[\w.-]+$/.test(input) && !input.includes('.')) {
      return { kind: 'page', url: `https://www.youtube.com/@${input}` }
    }
    throw new WatchError(`Not a YouTube channel URL or @handle: ${input}`)
  }
  const fromQuery = url.searchParams.get('channel_id')
  if (fromQuery && CHANNEL_ID.test(fromQuery)) return { kind: 'id', channelId: fromQuery }
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts[0] === 'channel' && parts[1] && CHANNEL_ID.test(parts[1])) return { kind: 'id', channelId: parts[1] }
  if (parts[0]?.startsWith('@')) return { kind: 'page', url: `https://www.youtube.com/${parts[0]}` }
  if ((parts[0] === 'c' || parts[0] === 'user') && parts[1]) {
    return { kind: 'page', url: `https://www.youtube.com/${parts[0]}/${parts[1]}` }
  }
  throw new WatchError(`Not a YouTube channel URL or @handle: ${input}`)
}

/** The channel id of a channel page (canonical link, or the page's own metadata). */
export function channelIdFromPage(html: string): string | null {
  const patterns = [
    /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/,
    /"externalId":"(UC[A-Za-z0-9_-]{22})"/,
    /<meta itemprop="(?:identifier|channelId)" content="(UC[A-Za-z0-9_-]{22})"/
  ]
  for (const re of patterns) {
    const m = re.exec(html)
    if (m) return m[1]
  }
  return null
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    const k = e.toLowerCase()
    if (k === 'amp') return '&'
    if (k === 'lt') return '<'
    if (k === 'gt') return '>'
    if (k === 'quot') return '"'
    if (k === 'apos') return "'"
    const code = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10)
    return Number.isFinite(code) ? String.fromCodePoint(code) : _
  })
}

export function tag(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml)
  return m ? decodeEntities(m[1].replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')).trim() : null
}

export function attr(xml: string, name: string, attribute: string): string | null {
  const m = new RegExp(`<${name}\\s[^>]*\\b${attribute}="([^"]*)"`).exec(xml)
  return m ? decodeEntities(m[1]) : null
}

/** Parse a YouTube channel feed (Atom + media RSS). Entries without an id or date are skipped. */
export function parseChannelFeed(xml: string): ChannelFeed {
  if (!/<feed[\s>]/.test(xml)) throw new WatchError('Not a YouTube feed')
  const head = xml.split('<entry>')[0]
  const rawId = tag(head, 'yt:channelId') ?? ''
  const channelId = rawId.startsWith('UC') ? rawId : rawId ? `UC${rawId}` : ''
  const title = tag(head, 'title') ?? ''
  const videos: FeedVideo[] = []
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const entry = m[1]
    const videoId = tag(entry, 'yt:videoId')
    const published = tag(entry, 'published')
    const time = published ? Date.parse(published) : NaN
    if (!videoId || !Number.isFinite(time)) continue
    const link = attr(entry, 'link', 'href') ?? `https://www.youtube.com/watch?v=${videoId}`
    videos.push({
      videoId,
      title: tag(entry, 'title') ?? tag(entry, 'media:title') ?? videoId,
      description: tag(entry, 'media:description') ?? '',
      url: link,
      thumbnailUrl: attr(entry, 'media:thumbnail', 'url'),
      publishedAt: new Date(time).toISOString(),
      isShort: /\/shorts\//.test(link)
    })
  }
  return { channelId, title, videos }
}

async function get(fetchImpl: FetchLike, url: string, headers?: Record<string, string>): Promise<string> {
  let res: Awaited<ReturnType<FetchLike>>
  try {
    res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code
    throw new WatchError(
      `Couldn't reach YouTube (${cause ?? (err instanceof Error ? err.message : String(err))}). Are you offline?`
    )
  }
  if (!res.ok) throw new WatchError(`YouTube answered ${res.status} for ${url}`)
  return res.text()
}

export async function fetchChannelFeed(channelId: string, fetchImpl: FetchLike = globalThis.fetch): Promise<ChannelFeed> {
  const feed = parseChannelFeed(await get(fetchImpl, feedUrl(channelId)))
  return { ...feed, channelId: feed.channelId || channelId }
}

/**
 * What the user typed (URL, @handle or UC… id) to a channel id and its page URL. A handle or
 * /c/ /user/ URL is looked up on the public channel page. Shared by the Watch List and Video Stats.
 */
export async function resolveChannelId(
  raw: string,
  fetchImpl: FetchLike = globalThis.fetch
): Promise<{ channelId: string; url: string }> {
  const input = parseChannelInput(raw)
  if (input.kind === 'id') return { channelId: input.channelId, url: `https://www.youtube.com/channel/${input.channelId}` }
  const found = channelIdFromPage(await get(fetchImpl, input.url, PAGE_HEADERS))
  if (!found) throw new WatchError(`Couldn't find a channel id on ${input.url}`)
  return { channelId: found, url: input.url }
}

/** Resolve what the user typed to a channel and its current feed. */
export async function resolveChannel(
  raw: string,
  fetchImpl: FetchLike = globalThis.fetch
): Promise<{ channelId: string; url: string; feed: ChannelFeed }> {
  const { channelId, url } = await resolveChannelId(raw, fetchImpl)
  return { channelId, url, feed: await fetchChannelFeed(channelId, fetchImpl) }
}
