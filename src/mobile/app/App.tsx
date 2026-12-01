// The phone app's shell (Forge #305): connection + sign-in, then the board (Forge #306: Today, the
// task tree, quick add, complete / reopen; Board.tsx) with the sync status chip in the header and a
// Phone tab (sync facts, sign out), and (Forge #307) the item detail screen (fields, notes, timer) and
// the running-timer bar above the tabs (Detail.tsx), and (Forge #360) the Time tab (Time.tsx), and
// (Forge #361) the Watch later tab (WatchLater.tsx).
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { connectHost, type HostClient } from '../db/protocol.ts'
import type { PhoneStatus, PhoneSyncResult } from '../db/host.ts'
import { validateSyncConfig, type SyncConfig } from '../../shared/sync/model.ts'
import { CONFIG_STORAGE_KEY, resolveConfig } from './config.ts'
import { Session } from './session.ts'
import { initialSyncLoop, syncChip, syncDue, syncLoopReduce } from './sync-loop.ts'
import { QuickAdd, TodayScreen, TreeScreen, type BoardActions } from './Board.tsx'
import { ItemDetailScreen, TimerBar } from './Detail.tsx'
import { ReviewScreen } from './Review.tsx'
import { TimeScreen } from './Time.tsx'
import { WatchLaterScreen } from './WatchLater.tsx'
import { reviewLink, type ReviewServer } from './review.ts'
import { NativeLayer } from './Native.tsx'
import { isNative, minimizeApp } from './native-bridge.ts'

// Forge #358: Review comes first (the must-have on the phone) and is where a new install opens.
// Forge #360: Time sits after Tasks. Forge #361: Watch later ("Later") after Time.
type Tab = 'review' | 'today' | 'tasks' | 'time' | 'later' | 'phone'
const TABS: readonly Tab[] = ['review', 'today', 'tasks', 'time', 'later', 'phone']
const TAB_LABEL: Record<Tab, string> = { review: 'Review', today: 'Today', tasks: 'Tasks', time: 'Time', later: 'Later', phone: 'Phone' }
const TAB_KEY = 'forge:mobile:tab'

type Phase =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string }
  | { kind: 'setup' }
  | { kind: 'signin' }
  | { kind: 'code'; factorId: string }
  | { kind: 'home'; email: string }

const readStored = (): string | null => {
  try {
    return localStorage.getItem(CONFIG_STORAGE_KEY)
  } catch {
    return null
  }
}

