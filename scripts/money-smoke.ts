// Tests for the Money module, in plain Node:
//   npm run test:money
// Uses a mock SimpleFIN server on 127.0.0.1, CSV fixtures, an in-memory secret store, a temp
// money file, and (Windows) a throwaway Credential Manager prefix that is deleted afterwards.
// Never contacts SimpleFIN and never touches the real money data or credentials.
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { openDatabase } from '../src/shared/db/index.ts'
import {
  INCOME_THRESHOLD_CENTS,
  MemorySecretStore,
  MoneyCryptoError,
  MoneyRepository,
  MoneyService,
  SECRET_ACCESS_URL,
  SECRET_DATA_KEY,
  WindowsCredentialStore,
  decodeSetupToken,
  decryptBlob,
  encryptBlob,
  formatCents,
  getMoneyAiAccess,
  REFRESH_OVERLAP_DAYS,
  SIMPLEFIN_MAX_DAYS,
  SIMPLEFIN_WINDOW_DAYS,
  fetchStartDate,
  isBusinessAccount,
  isInformationalNotice,
  normalizeSource,
  parseAmountToCents,
  parseBankCsv,
  scrub,
  setMoneyAiAccess,
  splitSimplefinErrors,
  weekStart
} from '../src/shared/money/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-money-'))
const fixtures = resolve(import.meta.dirname, 'fixtures/money')
const NOW = new Date(2026, 10, 19, 12, 0, 0) // Thu 19 Nov 2026, local
const unix = (y: number, m: number, d: number): number => Math.floor(new Date(y, m - 1, d, 12).getTime() / 1000)

// ---------- pure helpers ----------
assert.equal(normalizeSource('HAGGEN #1234 BELLINGHAM WA'), 'HAGGEN BELLINGHAM WA')
assert.equal(
  normalizeSource('PURCHASE AUTHORIZED ON 11/02 HAGGEN #1234 BELLINGHAM WA S386306123456789 CARD 4321'),
  'HAGGEN BELLINGHAM WA'
)
assert.equal(normalizeSource('SQ *BLUE BIRD COFFEE'), 'BLUE BIRD COFFEE')
assert.equal(normalizeSource('whatever', 'Netflix'), 'NETFLIX')
assert.equal(parseAmountToCents('-1,234.56'), -123456)
assert.equal(parseAmountToCents('$5'), 500)
assert.equal(parseAmountToCents('(12.30)'), -1230)
assert.throws(() => parseAmountToCents('abc'))
assert.equal(formatCents(-123456), '-$1,234.56')
assert.equal(weekStart('2026-11-19'), '2026-11-16')
assert.equal(weekStart('2026-11-16'), '2026-11-16')
assert.equal(weekStart('2026-11-22'), '2026-11-16')
assert.ok(isBusinessAccount({ name: 'Business Checking', orgName: 'Relay', orgDomain: 'relayfi.com' }))
assert.ok(!isBusinessAccount({ name: 'Everyday Checking', orgName: 'Wells Fargo', orgDomain: 'wellsfargo.com' }))
assert.equal(scrub('failed for https://user:pa55@bridge.example/simplefin'), 'failed for https://***:***@bridge.example/simplefin')

