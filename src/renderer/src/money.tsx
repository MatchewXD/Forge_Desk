// Shared Money UI helpers: the Today "Money check" data, and privacy-blurred amounts.
import { useCallback, useEffect, useState } from 'react'
import { formatCents, type MoneyCheck, type SubscriptionAlert } from '@shared/money/model.ts'
import { loadPref, savePref } from './lib'

const api = window.forge
const HIDE_KEY = 'moneyHideAmounts'
const HIDE_EVENT = 'forge:money-hide'

/** "Hide amounts" (blur until clicked). Remembered per machine and shared by every page. */
export function useHideAmounts(): [boolean, (v: boolean) => void] {
  const [hide, setHide] = useState(() => loadPref<boolean>(HIDE_KEY, false))
  useEffect(() => {
    const on = (): void => setHide(loadPref<boolean>(HIDE_KEY, false))
    window.addEventListener(HIDE_EVENT, on)
    return () => window.removeEventListener(HIDE_EVENT, on)
  }, [])
  const set = useCallback((v: boolean) => {
    savePref(HIDE_KEY, v)
    window.dispatchEvent(new Event(HIDE_EVENT))
  }, [])
  return [hide, set]
}

/** An amount. With "Hide amounts" on it is blurred until clicked (click again to hide). */
export function Amount(props: { cents: number | null | undefined; sign?: boolean; className?: string }): React.JSX.Element {
  const [hide] = useHideAmounts()
  const [shown, setShown] = useState(false)
  useEffect(() => setShown(false), [hide])
  const tone = props.cents != null && props.cents > 0 && props.sign ? ' pos' : ''
  const text = formatCents(props.cents, { sign: props.sign })
  if (!hide) return <span className={`amount${tone} ${props.className ?? ''}`}>{text}</span>
  return (
    <span
      className={`amount${tone} ${shown ? '' : 'blurred'} ${props.className ?? ''}`}
      title={shown ? 'Click to hide' : 'Click to show'}
      role="button"
      tabIndex={0}
      onClick={(e) => {
        e.stopPropagation()
        setShown((s) => !s)
      }}
      onKeyDown={(e) => e.key === 'Enter' && setShown((s) => !s)}
    >
      {text}
    </span>
  )
}

export function HideAmountsToggle(): React.JSX.Element {
  const [hide, setHide] = useHideAmounts()
  return (
    <button
      type="button"
      className={`btn${hide ? ' primary' : ''}`}
      onClick={() => setHide(!hide)}
      title="Blur amounts until clicked"
      aria-pressed={hide}
    >
      {hide ? 'Amounts hidden' : 'Hide amounts'}
    </button>
  )
}

/** The Today screen's Money check (+ the sidebar's uncategorized badge). */
export function useMoneyCheck(): MoneyCheck | null {
  const [check, setCheck] = useState<MoneyCheck | null>(null)
  useEffect(() => {
    let alive = true
    const load = (): void => {
      api.money
        .check()
        .then((c) => alive && setCheck(c))
        .catch(() => {})
    }
    load()
    const off = api.money.onChange(load)
    // The week rolls over and auto-refreshes happen while the app stays open.
    const t = setInterval(load, 15 * 60_000)
    return () => {
      alive = false
      off()
      clearInterval(t)
    }
  }, [])
  return check
}

/** Subscription alerts for the Today screen (Forge #212): upcoming charges, price rises, stopped, new. */
export function useSubscriptionAlerts(): SubscriptionAlert[] {
  const [alerts, setAlerts] = useState<SubscriptionAlert[]>([])
  useEffect(() => {
    let alive = true
    const load = (): void => {
      api.money
        .subscriptionAlerts()
        .then((a) => alive && setAlerts(a))
        .catch(() => {})
    }
    load()
    const off = api.money.onChange(load)
    const t = setInterval(load, 15 * 60_000) // "in the next 3 days" moves with the clock
    return () => {
      alive = false
      off()
      clearInterval(t)
    }
  }, [])
  return alerts
}

export function timeAgo(iso: string | null): string {
  if (!iso) return 'never'
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** "12.34" / "1,200" / "" -> cents or null; throws on garbage. */
export function dollarsToCents(input: string): number | null {
  const s = input.trim().replace(/[$,\s]/g, '')
  if (!s) return null
  if (!/^-?\d*(\.\d{0,2})?$/.test(s) || s === '-' || s === '.') throw new Error(`"${input}" isn't an amount`)
  return Math.round(Number(s) * 100)
}
