// Subscriptions & recurring payments (Forge #212), in plain Node (part of `npm run test:money`):
// merchant normalization, recurring-charge detection (intervals, amount drift, noise), the
// monthly/yearly total maths, dismiss memory across a save/reload, confirm/manual entries, loans
// (deferred excluded), alerts, the cancel helper, and the read-only AI summary. In-memory only:
// never touches the real money data or Credential Manager.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MemorySecretStore,
  MoneyRepository,
  MoneyService,
  addDays,
  addMonths,
  classifyGaps,
  cleanCancelUrl,
  detectRecurring,
  merchantKey,
  merchantName,
  moneySummaryForAi,
  monthlyCost,
  rollForward,
  yearlyCost,
  type ChargeInput,
  type CsvRow
} from '../src/shared/money/index.ts'

const NOW = new Date(2026, 10, 21, 12, 0, 0) // Sat 21 Nov 2026, local
const TODAY = '2026-11-21'

// ---------- merchant normalization ----------
assert.equal(merchantKey('NETFLIX.COM 866-579-7172 CA'), 'NETFLIX')
assert.equal(merchantKey('NETFLIX.COM LOS GATOS CA'), 'NETFLIX')
assert.equal(merchantKey('PURCHASE AUTHORIZED ON 11/02 NETFLIX.COM 866-579-7172 CA S386306123456789 CARD 4321'), 'NETFLIX')
assert.equal(merchantKey('RECURRING PAYMENT AUTHORIZED ON 10/14 Netflix.com Los Gatos CA'), 'NETFLIX')
assert.equal(merchantKey('whatever', 'Netflix'), 'NETFLIX')
assert.equal(merchantKey('SPOTIFY USA'), 'SPOTIFY')
assert.equal(merchantKey('Spotify P2A3B4C5D6 Stockholm'), 'SPOTIFY')
assert.equal(merchantKey('SQ *HULU 877-8244858 CA'), 'HULU')
assert.equal(merchantKey('GOOGLE *YouTubePremium g.co/helppay#'), 'GOOGLE YOUTUBEPREMIUM')
assert.equal(merchantKey('APPLE.COM/BILL 866-712-7753 CA'), 'APPLE')
assert.equal(merchantKey('ADOBE *CREATIVE CLD 408-536-6000 CA'), 'ADOBE')
assert.equal(merchantKey('PSE PUGET SOUND ENER 888-225-5773 WA'), 'PSE PUGET')
assert.equal(merchantName('NETFLIX'), 'Netflix')
assert.equal(merchantName('TJ MAXX'), 'TJ Maxx')
assert.equal(cleanCancelUrl('netflix.com/cancelplan'), 'https://netflix.com/cancelplan')
assert.equal(cleanCancelUrl('https://www.spotify.com/account'), 'https://www.spotify.com/account')
assert.equal(cleanCancelUrl('javascript:alert(1)'), null)
assert.equal(cleanCancelUrl('  '), null)

// ---------- monthly / yearly maths ----------
assert.equal(monthlyCost(1000, 'monthly'), 1000)
assert.equal(monthlyCost(12000, 'yearly'), 1000) // yearly ÷ 12
assert.equal(Math.round(monthlyCost(1000, 'weekly')), 4333) // weekly × 52 ÷ 12 = 43.33
assert.equal(Math.round(monthlyCost(1000, 'biweekly')), 2167) // × 26 ÷ 12
assert.equal(Math.round(monthlyCost(3000, 'quarterly')), 1000)
assert.equal(yearlyCost(1000, 'weekly'), 52000)
assert.equal(yearlyCost(1549, 'monthly'), 18588)

// ---------- dates ----------
assert.equal(addMonths('2026-01-31', 1), '2026-02-28')
assert.equal(addDays('2026-11-28', 7), '2026-12-05')
assert.equal(rollForward('2026-09-05', 'monthly', TODAY), '2026-12-05')
assert.equal(rollForward('2026-11-21', 'weekly', TODAY), '2026-11-21')

// ---------- interval classification ----------
assert.equal(classifyGaps([30, 31, 30], 4), 'monthly')
assert.equal(classifyGaps([30, 61, 31], 4), 'monthly', 'a missed month is still monthly')
assert.equal(classifyGaps([7, 7, 7], 4), 'weekly')
assert.equal(classifyGaps([7, 7], 3), null, 'weekly needs 4 charges')
assert.equal(classifyGaps([14, 14], 3), 'biweekly')
assert.equal(classifyGaps([365], 2), 'yearly')
assert.equal(classifyGaps([91], 2), 'quarterly')
assert.equal(classifyGaps([30], 2), null, 'monthly needs 3 charges')
assert.equal(classifyGaps([3, 12, 25, 6, 40], 6), null)

