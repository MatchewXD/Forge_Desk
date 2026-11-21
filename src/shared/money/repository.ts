// Node-only: MoneyRepository — all money reads/writes and rules. It works on an in-memory SQLite
// database that MoneyService loads from (and saves to) the encrypted money file after every change.
// Business rules live here so the app and the (optional, read-only) MCP summary agree.
import { DatabaseSync } from 'node:sqlite'
import {
  ACCOUNT_KINDS,
  CATEGORY_KINDS,
  DEFAULT_CATEGORIES,
  DEFERRED_NOTE_DEFAULT,
  INCOME_THRESHOLD_CENTS,
  RULE_MATCHES,
  SUB_FREQUENCIES,
  SUB_FREQUENCY_LABEL,
  UPCOMING_ALERT_DAYS,
  cleanCancelUrl,
  merchantKey,
  monthlyCost,
  normalizeSource,
  yearlyCost,
  weekStart,
  type AccountKind,
  type CategoryKind,
  type CategoryRule,
  type CsvImportResult,
  type CsvImportTarget,
  type IncomeProgress,
  type LoanPayment,
  type LoanSummary,
  type ManualAccountInput,
  type MoneyAccount,
  type MoneyCategory,
  type MoneyCheck,
  type MoneyTransaction,
  type MonthlySpending,
  type RuleMatch,
  type SortGroup,
  type SortUndo,
  type SpendingRow,
  type SubFrequency,
  type Subscription,
  type SubscriptionAlert,
  type SubscriptionGroup,
  type SubscriptionInput,
  type SubscriptionSuggestion,
  type SubscriptionsOverview,
  type TransactionPage,
  type TransactionQuery,
  type UpdateAccountInput,
  type UpdateSubscriptionInput
} from './model.ts'
import {
  FREQUENCY_RULES,
  addDays,
  belongsTo,
  detectRecurring,
  nextCharge,
  rollForward,
  type ChargeInput
} from './recurring.ts'
import type { ParsedCsv } from './csv.ts'
import type { SfinAccount } from './simplefin.ts'
import type { MoneySnapshot } from './store.ts'

/** 2 = subscriptions tables (Forge #212). An older Forge Desk refuses a newer file instead of dropping tables. */
export const MONEY_SCHEMA_VERSION = 2

export class MoneyError extends Error {}

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL CHECK (source IN ('simplefin','csv','manual')),
  ledger TEXT NOT NULL DEFAULT 'personal',
  external_id TEXT,
  org TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  balance_cents INTEGER,
  available_cents INTEGER,
  balance_date TEXT,
  payment_cents INTEGER,
  deferred INTEGER NOT NULL DEFAULT 0,
  deferred_note TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (source, external_id)
);
CREATE TABLE categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL DEFAULT 'expense',
  budget_cents INTEGER,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  posted_date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  description TEXT NOT NULL,
  payee TEXT,
  memo TEXT,
  source_key TEXT NOT NULL,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  categorized_by TEXT,
  imported_at TEXT NOT NULL
);
CREATE INDEX tx_account_date ON transactions (account_id, posted_date);
CREATE INDEX tx_source ON transactions (source_key);
CREATE INDEX tx_category ON transactions (category_id);
CREATE TABLE rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern TEXT NOT NULL,
  match TEXT NOT NULL,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  learned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (match, pattern)
);
CREATE TABLE subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  frequency TEXT NOT NULL,
  next_date TEXT,
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  account_label TEXT,
  category TEXT NOT NULL DEFAULT 'Other',
  origin TEXT NOT NULL DEFAULT 'manual',
  merchant TEXT,
  match_key TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  want_cancel INTEGER NOT NULL DEFAULT 0,
  cancel_url TEXT,
  cancel_note TEXT,
  notes TEXT,
  cancelled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE sub_dismissed (key TEXT PRIMARY KEY, name TEXT NOT NULL, dismissed_at TEXT NOT NULL);
CREATE TABLE sub_alert_acks (id TEXT PRIMARY KEY, acked_at TEXT NOT NULL);
`
/** Load order (parents first) */
const TABLES = ['meta', 'accounts', 'categories', 'transactions', 'rules', 'subscriptions', 'sub_dismissed', 'sub_alert_acks'] as const

type Row = Record<string, unknown>

function inferKind(name: string, balanceCents: number): AccountKind {
  const n = name.toLowerCase()
  if (/loan|auto|vehicle|mortgage|heloc/.test(n)) return 'loan'
  if (/credit|card|visa|mastercard|amex/.test(n)) return 'credit'
  if (/saving|money market/.test(n)) return 'savings'
  if (/checking|chk|share draft/.test(n)) return 'checking'
  return balanceCents < 0 ? 'credit' : 'other'
}

function toLocalDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function addMonths(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number)
  const target = new Date(y, m - 1 + n, 1)
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()
  target.setDate(Math.min(d, last))
  return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`
}

function daysBetween(a: string, b: string): number {
  const pa = a.split('-').map(Number)
  const pb = b.split('-').map(Number)
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86_400_000)
}

function mapAccount(r: Row): MoneyAccount {
  return {
    id: Number(r.id),
    source: r.source as MoneyAccount['source'],
    ledger: 'personal',
    externalId: (r.external_id as string | null) ?? null,
    org: (r.org as string | null) ?? null,
    name: String(r.name),
    kind: r.kind as AccountKind,
    currency: String(r.currency),
    balanceCents: r.balance_cents == null ? null : Number(r.balance_cents),
    availableCents: r.available_cents == null ? null : Number(r.available_cents),
    balanceDate: (r.balance_date as string | null) ?? null,
    paymentCents: r.payment_cents == null ? null : Number(r.payment_cents),
    deferred: Boolean(r.deferred),
    deferredNote: (r.deferred_note as string | null) ?? null,
    hidden: Boolean(r.hidden),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at)
  }
}

function mapTx(r: Row): MoneyTransaction {
  return {
    id: String(r.id),
    accountId: Number(r.account_id),
    accountName: String(r.account_name ?? ''),
    postedDate: String(r.posted_date),
    amountCents: Number(r.amount_cents),
    description: String(r.description),
    payee: (r.payee as string | null) ?? null,
    memo: (r.memo as string | null) ?? null,
    sourceKey: String(r.source_key),
    categoryId: r.category_id == null ? null : Number(r.category_id),
    categoryName: (r.category_name as string | null) ?? null,
    categorizedBy: (r.categorized_by as MoneyTransaction['categorizedBy']) ?? null,
    importedAt: String(r.imported_at)
  }
}

const TX_SELECT = `SELECT t.*, a.name AS account_name, c.name AS category_name
  FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id`

/** Spending = outflows on non-loan, visible accounts that are uncategorized or in an expense category. */
const SPEND_WHERE = `a.kind <> 'loan' AND a.hidden = 0 AND a.ledger = 'personal'
  AND (c.kind = 'expense' OR (t.category_id IS NULL AND t.amount_cents < 0))`

