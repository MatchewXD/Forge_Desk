// Money (personal finances): types, constants and pure helpers. Renderer-safe (no Node imports).
//
// Money data never lives in the task board database: it is kept in a separate, encrypted file
// (see store.ts) and only the Electron main process (and, if Matt turns it on, the MCP server's
// read-only summary) can open it.

/** Only 'personal' exists today. A business ledger (Relay) would get its own value and file later. */
export const LEDGERS = ['personal'] as const
export type Ledger = (typeof LEDGERS)[number]

export const ACCOUNT_KINDS = ['checking', 'savings', 'credit', 'loan', 'other'] as const
export type AccountKind = (typeof ACCOUNT_KINDS)[number]

/** Where an account's data comes from */
export const ACCOUNT_SOURCES = ['simplefin', 'csv', 'manual'] as const
export type AccountSource = (typeof ACCOUNT_SOURCES)[number]

export const CATEGORY_KINDS = ['expense', 'income', 'transfer'] as const
export type CategoryKind = (typeof CATEGORY_KINDS)[number]

export const RULE_MATCHES = ['source', 'contains'] as const
/** source = the normalized merchant/payee equals the pattern; contains = it contains the pattern */
export type RuleMatch = (typeof RULE_MATCHES)[number]

/** The student-loan deferral ends once yearly income reaches this (in cents). */
export const INCOME_THRESHOLD_CENTS = 60_000_00
export const DEFERRED_NOTE_DEFAULT = 'Deferred until income ≥ $60k/yr'

/** Automatic SimpleFIN refresh: at most every 6 hours (SimpleFIN data updates about once a day). */
export const AUTO_REFRESH_HOURS = 6
/** A manual refresh is allowed once the last attempt is at least this old. */
export const MANUAL_REFRESH_MINUTES = 15

export const DEFAULT_CATEGORIES: { name: string; kind: CategoryKind }[] = [
  { name: 'Groceries', kind: 'expense' },
  { name: 'Dining', kind: 'expense' },
  { name: 'Gas & Auto', kind: 'expense' },
  { name: 'Bills & Utilities', kind: 'expense' },
  { name: 'Housing', kind: 'expense' },
  { name: 'Subscriptions', kind: 'expense' },
  { name: 'Shopping', kind: 'expense' },
  { name: 'Health', kind: 'expense' },
  { name: 'Entertainment', kind: 'expense' },
  { name: 'Fees', kind: 'expense' },
  { name: 'Other', kind: 'expense' },
  { name: 'Income', kind: 'income' },
  { name: 'Transfer', kind: 'transfer' },
  { name: 'Loan Payment', kind: 'transfer' }
]

export interface MoneyAccount {
  id: number
  source: AccountSource
  ledger: Ledger
  /** SimpleFIN account id (never shown; only used to match refreshes) */
  externalId: string | null
  /** Institution name, e.g. "Wells Fargo" */
  org: string | null
  name: string
  kind: AccountKind
  currency: string
  /** Balance as the bank reports it, in cents. Loans/credit cards are usually negative (owed). */
  balanceCents: number | null
  availableCents: number | null
  /** When the bank says the balance is from (ISO) */
  balanceDate: string | null
  /** Manual monthly payment (manual loans without a feed), cents */
  paymentCents: number | null
  /** Deferred loan: shown with deferredNote, never counted in monthly payment totals */
  deferred: boolean
  deferredNote: string | null
  /** Hidden from the accounts list and totals (e.g. an account Matt doesn't care about) */
  hidden: boolean
  createdAt: string
  updatedAt: string
}

export interface MoneyCategory {
  id: number
  name: string
  kind: CategoryKind
  /** Optional monthly budget, cents (expense categories) */
  budgetCents: number | null
  sortOrder: number
}

export interface MoneyTransaction {
  /** Stable id: sfin:<account>:<id> or csv:<account>:<hash>:<n> (dedupe key) */
  id: string
  accountId: number
  accountName: string
  /** Local calendar date, YYYY-MM-DD */
  postedDate: string
  amountCents: number
  /** As the bank shows it, e.g. "HAGGEN #1234 BELLINGHAM WA" */
  description: string
  payee: string | null
  memo: string | null
  /** Normalized merchant/payee: what rules and the Sort groups match on */
  sourceKey: string
  categoryId: number | null
  categoryName: string | null
  /** How the category was set: by a saved rule or by hand. null = uncategorized */
  categorizedBy: 'rule' | 'manual' | null
  importedAt: string
}

