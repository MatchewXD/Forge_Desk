// Settings › Sync (Forge #303, docs/SYNC_PLAN.md section 13 task 4) and the sidebar sync badge. The
// password goes to the main process only to sign in; tokens never come back here.
import { useEffect, useState } from 'react'
import { syncBadge, validateSyncConfig, type FirstUploadSummary, type SyncOverview } from '@shared/sync/model.ts'

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'never'
}

/** Overview, refreshed whenever the main process says a sync ran or the connection changed. */
function useSyncOverview(): [SyncOverview | null, () => Promise<void>] {
  const [data, setData] = useState<SyncOverview | null>(null)
  const reload = async (): Promise<void> => {
    try {
      setData(await window.forge.sync.get())
    } catch {
      // keep the last one
    }
  }
  useEffect(() => {
    void reload()
    const off = window.forge.sync.onChanged(() => void reload())
    const t = setInterval(() => void reload(), 30_000)
    return () => {
      off()
      clearInterval(t)
    }
  }, [])
  return [data, reload]
}

/** Sidebar badge: hidden until sync is set up, so nothing changes for Matt before that. */
export function SyncBadge(props: { onOpen: () => void }): React.JSX.Element | null {
  const [data] = useSyncOverview()
  const b = syncBadge(data)
  if (!b) return null
  return (
    <button type="button" className={`queue-badge sync-badge tone-${b.tone}`} title={b.detail} onClick={props.onOpen} aria-label={`${b.label}. ${b.detail}`}>
      <span className="queue-dot" aria-hidden />
      <span className="queue-label">{b.label}</span>
    </button>
  )
}

