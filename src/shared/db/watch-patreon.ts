// Patreon as a second Watch List source: the member's personal RSS link (Patreon > Membership >
// "Get RSS link"), a podcast-style RSS 2.0 feed. The link works like a password (it carries an
// auth token), so it is never put in error messages, logs, the database or the MCP output: see
// watch-secrets.ts for where it's kept. Only the feed itself is read; no Patreon page is scraped.
import { WatchError, attr, decodeEntities, tag, type FetchLike } from './watch-feed.ts'

/** One episode (feed item) from a Patreon RSS feed. */
export interface PatreonEpisode {
  /** `patreon:<guid>` (or the post link when there's no guid) */
  videoId: string
  title: string
  description: string
  /** The Patreon post, opened in the browser */
  url: string
  thumbnailUrl: string | null
  /** ISO timestamp (normalized with toISOString) */
  publishedAt: string
  /** 'video' / 'audio' from the enclosure's type, null without an enclosure */
  media: string | null
}

export interface PatreonFeed {
  title: string
  episodes: PatreonEpisode[]
}

const FETCH_TIMEOUT_MS = 15_000

/**
 * Check a pasted Patreon RSS link: https on patreon.com. Returns it trimmed. Error messages never
 * repeat the link (it's a secret).
 */
export function validatePatreonFeedUrl(raw: string): string {
  const input = raw.trim()
  if (!input) throw new WatchError('Paste your Patreon RSS link')
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new WatchError("That isn't a link. Copy it from Patreon > Membership > Get RSS link.")
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || !(host === 'patreon.com' || host.endsWith('.patreon.com'))) {
    throw new WatchError('That isn\'t a Patreon RSS link (it should start with https://www.patreon.com/rss/).')
  }
  return url.toString()
}

/** Feed item description: HTML on Patreon. Keep the text, with paragraph breaks. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\/\s*(p|div|li|h\d)\s*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Parse a Patreon (RSS 2.0, podcast-style) feed. Items without a date or a link/guid are skipped. */
export function parsePatreonFeed(xml: string): PatreonFeed {
  if (!/<rss[\s>]/.test(xml) || !/<channel[\s>]/.test(xml)) throw new WatchError('Not an RSS feed')
  const head = xml.split(/<item[\s>]/)[0]
  const title = tag(head, 'title') ?? ''
  const episodes: PatreonEpisode[] = []
  for (const m of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/g)) {
    const item = m[1]
    const published = tag(item, 'pubDate') ?? tag(item, 'dc:date')
    const time = published ? Date.parse(published) : NaN
    const link = tag(item, 'link')
    const guid = tag(item, 'guid') || link
    if (!guid || !Number.isFinite(time)) continue
    const type = attr(item, 'enclosure', 'type')
    const media = type ? (type.split('/')[0].toLowerCase() || null) : attr(item, 'enclosure', 'url') ? 'audio' : null
    episodes.push({
      videoId: `patreon:${guid}`,
      title: tag(item, 'title') || tag(item, 'itunes:title') || 'Patreon post',
      description: htmlToText(tag(item, 'description') ?? tag(item, 'itunes:summary') ?? ''),
      url: link || guid,
      thumbnailUrl: attr(item, 'itunes:image', 'href') ?? attr(item, 'media:thumbnail', 'url'),
      publishedAt: new Date(time).toISOString(),
      media
    })
  }
  return { title, episodes }
}

/** Fetch and parse the feed. Errors say what went wrong without the link. */
export async function fetchPatreonFeed(feedUrl: string, fetchImpl: FetchLike = globalThis.fetch): Promise<PatreonFeed> {
  let res: Awaited<ReturnType<FetchLike>>
  try {
    res = await fetchImpl(feedUrl, {
      headers: { 'User-Agent': 'ForgeDesk/0.1 (podcast feed reader)', Accept: 'application/rss+xml, application/xml' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code
    const name = err instanceof Error ? err.name : ''
    throw new WatchError(`Couldn't reach Patreon (${cause ?? (name || 'network error')}). Are you offline?`)
  }
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    throw new WatchError(`Patreon answered ${res.status}: the RSS link may have expired. Get a new one from Patreon > Membership.`)
  }
  if (!res.ok) throw new WatchError(`Patreon answered ${res.status}`)
  return parsePatreonFeed(await res.text())
}
