import { useEffect, useMemo, useState } from 'react'
import {
  LEVEL_LABELS,
  TIME_GROUPS,
  formatDuration,
  type ClockifyMapping,
  type ClockifyPreview,
  type TaskNode,
  type TimeGroupBy,
  type TimeReport
} from '@shared/db/model.ts'
import { addDays, parseLocalDate, toLocalDateString } from '@shared/db/dates.ts'
import { useForge } from '../store'
import { loadPref, savePref } from '../lib'

const api = window.forge

type Preset = 'this_week' | 'last_week' | 'this_month' | 'last_month' | 'last_30' | 'this_year' | 'custom'

const PRESETS: { id: Preset; label: string }[] = [
  { id: 'this_week', label: 'This week' },
  { id: 'last_week', label: 'Last week' },
  { id: 'this_month', label: 'This month' },
  { id: 'last_month', label: 'Last month' },
  { id: 'last_30', label: 'Last 30 days' },
  { id: 'this_year', label: 'This year' },
  { id: 'custom', label: 'Custom' }
]

const GROUP_LABELS: Record<TimeGroupBy, string> = { day: 'Day', week: 'Week', month: 'Month' }

function monday(date: string): string {
  return addDays(date, -((parseLocalDate(date).getDay() + 6) % 7))
}

function presetRange(p: Preset, today: string): { from: string; to: string } {
  const d = parseLocalDate(today)
  const ym = (y: number, m: number): string => toLocalDateString(new Date(y, m, 1))
  switch (p) {
    case 'last_week':
      return { from: addDays(monday(today), -7), to: addDays(monday(today), -1) }
    case 'this_month':
      return { from: ym(d.getFullYear(), d.getMonth()), to: today }
    case 'last_month':
      return { from: ym(d.getFullYear(), d.getMonth() - 1), to: addDays(ym(d.getFullYear(), d.getMonth()), -1) }
    case 'last_30':
      return { from: addDays(today, -29), to: today }
    case 'this_year':
      return { from: `${d.getFullYear()}-01-01`, to: today }
    default:
      return { from: monday(today), to: today }
  }
}

function bucketLabel(start: string, groupBy: TimeGroupBy): string {
  const d = parseLocalDate(start)
  if (groupBy === 'month') return d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' })
  if (groupBy === 'week') return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })
}

function projectsOf(tree: TaskNode[]): { id: number; title: string }[] {
  const out: { id: number; title: string }[] = []
  const walk = (nodes: TaskNode[]): void => {
    for (const n of nodes) {
      if (n.level === 'project') out.push({ id: n.id, title: n.title })
      else if (n.level === 'vision') walk(n.children)
    }
  }
  walk(tree)
  return out
}

