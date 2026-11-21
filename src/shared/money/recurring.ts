// Recurring-charge detection and subscription date maths (Forge #212). Pure: no Node imports, so it
// runs anywhere, but only MoneyRepository uses it (the renderer gets the results over IPC).
//
// Detection never decides anything by itself: what it finds is shown as "Suggested" until Matt
// confirms or dismisses it.
import {
  SUBSCRIPTION_CATEGORIES,
  merchantKey,
  merchantName,
  type SubFrequency,
  type SubscriptionCharge,
  type SubscriptionSuggestion
} from './model.ts'

// ---------- dates (local YYYY-MM-DD) ----------

function fmt(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function parse(date: string): Date {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y, m - 1, d)
}

export function addDays(date: string, n: number): string {
  const d = parse(date)
  d.setDate(d.getDate() + n)
  return fmt(d)
}

/** Month arithmetic that keeps the day, clamped to the month's end (Jan 31 + 1 month = Feb 28). */
export function addMonths(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number)
  const target = new Date(y, m - 1 + n, 1)
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()
  target.setDate(Math.min(d, last))
  return fmt(target)
}

export function daysBetween(a: string, b: string): number {
  const pa = a.split('-').map(Number)
  const pb = b.split('-').map(Number)
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86_400_000)
}

/** One interval after `date`. */
export function nextCharge(date: string, frequency: SubFrequency): string {
  switch (frequency) {
    case 'weekly':
      return addDays(date, 7)
    case 'biweekly':
      return addDays(date, 14)
    case 'monthly':
      return addMonths(date, 1)
    case 'quarterly':
      return addMonths(date, 3)
    case 'yearly':
      return addMonths(date, 12)
  }
}

/** Step `date` forward by the frequency until it is on or after `today` (manual subscriptions keep charging). */
export function rollForward(date: string, frequency: SubFrequency, today: string): string {
  let d = date
  for (let i = 0; d < today && i < 2000; i++) d = nextCharge(d, frequency)
  return d
}

// ---------- detection ----------

/** Gap (days) that counts as one interval, the fewest charges to call it recurring, and the grace before "stopped". */
export const FREQUENCY_RULES: Record<SubFrequency, { min: number; max: number; minCount: number; graceDays: number; days: number }> = {
  weekly: { min: 5, max: 9, minCount: 4, graceDays: 4, days: 7 },
  biweekly: { min: 12, max: 17, minCount: 3, graceDays: 5, days: 14 },
  monthly: { min: 25, max: 36, minCount: 3, graceDays: 10, days: 30 },
  quarterly: { min: 80, max: 100, minCount: 2, graceDays: 20, days: 91 },
  yearly: { min: 340, max: 390, minCount: 2, graceDays: 30, days: 365 }
}

/** A bank outflow considered for detection (amount positive = money out). */
export interface ChargeInput {
  id: string
  date: string
  amountCents: number
  description: string
  payee?: string | null
  accountId: number
  accountName: string
  /** Money category name, if any (used only to suggest a subscription category) */
  categoryName?: string | null
}

/** Charges in one amount cluster may differ by up to 40% + $2 (price changes, variable bills). */
export function similarAmount(base: number, amount: number): boolean {
  return amount <= base * 1.4 + 200 && amount >= (base - 200) / 1.4
}

const KNOWN_CATEGORY: Record<string, string> = {
  NETFLIX: 'Entertainment',
  HULU: 'Entertainment',
  SPOTIFY: 'Entertainment',
  DISNEY: 'Entertainment',
  'GOOGLE YOUTUBE': 'Entertainment',
  YOUTUBE: 'Entertainment',
  HBO: 'Entertainment',
  MAX: 'Entertainment',
  PARAMOUNT: 'Entertainment',
  PEACOCK: 'Entertainment',
  CRUNCHYROLL: 'Entertainment',
  TWITCH: 'Entertainment',
  PATREON: 'Entertainment',
  AUDIBLE: 'Entertainment',
  XBOX: 'Entertainment',
  PLAYSTATION: 'Entertainment',
  STEAM: 'Entertainment',
  ADOBE: 'Software',
  MSFT: 'Software',
  MICROSOFT: 'Software',
  DROPBOX: 'Software',
  GITHUB: 'Software',
  OPENAI: 'Software',
  ANTHROPIC: 'Software',
  CLAUDE: 'Software',
  NOTION: 'Software',
  JETBRAINS: 'Software',
  MIDJOURNEY: 'Software',
  'GOOGLE GSUITE': 'Software',
  'APPLE ICLOUD': 'Software'
}