export interface TransactionQuery {
  search?: string
  accountId?: number
  /** A category id, or 'uncategorized' */
  category?: number | 'uncategorized'
  /** Inclusive local dates */
  from?: string
  to?: string
  limit?: number
  offset?: number
}

export interface TransactionPage {
  rows: MoneyTransaction[]
  total: number
}

export interface CategoryRule {
  id: number
  pattern: string
  match: RuleMatch
  categoryId: number
  categoryName: string
  /** Saved automatically when Matt sorted/recategorized (vs typed in the Rules list) */
  learned: boolean
  createdAt: string
  /** Transactions currently categorized by this rule's pattern */
  matchCount: number
}

/** Uncategorized transactions from one source, for the Sort mode. */
export interface SortGroup {
  sourceKey: string
  /** The bank's description of the most recent transaction, e.g. "HAGGEN #1234 BELLINGHAM WA" */
  label: string
  count: number
  totalCents: number
  firstDate: string
  lastDate: string
  transactions: MoneyTransaction[]
}

/** What sortGroup() changed, so it can be undone. */
export interface SortUndo {
  sourceKey: string
  transactionIds: string[]
  /** The rule for this source before sorting (restored on undo), or null */
  previousRule: { pattern: string; match: RuleMatch; categoryId: number; learned: boolean } | null
}

export interface SpendingRow {
  categoryId: number | null
  name: string
  spentCents: number
  budgetCents: number | null
}

export interface MonthlySpending {
  /** YYYY-MM */
  month: string
  rows: SpendingRow[]
  totalCents: number
  incomeCents: number
}

export interface LoanPayment {
  date: string
  amountCents: number
  description: string
}

export interface LoanSummary {
  account: MoneyAccount
  /** Amount owed (positive), cents */
  owedCents: number | null
  payments: LoanPayment[]
  /** Estimated from the payment history (or the manual payment), null if unknown */
  nextPayment: { date: string | null; amountCents: number; estimated: boolean } | null
}

export interface IncomeProgress {
  year: number
  incomeCents: number
  thresholdCents: number
  /** Straight-line projection for the full year */
  projectedCents: number
}

export interface MoneyStatus {
  /** The encrypted data file is open */
  unlocked: boolean
  /** Why it couldn't be opened (e.g. key missing), if not unlocked */
  lockError: string | null
  /** A SimpleFIN access URL is saved in Windows Credential Manager */
  connected: boolean
  lastRefreshAt: string | null
  lastAttemptAt: string | null
  lastError: string | null
  /** Informational SimpleFIN warning from the last successful refresh (not a problem) */
  lastNotice: string | null
  /** Accounts SimpleFIN returned that were skipped as business (Relay) */
  skippedAccounts: string[]
  /** ISO time a manual refresh becomes possible again (null = now) */
  manualRefreshAt: string | null
  refreshing: boolean
  /** The MCP server may read money summaries (off by default) */
  aiAccess: boolean
}

export interface MoneyOverview {
  status: MoneyStatus
  accounts: MoneyAccount[]
  loans: LoanSummary[]
  categories: MoneyCategory[]
  uncategorized: number
  /** Monthly payments of loans that aren't deferred, cents */
  monthlyLoanPaymentsCents: number
  /** Cash in checking + savings, cents */
  cashCents: number
  /** Shown when a deferred loan exists */
  income: IncomeProgress | null
}

/** The small "Money check" card on the Today screen. */
export interface MoneyCheck {
  available: boolean
  weekStart: string
  spentThisWeekCents: number
  uncategorized: number
  lastRefreshAt: string | null
  lastError: string | null
}

export interface RefreshResult {
  accounts: number
  added: number
  updated: number
  skippedAccounts: string[]
  /** Real problems SimpleFIN reported (stored as lastError) */
  errors: string[]
  /** Informational SimpleFIN warnings (stored as lastNotice) */
  notices: string[]
}