// ---------- detection on raw charges ----------
let n = 0
const ch = (date: string, cents: number, description: string, accountId = 1): ChargeInput => ({
  id: `t${++n}`,
  date,
  amountCents: cents,
  description,
  accountId,
  accountName: 'Everyday Checking'
})
{
  const charges: ChargeInput[] = [
    // Netflix monthly with phone-number noise, then a price rise (amount drift)
    ch('2026-07-14', 1549, 'NETFLIX.COM 866-579-7172 CA'),
    ch('2026-08-14', 1549, 'NETFLIX.COM LOS GATOS CA'),
    ch('2026-09-14', 1549, 'PURCHASE AUTHORIZED ON 09/14 NETFLIX.COM 866-579-7172 CA CARD 4321'),
    ch('2026-10-14', 1799, 'NETFLIX.COM 866-579-7172 CA'),
    ch('2026-11-14', 1799, 'NETFLIX.COM 866-579-7172 CA'),
    // Weekly, identical amounts
    ch('2026-10-24', 999, 'PATREON* MEMBERSHIP'),
    ch('2026-10-31', 999, 'PATREON* MEMBERSHIP'),
    ch('2026-11-07', 999, 'PATREON* MEMBERSHIP'),
    ch('2026-11-14', 999, 'PATREON* MEMBERSHIP'),
    ch('2026-11-21', 999, 'PATREON* MEMBERSHIP'),
    // Yearly
    ch('2025-12-02', 9900, 'AMAZON PRIME*AB12C 888-802-3080 WA'),
    ch('2026-12-01', 9900, 'AMAZON PRIME*ZZ99X 888-802-3080 WA'),
    // Groceries: irregular gaps and amounts -> not recurring
    ch('2026-10-02', 5421, 'HAGGEN #1234 BELLINGHAM WA'),
    ch('2026-10-05', 1210, 'HAGGEN #1234 BELLINGHAM WA'),
    ch('2026-10-19', 8833, 'HAGGEN #1234 BELLINGHAM WA'),
    ch('2026-10-26', 4002, 'HAGGEN #1234 BELLINGHAM WA'),
    ch('2026-11-12', 6610, 'HAGGEN #1234 BELLINGHAM WA'),
    // A coffee shop visited weekly, different amounts every time -> not a subscription
    ch('2026-10-23', 450, 'SQ *BLUE BIRD COFFEE'),
    ch('2026-10-30', 725, 'SQ *BLUE BIRD COFFEE'),
    ch('2026-11-06', 380, 'SQ *BLUE BIRD COFFEE'),
    ch('2026-11-13', 610, 'SQ *BLUE BIRD COFFEE'),
    ch('2026-11-20', 520, 'SQ *BLUE BIRD COFFEE'),
    // Stopped long ago: not suggested
    ch('2026-01-03', 1299, 'HULU 877-8244858 CA'),
    ch('2026-02-03', 1299, 'HULU 877-8244858 CA'),
    ch('2026-03-03', 1299, 'HULU 877-8244858 CA'),
    // Two plans at one merchant, both monthly
    ch('2026-09-05', 99, 'APPLE.COM/BILL 866-712-7753 CA'),
    ch('2026-10-05', 99, 'APPLE.COM/BILL 866-712-7753 CA'),
    ch('2026-11-05', 99, 'APPLE.COM/BILL 866-712-7753 CA'),
    ch('2026-09-08', 1099, 'APPLE.COM/BILL 866-712-7753 CA'),
    ch('2026-10-08', 1099, 'APPLE.COM/BILL 866-712-7753 CA'),
    ch('2026-11-08', 1099, 'APPLE.COM/BILL 866-712-7753 CA')
  ]
  const found = detectRecurring(charges, '2026-12-03')
  const by = new Map(found.map((s) => [s.key, s]))
  const netflix = by.get('NETFLIX|monthly')
  assert.ok(netflix, `Netflix monthly detected (got ${[...by.keys()].join(', ')})`)
  assert.equal(netflix.name, 'Netflix')
  assert.equal(netflix.count, 5)
  assert.equal(netflix.amountCents, 1799)
  assert.equal(netflix.previousAmountCents, 1799)
  assert.equal(netflix.charges[2].amountCents, 1549)
  assert.equal(netflix.nextDate, '2026-12-14')
  assert.equal(netflix.category, 'Entertainment')
  assert.equal(by.get('PATREON|weekly')?.count, 5)
  assert.equal(by.get('AMAZON PRIME|yearly')?.amountCents, 9900)
  assert.equal(by.get('APPLE|monthly')?.amountCents, 99)
  assert.equal(by.get('APPLE|monthly#2')?.amountCents, 1099)
  assert.ok(![...by.keys()].some((k) => k.startsWith('HAGGEN')), 'groceries are not recurring')
  assert.ok(![...by.keys()].some((k) => k.startsWith('BLUE')), 'a weekly coffee with varying amounts is not a subscription')
  assert.ok(![...by.keys()].some((k) => k.startsWith('HULU')), 'stopped long ago: not suggested')
  assert.equal(found.length, 5)
}

