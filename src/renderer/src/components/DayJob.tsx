// Day job timer (Forge #198): the "I'm back at my desk" banner, the "Stop the day-job timer now?"
// prompt, Settings › Time, and the Time page's "Time lost to the job" tab. Rules live in
// DayJobRepository; this is UI only.
import { useEffect, useMemo, useState } from 'react'
import { formatClock, formatDuration, type TaskNode } from '@shared/db/model.ts'
import {
  WEEKDAY_SHORT,
  formatHm12,
  hoursText,
  type DayJobGroupBy,
  type DayJobReport,
  type DayJobSettings,
  type DayJobStatus
} from '@shared/db/day-job.ts'
import { parseLocalDate } from '@shared/db/dates.ts'
import { useForge } from '../store'
import { loadPref, savePref } from '../lib'
import { useTimerElapsed } from './Timer'
import { ItemSelect, useTimerItems } from './TimeCategories'

const api = window.forge

const clock = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

/** Today's day-job status, reloaded on every data change. */
export function useDayJobStatus(): { status: DayJobStatus | null; reload: () => void } {
  const forge = useForge()
  const [status, setStatus] = useState<DayJobStatus | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    api.dayJob
      .status()
      .then((s) => live && setStatus(s))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [forge.version, tick])
  return { status, reload: () => setTick((n) => n + 1) }
}

/** Big "I'm back at my desk" card while the day-job timer runs (Brief and Now pages). */
export function DayJobBanner(): React.JSX.Element | null {
  const forge = useForge()
  const elapsed = useTimerElapsed()
  const t = forge.timer
  if (!t?.dayJob) return null
  return (
    <section className="dayjob-banner" aria-label="Day-job timer">
      <div className="dayjob-banner-text">
        <span className="dayjob-banner-label">
          <span className="timer-dot" aria-hidden /> {t.entry.title} since {clock(t.entry.startedAt)}
        </span>
        <span className="dayjob-banner-clock">{formatClock(elapsed)}</span>
      </div>
      <button type="button" className="btn primary dayjob-back-btn" onClick={() => void forge.stopTimer()}>
        I&rsquo;m back at my desk
      </button>
    </section>
  )
}

/** "Stop the day-job timer now?" asked when another timer would replace it. */
export function DayJobPrompt(): React.JSX.Element | null {
  const forge = useForge()
  if (!forge.dayJobPrompt) return null
  return (
    <div className="modal-backdrop" onClick={() => forge.answerDayJobPrompt(false)}>
      <div className="modal dayjob-prompt" role="alertdialog" aria-label="Stop the day-job timer?" onClick={(e) => e.stopPropagation()}>
        <h2>Stop the day-job timer now?</h2>
        <p className="muted">
          {forge.timer?.dayJob
            ? `${forge.timer.entry.title} has been running since ${clock(forge.timer.entry.startedAt)}. `
            : ''}
          It only stops by hand. Yes stops it now and starts the new timer; Keep running leaves it going.
        </p>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => forge.answerDayJobPrompt(false)}>
            Keep running
          </button>
          <span className="spacer" />
          <button type="button" className="btn primary" autoFocus onClick={() => forge.answerDayJobPrompt(true)}>
            Yes, stop it
          </button>
        </div>
      </div>
    </div>
  )
}

function visionsOf(tree: TaskNode[], completed: TaskNode[]): { id: number; title: string }[] {
  const seen = new Map<number, string>()
  for (const n of [...tree, ...completed]) if (n.level === 'vision' && !seen.has(n.id)) seen.set(n.id, n.title)
  return [...seen].map(([id, title]) => ({ id, title }))
}

