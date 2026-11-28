// AI News (Forge #326): the pure parts. RSS 2.0 / Atom parsing, the grouping and card-writing
// prompts + JSON schemas (one cheap call groups new articles into topics, like Hot topics; one call
// writes the cards), and the grouping used without the model. No DB, no network.
import { AI_NEWS_TAGS, type AiNewsTag } from './ai-news-model.ts'
import { titleTokens } from './watch-match.ts'

export interface NewsFeedItem {
  guid: string
  title: string
  url: string
  /** Plain text, at most 400 characters (only this and the title ever reach the model) */
  snippet: string
  /** ISO time, or null when the feed gives none */
  publishedAt: string | null
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z#0-9]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m)
}

/** HTML → plain text (tags dropped, entities decoded, spaces collapsed). */
export function plainText(html: string): string {
  return decode(decode(html).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function tag(block: string, name: string): string | null {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block)
  return m ? m[1] : null
}

function attr(block: string, name: string, a: string): string | null {
  const m = new RegExp(`<${name}\\b[^>]*\\b${a}=["']([^"']+)["'][^>]*>`, 'i').exec(block)
  return m ? m[1] : null
}

function iso(s: string | null): string | null {
  if (!s) return null
  const t = Date.parse(plainText(s))
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

/** Items of an RSS 2.0 or Atom feed (newest first as listed). Throws on something that isn't a feed. */
export function parseNewsFeed(xml: string): { title: string; items: NewsFeedItem[] } {
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml)
  if (!isAtom && !/<rss[\s>]|<rdf:RDF[\s>]/i.test(xml)) throw new Error('not an RSS or Atom feed')
  const head = xml.split(/<item[\s>]|<entry[\s>]/i)[0]
  const feedTitle = plainText(tag(head, 'title') ?? '')
  const blocks = xml.match(isAtom ? /<entry[\s>][\s\S]*?<\/entry>/gi : /<item[\s>][\s\S]*?<\/item>/gi) ?? []
  const items: NewsFeedItem[] = []
  for (const b of blocks) {
    const title = plainText(tag(b, 'title') ?? '')
    let url = isAtom
      ? (attr(b, 'link[^>]*rel=["\']alternate["\']', 'href') ?? attr(b, 'link', 'href') ?? '')
      : plainText(tag(b, 'link') ?? '')
    url = url.trim()
    if (!title || !/^https?:\/\//i.test(url)) continue
    const guid = plainText(tag(b, isAtom ? 'id' : 'guid') ?? '') || url
    const body = tag(b, isAtom ? 'summary' : 'description') ?? tag(b, 'content') ?? tag(b, 'content:encoded') ?? ''
    const snippet = plainText(body).slice(0, 400)
    const publishedAt = iso(tag(b, isAtom ? 'published' : 'pubDate') ?? tag(b, 'updated') ?? tag(b, 'dc:date'))
    items.push({ guid: guid.slice(0, 500), title: title.slice(0, 300), url, snippet, publishedAt })
  }
  return { title: feedTitle, items }
}

// ---------- grouping ----------

export interface NewsCandidate {
  itemId: number
  title: string
  snippet: string
  outlet: string
  publishedAt: string
}

export interface NewsTopicContext {
  id: number
  title: string
  articleTitles: string[]
}

export interface NewsGroup {
  /** An existing topic to join, or null = a new one */
  topicId: number | null
  title: string
  itemIds: number[]
}

export const NEWS_GROUP_SCHEMA = {
  type: 'object',
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          topic_id: { type: 'integer' },
          title: { type: 'string' },
          item_ids: { type: 'array', items: { type: 'integer' } }
        },
        required: ['topic_id', 'title', 'item_ids'],
        additionalProperties: false
      }
    }
  },
  required: ['groups'],
  additionalProperties: false
} as const

export const NEWS_GROUP_SYSTEM = `You sort new AI news articles into stories, so that when several outlets cover the same story the reader gets one card instead of many articles.
A story is one specific event: a model or product release, a research result, a deal, a lawsuit, a law, a company change (e.g. "OpenAI releases GPT-6", "EU fines X under the AI Act"). Two articles share a story only if they are clearly about the same specific thing. Articles that are not about AI at all still get a group of their own.
Titles are short, neutral and plain (under 10 words).`

export function buildNewsGroupPrompt(existing: NewsTopicContext[], items: NewsCandidate[]): string {
  const topics = existing.length
    ? existing.map((t) => `<story id="${t.id}">${t.title}\n${t.articleTitles.slice(0, 4).map((a) => `- ${a}`).join('\n')}</story>`).join('\n')
    : '(none)'
  const list = items
    .map((i) => `<article id="${i.itemId}" outlet="${i.outlet.replace(/"/g, "'")}" published="${i.publishedAt.slice(0, 16)}">\n${i.title}${i.snippet ? `\n${i.snippet.slice(0, 300)}` : ''}\n</article>`)
    .join('\n')
  return `Recent stories (new articles about the same thing should join them):
${topics}

New articles:
${list}

Return JSON with "groups": put every new article id in exactly one group. To add articles to a recent story, use its id as "topic_id" (repeat its title). For a new story use "topic_id": 0.`
}