// ---------- SimpleFIN date window (Forge #214) ----------
{
  const DAY = 86_400_000
  const nowS = NOW.getTime() / 1000
  assert.equal(SIMPLEFIN_WINDOW_DAYS, 89)
  // First fetch: exactly 89 days back, never 90+ (an integer, rounded up, not down).
  const first = fetchStartDate(NOW, null)
  assert.ok(Number.isInteger(first))
  assert.equal(first, Math.ceil((NOW.getTime() - 89 * DAY) / 1000))
  assert.ok(nowS - first <= SIMPLEFIN_WINDOW_DAYS * 86_400)
  // Even if the Bridge rounds start-date down to midnight in any zone (< 24 h earlier), it stays within 90 days.
  assert.ok(nowS - (first - 86_400) <= SIMPLEFIN_MAX_DAYS * 86_400)
  // A fractional "now" can't push it past the window either.
  const odd = new Date(NOW.getTime() + 999)
  assert.ok(odd.getTime() / 1000 - fetchStartDate(odd, null) <= SIMPLEFIN_WINDOW_DAYS * 86_400)
  // Later refreshes: 14 days before the last success.
  const lastOk = new Date(NOW.getTime() - 2 * DAY).toISOString()
  assert.equal(fetchStartDate(NOW, lastOk), Math.ceil((Date.parse(lastOk) - REFRESH_OVERLAP_DAYS * DAY) / 1000))
  // …but after a long gap (or a corrupt timestamp) it's capped at the window, never > 90 days.
  assert.equal(fetchStartDate(NOW, new Date(NOW.getTime() - 200 * DAY).toISOString()), first)
  assert.equal(fetchStartDate(NOW, new Date(NOW.getTime() - 76 * DAY).toISOString()), first)
  assert.equal(fetchStartDate(NOW, 'not a date'), first)
  // A last success "in the future" (clock moved back) still starts 14 days before now, not later.
  assert.equal(fetchStartDate(NOW, new Date(NOW.getTime() + 5 * DAY).toISOString()), Math.ceil((NOW.getTime() - 14 * DAY) / 1000))
  // DST: the window is in absolute time, so a spring-forward / fall-back day in it changes nothing.
  const afterDst = new Date(2026, 2, 20, 12) // after US spring-forward on 8 Mar 2026
  assert.equal(afterDst.getTime() / 1000 - fetchStartDate(afterDst, null), 89 * 86_400)

  // Informational SimpleFIN warnings are notes, not problems.
  const cap = 'Requested date range exceeds limit of 90 days and was capped.'
  assert.ok(isInformationalNotice(cap))
  assert.ok(!isInformationalNotice('Connection to Wells Fargo may need attention. Log in to SimpleFIN Bridge to fix it.'))
  assert.ok(!isInformationalNotice('Authentication failed'))
  assert.deepEqual(splitSimplefinErrors([cap, 'Wells Fargo: login required']), { problems: ['Wells Fargo: login required'], notices: [cap] })
}

// ---------- encryption round trip ----------
{
  const key = randomBytes(32).toString('base64')
  const plain = Buffer.from('{"secret":"HAGGEN 54.21"}')
  const blob = encryptBlob(plain, key)
  assert.ok(!blob.includes(Buffer.from('HAGGEN')), 'ciphertext must not contain the plaintext')
  assert.deepEqual(decryptBlob(blob, key), plain)
  assert.throws(() => decryptBlob(blob, randomBytes(32).toString('base64')), MoneyCryptoError)
  const tampered = Buffer.from(blob)
  tampered[tampered.length - 1] ^= 1
  assert.throws(() => decryptBlob(tampered, key), MoneyCryptoError)
  assert.throws(() => decryptBlob(Buffer.from('not a money file at all, nope'), key), MoneyCryptoError)
}

// ---------- CSV parsing ----------
const wfCsv = readFileSync(join(fixtures, 'wellsfargo.csv'), 'utf8')
const becuCsv = readFileSync(join(fixtures, 'becu.csv'), 'utf8')
{
  const wf = parseBankCsv(wfCsv)
  assert.equal(wf.format, 'wellsfargo')
  assert.equal(wf.rows.length, 5)
  assert.deepEqual(wf.rows[0], {
    date: '2026-11-03',
    amountCents: -5421,
    description: 'PURCHASE AUTHORIZED ON 11/02 HAGGEN #1234 BELLINGHAM WA S386306123456789 CARD 4321'
  })
  const becu = parseBankCsv(becuCsv)
  assert.equal(becu.format, 'becu')
  assert.deepEqual(
    becu.rows.map((r) => r.amountCents),
    [41237, 41237, 41237, -3810]
  )
  const generic = parseBankCsv('Posted Date,Payee,Amount\n2026-11-01,Netflix,-15.49\n,bad,1\n')
  assert.equal(generic.format, 'generic')
  assert.equal(generic.rows.length, 1)
  assert.equal(generic.skipped, 1)
  assert.throws(() => parseBankCsv('foo,bar\n1,2\n'), /Unrecognized CSV/)
}

