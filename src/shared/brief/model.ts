// Types for the Brief page ("Since you were last here") and the MCP `get_brief` tool.
// Renderer-safe: types and pure helpers only, no Node imports.
import type { HotTopic } from '../db/model.ts'

/** app_settings key holding the last time the Brief was viewed (ISO). */
export const BRIEF_LAST_SEEN_KEY = 'brief.lastSeenAt'

/** With no recorded visit yet, the Brief looks back this far. */
export const BRIEF_FIRST_VISIT_HOURS = 24

/** Most lines a card lists (its summary still counts everything). */
export const BRIEF_MAX_LINES = 6

export type BriefTone = 'normal' | 'good' | 'warn' | 'danger'

/** One line on a card. Click target: `taskId` opens the item, `url` opens in the browser. */
export interface BriefLine {
  text: string
  /** Small secondary text (path, channel, time…) */
  detail?: string
  tone?: BriefTone
  taskId?: number
  url?: string
  /** An auto-merge the line describes (Forge #207): the page offers Undo for it */
  autoMergeId?: number
}

/** One card on the Brief. Cards with nothing to say are left out entirely. */
export interface BriefCard {
  /** Stable id, also the key for its remembered collapsed state */
  id: string
  title: string
  /** App page the card links to (a sidebar view id, e.g. 'today', 'watch') */
  page: string
  /** One-line summary shown next to the title, e.g. "2 finished · 1 in review" */
  summary: string
  lines: BriefLine[]
  /** Lines left out after BRIEF_MAX_LINES */
  more: number
  /** Card holds amounts the app may blur (money); the UI applies the blur setting */
  sensitive?: boolean
  /** A small sparkline under the card (e.g. recent weigh-ins), oldest first */
  spark?: number[]
}

export interface Brief {
  /** The last recorded visit (ISO), or null on the first visit */
  lastSeenAt: string | null
  /** What the cards compare against: lastSeenAt, or BRIEF_FIRST_VISIT_HOURS ago on the first visit */
  since: string
  generatedAt: string
  /** Local date (YYYY-MM-DD) the brief was built for */
  today: string
  /**
   * Hot topics (Forge #200): events several followed channels covered, shown in their own card at
   * the top of the page (not tied to the last visit: shown until "Got it", Mute, or a week old).
   */
  hotTopics: HotTopic[]
  cards: BriefCard[]
}

/** "just now", "5 minutes ago", "3 hours ago", "yesterday", "4 days ago". */
export function timeAgo(iso: string | null, now: number = Date.now()): string {
  if (!iso) return 'first visit'
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return 'unknown'
  const mins = Math.floor((now - t) / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.floor(hours / 24)
  if (days === 1) return 'yesterday'
  if (days < 7) return `${days} days ago`
  const weeks = Math.floor(days / 7)
  if (weeks < 5) return `${weeks} week${weeks === 1 ? '' : 's'} ago`
  return `${Math.floor(days / 30)} month${days < 60 ? '' : 's'} ago`
}

/** Plain-text version of a brief (for the MCP tool and logs). */
export function briefToText(brief: Brief, now: number = Date.now()): string {
  const out = [`Since you were last here (${timeAgo(brief.lastSeenAt, now)})`]
  if (brief.hotTopics.length) {
    out.push('', `Hot topics: ${brief.hotTopics.length}`)
    for (const t of brief.hotTopics) {
      const label = t.kind === 'world' ? 'World/News' : t.kind === 'fun' ? 'Fun/Community' : 'Topic'
      const channels = [...new Set(t.videos.map((v) => v.channelTitle))].join(', ')
      out.push(`- [${label}] ${t.title}${t.gist ? `: ${t.gist}` : ''} (${channels})`)
    }
  }
  if (brief.cards.length === 0 && brief.hotTopics.length === 0) out.push('', 'Nothing new.')
  for (const card of brief.cards) {
    out.push('', `${card.title}: ${card.summary}`)
    for (const l of card.lines) out.push(`- ${l.text}${l.detail ? ` (${l.detail})` : ''}`)
    if (card.more > 0) out.push(`- …and ${card.more} more`)
  }
  return out.join('\n')
}
