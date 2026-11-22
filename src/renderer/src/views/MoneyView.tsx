import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ACCOUNT_KINDS,
  CATEGORY_KINDS,
  DEFERRED_NOTE_DEFAULT,
  RULE_MATCHES,
  formatCents,
  type AccountKind,
  type CategoryKind,
  type CategoryRule,
  type LoanSummary,
  type MoneyAccount,
  type MoneyCategory,
  type MoneyOverview,
  type MoneyTransaction,
  type MonthlySpending,
  type RuleMatch,
  type SortGroup,
  type SortUndo,
  type TransactionQuery
} from '@shared/money/model.ts'
import { toLocalDateString } from '@shared/db/dates.ts'
import { loadPref, savePref } from '../lib'
import { Amount, HideAmountsToggle, dollarsToCents, timeAgo } from '../money'
import { Subscriptions } from './MoneySubscriptions'

const api = window.forge

export type MoneyTab = 'overview' | 'subscriptions' | 'transactions' | 'sort' | 'rules' | 'settings'
const TABS: { id: MoneyTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'subscriptions', label: 'Subscriptions' },
  { id: 'transactions', label: 'Transactions' },
  { id: 'sort', label: 'Sort' },
  { id: 'rules', label: 'Rules & categories' },
  { id: 'settings', label: 'Settings' }
]

const KIND_LABEL: Record<AccountKind, string> = {
  checking: 'Checking',
  savings: 'Savings',
  credit: 'Credit card',
  loan: 'Loan',
  other: 'Other'
}

function shortDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(y === new Date().getFullYear() ? {} : { year: 'numeric' })
  })
}

type Flash = { kind: 'info' | 'error'; text: string } | null

