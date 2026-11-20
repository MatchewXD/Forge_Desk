import { useEffect, useMemo, useState } from 'react'
import {
  EMAIL_CATEGORY_INFO,
  EMAIL_REFRESH_MINUTES,
  filterEmails,
  isEmailCategory,
  type EmailCategory,
  type EmailMessage,
  type EmailSummary
} from '@shared/email/model.ts'
import { countRemoteImages, emailSrcDoc } from '@shared/email/sanitize.ts'
import { loadPref, savePref } from '../lib'
import { useForge } from '../store'

const api = window.forge

function listDate(iso: string): string {
  const d = new Date(iso)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' })
  })
}

const fullDate = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/**
 * Read-only Gmail: Gmail's own tabs (Primary, Promotions, Social, Updates, Forums) plus Starred and
 * Important, from the local cache the main process keeps in sync (start + every 5 minutes). Opening
 * a message fetches its body with BODY.PEEK, so it stays unread in Gmail.
 */
export function EmailView(): React.JSX.Element {
  const { email } = useForge()
  const [tab, setTabState] = useState<EmailCategory>(() => {
    const saved = loadPref<string>('emailTab', 'primary')
    return isEmailCategory(saved) ? saved : 'primary'
  })
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const setTab = (t: EmailCategory): void => {
    setTabState(t)
    savePref('emailTab', t)
  }

  const shown = useMemo(() => {
    if (!email) return []
    // Search covers all loaded mail; otherwise show the current tab.
    return query.trim() ? filterEmails(email.messages, { query }) : filterEmails(email.messages, { category: tab })
  }, [email, tab, query])

  if (!email) return <div className="view" />

  const sync = async (): Promise<void> => {
    setSyncing(true)
    try {
      const r = await api.email.sync()
      setSyncError(r.ok ? null : (r.error ?? 'Sync failed'))
    } catch (e) {
      setSyncError((e as Error).message)
    } finally {
      setSyncing(false)
    }
  }

  const settingsOpen = showSettings || !email.configured

  return (
    <div className="view email-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Email</h1>
            <p className="muted">
              {email.address ?? 'Gmail'} · read-only
              {email.lastSyncAt && (
                <span title={`Refreshes every ${EMAIL_REFRESH_MINUTES} minutes`}> · updated {listDate(email.lastSyncAt)}</span>
              )}
            </p>
          </div>
          <div className="toolbar">
            {email.configured && (
              <input
                type="search"
                className="email-search"
                placeholder="Search loaded mail…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            )}
            <button type="button" className="btn" disabled={!email.configured || syncing} onClick={() => void sync()}>
              {syncing ? 'Refreshing…' : 'Refresh'}
            </button>
            <button type="button" className="btn ghost" onClick={() => setShowSettings((v) => !v)}>
              Settings
            </button>
          </div>
        </header>

        {settingsOpen && (
          <div className="email-settings-wrap">
            <EmailSettings
              address={email.address}
              onDone={email.configured ? () => setShowSettings(false) : undefined}
              onSaved={() => setShowSettings(false)}
            />
          </div>
        )}

        {email.configured && (
          <>
            {(email.offline || email.error || syncError) && (
              <div className="web-banner warn email-banner" role="status">
                {email.offline ? <strong>Offline</strong> : <strong>Couldn’t sync</strong>} — {syncError ?? email.error}
                {email.offline && email.lastSyncAt && <span className="muted"> · showing mail from {fullDate(email.lastSyncAt)}</span>}
              </div>
            )}
            <nav className="email-tabs" aria-label="Gmail categories">
              {email.categories.map((c) => (
                <button
                  key={c.category}
                  type="button"
                  className={`email-tab${!query.trim() && tab === c.category ? ' active' : ''}`}
                  onClick={() => {
                    setQuery('')
                    setTab(c.category)
                  }}
                  title={`${c.total} message${c.total === 1 ? '' : 's'} in Gmail`}
                >
                  {c.label}
                  {c.unread > 0 && <span className="nav-badge">{c.unread}</span>}
                </button>
              ))}
            </nav>
            <div className="email-body">
              <ul className="email-list" aria-label="Messages">
                {shown.length === 0 && (
                  <li className="email-empty muted">
                    {query.trim() ? 'No loaded mail matches.' : email.lastSyncAt ? 'Nothing here.' : 'Loading mail…'}
                  </li>
                )}
                {shown.map((m) => (
                  <EmailRow key={m.id} m={m} active={m.id === selected} showTabs={!!query.trim()} onOpen={() => setSelected(m.id)} />
                ))}
              </ul>
              <div className="email-reader">
                {selected ? (
                  <EmailReader key={selected} id={selected} summary={email.messages.find((m) => m.id === selected) ?? null} />
                ) : (
                  <div className="empty">
                    <p className="muted">Select a message. Opening it here doesn’t mark it as read in Gmail.</p>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function EmailRow(props: { m: EmailSummary; active: boolean; showTabs: boolean; onOpen: () => void }): React.JSX.Element {
  const { m } = props
  return (
    <li>
      <button type="button" className={`email-row${m.unread ? ' unread' : ''}${props.active ? ' active' : ''}`} onClick={props.onOpen}>
        <span className="email-dot" aria-label={m.unread ? 'Unread' : undefined} />
        <span className="email-row-main">
          <span className="email-row-top">
            <span className="email-from" title={m.fromAddress}>
              {m.fromName || m.fromAddress || '(unknown sender)'}
            </span>
            {m.starred && <span className="email-star" title="Starred">★</span>}
            {m.hasAttachments && <span className="muted" title="Has attachments">📎</span>}
            <span className="email-date muted" title={fullDate(m.date)}>
              {listDate(m.date)}
            </span>
          </span>
          <span className="email-subject">{m.subject || '(no subject)'}</span>
          <span className="email-preview muted">{m.preview}</span>
          {props.showTabs && m.categories.length > 0 && (
            <span className="email-row-tabs">
              {m.categories.map((c) => (
                <span key={c} className="mini-status">
                  {EMAIL_CATEGORY_INFO[c].label}
                </span>
              ))}
            </span>
          )}
        </span>
      </button>
    </li>
  )
}

function EmailReader(props: { id: string; summary: EmailSummary | null }): React.JSX.Element {
  const [msg, setMsg] = useState<EmailMessage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [images, setImages] = useState(false)
  const [asText, setAsText] = useState(false)

  useEffect(() => {
    let live = true
    api.email
      .get(props.id)
      .then((m) => live && setMsg(m))
      .catch((e: Error) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [props.id])

  const s = msg ?? props.summary
  if (!s) return <div className="empty muted">{error ?? 'Loading…'}</div>
  const remote = msg?.html ? countRemoteImages(msg.html) : 0

  return (
    <article className="email-message">
      <header className="email-message-head">
        <h2>{s.subject || '(no subject)'}</h2>
        <div className="email-meta">
          <div>
            <strong>{s.fromName || s.fromAddress}</strong> {s.fromName && <span className="muted">&lt;{s.fromAddress}&gt;</span>}
          </div>
          {msg?.to && <div className="muted">To: {msg.to}</div>}
          {msg?.cc && <div className="muted">Cc: {msg.cc}</div>}
          <div className="muted">{fullDate(s.date)}</div>
        </div>
        <div className="toolbar email-actions">
          {msg && (
            <a className="btn primary" href={msg.gmailUrl} target="_blank" rel="noreferrer">
              Open in Gmail
            </a>
          )}
          {msg?.html && (
            <button type="button" className="btn ghost" onClick={() => setAsText((v) => !v)}>
              {asText ? 'Show formatted' : 'Show as text'}
            </button>
          )}
          {msg?.html && !asText && remote > 0 && !images && (
            <button type="button" className="btn ghost" onClick={() => setImages(true)} title="Remote images can tell the sender you opened the mail">
              Load images ({remote})
            </button>
          )}
        </div>
      </header>
      {error && <div className="web-banner warn">{error}</div>}
      {msg?.bodyError && <div className="web-banner warn">Couldn’t load the full message ({msg.bodyError}). Showing the preview.</div>}
      {!msg && !error && <p className="muted email-loading">Loading…</p>}
      {msg?.attachments.length ? (
        <ul className="email-attachments">
          {msg.attachments.map((a, i) => (
            <li key={i} className="mini-status" title={a.type}>
              📎 {a.name} <span className="muted">{formatSize(a.size)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {msg &&
        (msg.html && !asText ? (
          <iframe
            className="email-frame"
            title="Message"
            // No allow-scripts / allow-same-origin: the mail can't run code or reach the app.
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            srcDoc={emailSrcDoc(msg.html, { remoteImages: images })}
          />
        ) : (
          <pre className="email-text">{msg.text || '(empty message)'}</pre>
        ))}
    </article>
  )
}

function EmailSettings(props: { address: string | null; onDone?: () => void; onSaved: () => void }): React.JSX.Element {
  const [address, setAddress] = useState(props.address ?? '')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const act = async (fn: () => Promise<string>): Promise<void> => {
    setBusy(true)
    try {
      setStatus({ kind: 'ok', text: await fn() })
    } catch (e) {
      setStatus({ kind: 'error', text: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="web-card web-settings"
      onSubmit={(e) => {
        e.preventDefault()
        void act(async () => {
          const r = await api.email.saveAccount({ address, appPassword: password })
          setPassword('')
          props.onSaved()
          return `Saved. Loading ${r.address}…`
        })
      }}
    >
      <h2 className="section-title">Gmail connection</h2>
      <p className="muted">
        Forge Desk reads Gmail over IMAP with a Google <strong>app password</strong> (needs 2-Step Verification; create
        one at <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">myaccount.google.com/apppasswords</a>).
        It’s encrypted with Windows (DPAPI) for your user account only and never written in plain text. Forge Desk never
        sends, deletes, moves, labels or marks mail as read.
      </p>
      {props.address && (
        <p>
          Connected as <strong>{props.address}</strong>. Enter a new app password to replace it.
        </p>
      )}
      <label className="field">
        <span>Gmail address</span>
        <input type="email" value={address} autoComplete="off" placeholder="you@gmail.com" onChange={(e) => setAddress(e.target.value)} />
      </label>
      <label className="field">
        <span>App password</span>
        <input
          type="password"
          value={password}
          autoComplete="new-password"
          placeholder="abcd efgh ijkl mnop"
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {status && <p className={status.kind === 'error' ? 'web-error' : 'email-ok'}>{status.text}</p>}
      <div className="detail-actions">
        <button type="submit" className="btn primary" disabled={busy || !address || !password}>
          Test &amp; save
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy || !address || !password}
          onClick={() =>
            void act(async () => {
              const r = await api.email.testAccount({ address, appPassword: password })
              return `It works: signed in to ${r.address} (${r.mailbox}).`
            })
          }
        >
          Test only
        </button>
        {props.address && (
          <button
            type="button"
            className="btn danger"
            disabled={busy}
            onClick={() => {
              if (!window.confirm('Remove the saved Gmail address and app password, and clear the cached mail?')) return
              void act(async () => {
                await api.email.removeAccount()
                setAddress('')
                return 'Removed.'
              })
            }}
          >
            Remove
          </button>
        )}
        {props.onDone && (
          <button type="button" className="btn ghost" onClick={props.onDone}>
            Close
          </button>
        )}
      </div>
    </form>
  )
}