export interface CsvImportResult {
  accountId: number
  format: string
  added: number
  duplicates: number
  skipped: number
}

export interface CsvImportTarget {
  accountId?: number
  /** Create a new CSV account with this name (when accountId is not given) */
  newAccountName?: string
  newAccountKind?: AccountKind
}

export interface ManualAccountInput {
  name: string
  kind?: AccountKind
  balanceCents?: number | null
  paymentCents?: number | null
  deferred?: boolean
  deferredNote?: string | null
}

export interface UpdateAccountInput {
  name?: string
  kind?: AccountKind
  /** Manual accounts only */
  balanceCents?: number | null
  paymentCents?: number | null
  deferred?: boolean
  deferredNote?: string | null
  hidden?: boolean
}

// ---------- pure helpers ----------

const NOISE_PREFIXES = [
  /^PURCHASE AUTHORIZED ON \d{1,2}\/\d{1,2}\s+/,
  /^RECURRING PAYMENT AUTHORIZED ON \d{1,2}\/\d{1,2}\s+/,
  /^RECURRING PAYMENT\s+/,
  /^PURCHASE RETURN AUTHORIZED ON \d{1,2}\/\d{1,2}\s+/,
  /^(POS|ACH|DEBIT CARD|CHECKCARD|CHECK CARD|DEBIT) (PURCHASE|DEBIT|WITHDRAWAL|PAYMENT)?\s*-?\s*/,
  /^POS\s+/,
  /^(SQ|TST|SP|PY|PP)\s?\*\s*/
]

/**
 * Normalized source (merchant/payee) used for rules and grouping: upper-case, without bank prefixes
 * ("PURCHASE AUTHORIZED ON 11/02"), card/reference numbers or any token containing digits.
 * "HAGGEN #1234 BELLINGHAM WA" -> "HAGGEN BELLINGHAM WA".
 */