/** Money: personal accounts and transactions (read-only from the bank, encrypted on disk). */
export function MoneyView(): React.JSX.Element {
  const [tab, setTabState] = useState<MoneyTab>(() => loadPref<MoneyTab>('moneyTab', 'overview'))
  const setTab = (t: MoneyTab): void => {
    setTabState(t)
    savePref('moneyTab', t)
  }
  const [ov, setOv] = useState<MoneyOverview | null>(null)
  const [flash, setFlash] = useState<Flash>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [version, setVersion] = useState(0)

  const load = useCallback(async () => {
    try {
      setOv(await api.money.overview())
      setVersion((v) => v + 1)
    } catch (e) {
      setFlash({ kind: 'error', text: (e as Error).message })
    }
  }, [])
  useEffect(() => {
    void load()
    return api.money.onChange(() => void load())
  }, [load])
  useEffect(() => {
    if (flash?.kind !== 'info') return
    const t = setTimeout(() => setFlash(null), 6000)
    return () => clearTimeout(t)
  }, [flash])

  /** Run a money call; show its error (or an info message) in the page banner. */
  const act = useCallback(async <T,>(fn: () => Promise<T>, ok?: string | ((r: T) => string)): Promise<T | undefined> => {
    try {
      const r = await fn()
      if (ok) setFlash({ kind: 'info', text: typeof ok === 'string' ? ok : ok(r) })
      return r
    } catch (e) {
      setFlash({ kind: 'error', text: (e as Error).message })
      return undefined
    }
  }, [])

  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    await act(() => api.money.refresh(), (r) => `Updated ${r.accounts} account${r.accounts === 1 ? '' : 's'}: ${r.added} new transaction${r.added === 1 ? '' : 's'}.`)
    setRefreshing(false)
  }

  if (!ov) return <div className="view" />
  const st = ov.status
  const manualWait = st.manualRefreshAt ? new Date(st.manualRefreshAt) : null

  return (
    <div className="view money-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Money</h1>
            <p className="muted">
              Personal · {st.connected ? `SimpleFIN, updated ${timeAgo(st.lastRefreshAt)}` : 'not connected to SimpleFIN'}
            </p>
          </div>
          <div className="toolbar">
            {st.connected && (
              <button
                type="button"
                className="btn"
                disabled={refreshing || st.refreshing || Boolean(manualWait)}
                onClick={() => void refresh()}
                title={
                  manualWait
                    ? `SimpleFIN updates about once a day. Available again at ${manualWait.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
                    : 'Fetch from SimpleFIN now (also refreshes automatically every few hours)'
                }
              >
                {refreshing || st.refreshing ? 'Refreshing…' : 'Refresh'}
              </button>
            )}
            <HideAmountsToggle />
          </div>
        </header>

        <div className="money-tabs">
          <div className="segmented" role="tablist">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
                {t.label}
                {t.id === 'sort' && ov.uncategorized > 0 && <span className="nav-badge money-tab-badge">{ov.uncategorized}</span>}
              </button>
            ))}
          </div>
        </div>

        <div className="today-scroll money-scroll">
          {flash && (
            <div className={`web-banner ${flash.kind === 'error' ? 'warn' : ''}`} role={flash.kind === 'error' ? 'alert' : 'status'}>
              {flash.text}{' '}
              <button type="button" className="link-btn" onClick={() => setFlash(null)}>
                Dismiss
              </button>
            </div>
          )}
          {!st.unlocked ? (
            <Locked error={st.lockError} act={act} />
          ) : tab === 'overview' ? (
            <Overview ov={ov} act={act} onSort={() => setTab('sort')} onSettings={() => setTab('settings')} />
          ) : tab === 'subscriptions' ? (
            <Subscriptions accounts={ov.accounts} act={act} version={version} />
          ) : tab === 'transactions' ? (
            <Transactions ov={ov} act={act} version={version} />
          ) : tab === 'sort' ? (
            <SortMode categories={ov.categories} act={act} />
          ) : tab === 'rules' ? (
            <RulesAndCategories categories={ov.categories} act={act} version={version} />
          ) : (
            <Settings ov={ov} act={act} />
          )}
        </div>
      </div>
    </div>
  )
}

type Act = <T>(fn: () => Promise<T>, ok?: string | ((r: T) => string)) => Promise<T | undefined>

function Locked(props: { error: string | null; act: Act }): React.JSX.Element {
  return (
    <div className="empty">
      <h2>Money data is locked</h2>
      <p className="muted">{props.error ?? 'The money data could not be opened.'}</p>
      <button
        type="button"
        className="btn danger"
        onClick={() => {
          if (confirm('Delete the encrypted money data and start over? Bank data comes back on the next SimpleFIN refresh; manual accounts, rules and categories are lost.'))
            void props.act(() => api.money.reset(), 'Money data reset.')
        }}
      >
        Reset money data
      </button>
    </div>
  )
}

// ---------------- Overview ----------------

function Overview(props: { ov: MoneyOverview; act: Act; onSort: () => void; onSettings: () => void }): React.JSX.Element {
  const { ov, act } = props
  const [month, setMonth] = useState(() => toLocalDateString().slice(0, 7))
  const [spending, setSpending] = useState<MonthlySpending | null>(null)
  useEffect(() => {
    api.money.spending(month).then(setSpending).catch(() => setSpending(null))
  }, [month, ov])

  const visible = ov.accounts.filter((a) => !a.hidden)
  const hidden = ov.accounts.filter((a) => a.hidden)
  const nonLoan = visible.filter((a) => a.kind !== 'loan')

  if (ov.accounts.length === 0) {
    return (
      <div className="empty">
        <h2>No accounts yet</h2>
        <p className="muted">
          Connect SimpleFIN Bridge (Wells Fargo, BECU) or import a bank CSV in Settings. You can also add a manual account, like the student loan, below.
        </p>
        <button type="button" className="btn primary" onClick={props.onSettings}>
          Open Settings
        </button>
        <div className="money-card money-left">
          <AddManualAccount act={act} />
        </div>
      </div>
    )
  }

  return (
    <div className="money-overview">
      <div className="stat-row money-stats">
        <div className="stat">
          <span className="stat-value"><Amount cents={ov.cashCents} /></span>
          <span className="stat-label">Cash (checking + savings)</span>
        </div>
        <div className="stat">
          <span className="stat-value"><Amount cents={spending?.totalCents ?? 0} /></span>
          <span className="stat-label">Spent this month</span>
        </div>
        <div className="stat">
          <span className="stat-value"><Amount cents={ov.monthlyLoanPaymentsCents} /></span>
          <span className="stat-label">Loan payments / month</span>
        </div>
        <button type="button" className={`stat money-stat-btn${ov.uncategorized ? ' accent' : ''}`} onClick={props.onSort} title="Sort uncategorized transactions">
          <span className="stat-value">{ov.uncategorized}</span>
          <span className="stat-label">Uncategorized</span>
        </button>
      </div>

      {ov.status.lastError && <div className="web-banner warn">SimpleFIN: {ov.status.lastError}</div>}

      <section className="money-card">
        <h2 className="section-title">Accounts</h2>
        {nonLoan.map((a) => (
          <AccountRow key={a.id} account={a} act={act} />
        ))}
        {nonLoan.length === 0 && <p className="muted section-empty">No bank accounts yet.</p>}
      </section>

      <section className="money-card">
        <h2 className="section-title">Loans</h2>
        {ov.loans.length === 0 && <p className="muted section-empty">No loans.</p>}
        {ov.loans.map((l) => (
          <LoanCard key={l.account.id} loan={l} act={act} />
        ))}
        {ov.income && (
          <div className="money-income">
            <div className="money-income-head">
              <span>Income this year vs the $60k deferral threshold</span>
              <span>
                <Amount cents={ov.income.incomeCents} /> of <Amount cents={ov.income.thresholdCents} />
              </span>
            </div>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${Math.min(100, (ov.income.incomeCents / ov.income.thresholdCents) * 100)}%` }} />
            </div>
            <p className="muted money-hint">
              On pace for <Amount cents={ov.income.projectedCents} /> this year
              {ov.income.projectedCents >= ov.income.thresholdCents ? ' — at or above $60k, so payments may restart.' : '.'} Counts transactions in
              Income categories.
            </p>
          </div>
        )}
      </section>

      <section className="money-card">
        <div className="money-card-head">
          <h2 className="section-title">Spending by category</h2>
          <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} className="money-month" />
        </div>
        {!spending || spending.rows.length === 0 ? (
          <p className="muted section-empty">No spending this month.</p>
        ) : (
          <>
            {spending.rows.map((r) => (
              <SpendingRowView key={r.categoryId ?? 'unc'} row={r} max={Math.max(...spending.rows.map((x) => Math.max(x.spentCents, x.budgetCents ?? 0)))} act={act} />
            ))}
            <div className="money-spend-total">
              <span>Total</span>
              <Amount cents={spending.totalCents} />
              {spending.incomeCents > 0 && (
                <span className="muted">
                  · income <Amount cents={spending.incomeCents} />
                </span>
              )}
            </div>
          </>
        )}
        <p className="muted money-hint">Budgets are optional: click a category's budget to set one. Loan accounts and Transfer/Income categories don't count as spending.</p>
      </section>

      <section className="money-card">
        <AddManualAccount act={act} />
      </section>

      {hidden.length > 0 && (
        <section className="money-card">
          <h2 className="section-title">Hidden accounts</h2>
          {hidden.map((a) => (
            <AccountRow key={a.id} account={a} act={act} />
          ))}
        </section>
      )}
    </div>
  )
}