export interface RepoOptions {
  now?: () => Date
  /** Called after every change with a full snapshot (MoneyService encrypts + writes it). */
  onChange?: (snap: MoneySnapshot) => void
}

export class MoneyRepository {
  readonly db: DatabaseSync
  private now: () => Date
  private onChange: (snap: MoneySnapshot) => void

  constructor(snapshot: MoneySnapshot | null, opts: RepoOptions = {}) {
    this.now = opts.now ?? (() => new Date())
    this.onChange = opts.onChange ?? (() => {})
    this.db = new DatabaseSync(':memory:')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec(SCHEMA)
    if (snapshot) this.load(snapshot)
    else this.seed()
  }

  // ---------- persistence ----------

  private load(snap: MoneySnapshot): void {
    if (snap.version > MONEY_SCHEMA_VERSION) throw new MoneyError('The money data was written by a newer Forge Desk')
    this.db.exec('BEGIN')
    try {
      for (const table of TABLES) {
        const cols = (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
        for (const row of snap.tables[table] ?? []) {
          const keys = cols.filter((c) => c in row)
          if (!keys.length) continue
          this.db
            .prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
            .run(...keys.map((k) => row[k] as string | number | null))
        }
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  private seed(): void {
    DEFAULT_CATEGORIES.forEach((c, i) =>
      this.db.prepare('INSERT INTO categories (name, kind, sort_order) VALUES (?, ?, ?)').run(c.name, c.kind, i)
    )
    this.save()
  }

  snapshot(): MoneySnapshot {
    const tables: MoneySnapshot['tables'] = {}
    for (const t of TABLES) tables[t] = this.db.prepare(`SELECT * FROM ${t}`).all() as Row[]
    return { version: MONEY_SCHEMA_VERSION, tables }
  }

  private save(): void {
    this.onChange(this.snapshot())
  }

  /** Run fn in a transaction, then persist. */
  private write<T>(fn: () => T): T {
    this.db.exec('BEGIN')
    let out: T
    try {
      out = fn()
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    this.save()
    return out
  }

  private iso(): string {
    return this.now().toISOString()
  }

  today(): string {
    const d = this.now()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  // ---------- meta ----------

  getMeta(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
    return r?.value ?? null
  }

  setMeta(values: Record<string, string | null>): void {
    this.write(() => {
      for (const [k, v] of Object.entries(values)) {
        if (v == null) this.db.prepare('DELETE FROM meta WHERE key = ?').run(k)
        else this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v)
      }
    })
  }

  // ---------- accounts ----------

  listAccounts(): MoneyAccount[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM accounts ORDER BY hidden, CASE kind WHEN 'checking' THEN 0 WHEN 'savings' THEN 1 WHEN 'credit' THEN 2 WHEN 'loan' THEN 3 ELSE 4 END, name`
        )
        .all() as Row[]
    ).map(mapAccount)
  }

  getAccount(id: number): MoneyAccount {
    const r = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Row | undefined
    if (!r) throw new MoneyError(`No account ${id}`)
    return mapAccount(r)
  }

  createManualAccount(input: ManualAccountInput): MoneyAccount {
    const name = input.name?.trim()
    if (!name) throw new MoneyError('Give the account a name')
    const kind = input.kind ?? 'loan'
    if (!ACCOUNT_KINDS.includes(kind)) throw new MoneyError(`Unknown account kind: ${kind}`)
    const now = this.iso()
    const id = this.write(
      () =>
        this.db
          .prepare(
            `INSERT INTO accounts (source, name, kind, balance_cents, payment_cents, deferred, deferred_note, balance_date, created_at, updated_at)
             VALUES ('manual', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(name, kind, input.balanceCents ?? null, input.paymentCents ?? null, input.deferred ? 1 : 0, input.deferredNote ?? null, now, now, now)
          .lastInsertRowid
    )
    return this.getAccount(Number(id))
  }

  updateAccount(id: number, patch: UpdateAccountInput): MoneyAccount {
    const acc = this.getAccount(id)
    const sets: string[] = []
    const vals: (string | number | null)[] = []
    const set = (col: string, v: string | number | null): void => {
      sets.push(`${col} = ?`)
      vals.push(v)
    }
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new MoneyError('Give the account a name')
      set('name', patch.name.trim())
    }
    if (patch.kind !== undefined) {
      if (!ACCOUNT_KINDS.includes(patch.kind)) throw new MoneyError(`Unknown account kind: ${patch.kind}`)
      set('kind', patch.kind)
    }
    if (patch.balanceCents !== undefined) {
      if (acc.source === 'simplefin') throw new MoneyError('SimpleFIN balances come from the bank and can’t be edited')
      set('balance_cents', patch.balanceCents)
      set('balance_date', this.iso())
    }
    if (patch.paymentCents !== undefined) set('payment_cents', patch.paymentCents)
    if (patch.deferred !== undefined) set('deferred', patch.deferred ? 1 : 0)
    if (patch.deferredNote !== undefined) set('deferred_note', patch.deferredNote)
    if (patch.hidden !== undefined) set('hidden', patch.hidden ? 1 : 0)
    if (!sets.length) return acc
    set('updated_at', this.iso())
    this.write(() => this.db.prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id))
    return this.getAccount(id)
  }

  /** Delete a manual or CSV account and its transactions. SimpleFIN accounts are hidden instead. */
  deleteAccount(id: number): void {
    const acc = this.getAccount(id)
    if (acc.source === 'simplefin') throw new MoneyError('SimpleFIN accounts come back on the next refresh; hide it instead')
    this.write(() => this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id))
  }

  /** Store a SimpleFIN account set (business accounts must already be filtered out). */
  applySimplefin(accounts: SfinAccount[]): { added: number; updated: number } {
    const now = this.iso()
    let added = 0
    let updated = 0
    this.write(() => {
      for (const a of accounts) {
        const existing = this.db.prepare(`SELECT id FROM accounts WHERE source = 'simplefin' AND external_id = ?`).get(a.id) as
          | { id: number }
          | undefined
        const balanceDate = a.balanceDate ? new Date(a.balanceDate * 1000).toISOString() : now
        let accountId: number
        if (existing) {
          accountId = existing.id
          this.db
            .prepare(
              'UPDATE accounts SET org = ?, currency = ?, balance_cents = ?, available_cents = ?, balance_date = ?, updated_at = ? WHERE id = ?'
            )
            .run(a.orgName, a.currency, a.balanceCents, a.availableCents, balanceDate, now, accountId)
        } else {
          accountId = Number(
            this.db
              .prepare(
                `INSERT INTO accounts (source, external_id, org, name, kind, currency, balance_cents, available_cents, balance_date, created_at, updated_at)
                 VALUES ('simplefin', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .run(a.id, a.orgName, a.name, inferKind(a.name, a.balanceCents), a.currency, a.balanceCents, a.availableCents, balanceDate, now, now)
              .lastInsertRowid
          )
        }
        for (const t of a.transactions) {
          if (t.pending) continue // pending items change id/amount when they post
          const r = this.upsertTx(`sfin:${accountId}:${t.id}`, accountId, toLocalDate(t.posted), t.amountCents, t.description, t.payee, t.memo, now)
          if (r === 'added') added++
          else if (r === 'updated') updated++
        }
      }
      this.recategorize()
    })
    return { added, updated }
  }

  private upsertTx(
    id: string,
    accountId: number,
    date: string,
    amount: number,
    description: string,
    payee: string | null,
    memo: string | null,
    now: string
  ): 'added' | 'updated' | 'same' {
    const ex = this.db.prepare('SELECT posted_date, amount_cents, description, payee, memo FROM transactions WHERE id = ?').get(id) as Row | undefined
    if (!ex) {
      this.db
        .prepare(
          `INSERT INTO transactions (id, account_id, posted_date, amount_cents, description, payee, memo, source_key, imported_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, accountId, date, amount, description, payee, memo, normalizeSource(description, payee), now)
      return 'added'
    }
    if (ex.posted_date === date && ex.amount_cents === amount && ex.description === description && ex.payee === payee && ex.memo === memo) return 'same'
    this.db
      .prepare('UPDATE transactions SET posted_date = ?, amount_cents = ?, description = ?, payee = ?, memo = ?, source_key = ? WHERE id = ?')
      .run(date, amount, description, payee, memo, normalizeSource(description, payee), id)
    return 'updated'
  }

  // ---------- CSV import ----------

  importCsv(parsed: ParsedCsv, target: CsvImportTarget): CsvImportResult {
    const now = this.iso()
    return this.write(() => {
      let accountId: number
      if (target.accountId != null) {
        accountId = this.getAccount(target.accountId).id
      } else {
        const name = target.newAccountName?.trim()
        if (!name) throw new MoneyError('Choose an account or name a new one')
        const kind = target.newAccountKind ?? 'checking'
        if (!ACCOUNT_KINDS.includes(kind)) throw new MoneyError(`Unknown account kind: ${kind}`)
        accountId = Number(
          this.db
            .prepare(`INSERT INTO accounts (source, name, kind, created_at, updated_at) VALUES ('csv', ?, ?, ?, ?)`)
            .run(name, kind, now, now).lastInsertRowid
        )
      }
      // Identical lines in one file (two $5 coffees the same day) get #1, #2… so they stay
      // distinct, while re-importing the same (or an overlapping) file adds nothing.
      const seen = new Map<string, number>()
      let added = 0
      let duplicates = 0
      for (const r of parsed.rows) {
        const base = `${r.date}|${r.amountCents}|${r.description.toUpperCase().replace(/\s+/g, ' ')}`
        const n = (seen.get(base) ?? 0) + 1
        seen.set(base, n)
        const res = this.db
          .prepare(
            `INSERT OR IGNORE INTO transactions (id, account_id, posted_date, amount_cents, description, source_key, imported_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(`csv:${accountId}:${base}#${n}`, accountId, r.date, r.amountCents, r.description, normalizeSource(r.description), now)
        if (res.changes) added++
        else duplicates++
      }
      this.recategorize()
      return { accountId, format: parsed.format, added, duplicates, skipped: parsed.skipped }
    })
  }

  // ---------- transactions ----------

  queryTransactions(q: TransactionQuery = {}): TransactionPage {
    const where: string[] = []
    const vals: (string | number)[] = []
    if (q.search?.trim()) {
      const like = `%${q.search.trim().replace(/[%_]/g, (m) => '\\' + m)}%`
      where.push(`(t.description LIKE ? ESCAPE '\\' OR t.payee LIKE ? ESCAPE '\\' OR t.memo LIKE ? ESCAPE '\\' OR t.source_key LIKE ? ESCAPE '\\')`)
      vals.push(like, like, like, like)
    }
    if (q.accountId != null) {
      where.push('t.account_id = ?')
      vals.push(q.accountId)
    }
    if (q.category === 'uncategorized') where.push('t.category_id IS NULL')
    else if (q.category != null) {
      where.push('t.category_id = ?')
      vals.push(q.category)
    }
    if (q.from) {
      where.push('t.posted_date >= ?')
      vals.push(q.from)
    }
    if (q.to) {
      where.push('t.posted_date <= ?')
      vals.push(q.to)
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM transactions t ${w}`).get(...vals) as { n: number }
    ).n
    const limit = Math.min(Math.max(q.limit ?? 200, 1), 2000)
    const rows = this.db
      .prepare(`${TX_SELECT} ${w} ORDER BY t.posted_date DESC, t.imported_at DESC, t.id LIMIT ? OFFSET ?`)
      .all(...vals, limit, Math.max(q.offset ?? 0, 0)) as Row[]
    return { rows: rows.map(mapTx), total }
  }

  private getTx(id: string): MoneyTransaction {
    const r = this.db.prepare(`${TX_SELECT} WHERE t.id = ?`).get(id) as Row | undefined
    if (!r) throw new MoneyError('Transaction not found')
    return mapTx(r)
  }

  /**
   * Set one transaction's category by hand. With `learn` (default), a rule is saved for its
   * source, so other uncategorized transactions from the same source (and future ones) follow.
   */
  setTransactionCategory(id: string, categoryId: number | null, opts: { learn?: boolean } = {}): MoneyTransaction {
    const tx = this.getTx(id)
    if (categoryId != null) this.getCategory(categoryId)
    this.write(() => {
      this.db.prepare(`UPDATE transactions SET category_id = ?, categorized_by = 'manual' WHERE id = ?`).run(categoryId, id)
      if (categoryId != null && opts.learn !== false) {
        this.upsertRule(tx.sourceKey, 'source', categoryId, true)
        this.recategorize()
      }
    })
    return this.getTx(id)
  }

  uncategorizedCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE category_id IS NULL').get() as { n: number }).n
  }

  // ---------- categories ----------

  listCategories(): MoneyCategory[] {
    return (this.db.prepare('SELECT * FROM categories ORDER BY sort_order, name').all() as Row[]).map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      kind: r.kind as CategoryKind,
      budgetCents: r.budget_cents == null ? null : Number(r.budget_cents),
      sortOrder: Number(r.sort_order)
    }))
  }

  private getCategory(id: number): MoneyCategory {
    const c = this.listCategories().find((x) => x.id === id)
    if (!c) throw new MoneyError(`No category ${id}`)
    return c
  }

  createCategory(name: string, kind: CategoryKind = 'expense'): MoneyCategory {
    const n = name.trim()
    if (!n) throw new MoneyError('Give the category a name')
    if (!CATEGORY_KINDS.includes(kind)) throw new MoneyError(`Unknown category kind: ${kind}`)
    if (this.listCategories().some((c) => c.name.toLowerCase() === n.toLowerCase())) throw new MoneyError(`"${n}" already exists`)
    const max = (this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM categories').get() as { m: number }).m
    const id = this.write(() => this.db.prepare('INSERT INTO categories (name, kind, sort_order) VALUES (?, ?, ?)').run(n, kind, max + 1).lastInsertRowid)
    return this.getCategory(Number(id))
  }

  updateCategory(id: number, patch: { name?: string; kind?: CategoryKind; budgetCents?: number | null }): MoneyCategory {
    this.getCategory(id)
    this.write(() => {
      if (patch.name !== undefined) {
        const n = patch.name.trim()
        if (!n) throw new MoneyError('Give the category a name')
        if (this.listCategories().some((c) => c.id !== id && c.name.toLowerCase() === n.toLowerCase())) throw new MoneyError(`"${n}" already exists`)
        this.db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(n, id)
      }
      if (patch.kind !== undefined) {
        if (!CATEGORY_KINDS.includes(patch.kind)) throw new MoneyError(`Unknown category kind: ${patch.kind}`)
        this.db.prepare('UPDATE categories SET kind = ? WHERE id = ?').run(patch.kind, id)
      }
      if (patch.budgetCents !== undefined) {
        if (patch.budgetCents != null && patch.budgetCents < 0) throw new MoneyError('A budget can’t be negative')
        this.db.prepare('UPDATE categories SET budget_cents = ? WHERE id = ?').run(patch.budgetCents, id)
      }
    })
    return this.getCategory(id)
  }

  /** Its transactions become uncategorized and its rules are deleted. */
  deleteCategory(id: number): void {
    this.getCategory(id)
    this.write(() => {
      this.db.prepare('UPDATE transactions SET category_id = NULL, categorized_by = NULL WHERE category_id = ?').run(id)
      this.db.prepare('DELETE FROM categories WHERE id = ?').run(id)
      this.recategorize()
    })
  }

  // ---------- rules ----------

  listRules(): CategoryRule[] {
    const rows = this.db
      .prepare('SELECT r.*, c.name AS category_name FROM rules r JOIN categories c ON c.id = r.category_id ORDER BY r.pattern')
      .all() as Row[]
    const keys = (this.db.prepare('SELECT source_key, COUNT(*) AS n FROM transactions GROUP BY source_key').all() as {
      source_key: string
      n: number
    }[])
    return rows.map((r) => {
      const pattern = String(r.pattern)
      const match = r.match as RuleMatch
      const matchCount = keys
        .filter((k) => (match === 'source' ? k.source_key === pattern : k.source_key.includes(pattern)))
        .reduce((s, k) => s + k.n, 0)
      return {
        id: Number(r.id),
        pattern,
        match,
        categoryId: Number(r.category_id),
        categoryName: String(r.category_name),
        learned: Boolean(r.learned),
        createdAt: String(r.created_at),
        matchCount
      }
    })
  }

  private cleanPattern(p: string): string {
    const s = p.toUpperCase().replace(/\s+/g, ' ').trim()
    if (!s) throw new MoneyError('A rule needs some text to match')
    return s
  }

  private upsertRule(pattern: string, match: RuleMatch, categoryId: number, learned: boolean): void {
    this.db
      .prepare(
        `INSERT INTO rules (pattern, match, category_id, learned, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(match, pattern) DO UPDATE SET category_id = excluded.category_id, learned = excluded.learned`
      )
      .run(pattern, match, categoryId, learned ? 1 : 0, this.iso())
  }

  /** "Always categorize X as Y". */
  createRule(pattern: string, match: RuleMatch, categoryId: number): CategoryRule {
    if (!RULE_MATCHES.includes(match)) throw new MoneyError(`Unknown rule match: ${match}`)
    this.getCategory(categoryId)
    const p = this.cleanPattern(pattern)
    this.write(() => {
      this.upsertRule(p, match, categoryId, false)
      this.recategorize()
    })
    return this.listRules().find((r) => r.pattern === p && r.match === match)!
  }

  updateRule(id: number, patch: { pattern?: string; match?: RuleMatch; categoryId?: number }): CategoryRule {
    const cur = this.listRules().find((r) => r.id === id)
    if (!cur) throw new MoneyError(`No rule ${id}`)
    const pattern = patch.pattern !== undefined ? this.cleanPattern(patch.pattern) : cur.pattern
    const match = patch.match ?? cur.match
    if (!RULE_MATCHES.includes(match)) throw new MoneyError(`Unknown rule match: ${match}`)
    const categoryId = patch.categoryId ?? cur.categoryId
    this.getCategory(categoryId)
    const clash = this.listRules().find((r) => r.id !== id && r.pattern === pattern && r.match === match)
    if (clash) throw new MoneyError('Another rule already matches that text')
    this.write(() => {
      this.db.prepare('UPDATE rules SET pattern = ?, match = ?, category_id = ? WHERE id = ?').run(pattern, match, categoryId, id)
      this.recategorize()
    })
    return this.listRules().find((r) => r.id === id)!
  }

  deleteRule(id: number): void {
    this.write(() => {
      this.db.prepare('DELETE FROM rules WHERE id = ?').run(id)
      this.recategorize()
    })
  }

  /**
   * The category a source gets from the saved rules, or null. An exact source rule wins; otherwise
   * the longest matching "contains" rule. If two equally specific rules disagree, it's ambiguous
   * and stays uncategorized (Matt's rule: never guess).
   */
  private ruleMatcher(): (sourceKey: string) => number | null {
    const rules = this.db.prepare('SELECT pattern, match, category_id FROM rules').all() as {
      pattern: string
      match: RuleMatch
      category_id: number
    }[]
    const exact = new Map(rules.filter((r) => r.match === 'source').map((r) => [r.pattern, r.category_id]))
    const contains = rules.filter((r) => r.match === 'contains')
    return (key) => {
      const e = exact.get(key)
      if (e != null) return e
      const hits = contains.filter((r) => key.includes(r.pattern))
      if (!hits.length) return null
      const best = Math.max(...hits.map((h) => h.pattern.length))
      const cats = new Set(hits.filter((h) => h.pattern.length === best).map((h) => h.category_id))
      return cats.size === 1 ? [...cats][0] : null
    }
  }

  /** Re-apply rules to every transaction not categorized by hand. Call inside write(). */
  private recategorize(): void {
    const match = this.ruleMatcher()
    const rows = this.db
      .prepare(`SELECT id, source_key, category_id FROM transactions WHERE categorized_by IS NULL OR categorized_by = 'rule'`)
      .all() as { id: string; source_key: string; category_id: number | null }[]
    const upd = this.db.prepare('UPDATE transactions SET category_id = ?, categorized_by = ? WHERE id = ?')
    for (const r of rows) {
      const cat = match(r.source_key)
      if (cat !== r.category_id) upd.run(cat, cat == null ? null : 'rule', r.id)
    }
  }

  // ---------- Sort mode ----------

  /** Uncategorized transactions grouped by source, biggest groups (then largest totals) first. */
  sortGroups(): SortGroup[] {
    const rows = (this.db.prepare(`${TX_SELECT} WHERE t.category_id IS NULL ORDER BY t.posted_date DESC, t.id`).all() as Row[]).map(mapTx)
    const groups = new Map<string, MoneyTransaction[]>()
    for (const t of rows) {
      const g = groups.get(t.sourceKey) ?? []
      g.push(t)
      groups.set(t.sourceKey, g)
    }
    return [...groups]
      .map(([sourceKey, txs]) => ({
        sourceKey,
        label: txs[0].description,
        count: txs.length,
        totalCents: txs.reduce((s, t) => s + t.amountCents, 0),
        firstDate: txs[txs.length - 1].postedDate,
        lastDate: txs[0].postedDate,
        transactions: txs
      }))
      .sort((a, b) => b.count - a.count || Math.abs(b.totalCents) - Math.abs(a.totalCents) || a.sourceKey.localeCompare(b.sourceKey))
  }

  /** Categorize every uncategorized transaction from a source and save a rule for it. */
  sortGroup(sourceKey: string, categoryId: number): SortUndo {
    this.getCategory(categoryId)
    const ids = (this.db.prepare('SELECT id FROM transactions WHERE category_id IS NULL AND source_key = ?').all(sourceKey) as { id: string }[]).map(
      (r) => r.id
    )
    if (!ids.length) throw new MoneyError('Nothing left to sort from that source')
    const prev = this.db.prepare(`SELECT pattern, match, category_id, learned FROM rules WHERE match = 'source' AND pattern = ?`).get(sourceKey) as
      | { pattern: string; match: RuleMatch; category_id: number; learned: number }
      | undefined
    this.write(() => {
      this.upsertRule(sourceKey, 'source', categoryId, true)
      const upd = this.db.prepare(`UPDATE transactions SET category_id = ?, categorized_by = 'manual' WHERE id = ?`)
      for (const id of ids) upd.run(categoryId, id)
      this.recategorize()
    })
    return {
      sourceKey,
      transactionIds: ids,
      previousRule: prev ? { pattern: prev.pattern, match: prev.match, categoryId: prev.category_id, learned: Boolean(prev.learned) } : null
    }
  }

  undoSort(undo: SortUndo): void {
    this.write(() => {
      this.db.prepare(`DELETE FROM rules WHERE match = 'source' AND pattern = ?`).run(undo.sourceKey)
      if (undo.previousRule && this.db.prepare('SELECT 1 FROM categories WHERE id = ?').get(undo.previousRule.categoryId)) {
        this.upsertRule(undo.previousRule.pattern, undo.previousRule.match, undo.previousRule.categoryId, undo.previousRule.learned)
      }
      const upd = this.db.prepare('UPDATE transactions SET category_id = NULL, categorized_by = NULL WHERE id = ?')
      for (const id of undo.transactionIds) upd.run(id)
      this.recategorize()
    })
  }

  // ---------- summaries ----------

  monthlySpending(month: string = this.today().slice(0, 7)): MonthlySpending {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new MoneyError('Month must be YYYY-MM')
    const from = `${month}-01`
    const to = `${month}-31`
    const spent = this.db
      .prepare(
        `SELECT t.category_id AS id, -SUM(t.amount_cents) AS spent FROM transactions t
         JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
         WHERE ${SPEND_WHERE} AND t.posted_date BETWEEN ? AND ? GROUP BY t.category_id`
      )
      .all(from, to) as { id: number | null; spent: number }[]
    const byId = new Map(spent.map((s) => [s.id, s.spent]))
    const rows: SpendingRow[] = []
    for (const c of this.listCategories()) {
      if (c.kind !== 'expense') continue
      const s = byId.get(c.id) ?? 0
      if (s !== 0 || c.budgetCents != null) rows.push({ categoryId: c.id, name: c.name, spentCents: s, budgetCents: c.budgetCents })
    }
    const unc = byId.get(null) ?? 0
    if (unc) rows.push({ categoryId: null, name: 'Uncategorized', spentCents: unc, budgetCents: null })
    rows.sort((a, b) => b.spentCents - a.spentCents)
    const income = this.db
      .prepare(
        `SELECT COALESCE(SUM(t.amount_cents), 0) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id
         JOIN categories c ON c.id = t.category_id WHERE c.kind = 'income' AND a.hidden = 0 AND t.posted_date BETWEEN ? AND ?`
      )
      .get(from, to) as { n: number }
    return { month, rows, totalCents: rows.reduce((s, r) => s + r.spentCents, 0), incomeCents: income.n }
  }

  spentBetween(from: string, to: string): number {
    const r = this.db
      .prepare(
        `SELECT COALESCE(-SUM(t.amount_cents), 0) AS n FROM transactions t
         JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
         WHERE ${SPEND_WHERE} AND t.posted_date BETWEEN ? AND ?`
      )
      .get(from, to) as { n: number }
    return r.n
  }

  loanSummaries(today: string = this.today()): LoanSummary[] {
    return this.listAccounts()
      .filter((a) => a.kind === 'loan' && !a.hidden)
      .map((account) => {
        // Payments reduce what's owed, so they show up as money *into* the loan account.
        const payments: LoanPayment[] = (
          this.db
            .prepare('SELECT posted_date, amount_cents, description FROM transactions WHERE account_id = ? AND amount_cents > 0 ORDER BY posted_date DESC')
            .all(account.id) as Row[]
        ).map((r) => ({ date: String(r.posted_date), amountCents: Number(r.amount_cents), description: String(r.description) }))
        return {
          account,
          owedCents: account.balanceCents == null ? null : Math.abs(account.balanceCents),
          payments,
          nextPayment: this.nextPayment(account, payments, today)
        }
      })
  }

  private nextPayment(account: MoneyAccount, payments: LoanPayment[], today: string): LoanSummary['nextPayment'] {
    if (account.paymentCents != null && payments.length === 0) return { date: null, amountCents: account.paymentCents, estimated: false }
    if (payments.length === 0) return null
    const amount = account.paymentCents ?? payments[0].amountCents
    // Assume monthly if the history looks monthly (or there's only one payment so far).
    const gaps = payments.slice(0, 6).slice(1).map((p, i) => daysBetween(p.date, payments[i].date))
    const sorted = [...gaps].sort((a, b) => a - b)
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 30
    if (median < 20 || median > 40) return { date: null, amountCents: amount, estimated: true }
    let next = addMonths(payments[0].date, 1)
    while (next < today) next = addMonths(next, 1)
    return { date: next, amountCents: amount, estimated: true }
  }

  /** Monthly payments of loans that aren't deferred (deferred ones are never counted). */
  monthlyLoanPayments(loans: LoanSummary[] = this.loanSummaries()): number {
    return loans.filter((l) => !l.account.deferred && l.nextPayment).reduce((s, l) => s + l.nextPayment!.amountCents, 0)
  }

  incomeProgress(today: string = this.today()): IncomeProgress {
    const year = Number(today.slice(0, 4))
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(t.amount_cents), 0) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id
         JOIN categories c ON c.id = t.category_id
         WHERE c.kind = 'income' AND t.amount_cents > 0 AND a.hidden = 0 AND t.posted_date BETWEEN ? AND ?`
      )
      .get(`${year}-01-01`, today) as { n: number }
    const dayOfYear = daysBetween(`${year}-01-01`, today) + 1
    const daysInYear = daysBetween(`${year}-01-01`, `${year + 1}-01-01`)
    return {
      year,
      incomeCents: r.n,
      thresholdCents: INCOME_THRESHOLD_CENTS,
      projectedCents: Math.round((r.n * daysInYear) / Math.max(dayOfYear, 1))
    }
  }

  cashCents(): number {
    return this.listAccounts()
      .filter((a) => !a.hidden && (a.kind === 'checking' || a.kind === 'savings'))
      .reduce((s, a) => s + (a.balanceCents ?? 0), 0)
  }

  moneyCheck(today: string = this.today()): Omit<MoneyCheck, 'lastRefreshAt' | 'lastError'> {
    const ws = weekStart(today)
    return { available: true, weekStart: ws, spentThisWeekCents: this.spentBetween(ws, today), uncategorized: this.uncategorizedCount() }
  }

  // ---------- subscriptions & recurring payments (Forge #212) ----------

  /**
   * Outflows that can be recurring charges: the last ~13 months on visible, personal, non-loan
   * accounts, uncategorized or in a spending category (transfers, e.g. the checking-side loan
   * payment, and income never count). Amounts are positive (money out).
   */
  private recurringCharges(today: string): ChargeInput[] {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.posted_date, t.amount_cents, t.description, t.payee, t.account_id, a.name AS account_name, c.name AS category_name
         FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
         WHERE t.amount_cents < 0 AND a.kind <> 'loan' AND a.hidden = 0 AND a.ledger = 'personal'
           AND (c.kind IS NULL OR c.kind = 'expense') AND t.posted_date >= ? AND t.posted_date <= ?`
      )
      .all(addDays(today, -400), today) as Row[]
    return rows.map((r) => ({
      id: String(r.id),
      date: String(r.posted_date),
      amountCents: -Number(r.amount_cents),
      description: String(r.description),
      payee: (r.payee as string | null) ?? null,
      accountId: Number(r.account_id),
      accountName: String(r.account_name),
      categoryName: (r.category_name as string | null) ?? null
    }))
  }

  /** Latest transaction date per account: how far the bank data reaches (for "stopped charging"). */
  private latestDates(): Map<number, string> {
    const rows = this.db.prepare('SELECT account_id, MAX(posted_date) AS d FROM transactions GROUP BY account_id').all() as {
      account_id: number
      d: string
    }[]
    return new Map(rows.map((r) => [Number(r.account_id), String(r.d)]))
  }

  private buildSubscription(r: Row, charges: ChargeInput[], accounts: Map<number, MoneyAccount>, latest: Map<number, string>, today: string): Subscription {
    const frequency = r.frequency as SubFrequency
    const stored = Number(r.amount_cents)
    const merchant = (r.merchant as string | null) ?? null
    const status = r.status === 'cancelled' ? 'cancelled' : 'active'
    const linked = charges
      .filter((c) => belongsTo({ merchant, amountCents: stored }, c))
      .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id))
    let amountCents = stored
    let nextDate: string | null = null
    let stopped = false
    if (linked.length) {
      amountCents = linked[0].amountCents
      const expected = nextCharge(linked[0].date, frequency)
      const graceEnd = addDays(expected, FREQUENCY_RULES[frequency].graceDays)
      const dataUntil = latest.get(linked[0].accountId) ?? ''
      stopped = status === 'active' && today > graceEnd && dataUntil > graceEnd
      nextDate = expected
    } else if (r.next_date) {
      nextDate = rollForward(String(r.next_date), frequency, today)
    }
    const accountId = r.account_id == null ? null : Number(r.account_id)
    const accountLabel = (r.account_label as string | null) ?? null
    return {
      key: `sub:${r.id}`,
      id: Number(r.id),
      origin: r.origin === 'detected' ? 'detected' : 'manual',
      name: String(r.name),
      amountCents,
      frequency,
      nextDate: status === 'cancelled' ? null : nextDate,
      accountId,
      accountName: (accountId != null ? accounts.get(accountId)?.name : null) ?? accountLabel ?? linked[0]?.accountName ?? null,
      accountLabel,
      category: String(r.category),
      status,
      wantCancel: Boolean(r.want_cancel),
      cancelUrl: (r.cancel_url as string | null) ?? null,
      cancelNote: (r.cancel_note as string | null) ?? null,
      notes: (r.notes as string | null) ?? null,
      merchant,
      charges: linked.slice(0, 12).map((c) => ({ date: c.date, amountCents: c.amountCents, description: c.description })),
      monthlyCents: monthlyCost(amountCents, frequency),
      yearlyCents: yearlyCost(amountCents, frequency),
      excluded: false,
      excludedReason: null,
      stopped,
      cancelledAt: (r.cancelled_at as string | null) ?? null,
      createdAt: String(r.created_at)
    }
  }

  /** Loan accounts as recurring payments (the BECU car loan). Deferred loans are listed but never counted. */
  private loanSubscriptions(today: string): Subscription[] {
    const out: Subscription[] = []
    for (const l of this.loanSummaries(today)) {
      const a = l.account
      const amount = l.nextPayment?.amountCents ?? a.paymentCents ?? 0
      if (!a.deferred && !l.nextPayment) continue
      out.push({
        key: `loan:${a.id}`,
        id: null,
        origin: 'loan',
        name: a.name,
        amountCents: amount,
        frequency: 'monthly',
        nextDate: a.deferred ? null : (l.nextPayment?.date ?? null),
        accountId: a.id,
        accountName: a.org ? `${a.org} · ${a.name}` : a.name,
        accountLabel: null,
        category: 'Loans',
        status: 'active',
        wantCancel: false,
        cancelUrl: null,
        cancelNote: null,
        notes: null,
        merchant: null,
        charges: l.payments.slice(0, 12).map((p) => ({ date: p.date, amountCents: p.amountCents, description: p.description })),
        monthlyCents: a.deferred ? 0 : amount,
        yearlyCents: a.deferred ? 0 : amount * 12,
        excluded: a.deferred,
        excludedReason: a.deferred ? (a.deferredNote ?? DEFERRED_NOTE_DEFAULT) : null,
        stopped: false,
        cancelledAt: null,
        createdAt: null
      })
    }
    return out
  }

  /** Average monthly income over the last 3 full months (Income categories), null if none. */
  private monthlyIncome(today: string): number | null {
    const firstOfMonth = `${today.slice(0, 7)}-01`
    const from = addMonths(firstOfMonth, -3)
    const to = addDays(firstOfMonth, -1)
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(t.amount_cents), 0) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id
         JOIN categories c ON c.id = t.category_id
         WHERE c.kind = 'income' AND t.amount_cents > 0 AND a.hidden = 0 AND a.ledger = 'personal' AND t.posted_date BETWEEN ? AND ?`
      )
      .get(from, to) as { n: number }
    return r.n > 0 ? Math.round(r.n / 3) : null
  }

  /** Everything the Subscriptions tab shows. Read-only (works on the MCP server's read-only copy). */
  subscriptionsOverview(today: string = this.today()): SubscriptionsOverview {
    const charges = this.recurringCharges(today)
    const accounts = new Map(this.listAccounts().map((a) => [a.id, a]))
    const latest = this.latestDates()
    const rows = this.db.prepare('SELECT * FROM subscriptions ORDER BY name COLLATE NOCASE, id').all() as Row[]
    const stored = rows.map((r) => this.buildSubscription(r, charges, accounts, latest, today))
    const loans = this.loanSubscriptions(today)
    const active = [...stored.filter((s) => s.status === 'active'), ...loans].sort(
      (a, b) => Number(a.excluded) - Number(b.excluded) || (a.nextDate ?? '9999').localeCompare(b.nextDate ?? '9999') || a.name.localeCompare(b.name)
    )
    const cancelled = stored.filter((s) => s.status === 'cancelled')

    const dismissed = (this.db.prepare('SELECT key, name, dismissed_at FROM sub_dismissed ORDER BY dismissed_at DESC').all() as Row[]).map((r) => ({
      key: String(r.key),
      name: String(r.name),
      dismissedAt: String(r.dismissed_at)
    }))
    const dismissedKeys = new Set(dismissed.map((d) => d.key))
    const matchKeys = new Set(rows.map((r) => r.match_key as string | null).filter(Boolean))
    const loanAmounts = loans.filter((l) => !l.excluded && l.amountCents > 0).map((l) => l.amountCents)
    const suggestions = detectRecurring(charges, today).filter(
      (s) =>
        !dismissedKeys.has(s.key) &&
        !matchKeys.has(s.key) &&
        !stored.some((sub) => sub.merchant === s.merchant && belongsTo(sub, { description: s.merchant, amountCents: s.amountCents })) &&
        // The checking-side payment of a loan that's already listed from the loan account.
        !(s.frequency === 'monthly' && loanAmounts.some((a) => Math.abs(a - s.amountCents) <= a * 0.05))
    )

    const counted = active.filter((s) => !s.excluded)
    const monthly = counted.reduce((sum, s) => sum + s.monthlyCents, 0)
    const income = this.monthlyIncome(today)
    const group = (keyOf: (s: Subscription) => string): SubscriptionGroup[] => {
      const m = new Map<string, SubscriptionGroup>()
      for (const s of counted) {
        const k = keyOf(s)
        const g = m.get(k) ?? { name: k, count: 0, monthlyCents: 0 }
        g.count++
        g.monthlyCents += s.monthlyCents
        m.set(k, g)
      }
      return [...m.values()]
        .map((g) => ({ ...g, monthlyCents: Math.round(g.monthlyCents) }))
        .sort((a, b) => b.monthlyCents - a.monthlyCents || a.name.localeCompare(b.name))
    }

    return {
      today,
      active,
      cancelled,
      suggestions,
      alerts: this.buildAlerts(active, suggestions, today),
      totals: {
        count: counted.length,
        monthlyCents: Math.round(monthly),
        yearlyCents: Math.round(monthly * 12),
        monthlyIncomeCents: income,
        shareOfIncome: income ? monthly / income : null
      },
      byCategory: group((s) => s.category || 'Other'),
      byAccount: group((s) => s.accountName ?? 'No account'),
      dismissed
    }
  }

  private buildAlerts(active: Subscription[], suggestions: SubscriptionSuggestion[], today: string): SubscriptionAlert[] {
    const acked = new Set((this.db.prepare('SELECT id FROM sub_alert_acks').all() as { id: string }[]).map((r) => r.id))
    const soon = addDays(today, UPCOMING_ALERT_DAYS)
    const upcoming: SubscriptionAlert[] = []
    const other: SubscriptionAlert[] = []
    const day = (d: string): string => {
      const [y, m, dd] = d.split('-').map(Number)
      return new Date(y, m - 1, dd).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
    }
    for (const s of active) {
      if (s.excluded) continue
      if (s.nextDate && !s.stopped && s.nextDate >= today && s.nextDate <= soon) {
        const inDays = daysBetween(today, s.nextDate)
        upcoming.push({
          id: `upcoming:${s.key}:${s.nextDate}`,
          kind: 'upcoming',
          targetKey: s.key,
          name: s.name,
          text: `Charges ${inDays === 0 ? 'today' : inDays === 1 ? 'tomorrow' : `in ${inDays} days`} (${day(s.nextDate)})${s.accountName ? ` · ${s.accountName}` : ''}`,
          date: s.nextDate,
          amountCents: s.amountCents,
          previousAmountCents: null
        })
      }
      const [last, prev] = s.charges
      if (s.origin !== 'loan' && last && prev && last.amountCents - prev.amountCents >= Math.max(50, prev.amountCents * 0.01)) {
        if (addDays(last.date, 35) >= today) {
          other.push({
            id: `price:${s.key}:${last.date}`,
            kind: 'price',
            targetKey: s.key,
            name: s.name,
            text: `Price went up on ${day(last.date)}`,
            date: last.date,
            amountCents: last.amountCents,
            previousAmountCents: prev.amountCents
          })
        }
      }
      if (s.stopped && last && s.nextDate) {
        other.push({
          id: `stopped:${s.key}:${s.nextDate}`,
          kind: 'stopped',
          targetKey: s.key,
          name: s.name,
          text: `No charge since ${day(last.date)} (expected around ${day(s.nextDate)}). Cancelled?`,
          date: s.nextDate,
          amountCents: s.amountCents,
          previousAmountCents: null
        })
      }
    }
    for (const g of suggestions) {
      other.push({
        id: `new:${g.key}`,
        kind: 'new',
        targetKey: g.key,
        name: g.name,
        text: `New recurring charge: ${SUB_FREQUENCY_LABEL[g.frequency].toLowerCase()}, ${g.count} charges since ${day(g.firstDate)}`,
        date: g.lastDate,
        amountCents: g.amountCents,
        previousAmountCents: null
      })
    }
    upcoming.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''))
    return [...upcoming, ...other].filter((a) => a.kind === 'new' || !acked.has(a.id))
  }

  /** Alerts only (the Today screen). */
  subscriptionAlerts(today: string = this.today()): SubscriptionAlert[] {
    return this.subscriptionsOverview(today).alerts
  }

  private getSubscriptionRow(id: number): Row {
    const r = this.db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as Row | undefined
    if (!r) throw new MoneyError(`No subscription ${id}`)
    return r
  }

  getSubscription(id: number): Subscription {
    this.getSubscriptionRow(id)
    const s = this.subscriptionsOverview()
    const found = [...s.active, ...s.cancelled].find((x) => x.id === id)
    if (!found) throw new MoneyError(`No subscription ${id}`)
    return found
  }

  /** Validated column values for a subscription insert/update (only the fields given). */
  private subscriptionFields(input: Partial<SubscriptionInput>, isNew: boolean): Record<string, string | number | null> {
    const f: Record<string, string | number | null> = {}
    if (input.name !== undefined || isNew) {
      const name = input.name?.trim()
      if (!name) throw new MoneyError('Give the subscription a name')
      f.name = name
    }
    if (input.amountCents !== undefined || isNew) {
      const a = input.amountCents
      if (a == null || !Number.isInteger(a) || a <= 0) throw new MoneyError('Enter what one charge costs (more than $0)')
      f.amount_cents = a
    }
    if (input.frequency !== undefined || isNew) {
      if (!input.frequency || !SUB_FREQUENCIES.includes(input.frequency)) throw new MoneyError(`Unknown frequency: ${input.frequency}`)
      f.frequency = input.frequency
    }
    if (input.nextDate !== undefined) {
      if (input.nextDate && !/^\d{4}-\d{2}-\d{2}$/.test(input.nextDate)) throw new MoneyError('Next charge must be a date')
      f.next_date = input.nextDate || null
    }
    if (input.accountId !== undefined) {
      if (input.accountId != null) this.getAccount(input.accountId)
      f.account_id = input.accountId ?? null
    }
    if (input.accountLabel !== undefined) f.account_label = input.accountLabel?.trim() || null
    if (input.category !== undefined || isNew) f.category = input.category?.trim() || 'Other'
    if (input.notes !== undefined) f.notes = input.notes?.trim() || null
    if (input.cancelNote !== undefined) f.cancel_note = input.cancelNote?.trim() || null
    if (input.cancelUrl !== undefined) {
      const url = cleanCancelUrl(input.cancelUrl)
      if (input.cancelUrl?.trim() && !url) throw new MoneyError('The cancel link must be a web address (https://…)')
      f.cancel_url = url
    }
    if (input.merchant !== undefined) f.merchant = input.merchant?.trim() ? merchantKey(input.merchant) : null
    return f
  }

  /** Add a subscription by hand. Its bank charges are matched by the name (or `merchant`) once they show up. */
  addSubscription(input: SubscriptionInput): Subscription {
    const f = this.subscriptionFields(input, true)
    if (f.merchant === undefined || f.merchant === null) f.merchant = merchantKey(String(f.name))
    const now = this.iso()
    const all = { ...f, origin: 'manual', created_at: now, updated_at: now }
    const id = this.write(
      () =>
        this.db
          .prepare(`INSERT INTO subscriptions (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all).map(() => '?').join(', ')})`)
          .run(...Object.values(all)).lastInsertRowid
    )
    return this.getSubscription(Number(id))
  }

  updateSubscription(id: number, patch: UpdateSubscriptionInput): Subscription {
    const row = this.getSubscriptionRow(id)
    const f = this.subscriptionFields(patch, false)
    if (patch.wantCancel !== undefined) f.want_cancel = patch.wantCancel ? 1 : 0
    if (patch.status !== undefined) {
      if (patch.status !== 'active' && patch.status !== 'cancelled') throw new MoneyError(`Unknown status: ${patch.status}`)
      f.status = patch.status
      if (patch.status !== row.status) f.cancelled_at = patch.status === 'cancelled' ? this.iso() : null
      if (patch.status === 'cancelled') f.want_cancel = 0
    }
    if (!Object.keys(f).length) return this.getSubscription(id)
    f.updated_at = this.iso()
    this.write(() =>
      this.db.prepare(`UPDATE subscriptions SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(f), id)
    )
    return this.getSubscription(id)
  }

  deleteSubscription(id: number): void {
    this.getSubscriptionRow(id)
    this.write(() => this.db.prepare('DELETE FROM subscriptions WHERE id = ?').run(id))
  }

  /** "Yes, that's a subscription": store a suggestion (optionally with Matt's edits). */
  confirmSuggestion(key: string, overrides: Partial<SubscriptionInput> = {}): Subscription {
    const s = this.subscriptionsOverview().suggestions.find((x) => x.key === key)
    if (!s) throw new MoneyError('That suggestion is no longer there')
    const f = this.subscriptionFields(
      {
        name: s.name,
        amountCents: s.amountCents,
        frequency: s.frequency,
        nextDate: s.nextDate,
        accountId: s.accountId,
        category: s.category,
        ...overrides
      },
      true
    )
    const now = this.iso()
    const all = { ...f, merchant: s.merchant, match_key: s.key, origin: 'detected', created_at: now, updated_at: now }
    const id = this.write(
      () =>
        this.db
          .prepare(`INSERT INTO subscriptions (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all).map(() => '?').join(', ')})`)
          .run(...Object.values(all)).lastInsertRowid
    )
    return this.getSubscription(Number(id))
  }

  /** "Not a subscription": hide this suggestion for good (remembered by its key). */
  dismissSuggestion(key: string): void {
    if (!key) throw new MoneyError('No suggestion given')
    const s = this.subscriptionsOverview().suggestions.find((x) => x.key === key)
    this.write(() =>
      this.db
        .prepare('INSERT INTO sub_dismissed (key, name, dismissed_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
        .run(key, s?.name ?? key.split('|')[0], this.iso())
    )
  }

  /** Undo a dismissal (it is suggested again if it still looks recurring). */
  restoreSuggestion(key: string): void {
    this.write(() => this.db.prepare('DELETE FROM sub_dismissed WHERE key = ?').run(key))
  }

  /** "Got it" on an alert (upcoming / price / stopped). New-charge alerts go away by confirming or dismissing. */
  ackSubscriptionAlert(id: string): void {
    if (!id || id.startsWith('new:')) throw new MoneyError('Confirm or dismiss a new recurring charge instead')
    this.write(() =>
      this.db.prepare('INSERT INTO sub_alert_acks (id, acked_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING').run(id, this.iso())
    )
  }
}

