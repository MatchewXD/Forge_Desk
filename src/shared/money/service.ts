// Node-only: MoneyService — opens the encrypted money file, talks to SimpleFIN (read-only) and
// throttles refreshes. Used by the Electron main process; the MCP server uses it read-only
// (and only when Matt has turned AI access on).
import { existsSync } from 'node:fs'
import {
  AUTO_REFRESH_HOURS,
  MANUAL_REFRESH_MINUTES,
  type CsvImportResult,
  type CsvImportTarget,
  type MoneyCheck,
  type MoneyOverview,
  type MoneyStatus,
  type RefreshResult,
  type SubscriptionAlert,
  type SubscriptionsOverview
} from './model.ts'
import { MoneyError, MoneyRepository } from './repository.ts'
import { SECRET_ACCESS_URL, SECRET_DATA_KEY, WindowsCredentialStore, type SecretStore } from './secrets.ts'
import { claimAccessUrl, fetchAccountSet, fetchStartDate, isBusinessAccount, scrub, splitSimplefinErrors, type MoneyFetch } from './simplefin.ts'
import { defaultMoneyPath, deleteSnapshot, newDataKey, readSnapshot, writeSnapshot } from './store.ts'
import { parseBankCsv } from './csv.ts'

export interface MoneyServiceOptions {
  path?: string
  secrets?: SecretStore
  fetchImpl?: MoneyFetch
  now?: () => Date
  /** Tests only: allow a http://localhost mock SimpleFIN server */
  allowInsecureLocalhost?: boolean
  /** Never write the money file or create a key (the MCP server) */
  readOnly?: boolean
}

const AUTO_RETRY_MS = 60 * 60_000 // after a failed automatic refresh, wait an hour

export class MoneyService {
  readonly path: string
  private secrets: SecretStore
  private fetchImpl: MoneyFetch | undefined
  private now: () => Date
  private allowInsecureLocalhost: boolean
  private readOnly: boolean
  private repo: MoneyRepository | null = null
  private opening: Promise<MoneyRepository> | null = null
  private key: string | null = null
  private lockError: string | null = null
  private connected: boolean | null = null
  private refreshing: Promise<RefreshResult> | null = null

  constructor(opts: MoneyServiceOptions = {}) {
    this.path = opts.path ?? defaultMoneyPath()
    this.secrets = opts.secrets ?? new WindowsCredentialStore()
    this.fetchImpl = opts.fetchImpl
    this.now = opts.now ?? (() => new Date())
    this.allowInsecureLocalhost = Boolean(opts.allowInsecureLocalhost)
    this.readOnly = Boolean(opts.readOnly)
  }

  /** Is there any money data (or a connection) yet? Cheap; doesn't touch Credential Manager. */
  hasData(): boolean {
    return existsSync(this.path)
  }

  /** Decrypt and open the money data (creating an empty file + key on first use). */
  open(): Promise<MoneyRepository> {
    if (this.repo && !this.readOnly) return Promise.resolve(this.repo)
    this.opening ??= this.doOpen().finally(() => (this.opening = null))
    return this.opening
  }

  private async doOpen(): Promise<MoneyRepository> {
    try {
      this.key ??= await this.secrets.get(SECRET_DATA_KEY)
      const exists = existsSync(this.path)
      if (exists && !this.key) {
        throw new MoneyError(
          'The key for the money data is missing from Windows Credential Manager, so it can’t be decrypted. ' +
            'Reset the money data to start over (bank data comes back on the next SimpleFIN refresh).'
        )
      }
      if (!exists && this.readOnly) throw new MoneyError('There is no money data yet')
      if (!this.key) {
        this.key = newDataKey()
        await this.secrets.set(SECRET_DATA_KEY, this.key)
      }
      const key = this.key
      const snap = exists ? readSnapshot(this.path, key) : null
      const repo = new MoneyRepository(snap, {
        now: this.now,
        onChange: (s) => {
          if (this.readOnly) throw new MoneyError('Money data is read-only here')
          writeSnapshot(this.path, key, s)
        }
      })
      this.lockError = null
      if (!this.readOnly) this.repo = repo
      return repo
    } catch (e) {
      this.lockError = (e as Error).message
      throw e
    }
  }

