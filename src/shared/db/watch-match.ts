// Matching Patreon episodes to their YouTube versions (pure; no I/O).
// Based Camp posts the same show on both, sometimes days apart (Patreon early access), with
// slightly different titles ("[Patreon] …", "Early access: …"). A match is:
//   sure   - the Patreon copy is hidden; watch it on YouTube
//   unsure - both are listed, linked to each other, the YouTube one labelled as preferred
// No match: a Patreon-only episode.

export interface MatchEpisode {
  id: string
  title: string
  /** ISO timestamp */
  publishedAt: string
}

export interface EpisodeMatch {
  /** The YouTube video id */
  videoId: string
  sure: boolean
}

// Words that only say where or how a show was posted, plus very common filler words.
const NOISE = new Set([
  'patreon', 'exclusive', 'early', 'access', 'ad', 'free', 'adfree', 'uncut', 'bonus', 'full', 'episode', 'ep',
  'video', 'audio', 'podcast', 'version', 'based', 'camp', 'basedcamp', 'members', 'only', 'member',
  'the', 'a', 'an', 'and', 'of', 'to', 'in', 'on', 'for', 'is', 'with'
])

/** Lower-case, accents and punctuation gone, noise words dropped. */
export function titleTokens(title: string): string[] {
  return title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '' && !NOISE.has(w) && !/^(ep|e)\d+$/.test(w))
}

export function normalizeTitle(title: string): string {
  return titleTokens(title).join(' ')
}

/** Dice coefficient over the token sets, 0..1 (1 = same words). */
export function titleSimilarity(a: string, b: string): number {
  const ta = new Set(titleTokens(a))
  const tb = new Set(titleTokens(b))
  if (!ta.size || !tb.size) return 0
  let common = 0
  for (const t of ta) if (tb.has(t)) common++
  return (2 * common) / (ta.size + tb.size)
}

const DAY_MS = 86_400_000

/** How a Patreon/YouTube pair scores, or null when it's no match at all. */
export function scorePair(p: MatchEpisode, y: MatchEpisode): { sure: boolean; sim: number; days: number } | null {
  const days = Math.abs(Date.parse(p.publishedAt) - Date.parse(y.publishedAt)) / DAY_MS
  if (!Number.isFinite(days) || days > 45) return null
  const same = normalizeTitle(p.title) !== '' && normalizeTitle(p.title) === normalizeTitle(y.title)
  const sim = same ? 1 : titleSimilarity(p.title, y.title)
  if ((same && days <= 7) || (sim >= 0.8 && days <= 2)) return { sure: true, sim, days }
  if ((sim >= 0.5 && days <= 14) || (sim >= 0.9 && days <= 45)) return { sure: false, sim, days }
  return null
}

/**
 * Match Patreon episodes to YouTube videos of the same channel. Each video and each episode is
 * used at most once: sure matches first, then the most similar title, then the closest date.
 * Returns Patreon id -> match.
 */
export function matchEpisodes(patreon: MatchEpisode[], youtube: MatchEpisode[]): Map<string, EpisodeMatch> {
  const pairs: { p: string; y: string; sure: boolean; sim: number; days: number }[] = []
  for (const p of patreon) {
    for (const y of youtube) {
      const s = scorePair(p, y)
      if (s) pairs.push({ p: p.id, y: y.id, ...s })
    }
  }
  pairs.sort((a, b) => Number(b.sure) - Number(a.sure) || b.sim - a.sim || a.days - b.days || a.p.localeCompare(b.p))
  const out = new Map<string, EpisodeMatch>()
  const usedYoutube = new Set<string>()
  for (const pair of pairs) {
    if (out.has(pair.p) || usedYoutube.has(pair.y)) continue
    out.set(pair.p, { videoId: pair.y, sure: pair.sure })
    usedYoutube.add(pair.y)
  }
  return out
}