function AccountRow(props: { account: MoneyAccount; act: Act }): React.JSX.Element {
  const { account: a, act } = props
  const editable = a.source !== 'simplefin'
  return (
    <div className="money-account">
      <div className="today-main">
        <div className="today-title">
          {a.name}
          <span className="mini-status">{a.source === 'simplefin' ? 'SimpleFIN' : a.source === 'csv' ? 'CSV' : 'Manual'}</span>
        </div>
        <div className="today-path">
          {[a.org, a.balanceDate ? `as of ${new Date(a.balanceDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : null]
            .filter(Boolean)
            .join(' · ')}
          {a.availableCents != null && a.availableCents !== a.balanceCents && (
            <>
              {' '}
              · available <Amount cents={a.availableCents} />
            </>
          )}
        </div>
      </div>
      <select
        className="money-kind"
        value={a.kind}
        onChange={(e) => void act(() => api.money.updateAccount(a.id, { kind: e.target.value as AccountKind }))}
        title="Account type"
      >
        {ACCOUNT_KINDS.map((k) => (
          <option key={k} value={k}>
            {KIND_LABEL[k]}
          </option>
        ))}
      </select>
      {editable ? <BalanceEditor account={a} act={act} /> : <Amount cents={a.balanceCents} className="money-balance" />}
      <button type="button" className="btn ghost" onClick={() => void act(() => api.money.updateAccount(a.id, { hidden: !a.hidden }))}>
        {a.hidden ? 'Show' : 'Hide'}
      </button>
      {editable && (
        <button
          type="button"
          className="btn ghost"
          onClick={() => confirm(`Delete "${a.name}" and its transactions?`) && void act(() => api.money.deleteAccount(a.id), 'Account deleted.')}
        >
          Delete
        </button>
      )}
    </div>
  )
}

function BalanceEditor(props: { account: MoneyAccount; act: Act }): React.JSX.Element {
  const { account: a } = props
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  if (!editing) {
    return (
      <button
        type="button"
        className="link-btn money-balance"
        title="Set the balance by hand (loans: enter what's owed as a negative number)"
        onClick={() => {
          setText(a.balanceCents == null ? '' : (a.balanceCents / 100).toFixed(2))
          setEditing(true)
        }}
      >
        {a.balanceCents == null ? 'Set balance' : <Amount cents={a.balanceCents} />}
      </button>
    )
  }
  const save = async (): Promise<void> => {
    let cents: number | null
    try {
      cents = dollarsToCents(text)
    } catch (e) {
      alert((e as Error).message)
      return
    }
    await props.act(() => api.money.updateAccount(a.id, { balanceCents: cents }))
    setEditing(false)
  }
  return (
    <form
      className="money-inline-form"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <input type="text" autoFocus value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setEditing(false)} />
      <button type="submit" className="btn">
        Save
      </button>
    </form>
  )
}

function LoanCard(props: { loan: LoanSummary; act: Act }): React.JSX.Element {
  const { loan: l, act } = props
  const a = l.account
  const [open, setOpen] = useState(false)
  return (
    <div className={`money-loan${a.deferred ? ' deferred' : ''}`}>
      <div className="money-account">
        <div className="today-main">
          <div className="today-title">
            {a.name}
            {a.deferred && <span className="mini-status review">{a.deferredNote || DEFERRED_NOTE_DEFAULT}</span>}
          </div>
          <div className="today-path">
            {a.org ?? (a.source === 'manual' ? 'Manual account' : '')}
            {l.nextPayment && (
              <>
                {' '}
                · {a.deferred ? 'payment when it restarts' : 'next payment'} <Amount cents={l.nextPayment.amountCents} />
                {l.nextPayment.date && ` on ${shortDate(l.nextPayment.date)}`}
                {l.nextPayment.estimated && ' (estimated from history)'}
                {a.deferred && ' — not counted in monthly totals'}
              </>
            )}
          </div>
        </div>
        <span className="muted">owed</span>
        {a.source === 'simplefin' ? <Amount cents={l.owedCents} className="money-balance" /> : <BalanceEditor account={a} act={act} />}
        {l.payments.length > 0 && (
          <button type="button" className="btn ghost" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            {open ? 'Hide payments' : `${l.payments.length} payment${l.payments.length === 1 ? '' : 's'}`}
          </button>
        )}
        <LoanSettings account={a} act={act} />
      </div>
      {open && (
        <div className="money-payments">
          {l.payments.slice(0, 24).map((p, i) => (
            <div key={i} className="money-payment">
              <span>{shortDate(p.date)}</span>
              <span className="muted">{p.description}</span>
              <Amount cents={p.amountCents} />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function LoanSettings(props: { account: MoneyAccount; act: Act }): React.JSX.Element {
  const { account: a, act } = props
  const [open, setOpen] = useState(false)
  const [payment, setPayment] = useState('')
  const [note, setNote] = useState('')
  if (!open)
    return (
      <button
        type="button"
        className="btn ghost"
        onClick={() => {
          setPayment(a.paymentCents == null ? '' : (a.paymentCents / 100).toFixed(2))
          setNote(a.deferredNote ?? DEFERRED_NOTE_DEFAULT)
          setOpen(true)
        }}
      >
        Edit
      </button>
    )
  return (
    <form
      className="money-loan-settings"
      onSubmit={(e) => {
        e.preventDefault()
        let cents: number | null
        try {
          cents = dollarsToCents(payment)
        } catch (err) {
          alert((err as Error).message)
          return
        }
        void act(() => api.money.updateAccount(a.id, { paymentCents: cents, deferredNote: note.trim() || null })).then(() => setOpen(false))
      }}
    >
      <label className="field">
        <span>Monthly payment</span>
        <input type="text" value={payment} placeholder="from history" onChange={(e) => setPayment(e.target.value)} />
      </label>
      <label className="toggle">
        <input type="checkbox" checked={a.deferred} onChange={(e) => void act(() => api.money.updateAccount(a.id, { deferred: e.target.checked }))} />
        Deferred (not counted in monthly totals)
      </label>
      {a.deferred && (
        <label className="field">
          <span>Deferral note</span>
          <input type="text" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      )}
      <div className="toolbar">
        <button type="submit" className="btn primary">
          Save
        </button>
        <button type="button" className="btn ghost" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  )
}

function SpendingRowView(props: { row: MonthlySpending['rows'][number]; max: number; act: Act }): React.JSX.Element {
  const { row: r } = props
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const over = r.budgetCents != null && r.spentCents > r.budgetCents
  const width = props.max > 0 ? Math.max(0, (r.spentCents / props.max) * 100) : 0
  return (
    <div className="money-spend-row">
      <span className="money-spend-name">{r.name}</span>
      <div className="money-spend-bar">
        <div className={`money-spend-fill${over ? ' over' : ''}${r.categoryId == null ? ' unc' : ''}`} style={{ width: `${width}%` }} />
        {r.budgetCents != null && props.max > 0 && <div className="money-budget-mark" style={{ left: `${(r.budgetCents / props.max) * 100}%` }} />}
      </div>
      <Amount cents={r.spentCents} className="money-spend-amt" />
      {r.categoryId == null ? (
        <span className="money-budget" />
      ) : editing ? (
        <form
          className="money-inline-form money-budget"
          onSubmit={(e) => {
            e.preventDefault()
            let cents: number | null
            try {
              cents = dollarsToCents(text)
            } catch (err) {
              alert((err as Error).message)
              return
            }
            void props.act(() => api.money.updateCategory(r.categoryId!, { budgetCents: cents })).then(() => setEditing(false))
          }}
        >
          <input type="text" autoFocus placeholder="none" value={text} onChange={(e) => setText(e.target.value)} onBlur={() => setEditing(false)} />
        </form>
      ) : (
        <button
          type="button"
          className={`link-btn money-budget${over ? ' over' : ''}`}
          onClick={() => {
            setText(r.budgetCents == null ? '' : (r.budgetCents / 100).toFixed(0))
            setEditing(true)
          }}
        >
          {r.budgetCents == null ? 'no budget' : <>of {formatCents(r.budgetCents)}</>}
        </button>
      )}
    </div>
  )
}

function AddManualAccount(props: { act: Act }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [kind, setKind] = useState<AccountKind>('loan')
  const [balance, setBalance] = useState('')
  const [payment, setPayment] = useState('')
  const [deferred, setDeferred] = useState(false)
  const [note, setNote] = useState(DEFERRED_NOTE_DEFAULT)
  if (!open) {
    return (
      <div className="toolbar">
        <button
          type="button"
          className="btn"
          onClick={() => {
            setName('Student loan')
            setKind('loan')
            setDeferred(true)
            setOpen(true)
          }}
        >
          Add student loan
        </button>
        <button
          type="button"
          className="btn ghost"
          onClick={() => {
            setName('')
            setDeferred(false)
            setOpen(true)
          }}
        >
          Add manual account
        </button>
        <span className="muted money-hint">For accounts without a bank feed: you enter the balance by hand.</span>
      </div>
    )
  }
  const submit = async (): Promise<void> => {
    let bal: number | null
    let pay: number | null
    try {
      bal = dollarsToCents(balance)
      pay = dollarsToCents(payment)
    } catch (e) {
      alert((e as Error).message)
      return
    }
    // Owed amounts are stored like the banks report them: negative.
    if (kind === 'loan' && bal != null) bal = -Math.abs(bal)
    const r = await props.act(
      () => api.money.createAccount({ name, kind, balanceCents: bal, paymentCents: pay, deferred, deferredNote: deferred ? note : null }),
      'Account added.'
    )
    if (r) setOpen(false)
  }
  return (
    <form
      className="money-form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <h2 className="section-title">New manual account</h2>
      <div className="money-form-grid">
        <label className="field">
          <span>Name</span>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <label className="field">
          <span>Type</span>
          <select value={kind} onChange={(e) => setKind(e.target.value as AccountKind)}>
            {ACCOUNT_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{kind === 'loan' ? 'Amount owed' : 'Balance'}</span>
          <input type="text" value={balance} placeholder="0.00" onChange={(e) => setBalance(e.target.value)} />
        </label>
        {kind === 'loan' && (
          <label className="field">
            <span>Monthly payment (optional)</span>
            <input type="text" value={payment} placeholder="0.00" onChange={(e) => setPayment(e.target.value)} />
          </label>
        )}
      </div>
      {kind === 'loan' && (
        <label className="toggle">
          <input type="checkbox" checked={deferred} onChange={(e) => setDeferred(e.target.checked)} />
          Deferred: show the note below and leave it out of monthly payment totals
        </label>
      )}
      {kind === 'loan' && deferred && (
        <label className="field">
          <span>Deferral note</span>
          <input type="text" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      )}
      <div className="toolbar">
        <button type="submit" className="btn primary">
          Add account
        </button>
        <button type="button" className="btn ghost" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  )
}

// ---------------- Transactions ----------------

const PAGE = 200

function CategorySelect(props: {
  categories: MoneyCategory[]
  value: number | null
  onChange: (id: number | null) => void
  allowNone?: boolean
  noneLabel?: string
}): React.JSX.Element {
  return (
    <select value={props.value ?? ''} onChange={(e) => props.onChange(e.target.value === '' ? null : Number(e.target.value))}>
      {(props.allowNone ?? true) && <option value="">{props.noneLabel ?? 'Uncategorized'}</option>}
      {CATEGORY_KINDS.map((k) => {
        const cats = props.categories.filter((c) => c.kind === k)
        if (!cats.length) return null
        return (
          <optgroup key={k} label={k === 'expense' ? 'Spending' : k === 'income' ? 'Income' : 'Transfers'}>
            {cats.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </optgroup>
        )
      })}
    </select>
  )
}

function Transactions(props: { ov: MoneyOverview; act: Act; version: number }): React.JSX.Element {
  const { ov, act } = props
  const [search, setSearch] = useState('')
  const [accountId, setAccountId] = useState<number | ''>('')
  const [category, setCategory] = useState<string>('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [learn, setLearn] = useState(() => loadPref<boolean>('moneyLearn', true))
  const [rows, setRows] = useState<MoneyTransaction[]>([])
  const [total, setTotal] = useState(0)
  const [limit, setLimit] = useState(PAGE)

  const query = useMemo<TransactionQuery>(
    () => ({
      search: search || undefined,
      accountId: accountId === '' ? undefined : accountId,
      category: category === '' ? undefined : category === 'uncategorized' ? 'uncategorized' : Number(category),
      from: from || undefined,
      to: to || undefined,
      limit
    }),
    [search, accountId, category, from, to, limit]
  )
  useEffect(() => {
    const t = setTimeout(() => {
      api.money
        .transactions(query)
        .then((p) => {
          setRows(p.rows)
          setTotal(p.total)
        })
        .catch(() => {})
    }, 150)
    return () => clearTimeout(t)
  }, [query, props.version])
  useEffect(() => setLimit(PAGE), [search, accountId, category, from, to])

  const net = rows.reduce((s, r) => s + r.amountCents, 0)

  return (
    <div className="money-tx">
      <div className="money-filters">
        <input type="text" placeholder="Search description…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={accountId} onChange={(e) => setAccountId(e.target.value === '' ? '' : Number(e.target.value))}>
          <option value="">All accounts</option>
          {ov.accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <select value={category} onChange={(e) => setCategory(e.target.value)}>
          <option value="">All categories</option>
          <option value="uncategorized">Uncategorized</option>
          {ov.categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} title="From" />
        <input type="date" value={to} onChange={(e) => setTo(e.target.value)} title="To" />
        <label className="toggle" title="When you pick a category, save a rule so this source is sorted automatically from now on">
          <input
            type="checkbox"
            checked={learn}
            onChange={(e) => {
              setLearn(e.target.checked)
              savePref('moneyLearn', e.target.checked)
            }}
          />
          Remember for this source
        </label>
      </div>
      <p className="muted money-hint">
        {total} transaction{total === 1 ? '' : 's'}
        {rows.length > 0 && (
          <>
            {' '}
            · net of shown <Amount cents={net} sign />
          </>
        )}
      </p>
      <div className="money-tx-list">
        {rows.map((t) => (
          <div key={t.id} className={`money-tx-row${t.categoryId == null ? ' unc' : ''}`}>
            <span className="money-tx-date">{shortDate(t.postedDate)}</span>
            <div className="today-main">
              <div className="money-tx-desc" title={t.description}>
                {t.description}
              </div>
              <div className="today-path">
                {t.accountName}
                {t.sourceKey !== t.description.toUpperCase() && <> · {t.sourceKey}</>}
                {t.categorizedBy === 'rule' && ' · by rule'}
              </div>
            </div>
            <CategorySelect categories={ov.categories} value={t.categoryId} onChange={(id) => void act(() => api.money.setCategory(t.id, id, learn))} />
            <Amount cents={t.amountCents} sign className="money-tx-amt" />
          </div>
        ))}
        {rows.length === 0 && <p className="muted section-empty">No transactions match.</p>}
      </div>
      {rows.length < total && (
        <button type="button" className="btn" onClick={() => setLimit((l) => l + PAGE)}>
          Show more
        </button>
      )}
    </div>
  )
}

// ---------------- Sort mode ----------------

function SortMode(props: { categories: MoneyCategory[]; act: Act }): React.JSX.Element {
  const { act } = props
  const [queue, setQueue] = useState<SortGroup[] | null>(null)
  const [done, setDone] = useState(0)
  const [history, setHistory] = useState<SortUndo[]>([])
  const [expanded, setExpanded] = useState(false)
  const [newCat, setNewCat] = useState<string | null>(null)
  const busy = useRef(false)

  const reload = useCallback(async (first?: string) => {
    const groups = await api.money.sortGroups()
    if (first) {
      const i = groups.findIndex((g) => g.sourceKey === first)
      if (i > 0) groups.unshift(...groups.splice(i, 1))
    }
    setQueue(groups)
  }, [])
  useEffect(() => {
    void reload()
  }, [reload])

  const current = queue?.[0]
  const quick = props.categories

  const pick = useCallback(
    async (categoryId: number) => {
      if (!current || busy.current) return
      busy.current = true
      const undo = await act(() => api.money.sortGroup(current.sourceKey, categoryId))
      busy.current = false
      if (!undo) return
      setHistory((h) => [...h, undo])
      setDone((d) => d + 1)
      setExpanded(false)
      setQueue((q) => (q ? q.slice(1) : q))
    },
    [current, act]
  )
  const skip = useCallback(() => {
    setExpanded(false)
    setQueue((q) => (q && q.length > 1 ? [...q.slice(1), q[0]] : q))
  }, [])
  const undoLast = useCallback(async () => {
    const last = history.at(-1)
    if (!last || busy.current) return
    busy.current = true
    const ok = await act(async () => {
      await api.money.undoSort(last)
      return true
    })
    busy.current = false
    if (!ok) return
    setHistory((h) => h.slice(0, -1))
    setDone((d) => Math.max(0, d - 1))
    await reload(last.sourceKey)
  }, [history, act, reload])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement
      if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return
      if ((e.ctrlKey && e.key.toLowerCase() === 'z') || e.key.toLowerCase() === 'u') {
        e.preventDefault()
        void undoLast()
      } else if (e.key.toLowerCase() === 's' || e.key === 'ArrowRight') {
        e.preventDefault()
        skip()
      } else if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.altKey) {
        const c = quick[Number(e.key) - 1]
        if (c) void pick(c.id)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pick, skip, undoLast, quick])

  if (!queue) return <div />
  const totalGroups = done + queue.length

  if (!current) {
    return (
      <div className="empty money-sorted">
        <h2>{done > 0 ? 'All sorted!' : 'Nothing to sort'}</h2>
        <p className="muted">
          {done > 0
            ? `You sorted ${done} group${done === 1 ? '' : 's'}. Their sources are remembered, so new transactions from them are sorted automatically.`
            : 'Every transaction has a category. New ones from unknown sources will show up here.'}
        </p>
        {history.length > 0 && (
          <button type="button" className="btn" onClick={() => void undoLast()}>
            Undo last
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="money-sort">
      <div className="money-sort-progress">
        <span>
          Group {done + 1} of {totalGroups}
        </span>
        <div className="progress-track">
          <div className="progress-fill" style={{ width: `${(done / Math.max(totalGroups, 1)) * 100}%` }} />
        </div>
        <button type="button" className="btn ghost" onClick={skip} disabled={queue.length < 2} title="Move to the end (S)">
          Skip
        </button>
        <button type="button" className="btn ghost" onClick={() => void undoLast()} disabled={!history.length} title="Undo last (U or Ctrl+Z)">
          Undo last
        </button>
      </div>

      <div className="money-sort-card">
        <div className="money-sort-source">{current.label}</div>
        <div className="money-sort-meta">
          <span>
            {current.count} transaction{current.count === 1 ? '' : 's'}
          </span>
          <span>
            <Amount cents={current.totalCents} sign />
          </span>
          <span className="muted">
            {current.firstDate === current.lastDate ? shortDate(current.firstDate) : `${shortDate(current.firstDate)} – ${shortDate(current.lastDate)}`}
          </span>
          <span className="muted" title="Rules match this normalized source">
            source: {current.sourceKey}
          </span>
        </div>
        <button type="button" className="link-btn" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>
          {expanded ? 'Hide transactions' : 'Show transactions'}
        </button>
        {expanded && (
          <div className="money-payments">
            {current.transactions.map((t) => (
              <div key={t.id} className="money-payment">
                <span>{shortDate(t.postedDate)}</span>
                <span className="muted">
                  {t.description} · {t.accountName}
                </span>
                <Amount cents={t.amountCents} sign />
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="money-sort-picker">
        {quick.map((c, i) => (
          <button key={c.id} type="button" className={`btn money-cat-btn kind-${c.kind}`} onClick={() => void pick(c.id)}>
            {i < 9 && <kbd>{i + 1}</kbd>}
            {c.name}
          </button>
        ))}
        {newCat == null ? (
          <button type="button" className="btn ghost" onClick={() => setNewCat('')}>
            New category…
          </button>
        ) : (
          <form
            className="money-inline-form"
            onSubmit={(e) => {
              e.preventDefault()
              const name = newCat.trim()
              if (!name) return
              void act(() => api.money.createCategory(name)).then((c) => {
                if (!c) return
                setNewCat(null)
                void pick(c.id)
              })
            }}
          >
            <input type="text" autoFocus placeholder="Category name" value={newCat} onChange={(e) => setNewCat(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setNewCat(null)} />
            <button type="submit" className="btn primary">
              Add & sort
            </button>
          </form>
        )}
      </div>
      <p className="muted money-hint">
        Picking a category sorts the whole group and saves a rule for this source. Keys: 1–9 pick, S skip, U undo.
      </p>
    </div>
  )
}

// ---------------- Rules & categories ----------------

function RulesAndCategories(props: { categories: MoneyCategory[]; act: Act; version: number }): React.JSX.Element {
  const { categories, act } = props
  const [rules, setRules] = useState<CategoryRule[]>([])
  const [pattern, setPattern] = useState('')
  const [match, setMatch] = useState<RuleMatch>('contains')
  const [catId, setCatId] = useState<number | null>(null)
  const [newName, setNewName] = useState('')
  const [newKind, setNewKind] = useState<CategoryKind>('expense')
  useEffect(() => {
    api.money.rules().then(setRules).catch(() => {})
  }, [props.version])

  return (
    <div className="money-rules">
      <section className="money-card">
        <h2 className="section-title">
          Rules <span className="count">{rules.length}</span>
        </h2>
        <p className="muted money-hint">
          Transactions are only categorized when a rule matches; anything else waits in Sort. Rules you create by sorting are marked “learned”. An
          exact-source rule wins over “contains”; among “contains” rules the longest text wins, and a tie between different categories stays
          uncategorized.
        </p>
        <form
          className="money-rule-row money-rule-add"
          onSubmit={(e) => {
            e.preventDefault()
            if (catId == null) return
            void act(() => api.money.createRule(pattern, match, catId), 'Rule saved.').then((r) => r && setPattern(''))
          }}
        >
          <input type="text" placeholder="Text, e.g. NETFLIX" value={pattern} onChange={(e) => setPattern(e.target.value)} />
          <select value={match} onChange={(e) => setMatch(e.target.value as RuleMatch)}>
            {RULE_MATCHES.map((m) => (
              <option key={m} value={m}>
                {m === 'source' ? 'source is exactly' : 'source contains'}
              </option>
            ))}
          </select>
          <CategorySelect categories={categories} value={catId} onChange={setCatId} noneLabel="Category…" />
          <button type="submit" className="btn primary" disabled={!pattern.trim() || catId == null}>
            Add rule
          </button>
        </form>
        {rules.map((r) => (
          <RuleRow key={r.id} rule={r} categories={categories} act={act} />
        ))}
      </section>

      <section className="money-card">
        <h2 className="section-title">Categories</h2>
        {categories.map((c) => (
          <CategoryRow key={c.id} category={c} act={act} />
        ))}
        <form
          className="money-rule-row"
          onSubmit={(e) => {
            e.preventDefault()
            void act(() => api.money.createCategory(newName, newKind), 'Category added.').then((c) => c && setNewName(''))
          }}
        >
          <input type="text" placeholder="New category" value={newName} onChange={(e) => setNewName(e.target.value)} />
          <select value={newKind} onChange={(e) => setNewKind(e.target.value as CategoryKind)}>
            {CATEGORY_KINDS.map((k) => (
              <option key={k} value={k}>
                {k === 'expense' ? 'Spending' : k === 'income' ? 'Income' : 'Transfer (not spending)'}
              </option>
            ))}
          </select>
          <button type="submit" className="btn" disabled={!newName.trim()}>
            Add category
          </button>
        </form>
      </section>
    </div>
  )
}

function RuleRow(props: { rule: CategoryRule; categories: MoneyCategory[]; act: Act }): React.JSX.Element {
  const { rule: r, act } = props
  const [text, setText] = useState(r.pattern)
  useEffect(() => setText(r.pattern), [r.pattern])
  return (
    <div className="money-rule-row">
      <input
        type="text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => text.trim().toUpperCase() !== r.pattern && void act(() => api.money.updateRule(r.id, { pattern: text }))}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      <select value={r.match} onChange={(e) => void act(() => api.money.updateRule(r.id, { match: e.target.value as RuleMatch }))}>
        {RULE_MATCHES.map((m) => (
          <option key={m} value={m}>
            {m === 'source' ? 'source is exactly' : 'source contains'}
          </option>
        ))}
      </select>
      <CategorySelect
        categories={props.categories}
        value={r.categoryId}
        allowNone={false}
        onChange={(id) => id != null && void act(() => api.money.updateRule(r.id, { categoryId: id }))}
      />
      <span className="muted money-rule-meta">
        {r.learned ? 'learned · ' : ''}
        {r.matchCount} match{r.matchCount === 1 ? '' : 'es'}
      </span>
      <button type="button" className="btn ghost" onClick={() => void act(() => api.money.deleteRule(r.id), 'Rule deleted.')}>
        Delete
      </button>
    </div>
  )
}

function CategoryRow(props: { category: MoneyCategory; act: Act }): React.JSX.Element {
  const { category: c, act } = props
  const [name, setName] = useState(c.name)
  useEffect(() => setName(c.name), [c.name])
  return (
    <div className="money-rule-row">
      <input
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => name.trim() !== c.name && void act(() => api.money.updateCategory(c.id, { name }))}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      <select value={c.kind} onChange={(e) => void act(() => api.money.updateCategory(c.id, { kind: e.target.value as CategoryKind }))}>
        {CATEGORY_KINDS.map((k) => (
          <option key={k} value={k}>
            {k === 'expense' ? 'Spending' : k === 'income' ? 'Income' : 'Transfer (not spending)'}
          </option>
        ))}
      </select>
      <span className="muted money-rule-meta">{c.budgetCents != null ? `budget ${formatCents(c.budgetCents)}/mo` : ''}</span>
      <button
        type="button"
        className="btn ghost"
        onClick={() =>
          confirm(`Delete "${c.name}"? Its transactions become uncategorized and its rules are deleted.`) &&
          void act(() => api.money.deleteCategory(c.id), 'Category deleted.')
        }
      >
        Delete
      </button>
    </div>
  )
}

// ---------------- Settings ----------------

function Settings(props: { ov: MoneyOverview; act: Act }): React.JSX.Element {
  const { ov, act } = props
  const st = ov.status
  const [token, setToken] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [target, setTarget] = useState<number | 'new'>('new')
  const [csvName, setCsvName] = useState('')
  const [csvKind, setCsvKind] = useState<AccountKind>('checking')

  const connect = async (): Promise<void> => {
    setConnecting(true)
    const r = await act(
      () => api.money.connect(token),
      (res) => `Connected: ${res.accounts} account${res.accounts === 1 ? '' : 's'}, ${res.added} transactions.`
    )
    setConnecting(false)
    if (r) setToken('')
  }

  return (
    <div className="money-settings">
      <section className="money-card">
        <h2 className="section-title">SimpleFIN Bridge</h2>
        {st.connected ? (
          <>
            <p>
              Connected. Last update {timeAgo(st.lastRefreshAt)}
              {st.lastAttemptAt && st.lastAttemptAt !== st.lastRefreshAt ? ` (last try ${timeAgo(st.lastAttemptAt)})` : ''}. Refreshes
              automatically every few hours while Forge Desk is open.
            </p>
            {st.lastError && <div className="web-banner warn">Last problem: {st.lastError}</div>}
            {st.lastNotice && <p className="muted money-hint">Note from SimpleFIN: {st.lastNotice}</p>}
            {st.skippedAccounts.length > 0 && (
              <p className="muted">Skipped as business (never stored): {st.skippedAccounts.join(', ')}. Better still, don't share Relay with SimpleFIN at all.</p>
            )}
            <button
              type="button"
              className="btn"
              onClick={() =>
                confirm('Disconnect SimpleFIN? The access link is deleted from Windows Credential Manager; your data stays. Also revoke "Forge Desk" in SimpleFIN Bridge.') &&
                void act(() => api.money.disconnect(), 'Disconnected.')
              }
            >
              Disconnect
            </button>
          </>
        ) : (
          <>
            <ol className="money-steps">
              <li>Sign up at beta-bridge.simplefin.org (about $15/year) and connect Wells Fargo and BECU there. Don't connect Relay.</li>
              <li>In SimpleFIN Bridge, create a new app connection (“Forge Desk”) and copy the setup token.</li>
              <li>Paste it below. The token can only be used once.</li>
            </ol>
            <form
              className="money-connect"
              onSubmit={(e) => {
                e.preventDefault()
                void connect()
              }}
            >
              <textarea value={token} onChange={(e) => setToken(e.target.value)} placeholder="SimpleFIN setup token" rows={3} spellCheck={false} />
              <button type="submit" className="btn primary" disabled={!token.trim() || connecting}>
                {connecting ? 'Connecting…' : 'Connect'}
              </button>
            </form>
          </>
        )}
        <p className="muted money-hint">
          Read-only: SimpleFIN can only report balances and transactions; nothing here can move money. The access link is stored only in Windows
          Credential Manager.
        </p>
      </section>

      <section className="money-card">
        <h2 className="section-title">Import a bank CSV</h2>
        <p className="muted money-hint">
          For accounts SimpleFIN can't reach. Wells Fargo (“Download account activity”, CSV) and BECU exports are recognized, as is any CSV with
          Date, Description and Amount (or Debit/Credit) columns. Re-importing the same file adds nothing new.
        </p>
        <div className="money-form-grid">
          <label className="field">
            <span>Into account</span>
            <select value={target} onChange={(e) => setTarget(e.target.value === 'new' ? 'new' : Number(e.target.value))}>
              <option value="new">New account…</option>
              {ov.accounts
                .filter((a) => a.source !== 'simplefin')
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
            </select>
          </label>
          {target === 'new' && (
            <>
              <label className="field">
                <span>Name</span>
                <input type="text" value={csvName} placeholder="e.g. Wells Fargo Savings" onChange={(e) => setCsvName(e.target.value)} />
              </label>
              <label className="field">
                <span>Type</span>
                <select value={csvKind} onChange={(e) => setCsvKind(e.target.value as AccountKind)}>
                  {ACCOUNT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {KIND_LABEL[k]}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
        </div>
        <button
          type="button"
          className="btn"
          disabled={target === 'new' && !csvName.trim()}
          onClick={() =>
            void act(
              () => api.money.importCsv(target === 'new' ? { newAccountName: csvName, newAccountKind: csvKind } : { accountId: target }),
              (r) =>
                r
                  ? `Imported (${r.format}): ${r.added} new, ${r.duplicates} already there${r.skipped ? `, ${r.skipped} unreadable line${r.skipped === 1 ? '' : 's'}` : ''}.`
                  : 'Import cancelled.'
            ).then((r) => {
              if (r && target === 'new') {
                setTarget(r.accountId)
                setCsvName('')
              }
            })
          }
        >
          Choose CSV file & import
        </button>
      </section>

      <section className="money-card">
        <h2 className="section-title">Claude (MCP) access</h2>
        <label className="toggle">
          <input type="checkbox" checked={st.aiAccess} onChange={(e) => void act(() => api.money.setAiAccess(e.target.checked))} />
          Let Claude read money summaries
        </label>
        <p className="muted money-hint">
          Off by default: the Forge Desk MCP server then has no money tools at all. When on, it gets one read-only summary (balances, totals,
          spending by category, loans; no individual transactions). Turning it on takes effect when Claude restarts the MCP server; turning it off
          takes effect immediately.
        </p>
      </section>

      <section className="money-card">
        <h2 className="section-title">Privacy</h2>
        <p className="muted money-hint">
          Money data is kept apart from the task board in its own file (money.fdm next to the Forge Desk database), encrypted with AES-256-GCM. The
          key is held by Windows Credential Manager for your Windows account. Nothing is sent anywhere except the SimpleFIN fetch.
        </p>
        <button
          type="button"
          className="btn danger"
          onClick={() =>
            confirm('Delete all money data (accounts, transactions, rules, categories) and its key? SimpleFIN data comes back on the next refresh.') &&
            void act(() => api.money.reset(), 'Money data deleted.')
          }
        >
          Delete money data
        </button>
      </section>
    </div>
  )
}