  async isConnected(): Promise<boolean> {
    this.connected ??= Boolean(await this.secrets.get(SECRET_ACCESS_URL))
    return this.connected
  }

  async status(aiAccess: boolean): Promise<MoneyStatus> {
    let repo: MoneyRepository | null = null
    try {
      repo = await this.open()
    } catch {
      /* lockError is set */
    }
    const connected = await this.isConnected().catch(() => false)
    const lastAttemptAt = repo?.getMeta('lastAttemptAt') ?? null
    const manualAt = lastAttemptAt ? new Date(Date.parse(lastAttemptAt) + MANUAL_REFRESH_MINUTES * 60_000) : null
    let skipped: string[] = []
    try {
      skipped = JSON.parse(repo?.getMeta('skippedAccounts') ?? '[]') as string[]
    } catch {
      /* ignore */
    }
    return {
      unlocked: Boolean(repo),
      lockError: repo ? null : this.lockError,
      connected,
      lastRefreshAt: repo?.getMeta('lastRefreshAt') ?? null,
      lastAttemptAt,
      lastError: repo?.getMeta('lastError') ?? null,
      lastNotice: repo?.getMeta('lastNotice') ?? null,
      skippedAccounts: skipped,
      manualRefreshAt: manualAt && manualAt > this.now() ? manualAt.toISOString() : null,
      refreshing: Boolean(this.refreshing),
      aiAccess
    }
  }

  async overview(aiAccess: boolean): Promise<MoneyOverview> {
    const status = await this.status(aiAccess)
    if (!status.unlocked) {
      return { status, accounts: [], loans: [], categories: [], uncategorized: 0, monthlyLoanPaymentsCents: 0, cashCents: 0, income: null }
    }
    const repo = await this.open()
    const loans = repo.loanSummaries()
    const accounts = repo.listAccounts()
    return {
      status,
      accounts,
      loans,
      categories: repo.listCategories(),
      uncategorized: repo.uncategorizedCount(),
      monthlyLoanPaymentsCents: repo.monthlyLoanPayments(loans),
      cashCents: repo.cashCents(),
      income: accounts.some((a) => a.deferred && !a.hidden) ? repo.incomeProgress() : null
    }
  }

  /** Today screen card. Never creates the money file: returns available=false if there's none. */
  async check(): Promise<MoneyCheck> {
    const empty: MoneyCheck = { available: false, weekStart: '', spentThisWeekCents: 0, uncategorized: 0, lastRefreshAt: null, lastError: null }
    if (!this.repo && !this.hasData()) return empty
    try {
      const repo = await this.open()
      if (repo.listAccounts().length === 0) return empty
      return { ...repo.moneyCheck(), lastRefreshAt: repo.getMeta('lastRefreshAt'), lastError: repo.getMeta('lastError') }
    } catch {
      return empty
    }
  }

  /** Subscriptions tab (Forge #212). */
  async subscriptions(): Promise<SubscriptionsOverview> {
    return (await this.open()).subscriptionsOverview()
  }

  /** Today screen subscription alerts. Never creates the money file: [] if there's none. */
  async subscriptionAlerts(): Promise<SubscriptionAlert[]> {
    if (!this.repo && !this.hasData()) return []
    try {
      return (await this.open()).subscriptionAlerts()
    } catch {
      return []
    }
  }

  /** Claim a setup token, save the access URL in Credential Manager, then fetch. */
  async connect(setupToken: string): Promise<RefreshResult> {
    if (this.readOnly) throw new MoneyError('Read-only')
    await this.open()
    const accessUrl = await claimAccessUrl(setupToken, { fetchImpl: this.fetchImpl, allowInsecureLocalhost: this.allowInsecureLocalhost })
    await this.secrets.set(SECRET_ACCESS_URL, accessUrl)
    this.connected = true
    return this.refresh({ force: true })
  }

  /** Forget the access URL (the data stays). Revoke the app in SimpleFIN Bridge too. */
  async disconnect(): Promise<void> {
    await this.secrets.delete(SECRET_ACCESS_URL)
    this.connected = false
  }

