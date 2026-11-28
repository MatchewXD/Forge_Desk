// The phone app's shell (Forge #305): connection + sign-in, then a home screen with the sync status
// chip, Sync now and Sign out. The board screens (Today, tree, quick add, item detail, timer) come in
// the next tasks (docs/SYNC_PLAN.md section 13, tasks 8 and 9) on top of this.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { connectHost, type HostClient } from '../db/protocol.ts'
import type { PhoneStatus, PhoneSyncResult } from '../db/host.ts'
import { validateSyncConfig, type SyncConfig } from '../../shared/sync/model.ts'
import { CONFIG_STORAGE_KEY, resolveConfig } from './config.ts'
import { Session } from './session.ts'
import { initialSyncLoop, syncChip, syncDue, syncLoopReduce } from './sync-loop.ts'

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
        {phase.kind === 'home' && status && <SyncLoop host={host} status={status} onStatus={setStatus} />}
      </header>
      {updateReady && (
        <div className="banner">
          A new version is ready. <button onClick={() => location.reload()}>Reload</button>
        </div>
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
        {phase.kind === 'home' && status && <Home email={phase.email} status={status} onSignOut={signOut} />}
      </main>
      <footer className="muted small">v{__APP_VERSION__}</footer>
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
      <p className="muted small">The Today list, the task tree and quick add arrive in the next update.</p>
      <button className="danger" onClick={onSignOut}>
        Sign out and remove from this phone
      </button>
    </section>
  )
}

/** Runs the sync timer (sync-loop.ts) and shows the status chip + Sync now. */
function SyncLoop({ host, status, onStatus }: { host: HostClient; status: PhoneStatus; onStatus: (s: PhoneStatus) => void }): React.JSX.Element {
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
    if (!syncDue(loop, Date.now())) return
    dispatch({ type: 'started' })
    host
      .call<PhoneSyncResult>('sync')
      .then((r) => {
        onStatus(r.status)
        dispatch({ type: 'finished', now: Date.now(), ok: r.result.status === 'ok' || r.result.status === 'skipped', pending: r.status.pending })
      })
      .catch(() => dispatch({ type: 'finished', now: Date.now(), ok: false, pending: status.pending }))
  }, [loop, host, onStatus, status.pending])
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