/** Time page: reports (per day/week/month and per project › milestone › task), CSV export, Clockify import. */
export function TimeView(props: { onOpenTask: (id: number) => void }): React.JSX.Element {
  const forge = useForge()
  const today = forge.today?.today ?? toLocalDateString()
  const [preset, setPresetState] = useState<Preset>(() => loadPref<Preset>('timePreset', 'this_week'))
  const [custom, setCustom] = useState(() => loadPref('timeCustom', presetRange('this_week', today)))
  const [groupBy, setGroupBy] = useState<TimeGroupBy>(() => loadPref<TimeGroupBy>('timeGroup', 'day'))
  const [projectId, setProjectId] = useState<number | null>(() => loadPref<number | null>('timeProject', null))
  const [report, setReport] = useState<TimeReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  // The Completed tree includes done projects too; the active tree has the open ones.
  const projects = useMemo(() => {
    const seen = new Map<number, string>()
    for (const p of [...projectsOf(forge.tree), ...projectsOf(forge.completed)]) if (!seen.has(p.id)) seen.set(p.id, p.title)
    return [...seen].map(([id, title]) => ({ id, title }))
  }, [forge.tree, forge.completed])

  const range = preset === 'custom' ? custom : presetRange(preset, today)
  const setPreset = (p: Preset): void => {
    setPresetState(p)
    savePref('timePreset', p)
    if (p === 'custom') setCustom(range)
  }

  useEffect(() => {
    let live = true
    if (range.to < range.from) return setError('The range ends before it starts.')
    api.time
      .report({ from: range.from, to: range.to, projectId, groupBy })
      .then((r) => {
        if (!live) return
        setReport(r)
        setError(null)
      })
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [range.from, range.to, projectId, groupBy, forge.version])

  const exportCsv = async (): Promise<void> => {
    try {
      const path = await api.time.exportCsv({ from: range.from, to: range.to, projectId, groupBy })
      if (path) setError(null)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const max = Math.max(1, ...(report?.buckets.map((b) => b.seconds) ?? [1]))

  return (
    <div className="view time-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Time</h1>
            <p className="muted">
              {report ? `${formatDuration(report.totalSeconds)} tracked · ${report.entryCount} entr${report.entryCount === 1 ? 'y' : 'ies'}` : ' '}
            </p>
          </div>
          <div className="toolbar">
            <button type="button" className="btn ghost" onClick={() => setImporting(true)}>
              Import from Clockify
            </button>
            <button type="button" className="btn" onClick={() => void exportCsv()} disabled={!report || report.entryCount === 0}>
              Export CSV
            </button>
          </div>
        </header>

        <div className="toolbar time-filters">
          <select value={preset} onChange={(e) => setPreset(e.target.value as Preset)} aria-label="Date range">
            {PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          {preset === 'custom' && (
            <>
              <input
                type="date"
                value={custom.from}
                onChange={(e) => {
                  const next = { ...custom, from: e.target.value }
                  setCustom(next)
                  savePref('timeCustom', next)
                }}
                aria-label="From"
              />
              <span className="muted">to</span>
              <input
                type="date"
                value={custom.to}
                onChange={(e) => {
                  const next = { ...custom, to: e.target.value }
                  setCustom(next)
                  savePref('timeCustom', next)
                }}
                aria-label="To"
              />
            </>
          )}
          <select
            value={projectId ?? ''}
            onChange={(e) => {
              const v = e.target.value ? Number(e.target.value) : null
              setProjectId(v)
              savePref('timeProject', v)
            }}
            aria-label="Project"
          >
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
          <div className="btn-group" role="group" aria-label="Group by">
            {TIME_GROUPS.map((g) => (
              <button
                key={g}
                type="button"
                className={`btn${groupBy === g ? ' primary' : ''}`}
                onClick={() => {
                  setGroupBy(g)
                  savePref('timeGroup', g)
                }}
              >
                {GROUP_LABELS[g]}
              </button>
            ))}
          </div>
        </div>

        {error && <p className="time-error">{error}</p>}

        <div className="today-scroll">
          {report && (
            <>
              <section className="today-section">
                <h2 className="section-title">
                  Per {GROUP_LABELS[groupBy].toLowerCase()}
                </h2>
                {report.buckets.length > 120 ? (
                  <p className="muted section-empty">Too many {groupBy}s to chart; group by week or month.</p>
                ) : (
                  <div className="time-chart" role="img" aria-label="Time per period">
                    {report.buckets.map((b) => (
                      <div key={b.start} className="time-bar-col" title={`${bucketLabel(b.start, groupBy)}: ${formatDuration(b.seconds)}`}>
                        <span className="time-bar-value">{b.seconds > 0 ? formatDuration(b.seconds) : ''}</span>
                        <div className="time-bar-track">
                          <div className="time-bar" style={{ height: `${(b.seconds / max) * 100}%` }} />
                        </div>
                        <span className="time-bar-label">{bucketLabel(b.start, groupBy)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="today-section">
                <h2 className="section-title">By project</h2>
                {report.rows.length === 0 ? (
                  <p className="muted section-empty">
                    Nothing tracked in this range. Press ▶ on any item to start a timer, or add time in its detail panel.
                  </p>
                ) : (
                  <div className="time-rows">
                    {report.rows.map((r) => (
                      <div
                        key={r.key}
                        className={`time-row depth-${Math.min(r.depth, 4)}${r.taskId !== null ? ' clickable' : ''}`}
                        style={{ paddingLeft: 10 + r.depth * 20 }}
                        onClick={() => r.taskId !== null && props.onOpenTask(r.taskId)}
                      >
                        <span className="time-row-title">
                          {r.level && r.depth > 0 && <span className="muted time-row-level">{LEVEL_LABELS[r.level]}</span>}
                          {r.title}
                        </span>
                        <span className="time-row-bar">
                          <span style={{ width: `${(r.seconds / Math.max(1, report.totalSeconds)) * 100}%` }} />
                        </span>
                        <span className="time-row-secs">{formatDuration(r.seconds)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
      {importing && <ClockifyImport projects={projects} onClose={() => setImporting(false)} />}
    </div>
  )
}

/**
 * One-time Clockify import: pick the Detailed report export, then map each Clockify project to a
 * Forge Desk project (or keep it as imported), one at a time, then import.
 */
function ClockifyImport(props: { projects: { id: number; title: string }[]; onClose: () => void }): React.JSX.Element {
  const forge = useForge()
  const [preview, setPreview] = useState<ClockifyPreview | null>(null)
  const [step, setStep] = useState(0)
  const [mapping, setMapping] = useState<ClockifyMapping>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const pick = async (): Promise<void> => {
    setError(null)
    setBusy(true)
    try {
      const p = await api.time.pickClockifyFile()
      if (!p) return
      setPreview(p)
      setMapping(Object.fromEntries(p.projects.map((cp) => [cp.name, cp.suggestedProjectId])))
      setStep(0)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const runImport = async (): Promise<void> => {
    setBusy(true)
    try {
      const r = await api.time.importClockify(mapping)
      setDone(
        `Imported ${r.imported} entr${r.imported === 1 ? 'y' : 'ies'}` +
          (r.matchedItems ? ` (${r.matchedItems} matched to items by Clockify task name)` : '') +
          (r.keptAsImported ? `, ${r.keptAsImported} kept as imported` : '') +
          (r.skipped ? `. ${r.skipped} were already imported and skipped.` : '.')
      )
      await forge.refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const cp = preview?.projects[step]
  const atSummary = preview !== null && step >= preview.projects.length

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal clockify-modal" role="dialog" aria-label="Import from Clockify" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <h2>Import from Clockify</h2>
          <button type="button" className="icon-btn" onClick={props.onClose} aria-label="Close">
            ×
          </button>
        </header>
        {error && <p className="time-error">{error}</p>}
        {done ? (
          <>
            <p>{done}</p>
            <div className="modal-actions">
              <button type="button" className="btn primary" onClick={props.onClose}>
                Done
              </button>
            </div>
          </>
        ) : !preview ? (
          <>
            <p>
              In Clockify, open <b>Reports › Detailed</b>, choose the whole date range you want, then{' '}
              <b>Export › Save as CSV</b> (or Excel). Pick that file here. Nothing is imported until you've mapped the
              projects and confirmed; importing the same file again skips entries that are already in.
            </p>
            <div className="modal-actions">
              <button type="button" className="btn primary" disabled={busy} onClick={() => void pick()}>
                {busy ? 'Reading…' : 'Choose file…'}
              </button>
            </div>
          </>
        ) : atSummary ? (
          <>
            <p>
              {preview.entryCount} entries · {formatDuration(preview.totalSeconds)}
              {preview.from && ` · ${preview.from} to ${preview.to}`}
              {preview.alreadyImported > 0 && ` · ${preview.alreadyImported} already imported (will be skipped)`}
            </p>
            <ul className="clockify-summary">
              {preview.projects.map((p) => {
                const target = mapping[p.name]
                return (
                  <li key={p.name}>
                    <span>{p.name}</span>
                    <span className="muted"> → </span>
                    <span>{target != null ? props.projects.find((fp) => fp.id === target)?.title : 'Keep as imported'}</span>
                    <span className="muted"> · {formatDuration(p.seconds)}</span>
                  </li>
                )
              })}
            </ul>
            <div className="modal-actions">
              <button type="button" className="btn ghost" onClick={() => setStep(preview.projects.length - 1)}>
                Back
              </button>
              <span className="spacer" />
              <button type="button" className="btn primary" disabled={busy} onClick={() => void runImport()}>
                {busy ? 'Importing…' : `Import ${preview.entryCount - preview.alreadyImported} entries`}
              </button>
            </div>
          </>
        ) : (
          cp && (
            <>
              <p className="muted">
                Project {step + 1} of {preview.projects.length} · {preview.fileName}
              </p>
              <div className="clockify-project">
                <h3>{cp.name}</h3>
                <p className="muted">
                  {cp.client && `${cp.client} · `}
                  {cp.entryCount} entr{cp.entryCount === 1 ? 'y' : 'ies'} · {formatDuration(cp.seconds)}
                </p>
              </div>
              <label className="field">
                <span>Put this time on</span>
                <select
                  value={mapping[cp.name] ?? ''}
                  onChange={(e) => setMapping({ ...mapping, [cp.name]: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">Keep as imported (“Clockify: {cp.name}”)</option>
                  {props.projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
              </label>
              <p className="muted small-print">
                Mapped entries go on the item under that project whose title matches the Clockify task name, else on the
                project itself.
              </p>
              {preview.warnings.length > 0 && step === 0 && (
                <details className="small-print">
                  <summary>{preview.warnings.length} row(s) couldn't be read</summary>
                  <ul>
                    {preview.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                </details>
              )}
              <div className="modal-actions">
                <button type="button" className="btn ghost" disabled={step === 0} onClick={() => setStep(step - 1)}>
                  Back
                </button>
                <span className="spacer" />
                <button type="button" className="btn primary" onClick={() => setStep(step + 1)}>
                  Next
                </button>
              </div>
            </>
          )
        )}
      </div>
    </div>
  )
}
