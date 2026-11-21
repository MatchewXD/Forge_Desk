// Money › Subscriptions (Forge #212): recurring payments, suggestions from the bank data, totals,
// alerts and the cancel helper. Forge Desk never cancels or pays anything: it only keeps notes.
import { useEffect, useState } from 'react'
import {
  SUBSCRIPTION_CATEGORIES,
  SUB_FREQUENCIES,
  SUB_FREQUENCY_LABEL,
  type MoneyAccount,
  type SubFrequency,
  type Subscription,
  type SubscriptionAlert,
  type SubscriptionGroup,
  type SubscriptionInput,
  type SubscriptionSuggestion,
  type SubscriptionsOverview
} from '@shared/money/model.ts'
import { loadPref, savePref } from '../lib'
import { Amount, dollarsToCents } from '../money'

const api = window.forge

type Act = <T>(fn: () => Promise<T>, ok?: string | ((r: T) => string)) => Promise<T | undefined>
type GroupBy = 'category' | 'account' | 'none'

export function subDate(date: string | null): string {
  if (!date) return '—'
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(y === new Date().getFullYear() ? {} : { year: 'numeric' })
  })
}

const PER: Record<SubFrequency, string> = { weekly: '/wk', biweekly: '/2 wk', monthly: '/mo', quarterly: '/3 mo', yearly: '/yr' }

