// Node-only: the "let Claude read money summaries" switch, and the summary it may read.
//
// The switch is OFF by default and lives in the task board database (app_settings), which holds
// no money data. When it is off the MCP server registers no money tools at all. When it is on, the
// server exposes one read-only summary tool (moneySummaryForAi): balances, totals and spending by
// category. Never individual transactions, descriptions or account numbers.
import type { DatabaseSync } from 'node:sqlite'
import { SUB_FREQUENCY_LABEL, formatCents } from './model.ts'
import type { MoneyRepository } from './repository.ts'

export const MONEY_AI_ACCESS_KEY = 'money_ai_access'

export function getMoneyAiAccess(db: DatabaseSync): boolean {
  try {
    const r = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(MONEY_AI_ACCESS_KEY) as { value: string } | undefined
    return r?.value === '1'
  } catch {
    return false // no app_settings table: treat as off
  }
}

export function setMoneyAiAccess(db: DatabaseSync, on: boolean): boolean {
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    MONEY_AI_ACCESS_KEY,
    on ? '1' : '0'
  )
  return on
}

/** Read-only summary for Claude. Amounts are formatted dollars. */
export function moneySummaryForAi(repo: MoneyRepository): Record<string, unknown> {
  const loans = repo.loanSummaries()
  const spending = repo.monthlySpending()
  const check = repo.moneyCheck()
  const subs = repo.subscriptionsOverview()
  return {
    lastRefreshAt: repo.getMeta('lastRefreshAt'),
    accounts: repo
      .listAccounts()
      .filter((a) => !a.hidden)
      .map((a) => ({ name: a.name, institution: a.org, kind: a.kind, balance: formatCents(a.balanceCents), deferred: a.deferred || undefined })),
    cash: formatCents(repo.cashCents()),
    spentThisWeek: formatCents(check.spentThisWeekCents),
    uncategorizedTransactions: check.uncategorized,
    thisMonth: {
      month: spending.month,
      spent: formatCents(spending.totalCents),
      income: formatCents(spending.incomeCents),
      byCategory: spending.rows.map((r) => ({
        category: r.name,
        spent: formatCents(r.spentCents),
        budget: r.budgetCents == null ? undefined : formatCents(r.budgetCents)
      }))
    },
    loans: loans.map((l) => ({
      name: l.account.name,
      owed: formatCents(l.owedCents),
      deferred: l.account.deferred ? l.account.deferredNote ?? true : undefined,
      nextPayment: l.nextPayment
        ? { date: l.nextPayment.date, amount: formatCents(l.nextPayment.amountCents), estimated: l.nextPayment.estimated }
        : null
    })),
    monthlyLoanPayments: formatCents(repo.monthlyLoanPayments(loans)),
    // Subscriptions & recurring payments (Forge #212): names, amounts and dates only.
    subscriptions: {
      perMonth: formatCents(subs.totals.monthlyCents),
      perYear: formatCents(subs.totals.yearlyCents),
      shareOfMonthlyIncome: subs.totals.shareOfIncome == null ? undefined : `${Math.round(subs.totals.shareOfIncome * 100)}%`,
      count: subs.totals.count,
      byCategory: subs.byCategory.map((g) => ({ category: g.name, perMonth: formatCents(g.monthlyCents), count: g.count })),
      items: subs.active.map((s) => ({
        name: s.name,
        amount: formatCents(s.amountCents),
        frequency: SUB_FREQUENCY_LABEL[s.frequency],
        nextCharge: s.nextDate,
        category: s.category,
        excludedFromTotals: s.excluded ? s.excludedReason ?? true : undefined,
        wantToCancel: s.wantCancel || undefined,
        maybeStopped: s.stopped || undefined
      })),
      suggestedToReview: subs.suggestions.length,
      alerts: subs.alerts.map((a) => ({ kind: a.kind, name: a.name, text: a.text }))
    }
  }
}