// ---------- mock SimpleFIN server ----------
const USER = 'demo-user'
const PASS = 'demo-pass-' + randomBytes(4).toString('hex')
const requests: { method: string; path: string; auth: string | undefined }[] = []
let claimed = false
let extraTx = false
let sfinErrors: string[] = []
const startDates: number[] = []
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? '/', 'http://x')
  requests.push({ method: req.method ?? '', path: url.pathname, auth: req.headers.authorization })
  if (req.method === 'POST' && url.pathname === '/claim/demo') {
    if (claimed) {
      res.writeHead(403).end('Forbidden')
      return
    }
    claimed = true
    const { port } = server.address() as { port: number }
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`http://${USER}:${PASS}@127.0.0.1:${port}/simplefin`)
    return
  }
  if (req.method === 'GET' && url.pathname === '/simplefin/accounts') {
    if (req.headers.authorization !== 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64')) {
      res.writeHead(403).end('Forbidden')
      return
    }
    assert.ok(Number(url.searchParams.get('start-date')) > 0)
    startDates.push(Number(url.searchParams.get('start-date')))
    const wfTx = [
      { id: 'wf1', posted: unix(2026, 11, 17), amount: '-54.21', description: 'HAGGEN #1234 BELLINGHAM WA' },
      { id: 'wf2', posted: unix(2026, 11, 12), amount: '-61.10', description: 'HAGGEN #1234 BELLINGHAM WA' },
      { id: 'wf3', posted: unix(2026, 11, 18), amount: '-15.49', description: 'NETFLIX.COM 866-579-7172 CA' },
      { id: 'wf4', posted: unix(2026, 11, 1), amount: '2150.00', description: 'ACME STUDIOS PAYROLL 261101' },
      { id: 'wf5', posted: unix(2026, 11, 16), amount: '-12.00', description: 'SQ *BLUE BIRD COFFEE' },
      { id: 'wfp', posted: unix(2026, 11, 19), amount: '-9.99', description: 'PENDING THING', pending: true }
    ]
    if (extraTx) wfTx.push({ id: 'wf6', posted: unix(2026, 11, 19), amount: '-33.00', description: 'HAGGEN #1234 BELLINGHAM WA' })
    const body = {
      errors: sfinErrors,
      accounts: [
        {
          org: { domain: 'wellsfargo.com', name: 'Wells Fargo', 'sfin-url': 'https://x' },
          id: 'ACT-wf-checking',
          name: 'Everyday Checking',
          currency: 'USD',
          balance: '2450.12',
          'available-balance': '2400.12',
          'balance-date': unix(2026, 11, 19),
          transactions: wfTx
        },
        {
          org: { domain: 'becu.org', name: 'BECU' },
          id: 'ACT-becu-auto',
          name: 'Auto Loan',
          currency: 'USD',
          balance: '-12345.67',
          'balance-date': unix(2026, 11, 19),
          transactions: [
            { id: 'b1', posted: unix(2026, 10, 15), amount: '412.37', description: 'LOAN PAYMENT' },
            { id: 'b2', posted: unix(2026, 9, 15), amount: '412.37', description: 'LOAN PAYMENT' },
            { id: 'b3', posted: unix(2026, 8, 15), amount: '412.37', description: 'LOAN PAYMENT' }
          ]
        },
        {
          org: { domain: 'relayfi.com', name: 'Relay' },
          id: 'ACT-relay',
          name: 'Business Checking',
          currency: 'USD',
          balance: '9999.00',
          transactions: [{ id: 'r1', posted: unix(2026, 11, 10), amount: '-500.00', description: 'BUSINESS STUFF' }]
        }
      ]
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    return
  }
  res.writeHead(404).end()
})
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
const port = (server.address() as { port: number }).port
const setupToken = Buffer.from(`http://127.0.0.1:${port}/claim/demo`).toString('base64')

