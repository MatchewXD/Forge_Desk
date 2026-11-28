// AI News (Forge #326): types and constants shared by the app, the MCP server and the renderer.
// Renderer-safe (no Node imports).

/** Card tags (the model picks from these). */
export const AI_NEWS_TAGS = ['Models', 'Tools', 'Research', 'Business', 'Policy', 'Game dev'] as const
export type AiNewsTag = (typeof AI_NEWS_TAGS)[number]

/**
 * The feeds AI News starts with (checked Nov 27, 2026: each answered with RSS / Atom). Anthropic
 * publishes no RSS feed, and Meta AI's blog has none either; Meta Engineering's ML feed stands in.
 */
export const DEFAULT_AI_NEWS_FEEDS: readonly { title: string; url: string }[] = [
  { title: 'The Verge · AI', url: 'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml' },
  { title: 'TechCrunch · AI', url: 'https://techcrunch.com/category/artificial-intelligence/feed/' },
  { title: 'Ars Technica · AI', url: 'https://arstechnica.com/ai/feed/' },
  { title: 'MIT Technology Review · AI', url: 'https://www.technologyreview.com/topic/artificial-intelligence/feed' },
  { title: 'OpenAI News', url: 'https://openai.com/news/rss.xml' },
  { title: 'Google DeepMind', url: 'https://deepmind.google/blog/rss.xml' },
  { title: 'Google · AI', url: 'https://blog.google/technology/ai/rss/' },
  { title: 'Meta Engineering · ML', url: 'https://engineering.fb.com/category/ml-applications/feed/' },
  { title: 'Hugging Face blog', url: 'https://huggingface.co/blog/feed.xml' }
]

/** Articles older than this are never added (a feed may list years of posts). */
export const AI_NEWS_MAX_AGE_HOURS = 72
/** The automatic refresh runs once a day, after this local hour (before Matt reads the Brief). */
export const AI_NEWS_MORNING_HOUR = 5
/** Cards on the Brief. */
export const AI_NEWS_BRIEF_CARDS = 3

export type AiNewsStatus = 'active' | 'archived' | 'muted'

export interface AiNewsSource {
  itemId: number
  title: string
  url: string
  outlet: string
  publishedAt: string
}

export interface AiNewsCard {
  id: number
  title: string
  /** 3-5 sentences in Forge Desk's own words; null = headlines only (no API key / cap reached) */
  summary: string | null
  whyItMatters: string | null
  tags: AiNewsTag[]
  status: AiNewsStatus
  saved: boolean
  /** Newest article on it */
  date: string
  createdAt: string
  sources: AiNewsSource[]
  ideaId: number | null
}

export interface AiNewsFeed {
  id: number
  title: string
  url: string
  addedAt: string
  lastCheckedAt: string | null
  lastError: string | null
  items: number
}

export interface AiNewsOverview {
  /** New cards (not archived / muted), newest first */
  cards: AiNewsCard[]
  saved: AiNewsCard[]
  feeds: AiNewsFeed[]
  lastRunAt: string | null
  /** Why summaries are off right now ("AI News paused: monthly cap reached", no key), else null */
  paused: string | null
}

export interface AiNewsRunResult {
  fetched: number
  added: number
  newCards: number
  summarized: number
  paused: string | null
  feedErrors: { feed: string; error: string }[]
}