export function App({ worker, onUpdateReady }: { worker: Worker; onUpdateReady: (fn: () => void) => void }): React.JSX.Element {
  const initial = useMemo(
    () => resolveConfig({ env: { url: import.meta.env.VITE_SUPABASE_URL, key: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY }, stored: readStored() }),
    []
  )
  const [config, setConfig] = useState<SyncConfig | null>(initial.config)
  const session = useMemo(() => (config ? new Session(config) : null), [config])
  const sessionRef = useRef<Session | null>(session)
  sessionRef.current = session
  const host: HostClient = useMemo(() => connectHost(worker as never, () => sessionRef.current?.rpc ?? null), [worker])

  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  const [status, setStatus] = useState<PhoneStatus | null>(null)
  const [updateReady, setUpdateReady] = useState(false)
  // A phone alert's link (`#review/<uid>`) opens that item on the Review tab.
  const [reviewUid, setReviewUid] = useState<string | null>(() => reviewLink(location.hash))
  const [tab, setTab] = useState<Tab>(() => {
    if (reviewLink(location.hash) !== null) return 'review'
    try {
      const t = localStorage.getItem(TAB_KEY)
      return (TABS as readonly string[]).includes(t ?? '') ? (t as Tab) : 'review'
    } catch {
      return 'review'
    }
  })
  useEffect(() => {
    const onHash = () => {
      const uid = reviewLink(location.hash)
      if (uid === null) return
      setTab('review')
      setReviewUid(uid || null)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const openReview = (uid: string | null) => {
    setReviewUid(uid)
    try {
      history.replaceState(null, '', uid ? `#review/${uid}` : location.pathname + location.search)
    } catch {
      /* ignore */
    }
  }
  // Forge #359: Android's back button closes what's open, then goes to Review, then leaves the app.
  const goBack = () => {
    if (openId !== null) setOpenId(null)
    else if (adding) setAdding(null)
    else if (tab === 'review' && reviewUid) openReview(null)
    else if (tab !== 'review') chooseTab('review')
    else minimizeApp()
  }
  const chooseTab = (t: Tab) => {
    setTab(t)
    try {
      localStorage.setItem(TAB_KEY, t)
    } catch {
      /* ignore */
    }
  }
  // Board screens reload when `version` moves (a write here, or a sync that pulled something);
  // `changes` tells the sync loop a local change is waiting (synced 3 s later).
  const [version, setVersion] = useState(0)
  const [changes, setChanges] = useState(0)
  const [adding, setAdding] = useState<{ parentId: number | null } | null>(null)
  const [openId, setOpenId] = useState<number | null>(null)
  const [toast, setToast] = useState<{ text: string; undo?: () => void; id: number } | null>(null)
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast((c) => (c?.id === toast.id ? null : c)), 5000)
    return () => clearTimeout(t)
  }, [toast])
  const onChanged = useCallback(() => {
    setVersion((v) => v + 1)
    setChanges((c) => c + 1)
    void host.call<PhoneStatus>('status').then(setStatus, () => undefined)
  }, [host])
  const bumpVersion = useCallback(() => setVersion((v) => v + 1), [])
  const showToast = useCallback((text: string, undo?: () => void) => setToast({ text, undo, id: Date.now() }), [])
  const board: BoardActions = { host, version, onChanged, toast: showToast, onOpen: setOpenId }
  useEffect(() => onUpdateReady(() => setUpdateReady(true)), [onUpdateReady])

  const enterHome = useCallback(
    async (userId: string, email: string) => {
      setStatus(await host.call<PhoneStatus>('signedIn', userId))
      // Ask Android not to evict the local copy (plan section 2); harmless if refused.
      void navigator.storage?.persist?.().catch(() => undefined)
      setPhase({ kind: 'home', email })
    },
    [host]
  )

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const s = await host.call<PhoneStatus>('open')
        if (cancelled) return
        setStatus(s)
        if (!session) return setPhase({ kind: 'setup' })
        const me = await session.current()
        if (cancelled) return
        if (me) await enterHome(me.userId, me.email)
        else setPhase({ kind: 'signin' })
      } catch (err) {
        if (!cancelled) setPhase({ kind: 'failed', message: (err as Error).message })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [host, session, enterHome])

  const signOut = async () => {
    if (!confirm('Sign out and remove the board from this phone? Everything already synced stays on the server and the PC.')) return
    await session?.signOut()
    setStatus(await host.call<PhoneStatus>('wipe'))
    setPhase({ kind: 'signin' })
  }

  return (
    <div className="app">
      <header className="top">
        <img src="./icons/icon-192.png" alt="" className="logo" />
        <h1>Forge Desk</h1>
        {phase.kind === 'home' && status && (
          <SyncLoop host={host} status={status} onStatus={setStatus} changes={changes} onPulled={bumpVersion} />
        )}
      </header>
      {updateReady && (
        <div className="banner">
          A new version is ready. <button onClick={() => location.reload()}>Reload</button>
        </div>
      )}
      {phase.kind === 'home' && session && isNative() && (
        <NativeLayer
          server={session.client as unknown as ReviewServer}
          onOpenReview={(uid) => {
            setOpenId(null)
            setAdding(null)
            setTab('review')
            openReview(uid || null)
          }}
          onBack={goBack}
        />
      )}
      <main>
        {phase.kind === 'loading' && <p className="muted">Opening…</p>}
        {phase.kind === 'failed' && <p className="error">{phase.message}</p>}
        {phase.kind === 'setup' && (
          <ConnectionForm
            error={initial.error}
            onSave={(c) => {
              try {
                localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(c))
              } catch {
                /* private mode: kept for this visit only */
              }
              setConfig(c)
              setPhase({ kind: 'signin' })
            }}
          />
        )}
        {(phase.kind === 'signin' || phase.kind === 'code') && session && (
          <SignIn
            session={session}
            factorId={phase.kind === 'code' ? phase.factorId : null}
            onCode={(factorId) => setPhase({ kind: 'code', factorId })}
            onSignedIn={(userId, email) => enterHome(userId, email)}
            onChangeProject={
              initial.fromBuild
                ? null
                : () => {
                    try {
                      localStorage.removeItem(CONFIG_STORAGE_KEY)
                    } catch {
                      /* ignore */
                    }
                    setConfig(null)
                    setPhase({ kind: 'setup' })
                  }
            }
          />
        )}
        {phase.kind === 'home' && status && tab === 'review' && session && (
          <ReviewScreen
            server={session.client as unknown as ReviewServer}
            host={host}
            version={version}
            toast={(t) => showToast(t)}
            openUid={reviewUid}
            onOpenUid={openReview}
          />
        )}
        {phase.kind === 'home' && status && tab === 'today' && <TodayScreen {...board} />}
        {phase.kind === 'home' && status && tab === 'tasks' && <TreeScreen {...board} onAddUnder={(parentId) => setAdding({ parentId })} />}
        {phase.kind === 'home' && status && tab === 'time' && <TimeScreen {...board} />}
        {phase.kind === 'home' && status && tab === 'later' && session && (
          <WatchLaterScreen server={session.client as unknown as ReviewServer} toast={(t) => showToast(t)} />
        )}
        {phase.kind === 'home' && status && tab === 'phone' && <Home email={phase.email} status={status} onSignOut={signOut} />}
      </main>
      {phase.kind === 'home' && (
        <>
          {openId !== null && <ItemDetailScreen {...board} id={openId} onClose={() => setOpenId(null)} />}
          {adding && <QuickAdd {...board} parentId={adding.parentId} onClose={() => setAdding(null)} />}
          {openId === null && tab !== 'time' && <TimerBar {...board} />}
          {toast && (
            <div className="toast" role="status">
              <span>{toast.text}</span>
              {toast.undo && (
                <button
                  className="small"
                  onClick={() => {
                    const undo = toast.undo!
                    setToast(null)
                    undo()
                  }}
                >
                  Undo
                </button>
              )}
            </div>
          )}
          {!adding && openId === null && tab !== 'review' && tab !== 'time' && tab !== 'later' && (
            <button className="fab" onClick={() => setAdding({ parentId: null })} aria-label="Quick add">
              +
            </button>
          )}
          <nav className="tabs">
            {TABS.map((t) => (
              <button key={t} className={tab === t ? 'on' : ''} onClick={() => chooseTab(t)} aria-current={tab === t ? 'page' : undefined}>
                {TAB_LABEL[t]}
              </button>
            ))}
          </nav>
        </>
      )}
      {phase.kind !== 'home' && <footer className="muted small">v{__APP_VERSION__}</footer>}
    </div>
  )
}

