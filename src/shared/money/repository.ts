// Node-only: MoneyRepository — all money reads/writes and rules. It works on an in-memory SQLite
// database that MoneyService loads from (and saves to) the encrypted money file after every change.
// Business rules live here so the app and the (optional, read-only) MCP summary agree.
import { DatabaseSync } from 'node:sqlite'
import {
  ACCOUNT_KINDS,
  CATEGORY_KINDS,
  DEFAULT_CATEGORIES,
  INCOME_THRESHOLD_CENTS,
  RULE_MATCHES,
  normalizeSource,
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
  type TransactionPage,
  type TransactionQuery,
  type UpdateAccountInput
} from './model.ts'
import type { ParsedCsv } from './csv.ts'
import type { SfinAccount } from './simplefin.ts'
import type { MoneySnapshot } from './store.ts'

export const MONEY_SCHEMA_VERSION = 1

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
`
/** Load order (parents first) */
const TABLES = ['meta', 'accounts', 'categories', 'transactions', 'rules'] as const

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
}