export function normalizeSource(description: string, payee?: string | null): string {
  const base = (payee && payee.trim()) || description
  let s = base.toUpperCase().replace(/\s+/g, ' ').trim()
  for (let i = 0; i < 3; i++) for (const re of NOISE_PREFIXES) s = s.replace(re, '')
  s = s
    .replace(/\bCARD\s*\d{4}\b/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok && !/\d/.test(tok))
    .map((tok) => tok.replace(/^[#*\-.,:/]+|[#*\-.,:/]+$/g, ''))
    .filter(Boolean)
    .join(' ')
    .trim()
  return s || base.toUpperCase().trim()
}

/** Monday of the week containing `date` (YYYY-MM-DD). */
export function weekStart(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  const dt = new Date(y, m - 1, d)
  const back = (dt.getDay() + 6) % 7
  dt.setDate(dt.getDate() - back)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

/** "-1234" cents -> "-$12.34" */
export function formatCents(cents: number | null | undefined, opts: { sign?: boolean } = {}): string {
  if (cents == null) return '—'
  const neg = cents < 0
  const abs = Math.abs(cents)
  const s = `$${Math.floor(abs / 100).toLocaleString('en-US')}.${String(abs % 100).padStart(2, '0')}`
  return neg ? `-${s}` : opts.sign && cents > 0 ? `+${s}` : s
}

/** "12.34", "-1,234.5", "$5" -> cents. Throws on garbage. */
export function parseAmountToCents(input: string): number {
  const raw = input.trim().replace(/[$,\s]/g, '')
  const neg = /^\(.*\)$/.test(raw) || raw.startsWith('-')
  const body = raw.replace(/^[(-]+|\)$/g, '').replace(/^\+/, '')
  if (!/^\d*(\.\d+)?$/.test(body) || body === '' || body === '.') throw new Error(`Not an amount: "${input}"`)
  const [whole, frac = ''] = body.split('.')
  const cents = Number(whole || '0') * 100 + Number((frac + '00').slice(0, 2)) + (frac.length > 2 && Number(frac[2]) >= 5 ? 1 : 0)
  return neg ? -cents : cents
}

// ---------- subscriptions & recurring payments (Forge #212) ----------

export const SUB_FREQUENCIES = ['weekly', 'biweekly', 'monthly', 'quarterly', 'yearly'] as const
export type SubFrequency = (typeof SUB_FREQUENCIES)[number]

export const SUB_FREQUENCY_LABEL: Record<SubFrequency, string> = {
  weekly: 'Weekly',
  biweekly: 'Every 2 weeks',
  monthly: 'Monthly',
  quarterly: 'Every 3 months',
  yearly: 'Yearly'
}

/** Suggested subscription categories (free text is allowed too). */
export const SUBSCRIPTION_CATEGORIES = ['Entertainment', 'Software', 'Bills', 'Loans', 'Business tools', 'Health', 'Other'] as const

/** "Charge coming up" alerts: a charge from today to this many days ahead. */
export const UPCOMING_ALERT_DAYS = 3

/** Where a subscription came from: typed in, confirmed from a suggestion, or a loan account. */
export type SubscriptionOrigin = 'manual' | 'detected' | 'loan'

export interface SubscriptionCharge {
  date: string
  amountCents: number
  description: string
}

export interface Subscription {
  /** 'sub:<id>' for stored ones, 'loan:<accountId>' for loan payments */
  key: string
  /** Stored subscription id (null for a loan) */
  id: number | null
  origin: SubscriptionOrigin
  name: string
  /** What one charge costs (positive): the last bank charge when linked, else the entered amount */
  amountCents: number
  frequency: SubFrequency
  /** Next expected charge (local date), null if unknown */
  nextDate: string | null
  accountId: number | null
  /** Money account name, else the typed label (e.g. "Visa card"), else null */
  accountName: string | null
  accountLabel: string | null
  category: string
  status: 'active' | 'cancelled'
  wantCancel: boolean
  cancelUrl: string | null
  cancelNote: string | null
  notes: string | null
  /** Normalized merchant whose bank charges belong to this subscription (null = never linked) */
  merchant: string | null
  /** Bank charges found for it, newest first (at most 12) */
  charges: SubscriptionCharge[]
  /** Per-month and per-year cost (yearly ÷ 12, weekly × 52 ÷ 12), cents (may be fractional) */
  monthlyCents: number
  yearlyCents: number
  /** Left out of the totals (a deferred loan) */
  excluded: boolean
  excludedReason: string | null
  /** The expected charge is well overdue: maybe cancelled */
  stopped: boolean
  cancelledAt: string | null
  createdAt: string | null
}

export interface SubscriptionSuggestion {
  /** Stable key (merchant|frequency[#n]); dismissals are remembered by it */
  key: string
  name: string
  merchant: string
  frequency: SubFrequency
  /** Latest charge (positive) */
  amountCents: number
  previousAmountCents: number | null
  firstDate: string
  lastDate: string
  nextDate: string
  count: number
  accountId: number
  accountName: string
  category: string
  charges: SubscriptionCharge[]
}

export type SubscriptionAlertKind = 'upcoming' | 'price' | 'stopped' | 'new'

export interface SubscriptionAlert {
  /** Stable id (kind + what + date), used to remember "Got it" */
  id: string
  kind: SubscriptionAlertKind
  /** Subscription key ('sub:…' / 'loan:…') or the suggestion key for 'new' */
  targetKey: string
  name: string
  text: string
  date: string | null
  amountCents: number
  previousAmountCents: number | null
}

export interface SubscriptionGroup {
  name: string
  count: number
  monthlyCents: number
}

export interface SubscriptionTotals {
  count: number
  monthlyCents: number
  yearlyCents: number
  /** Average monthly income (Income categories, last 3 full months), null when there is none */
  monthlyIncomeCents: number | null
  /** monthlyCents / monthlyIncomeCents, null without income data */
  shareOfIncome: number | null
}

export interface SubscriptionsOverview {
  today: string
  active: Subscription[]
  cancelled: Subscription[]
  suggestions: SubscriptionSuggestion[]
  alerts: SubscriptionAlert[]
  totals: SubscriptionTotals
  byCategory: SubscriptionGroup[]
  byAccount: SubscriptionGroup[]
  dismissed: { key: string; name: string; dismissedAt: string }[]
}

export interface SubscriptionInput {
  name: string
  /** One charge, positive cents */
  amountCents: number
  frequency: SubFrequency
  nextDate?: string | null
  accountId?: number | null
  /** Free text when the card/account isn't in Money (e.g. "Visa card") */
  accountLabel?: string | null
  category?: string | null
  notes?: string | null
  cancelUrl?: string | null
  cancelNote?: string | null
  /** Bank merchant to match charges on; default derived from the name */
  merchant?: string | null
}

export interface UpdateSubscriptionInput extends Partial<SubscriptionInput> {
  wantCancel?: boolean
  status?: 'active' | 'cancelled'
}

/** Cost per month of one charge at this frequency (cents, unrounded): yearly ÷ 12, weekly × 52 ÷ 12. */
export function monthlyCost(amountCents: number, frequency: SubFrequency): number {
  switch (frequency) {
    case 'weekly':
      return (amountCents * 52) / 12
    case 'biweekly':
      return (amountCents * 26) / 12
    case 'monthly':
      return amountCents
    case 'quarterly':
      return amountCents / 3
    case 'yearly':
      return amountCents / 12
  }
}

/** Cost per year of one charge at this frequency (cents). */
export function yearlyCost(amountCents: number, frequency: SubFrequency): number {
  return monthlyCost(amountCents, frequency) * 12
}

const US_STATES = new Set(
  'AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' ')
)
const MERCHANT_NOISE = new Set(
  'WWW COM NET ORG INC LLC LTD CORP USA US THE HTTPS HTTP BILL BILLING ONLINE PMT PAYMENT PAYMENTS AUTOPAY RECURRING DEBIT PURCHASE ACH WEB PPD HELP'.split(' ')
)
/** First words too generic to name a merchant on their own ("APPLE BILL", "GOOGLE YOUTUBE"). */
const GENERIC_FIRST = new Set('CITY STATE BANK GOOGLE APPLE PAYPAL AMAZON AMZN MY ONE FIRST CHECK TRANSFER'.split(' '))

/**
 * The merchant behind a bank description, for recurring-charge detection. On top of
 * normalizeSource() it drops web domains, "INC"/"BILL"-style noise and a trailing state, then keeps
 * the first word (two when the first is short or generic): "NETFLIX.COM 866-579-7172 CA" and
 * "NETFLIX.COM LOS GATOS CA" are both "NETFLIX".
 */
export function merchantKey(description: string, payee?: string | null): string {
  // "PRIME*AB12C": split at the star first, so the reference number doesn't take the name with it.
  const base = normalizeSource(description.replace(/\*/g, '* '), payee?.replace(/\*/g, '* '))
  const s = base
    .replace(/^WWW\./, '')
    .replace(/\.(COM|NET|ORG|IO|TV|CO|APP|US)\b/g, ' ')
    .replace(/[*/\\.,'&]+/g, ' ')
  const tokens = s.split(/\s+/).filter((t) => t && /[A-Z]/.test(t) && !/\d/.test(t) && !MERCHANT_NOISE.has(t))
  if (tokens.length > 1 && US_STATES.has(tokens[tokens.length - 1])) tokens.pop()
  if (!tokens.length) return base
  if (tokens.length > 1 && (tokens[0].length <= 3 || GENERIC_FIRST.has(tokens[0]))) return `${tokens[0]} ${tokens[1]}`
  return tokens[0]
}

/** "NETFLIX" -> "Netflix", "GOOGLE YOUTUBE" -> "Google Youtube", "PSE PUGET" -> "PSE Puget" */
export function merchantName(key: string): string {
  return key
    .toLowerCase()
    .split(' ')
    .map((w) => (w.length <= 3 && !/[aeiouy]/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
}

/** Only http(s) cancel links are kept (they open in the default browser). "netflix.com/cancel" gets https://. */
export function cleanCancelUrl(url: string | null | undefined): string | null {
  const s = url?.trim()
  if (!s) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`
  try {
    const u = new URL(withScheme)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return u.toString()
  } catch {
    return null
  }
}
