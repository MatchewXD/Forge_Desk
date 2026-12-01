// Settings › Notifications (Forge #315): phone alerts through ntfy when work gets stuck.
import { useEffect, useState } from 'react'
import {
  ALERT_KINDS,
  ALERT_KIND_LABEL,
  DEFAULT_NTFY_SERVER,
  suggestTopicName,
  validateServer,
  validateTopic,
  type AlertSettings,
  type AlertsOverview
} from '@shared/alerts/model.ts'

export function PhoneAlertSettings(): React.JSX.Element {
  const [data, setData] = useState<AlertsOverview | null>(null)
  const [server, setServer] = useState(DEFAULT_NTFY_SERVER)
  const [topic, setTopic] = useState('')
  const [showTopic, setShowTopic] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const reload = async (): Promise<void> => {
    try {
      const o = await window.forge.alerts.get()
      setData(o)
      if (o.server) setServer(o.server)
    } catch (err) {
      setError((err as Error).message)
    }
  }
  useEffect(() => {
    void reload()
  }, [])

  const act = async (fn: () => Promise<unknown>, done?: string): Promise<void> => {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await fn()
      if (done) setMessage(done)
      await reload()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const change = (patch: Partial<Omit<AlertSettings, 'configured'>>): void => void act(() => window.forge.alerts.saveSettings(patch))

  const typed = topic.trim() !== ''
  const problem = typed ? (validateServer(server) ?? validateTopic(topic)) : null

  const test = (): void =>
    void act(async () => {
      const r = await window.forge.alerts.sendTest(typed ? { server, topic } : undefined)
      if (!r.ok) throw new Error(`Test not sent: ${r.error ?? 'unknown error'}`)
    }, 'Test sent. It should show on your phone within a few seconds.')

  const s = data?.settings
  // Forge #358: the phone app's address, so tapping an alert opens the task on the phone's Review tab.
  const [appUrl, setAppUrl] = useState<string | null>(null)
  const appUrlValue = appUrl ?? s?.phoneAppUrl ?? ''
  return (
    <section className="today-section settings-section">
      <h2 className="section-title">Notifications</h2>
      <p className="muted settings-intro">
        Phone alerts when work gets stuck, through the free <strong>ntfy</strong> app (Android, no account). Forge Desk
        sends a short line (task number, title, reason; never code, notes or secrets) to your ntfy topic. The topic name
        works like a password, so it is kept only in Windows Credential Manager.
      </p>
      <ol className="muted settings-intro">
        <li>Install <strong>ntfy</strong> from Google Play.</li>
        <li>
          Press <em>Suggest a topic</em> below, then in ntfy tap <strong>+</strong> and subscribe to that exact topic
          name (server ntfy.sh).
        </li>
        <li>
          Press <em>Save</em>, then <em>Send test</em>.
        </li>
      </ol>

      <div className="calendar-form">
        <label className="field">
          <span>ntfy server</span>
          <input className="add-input" value={server} spellCheck={false} onChange={(e) => setServer(e.target.value)} />
        </label>
        <label className="field">
          <span>Topic name {data?.topicHint && !typed ? <span className="muted small">(saved: …{data.topicHint})</span> : null}</span>
          <input
            className="add-input"
            type={showTopic ? 'text' : 'password'}
            autoComplete="off"
            spellCheck={false}
            value={topic}
            placeholder={data?.topicHint ? 'Type a new topic to replace the saved one' : 'forge-desk-…'}
            onChange={(e) => setTopic(e.target.value)}
          />
        </label>
        <div className="calendar-actions">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              setTopic(suggestTopicName())
              setShowTopic(true)
            }}
          >
            Suggest a topic
          </button>
          <button type="button" className="btn" disabled={!typed} onClick={() => setShowTopic((v) => !v)}>
            {showTopic ? 'Hide' : 'Show'}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || !typed || problem !== null}
            onClick={() =>
              void act(async () => {
                await window.forge.alerts.saveConfig({ server, topic })
                setTopic('')
                setShowTopic(false)
              }, 'Saved.')
            }
          >
            Save
          </button>
          <button type="button" className="btn" disabled={busy || (!typed && !data?.topicHint) || problem !== null} onClick={test}>
            Send test
          </button>
          {data?.topicHint && (
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Forget the ntfy topic? No more phone alerts until you save one again.')) void act(() => window.forge.alerts.removeConfig())
              }}
            >
              Remove
            </button>
          )}
        </div>
        {problem && <p className="muted small">{problem}</p>}
      </div>

      {s && (
        <>
          <label className="settings-check">
            <input type="checkbox" checked={s.enabled} onChange={(e) => change({ enabled: e.target.checked })} /> Phone alerts on
          </label>
          {ALERT_KINDS.map((k) => (
            <label key={k} className="settings-check">
              <input
                type="checkbox"
                checked={s.kinds[k]}
                disabled={!s.enabled}
                onChange={(e) => change({ kinds: { ...s.kinds, [k]: e.target.checked } })}
              />{' '}
              {ALERT_KIND_LABEL[k]}
              {k === 'summary' && (
                <>
                  {' at '}
                  <input
                    type="time"
                    value={s.summaryTime}
                    disabled={!s.enabled || !s.kinds.summary}
                    onChange={(e) => e.target.value && change({ summaryTime: e.target.value })}
                  />
                </>
              )}
            </label>
          ))}
          <label className="settings-check">
            <input type="checkbox" checked={s.quietHours} disabled={!s.enabled} onChange={(e) => change({ quietHours: e.target.checked })} /> Quiet
            hours from{' '}
            <input type="time" value={s.quietStart} disabled={!s.quietHours} onChange={(e) => e.target.value && change({ quietStart: e.target.value })} />{' '}
            to <input type="time" value={s.quietEnd} disabled={!s.quietHours} onChange={(e) => e.target.value && change({ quietEnd: e.target.value })} />{' '}
            <span className="muted small">({s.timeZone.replace('America/Los_Angeles', 'Pacific')}; alerts wait until it ends)</span>
          </label>
          <label className="settings-check">
            Phone app address{' '}
            <input
              type="url"
              placeholder="https://forge-desk.vercel.app"
              value={appUrlValue}
              disabled={!s.enabled}
              onChange={(e) => setAppUrl(e.target.value)}
              onBlur={() => {
                if (appUrl !== null && appUrl.trim() !== s.phoneAppUrl) change({ phoneAppUrl: appUrl })
                setAppUrl(null)
              }}
            />{' '}
            <span className="muted small">(optional: tapping an alert about a task opens it on the phone’s Review tab; forgedesk://app opens the Android app)</span>
          </label>
          <p className="muted small">
            One alert per event; several within a minute arrive as one message.
            {data.pending > 0 && ` ${data.pending} waiting to send${data.quietNow ? ' (quiet hours)' : ''}.`}
            {data.lastSentAt && ` Last sent ${new Date(data.lastSentAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`}
            {data.lastError && <span className="calendar-error"> Last send failed: {data.lastError}</span>}
          </p>
        </>
      )}
      {message && <p className="muted">{message}</p>}
      {error && <p className="error-text">{error}</p>}
    </section>
  )
}