/** Settings › Time: the day-job item, work days, start time, cutoff, calendar rule, waking hours. */
export function DayJobSettingsSection(): React.JSX.Element {
  const forge = useForge()
  const { status, reload } = useDayJobStatus()
  const items = useTimerItems()
  const visions = useMemo(() => visionsOf(forge.tree, forge.completed), [forge.tree, forge.completed])
  const [error, setError] = useState<string | null>(null)
  const save = async (patch: Partial<DayJobSettings>): Promise<void> => {
    try {
      await api.dayJob.saveSettings(patch)
      setError(null)
    } catch (e) {
      setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    }
    reload()
    void forge.refresh()
  }
  if (!status) return <section className="today-section settings-section" />
  const s = status.settings
  return (
    <section className="today-section settings-section">
      <h2 className="section-title">Time: day job</h2>
      <p className="muted settings-intro">
        On work days the day-job timer starts at the start time by itself. If the PC is asleep or Forge Desk is
        closed then, it starts backdated to that time the next time Forge Desk (or Claude) runs that day. It only
        stops by hand (sidebar, Now / Brief “I'm back at my desk”, or Claude); if it's still running at the cutoff
        it stops at the last PC activity before it and is flagged in the Brief.
      </p>
      <div className="dayjob-settings">
        <label className="field-inline">
          <input type="checkbox" checked={s.enabled} onChange={(e) => void save({ enabled: e.target.checked })} /> Auto-start the
          day-job timer
        </label>
        <label className="field">
          <span>Day-job item</span>
          <ItemSelect value={status.item?.id ?? null} items={items} emptyLabel="Choose an item…" ariaLabel="Day-job item" onChange={(id) => void save({ taskId: id })} />
        </label>
        <div className="field">
          <span>Work days</span>
          <div className="dayjob-days" role="group" aria-label="Work days">
            {WEEKDAY_SHORT.map((label, d) => {
              const on = s.workDays.includes(d)
              return (
                <button
                  key={label}
                  type="button"
                  className={`btn small${on ? ' primary' : ''}`}
                  aria-pressed={on}
                  onClick={() => void save({ workDays: on ? s.workDays.filter((x) => x !== d) : [...s.workDays, d] })}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </div>
        <div className="dayjob-times">
          <label className="field">
            <span>Start time</span>
            <input type="time" value={s.startTime} onChange={(e) => e.target.value && void save({ startTime: e.target.value })} />
          </label>
          <label className="field">
            <span>Stop if still running at</span>
            <input type="time" value={s.cutoffTime} onChange={(e) => e.target.value && void save({ cutoffTime: e.target.value })} />
          </label>
          <label className="field">
            <span>Waking hours from</span>
            <input type="time" value={s.wakingStart} onChange={(e) => e.target.value && void save({ wakingStart: e.target.value })} />
          </label>
          <label className="field">
            <span>to</span>
            <input type="time" value={s.wakingEnd} onChange={(e) => e.target.value && void save({ wakingEnd: e.target.value })} />
          </label>
        </div>
        <label className="field-inline">
          <input type="checkbox" checked={s.useCalendar} onChange={(e) => void save({ useCalendar: e.target.checked })} /> Use
          “Work” events in my calendar (a “Work” event makes a work day; a work day without one is a day off). Only
          once the calendar has “Work” events within four weeks; otherwise the weekdays above decide.
        </label>
        <label className="field">
          <span>Business time is everything under</span>
          <select
            value={s.businessRootId ?? ''}
            onChange={(e) => void save({ businessRootId: e.target.value ? Number(e.target.value) : null })}
            aria-label="Business vision"
          >
            <option value="">Together Forge (default)</option>
            {visions.map((v) => (
              <option key={v.id} value={v.id}>
                {v.title}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && <p className="time-error">{error}</p>}
      <p className="muted small-print">
        Today ({WEEKDAY_SHORT[parseLocalDate(status.today.date).getDay()]}):{' '}
        {status.today.workDay ? `work day (from the ${status.today.source === 'calendar' ? 'calendar' : 'weekday list'})` : 'day off'}
        {status.item ? '' : ' · no day-job item chosen, so nothing starts'}
        {status.todayNote ? ` · ${status.todayNote}` : ''}
      </p>
    </section>
  )
}

/** Time page tab: day-job hours vs business hours per week / month, share of waking hours, running total. */
export function DayJobTab(props: { onOpenSettings?: () => void }): React.JSX.Element {
  const forge = useForge()
  const [groupBy, setGroupByState] = useState<DayJobGroupBy>(() => loadPref<DayJobGroupBy>('dayJobGroup', 'week'))
  const [report, setReport] = useState<DayJobReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { status, reload } = useDayJobStatus()
  useEffect(() => {
    let live = true
    api.dayJob
      .report({ groupBy, periods: 12 })
      .then((r) => {
        if (!live) return
        setReport(r)
        setError(null)
      })
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [groupBy, forge.version])
  const setGroupBy = (g: DayJobGroupBy): void => {
    setGroupByState(g)
    savePref('dayJobGroup', g)
  }
  if (error) return <p className="time-error">{error}</p>
  if (!report) return <section className="today-section" />
  if (!report.item) {
    return (
      <section className="today-section">
        <p className="muted section-empty">Choose the day-job item in Settings › Time: day job to see this report.</p>
      </section>
    )
  }
  const bizTitle = report.business?.title ?? 'Business'
  const max = Math.max(1, ...report.buckets.map((b) => Math.max(b.dayJobSeconds, b.businessSeconds)))
  const label = (start: string): string => {
    const d = parseLocalDate(start)
    return groupBy === 'week'
      ? d.toLocaleDateString([], { month: 'short', day: 'numeric' })
      : d.toLocaleDateString([], { month: 'short', year: '2-digit' })
  }
  const life = report.lifetime
  return (
    <>
      <section className="today-section dayjob-lifetime">
        <h2 className="section-title">Time lost to the job</h2>
        {life.since ? (
          <p className="dayjob-total">
            Since you started tracking ({new Date(life.since).toLocaleDateString()}): <strong>{hoursText(life.dayJobSeconds)}</strong> at
            the day job · {bizTitle}: {hoursText(life.businessSeconds)}
          </p>
        ) : (
          <p className="muted">No day-job time tracked yet.</p>
        )}
        <p className="muted small-print">
          Waking hours: {formatHm12(report.wakingStart)} to {formatHm12(report.wakingEnd)} every day (change it in Settings).
          Day-job time never counts toward {bizTitle}.
        </p>
        {status && status.flags.length > 0 && (
          <ul className="dayjob-flags">
            {status.flags.map((f) => (
              <li key={f.entryId}>
                Stopped automatically at {clock(f.endedAt)} on {new Date(f.startedAt).toLocaleDateString()} (
                {f.reason === 'activity' ? 'last PC activity' : 'cutoff'}): fix the end time on the Detailed tab.{' '}
                <button type="button" className="btn ghost small" onClick={() => void api.dayJob.dismissFlag(f.entryId).then(reload)}>
                  It's right
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="today-section">
        <div className="dayjob-head">
          <h2 className="section-title">Per {groupBy}</h2>
          <div className="btn-group" role="group" aria-label="Group by">
            {(['week', 'month'] as const).map((g) => (
              <button key={g} type="button" className={`btn${groupBy === g ? ' primary' : ''}`} onClick={() => setGroupBy(g)}>
                {g === 'week' ? 'Week' : 'Month'}
              </button>
            ))}
          </div>
        </div>
        <div className="dayjob-legend">
          <span className="dayjob-key job" /> Day job <span className="dayjob-key biz" /> {bizTitle}
        </div>
        <div className="dayjob-table" role="table" aria-label="Day job vs business per period">
          <div className="dayjob-row dayjob-row-head" role="row">
            <span role="columnheader">{groupBy === 'week' ? 'Week of' : 'Month'}</span>
            <span role="columnheader">Hours</span>
            <span role="columnheader">Day job</span>
            <span role="columnheader">{bizTitle}</span>
            <span role="columnheader">Of waking hours</span>
          </div>
          {[...report.buckets].reverse().map((b) => (
            <div key={b.start} className="dayjob-row" role="row">
              <span role="cell">{label(b.start)}</span>
              <span role="cell" className="dayjob-bars">
                <span className="dayjob-bar job" style={{ width: `${(b.dayJobSeconds / max) * 100}%` }} />
                <span className="dayjob-bar biz" style={{ width: `${(b.businessSeconds / max) * 100}%` }} />
              </span>
              <span role="cell" title={`${b.workDays} work day${b.workDays === 1 ? '' : 's'}`}>
                {formatDuration(b.dayJobSeconds)}
              </span>
              <span role="cell">{formatDuration(b.businessSeconds)}</span>
              <span role="cell">{Math.round(b.share * 100)}%</span>
            </div>
          ))}
        </div>
      </section>
      {props.onOpenSettings && (
        <p className="muted small-print">
          <button type="button" className="btn ghost small" onClick={props.onOpenSettings}>
            Day-job settings
          </button>
        </p>
      )}
    </>
  )
}