  /**
   * Fetch from SimpleFIN. Manual refreshes are allowed once the last attempt is
   * MANUAL_REFRESH_MINUTES old (`force` skips that, used right after connecting).
   */
  refresh(opts: { force?: boolean } = {}): Promise<RefreshResult> {
    if (this.refreshing) return this.refreshing
    this.refreshing = this.doRefresh(opts).finally(() => (this.refreshing = null))
    return this.refreshing
  }

  private async doRefresh(opts: { force?: boolean }): Promise<RefreshResult> {
    if (this.readOnly) throw new MoneyError('Read-only')
    const repo = await this.open()
    const now = this.now()
    const last = repo.getMeta('lastAttemptAt')
    if (!opts.force && last && now.getTime() - Date.parse(last) < MANUAL_REFRESH_MINUTES * 60_000) {
      const mins = Math.ceil((Date.parse(last) + MANUAL_REFRESH_MINUTES * 60_000 - now.getTime()) / 60_000)
      throw new MoneyError(`Refreshed recently. SimpleFIN updates about once a day; try again in ${mins} min.`)
    }
    const accessUrl = await this.secrets.get(SECRET_ACCESS_URL)
    if (!accessUrl) {
      this.connected = false
      throw new MoneyError('Not connected to SimpleFIN')
    }
    repo.setMeta({ lastAttemptAt: now.toISOString() })
    try {
      const set = await fetchAccountSet(
        accessUrl,
        { startDate: fetchStartDate(now, repo.getMeta('lastRefreshAt')) },
        { fetchImpl: this.fetchImpl, allowInsecureLocalhost: this.allowInsecureLocalhost }
      )
      const personal = set.accounts.filter((a) => !isBusinessAccount(a))
      const skipped = set.accounts.filter((a) => isBusinessAccount(a)).map((a) => [a.orgName, a.name].filter(Boolean).join(' · '))
      const { added, updated } = repo.applySimplefin(personal)
      // Informational warnings (e.g. "date range … was capped") are notes, not a "Last problem".
      // A successful refresh replaces both, so an old notice clears itself.
      const { problems, notices } = splitSimplefinErrors(set.errors)
      repo.setMeta({
        lastRefreshAt: now.toISOString(),
        lastError: problems.length ? problems.join(' · ') : null,
        lastNotice: notices.length ? notices.join(' · ') : null,
        skippedAccounts: JSON.stringify(skipped)
      })
      return { accounts: personal.length, added, updated, skippedAccounts: skipped, errors: problems, notices }
    } catch (e) {
      repo.setMeta({ lastError: scrub((e as Error).message, accessUrl) })
      throw new MoneyError(scrub((e as Error).message, accessUrl))
    }
  }

  /** Refresh if connected and the last success is AUTO_REFRESH_HOURS old. Never throws. */
  async autoRefreshIfDue(): Promise<RefreshResult | null> {
    if (this.readOnly || this.refreshing) return null
    try {
      if (!(await this.isConnected())) return null
      const repo = await this.open()
      const now = this.now().getTime()
      const lastOk = repo.getMeta('lastRefreshAt')
      const lastTry = repo.getMeta('lastAttemptAt')
      if (lastOk && now - Date.parse(lastOk) < AUTO_REFRESH_HOURS * 3_600_000) return null
      if (lastTry && now - Date.parse(lastTry) < AUTO_RETRY_MS) return null
      return await this.refresh({ force: true })
    } catch {
      return null
    }
  }

  async importCsv(text: string, target: CsvImportTarget): Promise<CsvImportResult> {
    if (this.readOnly) throw new MoneyError('Read-only')
    const repo = await this.open()
    return repo.importCsv(parseBankCsv(text), target)
  }

  /** Delete the money file and its key (used when the key is lost). The SimpleFIN link stays. */
  async reset(): Promise<void> {
    if (this.readOnly) throw new MoneyError('Read-only')
    deleteSnapshot(this.path)
    await this.secrets.delete(SECRET_DATA_KEY)
    this.key = null
    this.repo = null
    this.lockError = null
  }
}
