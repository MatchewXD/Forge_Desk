import { useState } from 'react'
import type { CalendarSource } from '@shared/db/model.ts'
import { TASKS_START_COLLAPSED_DEFAULT } from '@shared/db/up-next.ts'
import { loadPref, savePref } from '../lib'
import { useForge } from '../store'
import { DayJobSettingsSection } from '../components/DayJob'
import { MergePolicySettings } from '../components/AutoMerge'
import { PhoneAlertSettings } from '../components/PhoneAlerts'
import { SyncSettings } from '../components/SyncSettings'

export function SettingsView(): React.JSX.Element {
  return (
    <div className="view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Settings</h1>
            <p className="muted">Stored on this computer only.</p>
          </div>
        </header>
        <div className="today-scroll">
          <TasksPageSettings />
          <DayJobSettingsSection />
          <CalendarSettings />
          <MergePolicySettings />
          <PhoneAlertSettings />
          <SyncSettings />
        </div>
      </div>
    </div>
  )
}

// Forge #208: "Tasks page starts collapsed" (default on). Read once when the app starts.
function TasksPageSettings(): React.JSX.Element {
  const [on, setOn] = useState<boolean>(() => loadPref('tasksStartCollapsed', TASKS_START_COLLAPSED_DEFAULT))
  const change = (v: boolean): void => {
    setOn(v)
    savePref('tasksStartCollapsed', v)
  }
  return (
    <section className="today-section settings-section">
      <h2 className="section-title">Tasks page</h2>
      <label className="field-inline">
        <input type="checkbox" checked={on} onChange={(e) => change(e.target.checked)} /> Tasks page starts collapsed
      </label>
      <p className="muted settings-intro">
        On: every time Forge Desk starts, the Tasks tree shows only the visions, with every branch closed; what you
        open is remembered until you close the app. Off: the tree opens the way you left it last time. Takes effect
        the next time the app starts.
      </p>
    </section>
  )
}

function CalendarSettings(): React.JSX.Element {
  const forge = useForge()
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)

  const add = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!url.trim()) return
    setBusy(true)
    const ok = await forge.addCalendar(name.trim() || 'Google Calendar', url)
    setBusy(false)
    if (ok) {
      setName('')
      setUrl('')
    }
  }

  const refresh = async (): Promise<void> => {
    setBusy(true)
    await forge.refreshCalendars()
    setBusy(false)
  }

  return (
    <section className="today-section settings-section">
      <h2 className="section-title">Calendars</h2>
      <p className="muted settings-intro">
        Read-only: Forge Desk shows your Google Calendar events on the Today screen and lets Claude see them,
        but never changes them. Feeds are re-downloaded when the app starts and every 20 minutes; offline, the
        last downloaded copy is used.
      </p>

      {forge.calendars.length > 0 && (
        <div className="calendar-list">
          {forge.calendars.map((c) => (
            <CalendarRow key={c.id} source={c} />
          ))}
          <div className="calendar-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void refresh()}>
              {busy ? 'Refreshing…' : 'Refresh now'}
            </button>
          </div>
        </div>
      )}

      <form className="calendar-form" onSubmit={(e) => void add(e)}>
        <label className="field">
          <span>Name</span>
          <input
            className="add-input"
            value={name}
            placeholder="Google Calendar"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field">
          <span>Secret address in iCal format</span>
          <input
            className="add-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={url}
            placeholder="https://calendar.google.com/calendar/ical/…/private-…/basic.ics"
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <button type="submit" className="btn primary" disabled={busy || !url.trim()}>
          Add calendar
        </button>
      </form>

      <details className="calendar-help">
        <summary>Where do I find the secret address?</summary>
        <ol>
          <li>Open Google Calendar on a computer (calendar.google.com), not the phone app.</li>
          <li>Click the gear icon (top right) › Settings.</li>
          <li>On the left, under “Settings for my calendars”, click the calendar you want.</li>
          <li>Scroll to “Integrate calendar”.</li>
          <li>Copy “Secret address in iCal format” (click the copy icon) and paste it above.</li>
        </ol>
        <p className="muted">
          Treat it like a password: anyone with it can read that calendar. It is saved only in
          %APPDATA%\ForgeDesk\calendars.json on this computer. If it ever leaks, use “Reset” next to it in Google
          Calendar and paste the new address here. Add one address per calendar you want to see.
        </p>
      </details>
    </section>
  )
}

function CalendarRow(props: { source: CalendarSource }): React.JSX.Element {
  const forge = useForge()
  const c = props.source
  const [name, setName] = useState(c.name)
  const synced = c.lastFetchedAt
    ? `Synced ${new Date(c.lastFetchedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
    : 'Not downloaded yet'
  return (
    <div className="calendar-row">
      <div className="today-main">
        <input
          className="calendar-name"
          value={name}
          aria-label="Calendar name"
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            if (name.trim() && name !== c.name) void forge.renameCalendar(c.id, name)
            else setName(c.name)
          }}
        />
        <div className="today-path">
          {c.urlHint} · {synced}
          {c.lastError && <span className="calendar-error"> · Last refresh failed: {c.lastError}</span>}
        </div>
      </div>
      <button
        type="button"
        className="btn danger"
        onClick={() => {
          if (window.confirm(`Remove “${c.name}” from Forge Desk? (Your Google Calendar is not affected.)`))
            void forge.removeCalendar(c.id)
        }}
      >
        Remove
      </button>
    </div>
  )
}