function ConnectionForm({ error, onSave }: { error: string | null; onSave: (c: SyncConfig) => void }): React.JSX.Element {
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  const [problem, setProblem] = useState<string | null>(error)
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault()
        try {
          onSave(validateSyncConfig({ url, publishableKey: key }))
        } catch (err) {
          setProblem((err as Error).message)
        }
      }}
    >
      <h2>Connect to your sync project</h2>
      <p className="muted">The same Project URL and publishable key as Settings › Sync on the PC (Supabase › Project Settings › API).</p>
      <label>
        Project URL
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://<ref>.supabase.co" inputMode="url" autoCapitalize="off" />
      </label>
      <label>
        Publishable key
        <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="sb_publishable_…" autoCapitalize="off" autoComplete="off" />
      </label>
      {problem && <p className="error">{problem}</p>}
      <button type="submit" className="primary">
        Continue
      </button>
    </form>
  )
}

function SignIn(props: {
  session: Session
  factorId: string | null
  onCode: (factorId: string) => void
  onSignedIn: (userId: string, email: string) => Promise<void>
  onChangeProject: (() => void) | null
}): React.JSX.Element {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setProblem(null)
    try {
      const step = props.factorId ? await props.session.verifyCode(props.factorId, code) : await props.session.signIn(email, password)
      setPassword('')
      if (step.kind === 'needs-code') props.onCode(step.factorId)
      else await props.onSignedIn(step.userId, step.email)
    } catch (err) {
      setProblem((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="card" onSubmit={submit}>
      <h2>{props.factorId ? 'Two-factor code' : 'Sign in'}</h2>
      {props.factorId ? (
        <label>
          Code from your authenticator app
          <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" autoFocus />
        </label>
      ) : (
        <>
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" autoCapitalize="off" />
          </label>
          <label>
            Password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </label>
        </>
      )}
      {problem && <p className="error">{problem}</p>}
      <button type="submit" className="primary" disabled={busy}>
        {busy ? 'Signing in…' : props.factorId ? 'Verify' : 'Sign in'}
      </button>
      {props.onChangeProject && !props.factorId && (
        <button type="button" className="link" onClick={props.onChangeProject}>
          Use a different sync project
        </button>
      )}
    </form>
  )
}

function Home({ email, status, onSignOut }: { email: string; status: PhoneStatus; onSignOut: () => void }): React.JSX.Element {
  return (
    <section className="card">
      <h2>On this phone</h2>
      <dl className="facts">
        <dt>Board items</dt>
        <dd>{status.items}</dd>
        <dt>Last synced</dt>
        <dd>{status.lastPullAt ? new Date(status.lastPullAt).toLocaleString() : 'not yet'}</dd>
        <dt>Waiting to send</dt>
        <dd>{status.pending}</dd>
        {status.conflicts > 0 && (
          <>
            <dt>Conflicts</dt>
            <dd>{status.conflicts} (see Settings › Sync on the PC)</dd>
          </>
        )}
        <dt>Signed in as</dt>
        <dd>{email}</dd>
      </dl>
      {status.lastError && <p className="error">{status.lastError}</p>}
      <p className="muted small">Everything works offline: changes wait here and go out with the next sync. Forge Desk v{__APP_VERSION__}</p>
      <button className="danger" onClick={onSignOut}>
        Sign out and remove from this phone
      </button>
    </section>
  )
}

/** Runs the sync timer (sync-loop.ts) and shows the status chip + Sync now. */
function SyncLoop({
  host,
  status,
  onStatus,
  changes,
  onPulled
}: {
  host: HostClient
  status: PhoneStatus
  onStatus: (s: PhoneStatus) => void
  /** Bumped by every local write */
  changes: number
  /** A run brought changes in: the screens reload */
  onPulled: () => void
}): React.JSX.Element {
  const [loop, dispatch] = useReducer(syncLoopReduce, undefined, () => ({
    ...syncLoopReduce(initialSyncLoop(), { type: 'signed-in' }),
    online: navigator.onLine,
    visible: document.visibilityState === 'visible'
  }))
  useEffect(() => {
    const online = () => dispatch({ type: 'online', online: navigator.onLine })
    const visible = () => dispatch({ type: 'visible', visible: document.visibilityState === 'visible', now: Date.now() })
    window.addEventListener('online', online)
    window.addEventListener('offline', online)
    document.addEventListener('visibilitychange', visible)
    const tick = setInterval(() => dispatch({ type: 'visible', visible: document.visibilityState === 'visible', now: Date.now() }), 5000)
    return () => {
      window.removeEventListener('online', online)
      window.removeEventListener('offline', online)
      document.removeEventListener('visibilitychange', visible)
      clearInterval(tick)
    }
  }, [])
  useEffect(() => {
    if (changes > 0) dispatch({ type: 'changed', now: Date.now() })
  }, [changes])
  useEffect(() => {
    if (!syncDue(loop, Date.now())) return
    dispatch({ type: 'started' })
    host
      .call<PhoneSyncResult>('sync')
      .then((r) => {
        onStatus(r.status)
        if (r.result.status === 'ok' && r.result.pulled > 0) onPulled()
        dispatch({ type: 'finished', now: Date.now(), ok: r.result.status === 'ok' || r.result.status === 'skipped', pending: r.status.pending })
      })
      .catch(() => dispatch({ type: 'finished', now: Date.now(), ok: false, pending: status.pending }))
  }, [loop, host, onStatus, onPulled, status.pending])
  const chip = syncChip({ online: loop.online, running: loop.running, pending: status.pending, conflicts: status.conflicts, lastPullAt: status.lastPullAt, lastError: status.lastError })
  return (
    <div className="sync">
      <span className={`chip ${chip.tone}`}>{chip.label}</span>
      <button className="small" disabled={loop.running || !loop.online} onClick={() => dispatch({ type: 'sync-now' })}>
        Sync now
      </button>
    </div>
  )
}