const credPrefix = `ForgeDeskTest-${randomBytes(4).toString('hex')}`
let mcpClient: Client | null = null
try {
  // https only, except a localhost mock when explicitly allowed
  assert.throws(() => decodeSetupToken(setupToken), /https/)
  assert.throws(() => decodeSetupToken('not base64 !!'), /setup token/)
  assert.equal(decodeSetupToken(Buffer.from('https://bridge.example/claim/x').toString('base64')), 'https://bridge.example/claim/x')

  // ---------- connect + refresh ----------
  let clock = NOW
  const secrets = new MemorySecretStore()
  const moneyPath = join(dir, 'money.fdm')
  const svc = new MoneyService({ path: moneyPath, secrets, now: () => clock, allowInsecureLocalhost: true })

  assert.equal((await svc.check()).available, false, 'no data yet: Today card hidden')
  assert.equal(existsSync(moneyPath), false, 'check() must not create the money file')

  // SimpleFIN answers the first fetch with an informational "capped" warning (as the real Bridge did).
  sfinErrors = ['Requested date range exceeds limit of 90 days and was capped.']
  const first = await svc.connect(setupToken)
  assert.equal(first.accounts, 2, 'Relay is skipped')
  // The first fetch asked for 89 days (under the 90-day limit), with no end-date.
  assert.equal(NOW.getTime() / 1000 - startDates[0], 89 * 86_400)
  // The warning is a note, not a "Last problem".
  assert.deepEqual(first.errors, [])
  assert.deepEqual(first.notices, [sfinErrors[0]])
  {
    const st = await svc.status(false)
    assert.equal(st.lastError, null)
    assert.equal(st.lastNotice, sfinErrors[0])
    assert.equal((await svc.check()).lastError, null, 'no "SimpleFIN problem" on Today for a notice')
  }
  sfinErrors = []
  assert.deepEqual(first.skippedAccounts, ['Relay · Business Checking'])
  assert.equal(first.added, 8, 'pending transactions are skipped')
  assert.equal(await secrets.get(SECRET_ACCESS_URL), `http://${USER}:${PASS}@127.0.0.1:${port}/simplefin`)
  assert.ok(await secrets.get(SECRET_DATA_KEY))

  // Only the claim POST and GET /accounts were ever sent.
  assert.deepEqual(
    [...new Set(requests.map((r) => `${r.method} ${r.path}`))].sort(),
    ['GET /simplefin/accounts', 'POST /claim/demo']
  )
  // The access URL / credentials and money data never appear in the file on disk.
  const raw = readFileSync(moneyPath)
  for (const s of [PASS, USER, 'HAGGEN', 'Everyday Checking', '2450', 'Relay']) {
    assert.ok(!raw.includes(Buffer.from(s)), `money file must not contain "${s}" in plain text`)
  }

  const repo = await svc.open()
  const accounts = repo.listAccounts()
  assert.deepEqual(
    accounts.map((a) => [a.name, a.kind, a.balanceCents]),
    [
      ['Everyday Checking', 'checking', 245012],
      ['Auto Loan', 'loan', -1234567]
    ]
  )
  assert.ok(!accounts.some((a) => /relay/i.test(`${a.org} ${a.name}`)))

  // Manual refresh is throttled; a refresh after the window re-fetches without duplicates.
  await assert.rejects(svc.refresh(), /Refreshed recently/)
  clock = new Date(NOW.getTime() + 20 * 60_000)
  extraTx = true
  // A stale "capped" notice stored as lastError by an older build clears on the next successful refresh.
  repo.setMeta({ lastError: 'Requested date range exceeds limit of 90 days and was capped.' })
  const second = await svc.refresh()
  {
    const st = await svc.status(false)
    assert.equal(st.lastError, null, 'the old notice clears after the next successful refresh')
    assert.equal(st.lastNotice, null)
  }
  // Later refresh: 14 days before the last success.
  assert.equal(startDates.at(-1), Math.ceil((NOW.getTime() - 14 * 86_400_000) / 1000))
  // Real problems are still a "Last problem" (and on Today); a notice alongside goes to the note.
  sfinErrors = ['Wells Fargo: login required', 'Requested date range exceeds limit of 90 days and was capped.']
  const withProblem = await svc.refresh({ force: true })
  assert.deepEqual(withProblem.errors, ['Wells Fargo: login required'])
  assert.equal((await svc.status(false)).lastError, 'Wells Fargo: login required')
  assert.equal((await svc.check()).lastError, 'Wells Fargo: login required')
  sfinErrors = []
  await svc.refresh({ force: true })
  assert.equal((await svc.status(false)).lastError, null)
  assert.equal(second.added, 1)
  assert.equal(repo.queryTransactions().total, 9)
  // Auto refresh is not due yet (last success < 6h ago).
  assert.equal(await svc.autoRefreshIfDue(), null)

  // ---------- categorization: nothing is guessed ----------
  assert.equal(repo.uncategorizedCount(), 9)
  const cats = new Map(repo.listCategories().map((c) => [c.name, c.id]))
  const groups = repo.sortGroups()
  // Most transactions first, then the largest total: the two 3-transaction groups lead.
  assert.deepEqual(
    groups.map((g) => [g.sourceKey, g.count]),
    [
      ['LOAN PAYMENT', 3],
      ['HAGGEN BELLINGHAM WA', 3],
      ['ACME STUDIOS PAYROLL', 1],
      ['NETFLIX.COM CA', 1],
      ['BLUE BIRD COFFEE', 1]
    ]
  )
  const haggen = groups[1]
  assert.equal(haggen.totalCents, -14831)
  assert.equal(haggen.label, 'HAGGEN #1234 BELLINGHAM WA')
  assert.equal(haggen.firstDate, '2026-11-12')
  assert.equal(haggen.lastDate, '2026-11-19')
  assert.equal(haggen.transactions.length, 3)

  const undo = repo.sortGroup('HAGGEN BELLINGHAM WA', cats.get('Groceries')!)
  assert.equal(undo.transactionIds.length, 3)
  assert.equal(repo.uncategorizedCount(), 6)
  assert.ok(repo.listRules().some((r) => r.pattern === 'HAGGEN BELLINGHAM WA' && r.learned && r.matchCount === 3))
  repo.undoSort(undo)
  assert.equal(repo.uncategorizedCount(), 9)
  assert.equal(repo.listRules().length, 0)
  repo.sortGroup('HAGGEN BELLINGHAM WA', cats.get('Groceries')!)

  // Recategorizing one transaction learns a rule for its source…
  const netflix = repo.queryTransactions({ search: 'netflix' }).rows[0]
  assert.equal(netflix.sourceKey, 'NETFLIX.COM CA')
  repo.setTransactionCategory(netflix.id, cats.get('Subscriptions')!)
  const payroll = repo.queryTransactions({ search: 'payroll' }).rows[0]
  repo.setTransactionCategory(payroll.id, cats.get('Income')!)
  const loanPays = repo.queryTransactions({ search: 'loan payment' }).rows
  for (const t of loanPays) repo.setTransactionCategory(t.id, cats.get('Loan Payment')!, { learn: false })
  // …so new transactions from that source are sorted automatically on the next refresh.
  clock = new Date(NOW.getTime() + 7 * 3_600_000)
  extraTx = false
  const auto = await svc.autoRefreshIfDue()
  assert.ok(auto, 'auto refresh is due after 6h')
  assert.equal(repo.queryTransactions({ category: 'uncategorized' }).total, 1, 'only the coffee is left')

  // Contains-rules: the most specific wins; equally specific disagreeing rules = ambiguous = uncategorized.
  repo.createRule('blue bird', 'contains', cats.get('Dining')!)
  assert.equal(repo.uncategorizedCount(), 0)
  repo.createRule('coffee', 'contains', cats.get('Groceries')!)
  assert.equal(repo.queryTransactions({ search: 'blue bird' }).rows[0].categoryName, 'Dining', 'longer pattern wins')
  const r2 = repo.createRule('BIRD COFFEE', 'contains', cats.get('Shopping')!)
  const r3 = repo.createRule('BLUE BIRD', 'contains', cats.get('Dining')!) // same as before (upsert)
  assert.equal(r3.categoryName, 'Dining')
  repo.updateRule(r2.id, { pattern: 'BLUE COFFE' }) // no longer matches
  assert.equal(repo.queryTransactions({ search: 'blue bird' }).rows[0].categoryName, 'Dining')
  repo.updateRule(r2.id, { pattern: 'BIRD COFFEE' }) // 11 chars vs "BLUE BIRD" 9: Shopping wins
  assert.equal(repo.queryTransactions({ search: 'blue bird' }).rows[0].categoryName, 'Shopping')
  repo.createRule('UE BIRD COFF', 'contains', cats.get('Dining')!) // 12 chars: Dining
  repo.createRule('BLUE BIRD CO', 'contains', cats.get('Health')!) // 12 chars, different category: ambiguous
  assert.equal(repo.queryTransactions({ search: 'blue bird' }).rows[0].categoryId, null, 'ambiguous match stays uncategorized')
  for (const r of repo.listRules().filter((x) => x.match === 'contains')) repo.deleteRule(r.id)
  assert.equal(repo.uncategorizedCount(), 1, 'deleting rules un-sorts what they sorted (not manual ones)')
  repo.sortGroup('BLUE BIRD COFFEE', cats.get('Dining')!)

  // ---------- filters ----------
  const wfId = accounts[0].id
  assert.equal(repo.queryTransactions({ accountId: wfId, from: '2026-11-16', to: '2026-11-18' }).total, 3)
  assert.equal(repo.queryTransactions({ category: cats.get('Groceries')! }).total, 3)
  assert.equal(repo.queryTransactions({ search: '100%_' }).total, 0, 'LIKE wildcards are escaped')

  // ---------- spending, budgets, Money check ----------
  repo.updateCategory(cats.get('Groceries')!, { budgetCents: 400_00 })
  const spending = repo.monthlySpending('2026-11')
  assert.deepEqual(
    spending.rows.map((r) => [r.name, r.spentCents, r.budgetCents]),
    [
      ['Groceries', 14831, 40000],
      ['Subscriptions', 1549, null],
      ['Dining', 1200, null]
    ]
  )
  assert.equal(spending.incomeCents, 215000)
  const check = repo.moneyCheck('2026-11-19')
  assert.equal(check.weekStart, '2026-11-16')
  assert.equal(check.spentThisWeekCents, 5421 + 1549 + 1200 + 3300, 'Mon-today, loan account excluded')
  assert.equal(check.uncategorized, 0)
  const todayCard = await svc.check()
  assert.equal(todayCard.available, true)
  assert.equal(todayCard.uncategorized, 0)

  // ---------- car loan + deferred student loan ----------
  const [car] = repo.loanSummaries('2026-11-19')
  assert.equal(car.owedCents, 1234567)
  assert.deepEqual(
    car.payments.map((p) => p.date),
    ['2026-10-15', '2026-09-15', '2026-08-15']
  )
  assert.deepEqual(car.nextPayment, { date: '2026-12-15', amountCents: 41237, estimated: true }, 'monthly, rolled past today')
  assert.equal(repo.loanSummaries('2026-11-10')[0].nextPayment?.date, '2026-11-15')
  const student = repo.createManualAccount({
    name: 'Student loan',
    kind: 'loan',
    balanceCents: -28_500_00,
    paymentCents: 310_00,
    deferred: true,
    deferredNote: 'Deferred until income ≥ $60k/yr'
  })
  assert.equal(student.source, 'manual')
  const loans = repo.loanSummaries('2026-11-19')
  assert.equal(loans.length, 2)
  assert.equal(repo.monthlyLoanPayments(loans), 41237, 'deferred student loan is excluded from payment totals')
  repo.updateAccount(student.id, { balanceCents: -28_400_00 })
  assert.equal(repo.getAccount(student.id).balanceCents, -2840000)
  assert.throws(() => repo.updateAccount(accounts[0].id, { balanceCents: 1 }), /SimpleFIN balances/)
  const income = repo.incomeProgress('2026-11-19')
  assert.equal(income.incomeCents, 215000)
  assert.equal(income.thresholdCents, INCOME_THRESHOLD_CENTS)
  const ov = await svc.overview(false)
  assert.ok(ov.income, 'income vs $60k is shown when a deferred loan exists')
  assert.equal(ov.monthlyLoanPaymentsCents, 41237)
  assert.equal(ov.status.connected, true)
  assert.equal(ov.status.aiAccess, false)

  // ---------- CSV import + dedupe ----------
  const imp = await svc.importCsv(wfCsv, { newAccountName: 'WF Savings (CSV)', newAccountKind: 'checking' })
  assert.deepEqual([imp.format, imp.added, imp.duplicates], ['wellsfargo', 5, 0], 'two identical coffees both kept')
  const again = await svc.importCsv(wfCsv, { accountId: imp.accountId })
  assert.deepEqual([again.added, again.duplicates], [0, 5], 're-import adds nothing')
  const csvHaggen = repo.queryTransactions({ accountId: imp.accountId, search: 'haggen' }).rows
  assert.ok(csvHaggen.every((t) => t.categoryName === 'Groceries'), 'imported rows follow the saved rules')
  const becuImp = await svc.importCsv(becuCsv, { newAccountName: 'Old loan (CSV)', newAccountKind: 'loan' })
  assert.equal(becuImp.added, 4)
  assert.throws(() => repo.deleteAccount(accounts[0].id), /hide it instead/)
  repo.deleteAccount(becuImp.accountId)

  // ---------- persistence: reopen from the encrypted file ----------
  const svc2 = new MoneyService({ path: moneyPath, secrets, now: () => clock })
  const repo2 = await svc2.open()
  assert.equal(repo2.queryTransactions().total, repo.queryTransactions().total)
  assert.equal(repo2.listRules().length, repo.listRules().length)
  assert.equal(repo2.getAccount(student.id).deferredNote, 'Deferred until income ≥ $60k/yr')
  // A lost key locks the data (no silent re-creation); reset starts over.
  const lost = new MemorySecretStore()
  const svc3 = new MoneyService({ path: moneyPath, secrets: lost })
  await assert.rejects(svc3.open(), /key for the money data is missing/)
  assert.equal((await svc3.status(false)).unlocked, false)
  // Read-only mode never writes.
  const ro = new MoneyService({ path: moneyPath, secrets, readOnly: true })
  const roRepo = await ro.open()
  assert.throws(() => roRepo.createCategory('Nope'), /read-only/)
  await assert.rejects(ro.refresh(), /Read-only/)

  // ---------- disconnect ----------
  await svc.disconnect()
  assert.equal(await secrets.get(SECRET_ACCESS_URL), null)
  assert.equal((await svc.status(false)).connected, false)
  await assert.rejects(svc.refresh({ force: true }), /Not connected/)

  // ---------- AI access setting (task board DB) ----------
  const mainDbPath = join(dir, 'forge-desk.db')
  const mainDb = openDatabase(mainDbPath)
  assert.equal(getMoneyAiAccess(mainDb), false, 'off by default')
  mainDb.close()

  // ---------- MCP: no money tools unless turned on ----------
  const mcpTools = async (env: Record<string, string>): Promise<{ client: Client; tools: string[] }> => {
    const client = new Client({ name: 'money-smoke', version: '0.0.0' })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve(import.meta.dirname, '../src/mcp/server.ts')],
        env: { ...process.env, FORGE_DESK_DB: mainDbPath, FORGE_DESK_ASSET_ROOTS: join(dir, 'no-assets'), ...env } as Record<string, string>,
        stderr: 'ignore'
      })
    )
    return { client, tools: (await client.listTools()).tools.map((t) => t.name) }
  }
  {
    const { client, tools } = await mcpTools({ FORGE_DESK_MONEY_DB: moneyPath })
    assert.ok(tools.length > 5)
    assert.ok(!tools.some((t) => /money|account|transaction|balance/i.test(t)), `money tools exposed while disabled: ${tools}`)
    await client.close()
  }

  // ---------- Windows Credential Manager + MCP summary when enabled ----------
  if (process.platform === 'win32') {
    const cred = new WindowsCredentialStore(credPrefix)
    assert.equal(await cred.get('probe'), null)
    await cred.set('probe', 'héllo ✓ secret')
    assert.equal(await cred.get('probe'), 'héllo ✓ secret')
    assert.equal(await cred.delete('probe'), true)
    assert.equal(await cred.get('probe'), null)

    // A money file encrypted with a key held only in Credential Manager.
    const winPath = join(dir, 'money-win.fdm')
    const winSvc = new MoneyService({ path: winPath, secrets: cred, now: () => clock })
    const winRepo = await winSvc.open()
    winRepo.createManualAccount({ name: 'Student loan', kind: 'loan', balanceCents: -28_500_00, deferred: true, deferredNote: 'Deferred' })
    winRepo.createManualAccount({ name: 'Cash jar', kind: 'savings', balanceCents: 120_00 })
    assert.ok(await cred.get(SECRET_DATA_KEY))

    const db = openDatabase(mainDbPath)
    setMoneyAiAccess(db, true)
    db.close()
    const { client, tools } = await mcpTools({ FORGE_DESK_MONEY_DB: winPath, FORGE_DESK_CRED_PREFIX: credPrefix })
    mcpClient = client
    assert.deepEqual(tools.filter((t) => /money/.test(t)), ['get_money_summary'])
    const res = (await client.callTool({ name: 'get_money_summary', arguments: {} })) as { isError?: boolean; content: { text: string }[] }
    assert.ok(!res.isError, res.content[0]?.text)
    const summary = JSON.parse(res.content[0].text)
    assert.deepEqual(
      summary.accounts.map((a: { name: string; balance: string }) => [a.name, a.balance]),
      [
        ['Cash jar', '$120.00'],
        ['Student loan', '-$28,500.00']
      ]
    )
    assert.equal(summary.cash, '$120.00')
    assert.ok(!('transactions' in summary))
    // Turning it off takes effect immediately for a running server.
    const db2 = openDatabase(mainDbPath)
    setMoneyAiAccess(db2, false)
    db2.close()
    const off = (await client.callTool({ name: 'get_money_summary', arguments: {} })) as { isError?: boolean; content: { text: string }[] }
    assert.ok(off.isError && /turned off/.test(off.content[0].text))
    await client.close()
    mcpClient = null
  } else {
    console.log('(skipped Credential Manager checks: not Windows)')
  }

  // ---------- an empty repository seeds the default categories ----------
  const fresh = new MoneyRepository(null)
  assert.ok(fresh.listCategories().some((c) => c.name === 'Income' && c.kind === 'income'))

  console.log('money smoke test passed')
} finally {
  await mcpClient?.close().catch(() => {})
  server.close()
  if (process.platform === 'win32') {
    const cred = new WindowsCredentialStore(credPrefix)
    for (const n of ['probe', SECRET_DATA_KEY, SECRET_ACCESS_URL]) await cred.delete(n).catch(() => {})
  }
  rmSync(dir, { recursive: true, force: true })
}
