// SimpleFIN Bridge client (https://www.simplefin.org/protocol.html). Read-only by design: the
// protocol has no way to move money, and this module only ever makes two kinds of request:
//   1. POST <claim URL>  (once, when connecting: turns the setup token into an access URL)
//   2. GET  <access URL>/accounts?start-date=…  (balances + transactions)
// The access URL contains credentials. It is passed in from Credential Manager, used for the
// request and never logged; error messages are scrubbed of it.
import { parseAmountToCents } from './model.ts'

export type MoneyFetch = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; statusText?: string; text(): Promise<string> }>

export class SimplefinError extends Error {}

export interface SimplefinOptions {
  fetchImpl?: MoneyFetch
  /** Allow http:// to localhost (tests with a mock server only) */
  allowInsecureLocalhost?: boolean
}

export interface SfinTransaction {
  id: string
  /** Unix seconds */
  posted: number
  amountCents: number
  description: string
  payee: string | null
  memo: string | null
  pending: boolean
}

export interface SfinAccount {
  id: string
  name: string
  currency: string
  balanceCents: number
  availableCents: number | null
  /** Unix seconds */
  balanceDate: number | null
  orgName: string | null
  orgDomain: string | null
  transactions: SfinTransaction[]
}

export interface SfinAccountSet {
  errors: string[]
  accounts: SfinAccount[]
}

const TIMEOUT_MS = 60_000
const DAY_MS = 86_400_000

/** SimpleFIN Bridge serves at most this many days per request; longer ranges are capped with a warning. */
export const SIMPLEFIN_MAX_DAYS = 90
/**
 * Days actually asked for: one day under the limit, so a start-date the Bridge rounds down to
 * midnight (in any time zone) or a small clock difference never pushes the range past 90 days.
 */
export const SIMPLEFIN_WINDOW_DAYS = SIMPLEFIN_MAX_DAYS - 1
/** Later refreshes re-fetch this many days before the last success (late-posting transactions). */
export const REFRESH_OVERLAP_DAYS = 14

/**
 * The `start-date` (unix seconds) for a fetch at `now`: the first fetch asks for the last
 * SIMPLEFIN_WINDOW_DAYS days; later ones from REFRESH_OVERLAP_DAYS before the last success, but
 * never further back than the window (a refresh after a long gap would otherwise be capped too).
 * Rounded up so flooring to whole seconds can't add time. No end-date is sent (the Bridge uses now).
 */
export function fetchStartDate(now: Date, lastSuccessIso: string | null): number {
  const earliest = now.getTime() - SIMPLEFIN_WINDOW_DAYS * DAY_MS
  const lastOk = lastSuccessIso ? Date.parse(lastSuccessIso) : NaN
  const start = Number.isFinite(lastOk) ? Math.max(earliest, Math.min(now.getTime(), lastOk) - REFRESH_OVERLAP_DAYS * DAY_MS) : earliest
  return Math.ceil(start / 1000)
}

/**
 * SimpleFIN reports some purely informational warnings in `errors` (e.g. "Requested date range
 * exceeds limit of 90 days and was capped."): the data still loaded, so they're notes, not problems.
 */
export function isInformationalNotice(message: string): boolean {
  return /date range\b.*\b(exceed|capped|limit)|\bwas capped\b/i.test(message)
}

/** Split SimpleFIN `errors` into real problems and informational notices. */
export function splitSimplefinErrors(errors: string[]): { problems: string[]; notices: string[] } {
  const problems: string[] = []
  const notices: string[] = []
  for (const e of errors) (isInformationalNotice(e) ? notices : problems).push(e)
  return { problems, notices }
}

function checkUrl(raw: string, what: string, opts: SimplefinOptions): URL {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new SimplefinError(`The ${what} is not a valid URL`)
  }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local && opts.allowInsecureLocalhost)) {
    throw new SimplefinError(`The ${what} must use https`)
  }
  return u
}