export function Subscriptions(props: { accounts: MoneyAccount[]; act: Act; version: number }): React.JSX.Element {
  const { act } = props
  const [data, setData] = useState<SubscriptionsOverview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [groupBy, setGroupByState] = useState<GroupBy>(() => loadPref<GroupBy>('moneySubsGroup', 'category'))
  const setGroupBy = (g: GroupBy): void => {
    setGroupByState(g)
    savePref('moneySubsGroup', g)
  }
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [showCancelled, setShowCancelled] = useState(false)
  const [showDismissed, setShowDismissed] = useState(false)

  useEffect(() => {
    api.money
      .subscriptions()
      .then((d) => {
        setData(d)
        setError(null)
      })
      .catch((e: Error) => setError(e.message))
  }, [props.version])

  if (error) return <div className="web-banner warn">{error}</div>
  if (!data) return <div />
  const t = data.totals
  type Block = { name: string | null; group: SubscriptionGroup | null; subs: Subscription[] }
  const groups: Block[] =
    groupBy === 'none'
      ? [{ name: null, group: null, subs: data.active }]
      : (() => {
          const list = groupBy === 'category' ? data.byCategory : data.byAccount
          const keyOf = (s: Subscription): string => (groupBy === 'category' ? s.category || 'Other' : (s.accountName ?? 'No account'))
          const out: Block[] = list.map((g) => ({ name: g.name, group: g, subs: data.active.filter((s) => !s.excluded && keyOf(s) === g.name) }))
          const excluded = data.active.filter((s) => s.excluded)
          if (excluded.length) out.push({ name: 'Not counted', group: null, subs: excluded })
          return out
        })()

  return (
    <div className="money-overview subs">
      <datalist id={CATEGORY_LIST_ID}>
        {SUBSCRIPTION_CATEGORIES.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
      <div className="stat-row money-stats">
        <div className="stat">
          <span className="stat-value"><Amount cents={t.monthlyCents} /></span>
          <span className="stat-label">Per month</span>
        </div>
        <div className="stat">
          <span className="stat-value"><Amount cents={t.yearlyCents} /></span>
          <span className="stat-label">Per year</span>
        </div>
        <div className="stat" title={t.monthlyIncomeCents ? 'Average monthly income from Income categories, last 3 full months' : 'Categorize paychecks as Income to see this'}>
          <span className="stat-value">{t.shareOfIncome == null ? '—' : `${Math.round(t.shareOfIncome * 100)}%`}</span>
          <span className="stat-label">
            {t.monthlyIncomeCents ? (
              <>
                of monthly income (<Amount cents={t.monthlyIncomeCents} />)
              </>
            ) : (
              'of income (no income data yet)'
            )}
          </span>
        </div>
        <div className="stat">
          <span className="stat-value">{t.count}</span>
          <span className="stat-label">Recurring payments</span>
        </div>
      </div>

      {data.alerts.length > 0 && (
        <section className="money-card">
          <h2 className="section-title">Alerts</h2>
          {data.alerts.map((a) => (
            <SubscriptionAlertRow key={a.id} alert={a} act={act} onOpen={() => setOpenKey(a.targetKey)} />
          ))}
        </section>
      )}

      {data.suggestions.length > 0 && (
        <section className="money-card">
          <h2 className="section-title">Suggested ({data.suggestions.length})</h2>
          <p className="muted money-hint">Found in your transactions: same merchant, similar amount, regular interval. Confirm the real ones; dismissed ones never come back.</p>
          {data.suggestions.map((s) => (
            <SuggestionRow key={s.key} s={s} act={act} />
          ))}
        </section>
      )}

      <section className="money-card">
        <div className="money-card-head">
          <h2 className="section-title">Recurring payments</h2>
          <div className="segmented subs-group" role="tablist" aria-label="Group by">
            {(['category', 'account', 'none'] as GroupBy[]).map((g) => (
              <button key={g} type="button" className={groupBy === g ? 'active' : ''} onClick={() => setGroupBy(g)}>
                {g === 'category' ? 'By category' : g === 'account' ? 'By account' : 'All'}
              </button>
            ))}
          </div>
        </div>
        {data.active.length === 0 && (
          <p className="muted section-empty">
            Nothing yet. Add your subscriptions by hand below, or connect SimpleFIN / import a bank CSV in Settings and confirm what Forge Desk finds.
          </p>
        )}
        {groups.map((g) => (
          <div key={g.name ?? 'all'} className="subs-group-block">
            {g.name && (
              <div className="subs-group-head">
                <span>{g.name}</span>
                {g.group && (
                  <span className="muted">
                    {g.group.count} · <Amount cents={g.group.monthlyCents} />/mo
                  </span>
                )}
              </div>
            )}
            {g.subs.map((s) => (
              <SubscriptionRow
                key={s.key}
                s={s}
                accounts={props.accounts}
                act={act}
                open={openKey === s.key}
                onToggle={() => setOpenKey(openKey === s.key ? null : s.key)}
              />
            ))}
          </div>
        ))}
        <p className="muted money-hint">
          Per month counts yearly ÷ 12 and weekly × 52 ÷ 12. Loans come from Overview (a deferred loan is listed but not counted). Forge Desk never cancels
          anything: cancel with the company, then mark it cancelled here.
        </p>
      </section>

      <section className="money-card">
        <AddSubscription accounts={props.accounts} act={act} />
      </section>

      {data.cancelled.length > 0 && (
        <section className="money-card">
          <button type="button" className="link-btn subs-toggle" onClick={() => setShowCancelled(!showCancelled)}>
            {showCancelled ? '▾' : '▸'} Cancelled ({data.cancelled.length})
          </button>
          {showCancelled &&
            data.cancelled.map((s) => (
              <SubscriptionRow
                key={s.key}
                s={s}
                accounts={props.accounts}
                act={act}
                open={openKey === s.key}
                onToggle={() => setOpenKey(openKey === s.key ? null : s.key)}
              />
            ))}
        </section>
      )}

      {data.dismissed.length > 0 && (
        <section className="money-card">
          <button type="button" className="link-btn subs-toggle" onClick={() => setShowDismissed(!showDismissed)}>
            {showDismissed ? '▾' : '▸'} Dismissed suggestions ({data.dismissed.length})
          </button>
          {showDismissed &&
            data.dismissed.map((d) => (
              <div key={d.key} className="money-account">
                <span className="subs-name">{d.name}</span>
                <span className="muted">dismissed {new Date(d.dismissedAt).toLocaleDateString()}</span>
                <button type="button" className="btn ghost subs-push" onClick={() => void act(() => api.money.restoreSuggestion(d.key), `${d.name} will be suggested again if it still looks recurring.`)}>
                  Restore
                </button>
              </div>
            ))}
        </section>
      )}
    </div>
  )
}

/** One alert line (Money › Subscriptions and the Today card). */
export function SubscriptionAlertRow(props: { alert: SubscriptionAlert; act: Act; onOpen?: () => void }): React.JSX.Element {
  const { alert: a, act } = props
  const icon = a.kind === 'upcoming' ? '⏰' : a.kind === 'price' ? '↑' : a.kind === 'stopped' ? '?' : '＋'
  return (
    <div className={`subs-alert ${a.kind}`} onClick={(e) => e.stopPropagation()}>
      <span className="subs-alert-icon" aria-hidden>
        {icon}
      </span>
      <button type="button" className="link-btn subs-alert-name" onClick={props.onOpen} disabled={!props.onOpen}>
        {a.name}
      </button>
      <span className="subs-alert-amt">
        {a.previousAmountCents != null && (
          <>
            <Amount cents={a.previousAmountCents} /> →{' '}
          </>
        )}
        <Amount cents={a.amountCents} />
      </span>
      <span className="muted subs-alert-text">{a.text}</span>
      <span className="subs-push toolbar">
        {a.kind === 'new' ? (
          <>
            <button type="button" className="btn primary" onClick={() => void act(() => api.money.confirmSuggestion(a.targetKey), `${a.name} added to your subscriptions.`)}>
              Confirm
            </button>
            <button type="button" className="btn ghost" onClick={() => void act(() => api.money.dismissSuggestion(a.targetKey), `${a.name} dismissed.`)}>
              Dismiss
            </button>
          </>
        ) : (
          <button type="button" className="btn ghost" onClick={() => void act(() => api.money.ackSubscriptionAlert(a.id))}>
            Got it
          </button>
        )}
      </span>
    </div>
  )
}

function SuggestionRow(props: { s: SubscriptionSuggestion; act: Act }): React.JSX.Element {
  const { s, act } = props
  const [category, setCategory] = useState(s.category)
  const [open, setOpen] = useState(false)
  return (
    <div className="subs-row">
      <div className="money-account">
        <button type="button" className="link-btn subs-name" onClick={() => setOpen(!open)} title="Show the charges">
          {open ? '▾' : '▸'} {s.name}
        </button>
        <span className="subs-amt">
          <Amount cents={s.amountCents} />
          <span className="muted">{PER[s.frequency]}</span>
        </span>
        <span className="muted subs-meta">
          {SUB_FREQUENCY_LABEL[s.frequency]} · {s.count} charges since {subDate(s.firstDate)} · {s.accountName} · next ~{subDate(s.nextDate)}
        </span>
        <span className="subs-push toolbar">
          <CategoryInput value={category} onChange={setCategory} />
          <button type="button" className="btn primary" onClick={() => void act(() => api.money.confirmSuggestion(s.key, { category }), `${s.name} added.`)}>
            Confirm
          </button>
          <button type="button" className="btn ghost" onClick={() => void act(() => api.money.dismissSuggestion(s.key), `${s.name} dismissed. It won't be suggested again.`)}>
            Dismiss
          </button>
        </span>
      </div>
      {open && <Charges charges={s.charges} />}
    </div>
  )
}

function Charges(props: { charges: Subscription['charges'] }): React.JSX.Element {
  if (!props.charges.length) return <p className="muted money-hint subs-indent">No bank charges matched yet.</p>
  return (
    <div className="money-payments">
      {props.charges.map((c, i) => (
        <div key={i} className="money-payment">
          <span>{subDate(c.date)}</span>
          <span className="muted" title={c.description}>
            {c.description}
          </span>
          <Amount cents={c.amountCents} />
        </div>
      ))}
    </div>
  )
}

const CATEGORY_LIST_ID = 'subs-categories'

function CategoryInput(props: { value: string; onChange: (v: string) => void }): React.JSX.Element {
  return (
    <input type="text" className="subs-cat-input" list={CATEGORY_LIST_ID} value={props.value} onChange={(e) => props.onChange(e.target.value)} aria-label="Category" />
  )
}

function SubscriptionRow(props: { s: Subscription; accounts: MoneyAccount[]; act: Act; open: boolean; onToggle: () => void }): React.JSX.Element {
  const { s, act } = props
  return (
    <div className={`subs-row${s.excluded ? ' excluded' : ''}${s.status === 'cancelled' ? ' cancelled' : ''}`}>
      <div className="money-account">
        <button type="button" className="link-btn subs-name" onClick={props.onToggle}>
          {props.open ? '▾' : '▸'} {s.name}
        </button>
        <span className="subs-amt">
          <Amount cents={s.amountCents} />
          <span className="muted">{PER[s.frequency]}</span>
        </span>
        <span className="muted subs-meta">
          {s.status === 'cancelled'
            ? `Cancelled ${s.cancelledAt ? new Date(s.cancelledAt).toLocaleDateString() : ''}`
            : s.excluded
              ? s.excludedReason
              : `Next ${subDate(s.nextDate)}`}
          {s.accountName ? ` · ${s.accountName}` : ''} · {s.category}
        </span>
        <span className="subs-push subs-tags">
          {s.wantCancel && <span className="subs-tag warn">Want to cancel</span>}
          {s.stopped && <span className="subs-tag">Stopped charging?</span>}
          {s.origin === 'loan' && <span className="subs-tag">Loan</span>}
          {s.excluded && <span className="subs-tag">Not counted</span>}
        </span>
      </div>
      {props.open && (
        <div className="subs-detail">
          <Charges charges={s.charges} />
          {s.origin === 'loan' ? (
            <p className="muted money-hint">From the loan account. Change its payment or deferral on the Overview tab.</p>
          ) : (
            <>
              <CancelHelper s={s} act={act} />
              <SubscriptionForm
                accounts={props.accounts}
                initial={s}
                submitLabel="Save"
                onSubmit={(input) => act(() => api.money.updateSubscription(s.id!, input), 'Saved.')}
              />
              <div className="toolbar">
                {s.status === 'cancelled' ? (
                  <button type="button" className="btn" onClick={() => void act(() => api.money.updateSubscription(s.id!, { status: 'active' }), `${s.name} is active again.`)}>
                    Reactivate
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void act(() => api.money.updateSubscription(s.id!, { status: 'cancelled' }), `${s.name} marked cancelled (left out of the totals).`)}
                    title="After you've cancelled it with the company"
                  >
                    Mark cancelled
                  </button>
                )}
                <button
                  type="button"
                  className="btn danger"
                  onClick={() => {
                    if (confirm(`Delete ${s.name}? If it still shows up in your bank data it may be suggested again.`)) void act(() => api.money.deleteSubscription(s.id!), 'Deleted.')
                  }}
                >
                  Delete
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** "Want to cancel" + where/how to cancel. Forge Desk only stores the link and note. */
function CancelHelper(props: { s: Subscription; act: Act }): React.JSX.Element {
  const { s, act } = props
  const [url, setUrl] = useState(s.cancelUrl ?? '')
  const [note, setNote] = useState(s.cancelNote ?? '')
  useEffect(() => {
    setUrl(s.cancelUrl ?? '')
    setNote(s.cancelNote ?? '')
  }, [s.cancelUrl, s.cancelNote])
  return (
    <div className="subs-cancel">
      {s.status === 'active' && (
        <label className="toggle">
          <input type="checkbox" checked={s.wantCancel} onChange={(e) => void act(() => api.money.updateSubscription(s.id!, { wantCancel: e.target.checked }))} />
          Want to cancel
        </label>
      )}
      <div className="money-form-grid">
        <label className="field">
          <span>Cancel link</span>
          <input type="text" value={url} placeholder="https://…" onChange={(e) => setUrl(e.target.value)} />
        </label>
        <label className="field">
          <span>How to cancel (note)</span>
          <input type="text" value={note} placeholder="e.g. Account › Membership › Cancel" onChange={(e) => setNote(e.target.value)} />
        </label>
      </div>
      <div className="toolbar">
        <button type="button" className="btn" onClick={() => void act(() => api.money.updateSubscription(s.id!, { cancelUrl: url, cancelNote: note }), 'Cancel info saved.')}>
          Save cancel info
        </button>
        {s.cancelUrl && (
          <a className="btn ghost" href={s.cancelUrl} target="_blank" rel="noreferrer">
            Open cancel page
          </a>
        )}
      </div>
    </div>
  )
}

function SubscriptionForm(props: {
  accounts: MoneyAccount[]
  initial?: Subscription
  submitLabel: string
  onSubmit: (input: SubscriptionInput) => Promise<unknown>
  onCancel?: () => void
}): React.JSX.Element {
  const i = props.initial
  const [name, setName] = useState(i?.name ?? '')
  const [amount, setAmount] = useState(i ? (i.amountCents / 100).toFixed(2) : '')
  const [frequency, setFrequency] = useState<SubFrequency>(i?.frequency ?? 'monthly')
  const [nextDate, setNextDate] = useState(i?.nextDate ?? '')
  const [account, setAccount] = useState<string>(i?.accountId != null ? String(i.accountId) : i?.accountLabel ? 'other' : '')
  const [label, setLabel] = useState(i?.accountLabel ?? '')
  const [category, setCategory] = useState(i?.category ?? 'Entertainment')
  const [notes, setNotes] = useState(i?.notes ?? '')
  const accounts = props.accounts.filter((a) => !a.hidden && a.kind !== 'loan')
  const submit = async (): Promise<void> => {
    let cents: number | null
    try {
      cents = dollarsToCents(amount)
    } catch (e) {
      alert((e as Error).message)
      return
    }
    const input: SubscriptionInput = {
      name,
      amountCents: cents == null ? 0 : Math.abs(cents),
      frequency,
      nextDate: nextDate || null,
      accountId: account && account !== 'other' ? Number(account) : null,
      accountLabel: account === 'other' ? label : null,
      category,
      notes
    }
    const r = await props.onSubmit(input)
    if (r !== undefined && !i) {
      setName('')
      setAmount('')
      setNextDate('')
      setNotes('')
    }
  }
  return (
    <form
      className="money-form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <div className="money-form-grid">
        <label className="field">
          <span>Name</span>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Netflix" autoFocus={!i} />
        </label>
        <label className="field">
          <span>Amount per charge</span>
          <input type="text" value={amount} placeholder="0.00" onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label className="field">
          <span>How often</span>
          <select value={frequency} onChange={(e) => setFrequency(e.target.value as SubFrequency)}>
            {SUB_FREQUENCIES.map((f) => (
              <option key={f} value={f}>
                {SUB_FREQUENCY_LABEL[f]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{i?.charges.length ? 'Next charge (bank data wins)' : 'Next charge'}</span>
          <input type="date" value={nextDate} onChange={(e) => setNextDate(e.target.value)} />
        </label>
        <label className="field">
          <span>Account or card</span>
          <select value={account} onChange={(e) => setAccount(e.target.value)}>
            <option value="">—</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
            <option value="other">Other (type it)</option>
          </select>
        </label>
        {account === 'other' && (
          <label className="field">
            <span>Card / account name</span>
            <input type="text" value={label} placeholder="Visa card" onChange={(e) => setLabel(e.target.value)} />
          </label>
        )}
        <label className="field">
          <span>Category</span>
          <CategoryInput value={category} onChange={setCategory} />
        </label>
        <label className="field">
          <span>Notes</span>
          <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </label>
      </div>
      <div className="toolbar">
        <button type="submit" className="btn primary">
          {props.submitLabel}
        </button>
        {props.onCancel && (
          <button type="button" className="btn ghost" onClick={props.onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  )
}

function AddSubscription(props: { accounts: MoneyAccount[]; act: Act }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <div className="toolbar">
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          Add subscription
        </button>
        <span className="muted money-hint">For anything the bank feed can't see (or before SimpleFIN is connected). Bank charges with the same name link up by themselves.</span>
      </div>
    )
  }
  return (
    <>
      <h2 className="section-title">New subscription</h2>
      <SubscriptionForm
        accounts={props.accounts}
        submitLabel="Add subscription"
        onSubmit={async (input) => {
          const r = await props.act(() => api.money.addSubscription(input), `${input.name.trim()} added.`)
          if (r) setOpen(false)
          return r
        }}
        onCancel={() => setOpen(false)}
      />
    </>
  )
}