// ---------- repository: suggestions, dismiss memory, confirm, manual, loans, totals, alerts ----------
{
  const repo = new MoneyRepository(null, { now: () => NOW })
  const rows: CsvRow[] = []
  const add = (date: string, cents: number, description: string): void => {
    rows.push({ date, amountCents: cents, description } as CsvRow)
  }
  for (const d of ['2026-08-14', '2026-09-14', '2026-10-14']) add(d, -1549, 'NETFLIX.COM 866-579-7172 CA')
  add('2026-11-14', -1799, 'NETFLIX.COM 866-579-7172 CA') // price went up
  for (const d of ['2026-08-02', '2026-09-02', '2026-10-02', '2026-11-02']) add(d, -1199, 'SPOTIFY USA')
  // Adobe stopped after August (data runs to November): "stopped charging"
  for (const d of ['2026-06-10', '2026-07-10', '2026-08-10']) add(d, -2299, 'ADOBE *CREATIVE CLD 408-536-6000 CA')
  for (const d of ['2026-09-20', '2026-10-20', '2026-11-20']) add(d, -1299, 'HULU 877-8244858 CA')
  // Paychecks: income for the share-of-income figure
  for (const d of ['2026-08-15', '2026-09-15', '2026-10-15']) add(d, 300000, 'ACME PAYROLL DIRECT DEP')
  // Car loan payment as seen from checking (categorized Loan Payment = transfer: never a suggestion)
  for (const d of ['2026-08-25', '2026-09-25', '2026-10-25']) add(d, -35000, 'BECU LOAN PMT')
  const imp = repo.importCsv({ format: 'generic', rows, skipped: 0 }, { newAccountName: 'Everyday Checking', newAccountKind: 'checking' })
  const income = repo.listCategories().find((c) => c.name === 'Income')!
  const loanCat = repo.listCategories().find((c) => c.name === 'Loan Payment')!
  repo.createRule('ACME PAYROLL', 'contains', income.id)
  repo.createRule('BECU LOAN', 'contains', loanCat.id)

  // The BECU car loan (payments seen on the loan side) and the deferred student loan.
  const car = repo.createManualAccount({ name: 'BECU Auto Loan', kind: 'loan', balanceCents: -1_200_000 })
  const carRows: CsvRow[] = ['2026-08-25', '2026-09-25', '2026-10-25'].map((d) => ({ date: d, amountCents: 35000, description: 'PAYMENT THANK YOU' }) as CsvRow)
  repo.importCsv({ format: 'generic', rows: carRows, skipped: 0 }, { accountId: car.id })
  repo.createManualAccount({ name: 'Student loan', kind: 'loan', balanceCents: -2_850_000, paymentCents: 30000, deferred: true, deferredNote: 'Deferred until income ≥ $60k/yr' })

  let ov = repo.subscriptionsOverview(TODAY)
  const keys = ov.suggestions.map((s) => s.key).sort()
  assert.deepEqual(keys, ['HULU|monthly', 'NETFLIX|monthly', 'SPOTIFY|monthly'], 'Adobe stopped, BECU is a transfer, paychecks are income')
  assert.equal(ov.alerts.filter((a) => a.kind === 'new').length, 3, 'each suggestion is a "new recurring charge" alert')
  // Loans are recurring payments: the car loan counts, the deferred student loan is listed but excluded.
  const carSub = ov.active.find((s) => s.key === `loan:${car.id}`)!
  assert.equal(carSub.amountCents, 35000)
  assert.equal(carSub.nextDate, '2026-11-25')
  assert.equal(carSub.category, 'Loans')
  const student = ov.active.find((s) => s.name === 'Student loan')!
  assert.ok(student.excluded)
  assert.equal(student.excludedReason, 'Deferred until income ≥ $60k/yr')
  assert.equal(ov.totals.monthlyCents, 35000, 'only the car loan so far (student loan excluded)')
  assert.equal(ov.totals.count, 1)
  assert.equal(ov.totals.monthlyIncomeCents, 300000, 'Aug–Oct paychecks averaged')

  // Dismiss Hulu: gone, remembered across a save + reload (the encrypted file round-trips the snapshot).
  repo.dismissSuggestion('HULU|monthly')
  const reloaded = new MoneyRepository(repo.snapshot(), { now: () => NOW })
  ov = reloaded.subscriptionsOverview(TODAY)
  assert.ok(!ov.suggestions.some((s) => s.key === 'HULU|monthly'), 'dismissal remembered after reload')
  assert.deepEqual(ov.dismissed.map((d) => d.name), ['Hulu'])
  assert.ok(!ov.alerts.some((a) => a.targetKey === 'HULU|monthly'))
  reloaded.restoreSuggestion('HULU|monthly')
  assert.ok(reloaded.subscriptionsOverview(TODAY).suggestions.some((s) => s.key === 'HULU|monthly'), 'restore brings it back')
  reloaded.dismissSuggestion('HULU|monthly')

  // Confirm Netflix (category edited) and Spotify.
  const nf = reloaded.confirmSuggestion('NETFLIX|monthly', { category: 'Entertainment' })
  assert.equal(nf.origin, 'detected')
  assert.equal(nf.amountCents, 1799)
  assert.equal(nf.nextDate, '2026-12-14')
  assert.equal(nf.charges.length, 4)
  const sp = reloaded.confirmSuggestion('SPOTIFY|monthly')
  assert.equal(sp.nextDate, '2026-12-02')
  assert.throws(() => reloaded.confirmSuggestion('SPOTIFY|monthly'), /no longer there/)

  // Manual entries, before (or without) a bank feed. "Adobe" links itself to the Adobe charges.
  const gym = reloaded.addSubscription({ name: 'Gym', amountCents: 1000, frequency: 'weekly', nextDate: '2026-11-23', accountLabel: 'Visa card', category: 'Health' })
  assert.equal(gym.accountName, 'Visa card')
  assert.equal(gym.nextDate, '2026-11-23')
  const domain = reloaded.addSubscription({ name: 'Domain renewal', amountCents: 2400, frequency: 'yearly', nextDate: '2026-03-01', category: 'Business tools' })
  assert.equal(domain.nextDate, '2027-03-01', 'a manual date in the past rolls forward')
  const adobe = reloaded.addSubscription({ name: 'Adobe', amountCents: 2299, frequency: 'monthly', category: 'Software' })
  assert.equal(adobe.charges.length, 3, 'manual entry matched to the bank charges by name')
  assert.ok(adobe.stopped, 'no Adobe charge since Aug 10 while the data runs to Nov: maybe cancelled')
  assert.throws(() => reloaded.addSubscription({ name: '', amountCents: 100, frequency: 'monthly' }), /name/)
  assert.throws(() => reloaded.addSubscription({ name: 'X', amountCents: 0, frequency: 'monthly' }), /costs/)
  assert.throws(() => reloaded.addSubscription({ name: 'X', amountCents: 100, frequency: 'daily' as never }), /frequency/)

  ov = reloaded.subscriptionsOverview(TODAY)
  // Totals: Netflix 17.99 + Spotify 11.99 + Gym 10×52/12 + Domain 24/12 + Adobe 22.99 + car loan 350
  const expected = 1799 + 1199 + (1000 * 52) / 12 + 2400 / 12 + 2299 + 35000
  assert.equal(ov.totals.monthlyCents, Math.round(expected))
  assert.equal(ov.totals.yearlyCents, Math.round(expected * 12))
  assert.equal(ov.totals.count, 6)
  assert.ok(Math.abs(ov.totals.shareOfIncome! - expected / 300000) < 1e-9)
  assert.equal(ov.byCategory[0].name, 'Loans')
  assert.equal(ov.byCategory.find((g) => g.name === 'Health')?.monthlyCents, 4333)
  assert.ok(ov.byAccount.some((g) => g.name === 'Everyday Checking' && g.count === 3), 'Netflix, Spotify and Adobe from checking')
  assert.ok(ov.byAccount.some((g) => g.name === 'Visa card'))
  assert.equal(ov.suggestions.length, 0)

  // Alerts: car loan due in 4 days is not "next 3 days"; gym on Monday is; Netflix price rise; Adobe stopped.
  const kinds = ov.alerts.map((a) => `${a.kind}:${a.name}`)
  assert.ok(kinds.includes('upcoming:Gym'), kinds.join(', '))
  assert.ok(!kinds.includes('upcoming:BECU Auto Loan'))
  assert.ok(kinds.includes('price:Netflix'))
  assert.ok(kinds.includes('stopped:Adobe'))
  const price = ov.alerts.find((a) => a.kind === 'price')!
  assert.equal(price.previousAmountCents, 1549)
  assert.equal(price.amountCents, 1799)
  const later = reloaded.subscriptionsOverview('2026-11-22')
  assert.ok(later.alerts.some((a) => a.kind === 'upcoming' && a.name === 'BECU Auto Loan'), 'loan payment 3 days out')
  reloaded.ackSubscriptionAlert(price.id)
  assert.ok(!reloaded.subscriptionAlerts(TODAY).some((a) => a.id === price.id), 'Got it is remembered')
  assert.throws(() => reloaded.ackSubscriptionAlert('new:X|monthly'))

  // Cancel helper: "want to cancel" + a link/note; Forge Desk only records it.
  const marked = reloaded.updateSubscription(adobe.id!, { wantCancel: true, cancelUrl: 'account.adobe.com/plans', cancelNote: 'Annual plan: check the fee' })
  assert.ok(marked.wantCancel)
  assert.equal(marked.cancelUrl, 'https://account.adobe.com/plans')
  assert.throws(() => reloaded.updateSubscription(adobe.id!, { cancelUrl: 'javascript:alert(1)' }), /web address/)
  const done = reloaded.updateSubscription(adobe.id!, { status: 'cancelled' })
  assert.equal(done.status, 'cancelled')
  assert.ok(!done.wantCancel)
  assert.ok(done.cancelledAt)
  ov = reloaded.subscriptionsOverview(TODAY)
  assert.ok(ov.cancelled.some((s) => s.id === adobe.id))
  assert.equal(ov.totals.monthlyCents, Math.round(expected - 2299), 'cancelled ones leave the totals')
  assert.ok(!ov.alerts.some((a) => a.kind === 'stopped'))
  reloaded.deleteSubscription(domain.id!)
  assert.ok(!reloaded.subscriptionsOverview(TODAY).active.some((s) => s.id === domain.id))

  // Loading an older (version 1) snapshot without the new tables still works.
  const v1 = reloaded.snapshot()
  v1.version = 1
  delete v1.tables.subscriptions
  delete v1.tables.sub_dismissed
  delete v1.tables.sub_alert_acks
  const old = new MoneyRepository(v1, { now: () => NOW })
  assert.equal(old.subscriptionsOverview(TODAY).suggestions.length, 3)
  assert.equal(reloaded.snapshot().version, 2)

  // Claude's read-only summary (only reachable when Money access is switched on) has totals and
  // names, never bank descriptions.
  const ai = moneySummaryForAi(reloaded) as { subscriptions: { perMonth: string; items: { name: string }[] } }
  assert.equal(ai.subscriptions.items.length, ov.active.length - 1)
  assert.ok(ai.subscriptions.items.some((i) => i.name === 'Netflix'))
  const json = JSON.stringify(ai)
  assert.ok(!json.includes('NETFLIX.COM') && !json.includes('866-579'), 'no raw bank descriptions in the AI summary')
  void imp
}

// ---------- MoneyService: Today alerts never create the money file ----------
{
  const dir = mkdtempSync(join(tmpdir(), 'forge-desk-subs-'))
  try {
    const path = join(dir, 'money.fdm')
    const svc = new MoneyService({ path, secrets: new MemorySecretStore(), now: () => NOW })
    assert.deepEqual(await svc.subscriptionAlerts(), [])
    assert.ok(!existsSync(path), 'no money file created by the Today screen')
    const repo = await svc.open()
    repo.addSubscription({ name: 'Phone', amountCents: 4500, frequency: 'monthly', nextDate: TODAY })
    const alerts = await svc.subscriptionAlerts()
    assert.equal(alerts.length, 1)
    assert.equal(alerts[0].kind, 'upcoming')
    assert.match(alerts[0].text, /today/)
    assert.equal((await svc.subscriptions()).totals.monthlyCents, 4500)
    assert.ok(existsSync(path), 'saved to the encrypted file')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('subscriptions smoke test passed')