/** A subscription category to pre-fill: known merchants, else the transaction's Money category. */
export function suggestCategory(merchant: string, categoryName?: string | null): string {
  if (KNOWN_CATEGORY[merchant]) return KNOWN_CATEGORY[merchant]
  const c = (categoryName ?? '').trim()
  if (!c) return 'Other'
  const direct = SUBSCRIPTION_CATEGORIES.find((s) => s.toLowerCase() === c.toLowerCase())
  if (direct) return direct
  if (/bill|utilit|housing|rent|phone|internet|insurance/i.test(c)) return 'Bills'
  if (/loan/i.test(c)) return 'Loans'
  if (/entertain|stream|game/i.test(c)) return 'Entertainment'
  if (/health|gym|fitness/i.test(c)) return 'Health'
  return 'Other'
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  if (!s.length) return 0
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** Which frequency (if any) a list of date gaps fits. */
export function classifyGaps(gaps: number[], count: number): SubFrequency | null {
  if (!gaps.length) return null
  const m = median(gaps)
  for (const f of Object.keys(FREQUENCY_RULES) as SubFrequency[]) {
    const r = FREQUENCY_RULES[f]
    if (m < r.min || m > r.max || count < r.minCount) continue
    // A missed charge (a gap of about two intervals) is allowed; anything else must fit the interval.
    const fits = gaps.filter((g) => (g >= r.min && g <= r.max) || (g >= r.min * 2 && g <= r.max * 2)).length
    const exact = gaps.filter((g) => g >= r.min && g <= r.max).length
    if (fits / gaps.length >= 0.75 && exact >= Math.max(1, r.minCount - 1)) return f
  }
  return null
}

/** For weekly/biweekly, most charges must cost (nearly) the same: shops you visit weekly don't count. */
function stableAmounts(amounts: number[]): boolean {
  const m = median(amounts)
  const close = amounts.filter((a) => Math.abs(a - m) <= Math.max(m * 0.03, 50)).length
  return close / amounts.length >= 0.6
}

/**
 * Find recurring charges: the same merchant (merchantKey), a similar amount, at a regular interval
 * (weekly, every 2 weeks, monthly, every 3 months, yearly). Only ones still going are returned (the
 * last charge is at most 1.5 intervals + a week ago). Newest-first charges per suggestion.
 */
export function detectRecurring(charges: ChargeInput[], today: string): SubscriptionSuggestion[] {
  const byMerchant = new Map<string, ChargeInput[]>()
  for (const c of charges) {
    if (c.amountCents <= 0) continue
    const m = merchantKey(c.description, c.payee)
    const list = byMerchant.get(m) ?? []
    list.push(c)
    byMerchant.set(m, list)
  }
  const out: SubscriptionSuggestion[] = []
  for (const [merchant, list] of byMerchant) {
    // Cluster by amount (two subscriptions at one merchant stay apart; a price rise stays together).
    const byAmount = [...list].sort((a, b) => a.amountCents - b.amountCents)
    const clusters: ChargeInput[][] = []
    for (const c of byAmount) {
      const cur = clusters[clusters.length - 1]
      if (cur && similarAmount(cur[0].amountCents, c.amountCents)) cur.push(c)
      else clusters.push([c])
    }
    const found: SubscriptionSuggestion[] = []
    for (const cluster of clusters) {
      const byDate = [...cluster].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
      // Two charges the same day aren't two periods (a refund-and-recharge, a split payment).
      const dated: ChargeInput[] = []
      for (const c of byDate) if (!dated.length || dated[dated.length - 1].date !== c.date) dated.push(c)
      if (dated.length < 2) continue
      const gaps = dated.slice(1).map((c, i) => daysBetween(dated[i].date, c.date))
      const freq = classifyGaps(gaps, dated.length)
      if (!freq) continue
      if ((freq === 'weekly' || freq === 'biweekly') && !stableAmounts(dated.map((c) => c.amountCents))) continue
      const r = FREQUENCY_RULES[freq]
      const last = dated[dated.length - 1]
      if (daysBetween(last.date, today) > r.days * 1.5 + 7) continue // stopped a while ago
      const prev = dated.length > 1 ? dated[dated.length - 2] : null
      const newestFirst = [...dated].reverse()
      found.push({
        key: `${merchant}|${freq}`,
        name: merchantName(merchant),
        merchant,
        frequency: freq,
        amountCents: last.amountCents,
        previousAmountCents: prev ? prev.amountCents : null,
        firstDate: dated[0].date,
        lastDate: last.date,
        nextDate: rollForward(nextCharge(last.date, freq), freq, today),
        count: dated.length,
        accountId: last.accountId,
        accountName: last.accountName,
        category: suggestCategory(merchant, newestFirst.find((c) => c.categoryName)?.categoryName),
        charges: newestFirst.slice(0, 12).map<SubscriptionCharge>((c) => ({ date: c.date, amountCents: c.amountCents, description: c.description }))
      })
    }
    // Same merchant + frequency twice (two plans): number them by amount so keys stay stable.
    const seen = new Map<string, number>()
    for (const s of found.sort((a, b) => a.amountCents - b.amountCents)) {
      const n = (seen.get(s.key) ?? 0) + 1
      seen.set(s.key, n)
      if (n > 1) s.key = `${s.key}#${n}`
    }
    out.push(...found)
  }
  return out.sort((a, b) => b.lastDate.localeCompare(a.lastDate) || a.name.localeCompare(b.name))
}

/** Is this charge one of a linked subscription's (same merchant, amount within half to double)? */
export function belongsTo(sub: { merchant: string | null; amountCents: number }, charge: { description: string; payee?: string | null; amountCents: number }): boolean {
  if (!sub.merchant || charge.amountCents <= 0) return false
  if (merchantKey(charge.description, charge.payee) !== sub.merchant) return false
  return charge.amountCents >= sub.amountCents / 2 && charge.amountCents <= sub.amountCents * 2
}