/** A setup token is the base64-encoded claim URL. */
export function decodeSetupToken(token: string, opts: SimplefinOptions = {}): string {
  const t = token.trim()
  if (!t) throw new SimplefinError('Paste the SimpleFIN setup token first')
  let decoded: string
  try {
    decoded = Buffer.from(t, 'base64').toString('utf8').trim()
  } catch {
    throw new SimplefinError('That does not look like a SimpleFIN setup token')
  }
  if (!/^https?:\/\//.test(decoded)) throw new SimplefinError('That does not look like a SimpleFIN setup token')
  return checkUrl(decoded, 'setup token', opts).toString()
}

/** Remove any credentials (and the whole access URL) from a message. */
export function scrub(message: string, secret?: string | null): string {
  let m = message
  if (secret) {
    m = m.split(secret).join('<access URL>')
    try {
      const u = new URL(secret)
      if (u.password) m = m.split(u.password).join('***')
      if (u.username) m = m.split(u.username).join('***')
    } catch {
      /* ignore */
    }
  }
  return m.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1***:***@')
}

/** Exchange a setup token for the access URL (one-time: SimpleFIN invalidates the token). */
export async function claimAccessUrl(token: string, opts: SimplefinOptions = {}): Promise<string> {
  const claimUrl = decodeSetupToken(token, opts)
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as MoneyFetch)
  let res
  try {
    res = await fetchImpl(claimUrl, { method: 'POST', headers: { 'Content-Length': '0' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (err) {
    throw new SimplefinError(`Couldn't reach SimpleFIN: ${scrub((err as Error).message)}`)
  }
  if (!res.ok) {
    throw new SimplefinError(
      res.status === 403
        ? 'SimpleFIN refused the setup token (it may already have been used). Create a new one and try again.'
        : `SimpleFIN claim failed (${res.status})`
    )
  }
  const accessUrl = (await res.text()).trim()
  const u = checkUrl(accessUrl, 'access URL', opts)
  if (!u.username || !u.password) throw new SimplefinError('SimpleFIN returned an access URL without credentials')
  return accessUrl
}

function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) ? n : null
}

function cents(v: unknown): number | null {
  if (typeof v === 'number') return Math.round(v * 100)
  if (typeof v === 'string' && v.trim()) {
    try {
      return parseAmountToCents(v)
    } catch {
      return null
    }
  }
  return null
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** Parse a SimpleFIN Account Set (tolerant of missing optional fields). */
export function parseAccountSet(body: unknown): SfinAccountSet {
  if (!body || typeof body !== 'object') throw new SimplefinError('SimpleFIN returned an unexpected response')
  const b = body as Record<string, unknown>
  const errors: string[] = []
  for (const e of Array.isArray(b.errors) ? b.errors : []) errors.push(typeof e === 'string' ? e : JSON.stringify(e))
  for (const e of Array.isArray(b.errlist) ? b.errlist : []) {
    const msg = e && typeof e === 'object' ? str((e as Record<string, unknown>).msg) : null
    if (msg && !errors.includes(msg)) errors.push(msg)
  }
  const accounts: SfinAccount[] = []
  for (const a of Array.isArray(b.accounts) ? b.accounts : []) {
    if (!a || typeof a !== 'object') continue
    const r = a as Record<string, unknown>
    const id = str(r.id)
    const balance = cents(r.balance)
    if (!id || balance == null) continue
    const org = (r.org && typeof r.org === 'object' ? r.org : {}) as Record<string, unknown>
    const txs: SfinTransaction[] = []
    for (const t of Array.isArray(r.transactions) ? r.transactions : []) {
      if (!t || typeof t !== 'object') continue
      const x = t as Record<string, unknown>
      const tid = str(x.id)
      const amount = cents(x.amount)
      const posted = num(x.posted) || num(x.transacted_at)
      if (!tid || amount == null || !posted) continue
      txs.push({
        id: tid,
        posted,
        amountCents: amount,
        description: str(x.description) ?? str(x.payee) ?? '(no description)',
        payee: str(x.payee),
        memo: str(x.memo),
        pending: x.pending === true
      })
    }
    accounts.push({
      id,
      name: str(r.name) ?? 'Account',
      currency: str(r.currency) ?? 'USD',
      balanceCents: balance,
      availableCents: cents(r['available-balance']),
      balanceDate: num(r['balance-date']),
      orgName: str(org.name),
      orgDomain: str(org.domain),
      transactions: txs
    })
  }
  return { errors, accounts }
}

/** GET <access URL>/accounts. startDate/endDate are unix seconds. */
export async function fetchAccountSet(
  accessUrl: string,
  range: { startDate: number; endDate?: number },
  opts: SimplefinOptions = {}
): Promise<SfinAccountSet> {
  const u = checkUrl(accessUrl, 'access URL', opts)
  const auth = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')
  u.username = ''
  u.password = ''
  const base = u.toString().replace(/\/+$/, '')
  const params = new URLSearchParams({ 'start-date': String(Math.floor(range.startDate)) })
  if (range.endDate) params.set('end-date', String(Math.floor(range.endDate)))
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as MoneyFetch)
  let res
  try {
    res = await fetchImpl(`${base}/accounts?${params}`, {
      method: 'GET',
      headers: { Authorization: auth, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
  } catch (err) {
    throw new SimplefinError(`Couldn't reach SimpleFIN: ${scrub((err as Error).message, accessUrl)}`)
  }
  if (res.status === 403) throw new SimplefinError('SimpleFIN denied access (the connection may have been revoked). Reconnect with a new setup token.')
  if (res.status === 402) throw new SimplefinError('SimpleFIN says payment is required on your Bridge account.')
  if (!res.ok) throw new SimplefinError(`SimpleFIN request failed (${res.status})`)
  let body: unknown
  try {
    body = JSON.parse(await res.text())
  } catch {
    throw new SimplefinError('SimpleFIN returned invalid JSON')
  }
  const set = parseAccountSet(body)
  return { ...set, errors: set.errors.map((e) => scrub(e, accessUrl)) }
}

/**
 * Business accounts never enter the personal ledger: Relay (Matt's business bank) is skipped by
 * institution name/domain or account name before anything is stored.
 */
export function isBusinessAccount(a: Pick<SfinAccount, 'name' | 'orgName' | 'orgDomain'>): boolean {
  const hay = [a.orgName, a.orgDomain, a.name].filter(Boolean).join(' ')
  return /\brelay\b|relayfi/i.test(hay)
}
