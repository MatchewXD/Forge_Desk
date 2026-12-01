// The Android app's extras (Forge #359), mounted only when running inside the Capacitor app: native
// notifications for "ready for review" / "merge stopped" (from the PC's Review snapshot, while the app
// is open or in the background), forgedesk:// links and tapped notifications opening the item,
// Android's back button, and the "new version available" banner.
import { useEffect, useRef, useState } from 'react'
import { loadReview, type ReviewServer } from './review.ts'
import { APK_CHECK_MS, NATIVE_ALERT_POLL_MS, deepLinkHash, reviewAlerts, type ApkUpdate } from './native.ts'
import { checkApkUpdate, listenNative, openExternal, prepareNotifications, showAlerts } from './native-bridge.ts'

const SEEN_KEY = 'forge:mobile:alertsSeen'

function readSeen(): string[] | null {
  try {
    const raw = localStorage.getItem(SEEN_KEY)
    const v = raw ? (JSON.parse(raw) as unknown) : null
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : null
  } catch {
    return null
  }
}

function writeSeen(keys: string[]): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(keys))
  } catch {
    /* ignore */
  }
}

export function NativeLayer(props: {
  server: ReviewServer
  /** Open an item on the Review tab ('' = the list) */
  onOpenReview: (uid: string) => void
  /** Android's back button */
  onBack: () => void
}): React.JSX.Element | null {
  const [update, setUpdate] = useState<ApkUpdate | null>(null)
  const [hidden, setHidden] = useState<string | null>(null)
  const latest = useRef(props)
  latest.current = props

  useEffect(
    () =>
      listenNative({
        onUrl: (url) => {
          const hash = deepLinkHash(url)
          if (hash !== null) latest.current.onOpenReview(hash.replace(/^#review\/?/, ''))
        },
        onTask: (uid) => latest.current.onOpenReview(uid),
        onBack: () => latest.current.onBack()
      }),
    []
  )

  useEffect(() => {
    let stopped = false
    let allowed = false
    const look = async () => {
      try {
        const state = await loadReview(latest.current.server)
        if (stopped) return
        const r = reviewAlerts(state.items, readSeen())
        writeSeen(r.seen)
        if (allowed && r.show.length) await showAlerts(r.show)
      } catch {
        /* offline: try again next time */
      }
    }
    void prepareNotifications().then((ok) => {
      allowed = ok
      void look()
    })
    const t = setInterval(() => void look(), NATIVE_ALERT_POLL_MS)
    return () => {
      stopped = true
      clearInterval(t)
    }
  }, [])

  useEffect(() => {
    const check = () => void checkApkUpdate(__APP_VERSION__).then(setUpdate)
    check()
    const t = setInterval(check, APK_CHECK_MS)
    return () => clearInterval(t)
  }, [])

  if (!update || hidden === update.version) return null
  return (
    <div className="banner">
      Forge Desk {update.version} is available.{' '}
      <button onClick={() => openExternal(update.url)}>Download</button>{' '}
      <button className="link" onClick={() => setHidden(update.version)}>
        Later
      </button>
    </div>
  )
}