export function parseNewsGroups(json: unknown): NewsGroup[] {
  const groups = (json as { groups?: unknown })?.groups
  if (!Array.isArray(groups)) throw new Error('The grouping had no groups')
  return groups.map((g) => {
    const o = (g ?? {}) as Record<string, unknown>
    const id = Number(o.topic_id)
    return {
      topicId: Number.isInteger(id) && id > 0 ? id : null,
      title: typeof o.title === 'string' ? o.title.trim() : '',
      itemIds: Array.isArray(o.item_ids) ? o.item_ids.map(Number).filter((n) => Number.isInteger(n)) : []
    }
  })
}

const STOP = new Set([
  'this', 'that', 'what', 'when', 'where', 'why', 'how', 'who', 'are', 'was', 'were', 'has', 'have', 'had', 'its', 'not', 'but',
  'you', 'your', 'they', 'just', 'about', 'from', 'will', 'into', 'more', 'new', 'now', 'out', 'get', 'all', 'with', 'for', 'and',
  'the', 'can', 'says', 'said', 'over', 'after', 'than', 'their', 'our', 'ai', 'artificial', 'intelligence', 'model', 'models'
])
function keywords(title: string): Set<string> {
  return new Set(titleTokens(title).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d{1,2}$/.test(w)))
}

/** Grouping without the model (no API key / cap reached): an article joins the story sharing 2+ distinctive title words. */
export function heuristicNewsGroups(existing: NewsTopicContext[], items: NewsCandidate[]): NewsGroup[] {
  const groups = existing.map((t) => ({
    topicId: t.id as number | null,
    title: t.title,
    words: new Set([t.title, ...t.articleTitles].flatMap((a) => [...keywords(a)])),
    itemIds: [] as number[]
  }))
  for (const it of items) {
    const words = keywords(it.title)
    let best: (typeof groups)[number] | null = null
    let bestCommon = 1
    for (const g of groups) {
      let common = 0
      for (const w of words) if (g.words.has(w)) common++
      if (common > bestCommon) {
        best = g
        bestCommon = common
      }
    }
    if (best) {
      best.itemIds.push(it.itemId)
      for (const w of words) best.words.add(w)
    } else groups.push({ topicId: null, title: it.title, words, itemIds: [it.itemId] })
  }
  return groups.filter((g) => g.itemIds.length).map((g) => ({ topicId: g.topicId, title: g.title, itemIds: g.itemIds }))
}

// ---------- cards ----------

export interface CardJob {
  topicId: number
  articles: { title: string; snippet: string; outlet: string }[]
}

export interface CardText {
  topicId: number
  title: string
  summary: string
  whyItMatters: string
  tags: AiNewsTag[]
}

export const NEWS_CARD_SCHEMA = {
  type: 'object',
  properties: {
    cards: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          topic_id: { type: 'integer' },
          title: { type: 'string' },
          summary: { type: 'string' },
          why_it_matters: { type: 'string' },
          tags: { type: 'array', items: { type: 'string', enum: [...AI_NEWS_TAGS] } }
        },
        required: ['topic_id', 'title', 'summary', 'why_it_matters', 'tags'],
        additionalProperties: false
      }
    }
  },
  required: ['cards'],
  additionalProperties: false
} as const

export const NEWS_CARD_SYSTEM = `You write short news cards about AI for one reader: a solo game developer who runs a small studio and uses AI coding agents (Claude, Claude Code) and image / video / 3D generation tools.
For each story, from the article titles and snippets given (you have nothing else):
- "title": a short, plain-language title (under 10 words).
- "summary": 3-5 neutral sentences in your own words: what happened, who, and what is new. Never copy sentences from the snippets; quote at most a few words. Say "reportedly" when the articles only report it. No hype, no opinions.
- "why_it_matters": one sentence on why it matters, preferring angles relevant to this reader (game development, AI coding agents / Claude, image/video/3D generation, running a small studio) when they honestly apply; otherwise the general significance.
- "tags": 1-3 of: ${AI_NEWS_TAGS.join(', ')}.`

export function buildNewsCardPrompt(jobs: CardJob[]): string {
  return `Stories:\n${jobs
    .map(
      (j) =>
        `<story id="${j.topicId}">\n${j.articles
          .slice(0, 6)
          .map((a) => `<article outlet="${a.outlet.replace(/"/g, "'")}">${a.title}${a.snippet ? `\n${a.snippet.slice(0, 400)}` : ''}</article>`)
          .join('\n')}\n</story>`
    )
    .join('\n')}\n\nReturn JSON with "cards": one card per story id.`
}

export function parseNewsCards(json: unknown): CardText[] {
  const cards = (json as { cards?: unknown })?.cards
  if (!Array.isArray(cards)) throw new Error('No cards in the answer')
  const str = (x: unknown, max: number): string => (typeof x === 'string' ? x.trim().slice(0, max) : '')
  return cards
    .map((c) => {
      const o = (c ?? {}) as Record<string, unknown>
      const tags = (Array.isArray(o.tags) ? o.tags : []).filter((t): t is AiNewsTag => (AI_NEWS_TAGS as readonly string[]).includes(String(t))).slice(0, 3)
      return { topicId: Number(o.topic_id), title: str(o.title, 120), summary: str(o.summary, 1200), whyItMatters: str(o.why_it_matters, 300), tags }
    })
    .filter((c) => Number.isInteger(c.topicId) && c.topicId > 0 && c.summary)
}