export function SyncSettings(): React.JSX.Element {
  const [data, reload] = useSyncOverview()
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [summary, setSummary] = useState<FirstUploadSummary | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const act = async (fn: () => Promise<unknown>, done?: string | ((r: unknown) => string)): Promise<void> => {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const r = await fn()
      if (done) setMessage(typeof done === 'string' ? done : done(r))
      await reload()
    } catch (err) {
      setError((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    } finally {
      setBusy(false)
    }
  }
  const runText = (r: unknown): string => {
    const s = r as { status: string; reason: string | null; pushed: number; pulled: number }
    if (s.status === 'ok') return `Synced: ${s.pushed} sent, ${s.pulled} received.`
    return `Sync ${s.status}: ${s.reason ?? ''}`
  }

  let problem: string | null = null
  if (url.trim() || key.trim()) {
    try {
      validateSyncConfig({ url, publishableKey: key })
    } catch (err) {
      problem = (err as Error).message
    }
  }

  const c = data?.config
  return (
    <section className="today-section settings-section">
      <h2 className="section-title">Sync (phone app)</h2>
      <p className="muted settings-intro">
        Syncs the board (items, notes, completions, time entries, Up Next, countdowns, ideas) with your own Supabase project, so the phone
        app can use it. This PC keeps working offline; money, email, the Watch List, the asset library and secrets never leave it. Until
        you set it up here, nothing changes.
      </p>

      {!c && (
        <div className="calendar-form">
          <p className="muted small">
            Supabase › Project Settings › API: copy the <strong>Project URL</strong> and the <strong>publishable</strong> key (
            <code>sb_publishable_…</code>). Never paste the secret or service-role key.
          </p>
          <label className="field">
            <span>Project URL</span>
            <input className="add-input" value={url} spellCheck={false} placeholder="https://<ref>.supabase.co" onChange={(e) => setUrl(e.target.value)} />
          </label>
          <label className="field">
            <span>Publishable key</span>
            <input className="add-input" value={key} spellCheck={false} autoComplete="off" placeholder="sb_publishable_…" onChange={(e) => setKey(e.target.value)} />
          </label>
          <div className="calendar-actions">
            <button
              type="button"
              className="btn primary"
              disabled={busy || !url.trim() || !key.trim() || problem !== null}
              onClick={() =>
                void act(async () => {
                  await window.forge.sync.saveConfig({ url, publishableKey: key })
                  setKey('')
                }, 'Saved. Now sign in.')
              }
            >
              Save
            </button>
          </div>
          {problem && <p className="muted small">{problem}</p>}
        </div>
      )}

      {c && (
        <div className="calendar-form">
          <p className="small">
            Project <code>{c.url}</code> · key <code>{c.keyHint}</code>
            {data?.signedIn && data.email ? (
              <>
                {' '}
                · signed in as <strong>{data.email}</strong>
              </>
            ) : null}
          </p>

          {!data?.signedIn && (
            <>
              <label className="field">
                <span>Email (your Supabase user)</span>
                <input className="add-input" value={email} autoComplete="username" spellCheck={false} onChange={(e) => setEmail(e.target.value)} />
              </label>
              <label className="field">
                <span>Password</span>
                <input className="add-input" type="password" value={password} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)} />
              </label>
              <div className="calendar-actions">
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy || !email.trim() || !password}
                  onClick={() =>
                    void act(async () => {
                      await window.forge.sync.signIn(email, password)
                      setPassword('')
                    }, 'Signed in.')
                  }
                >
                  Sign in
                </button>
                <button
                  type="button"
                  className="btn danger"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('Forget this sync project? Nothing on this PC is deleted.')) void act(() => window.forge.sync.removeConfig())
                  }}
                >
                  Remove connection
                </button>
              </div>
            </>
          )}

          {data?.signedIn && !data.enabled && (
            <div className="sync-first-upload">
              <h3 className="small">First upload</h3>
              {!summary ? (
                <button type="button" className="btn primary" disabled={busy} onClick={() => void act(async () => setSummary(await window.forge.sync.firstUploadSummary()))}>
                  Review the first upload…
                </button>
              ) : (
                <>
                  <ul className="muted small">
                    {summary.tables.map((t) => (
                      <li key={t.table}>
                        {t.label}: {t.rows}
                      </li>
                    ))}
                  </ul>
                  <p className="sync-warning small">{summary.warning}</p>
                  <div className="calendar-actions">
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy}
                      onClick={() => void act(() => window.forge.sync.firstUpload(), runText)}
                    >
                      Upload {summary.total} rows and start syncing
                    </button>
                    <button type="button" className="btn" disabled={busy} onClick={() => setSummary(null)}>
                      Not now
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {data?.signedIn && data.enabled && (
            <>
              <ul className="muted small sync-status">
                <li>Last sent: {when(data.lastPushAt)} · last received: {when(data.lastPullAt)}</li>
                <li>Waiting to send: {data.pending}</li>
                {data.lastError && <li className="sync-error">Problem: {data.lastError}</li>}
                {data.lastRun && data.lastRun.status !== 'ok' && !data.lastError && (
                  <li>
                    Last run {data.lastRun.status}: {data.lastRun.reason}
                  </li>
                )}
              </ul>
              <div className="calendar-actions">
                <button type="button" className="btn primary" disabled={busy || data.running} onClick={() => void act(() => window.forge.sync.syncNow(), runText)}>
                  {data.running ? 'Syncing…' : 'Sync now'}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('Upload every board row again (for example to a fresh Supabase project)? Existing rows on the server are merged, not duplicated.')) {
                      void act(() => window.forge.sync.reuploadAll(), runText)
                    }
                  }}
                >
                  Re-upload everything
                </button>
              </div>
            </>
          )}

          {data?.signedIn && (
            <div className="calendar-actions">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  if (window.confirm('Sign out of sync? Syncing stops; the board on this PC stays as it is.')) void act(() => window.forge.sync.signOut(), 'Signed out.')
                }}
              >
                Sign out
              </button>
            </div>
          )}

          {data && data.conflicts.length > 0 && (
            <details className="sync-conflicts">
              <summary className="small">
                Conflicts ({data.openConflicts} open, {data.conflicts.length} listed)
              </summary>
              <ul className="small">
                {data.conflicts.map((x) => (
                  <li key={x.id} className={x.resolvedAt ? 'muted' : ''}>
                    {when(x.at)} · {x.table} · {x.kind}
                    {x.note ? `: ${x.note}` : ''}
                    {x.resolvedAt ? ' (resolved)' : ''}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {message && <p className="muted small">{message}</p>}
      {error && <p className="sync-error small">{error}</p>}
    </section>
  )
}
