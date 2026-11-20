import { useEffect, useMemo, useState } from 'react'
import {
  LEVEL_LABELS,
  TIME_GROUPS,
  formatDuration,
  type ClockifyMapping,
  type ClockifyPreview,
  type TaskNode,
  type TimeEntryWithPath,
  type TimeGroupBy,
  type TimeReport,
  type Timesheet,
  type WorkType
} from '@shared/db/model.ts'
import { addDays, parseLocalDate, toLocalDateString } from '@shared/db/dates.ts'
import { useForge } from '../store'
import { loadPref, savePref } from '../lib'
import { WorkTypeChip, WorkTypeEditor, WorkTypeSelect, useWorkTypes } from '../components/WorkTypes'

const api = window.forge

type Preset = 'today' | 'this_week' | 'last_week' | 'this_month' | 'last_month' | 'last_30' | 'this_year' | 'custom'

const PRESETS: { id: Preset; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'this_week', label: 'This week' },
  { id: 'last_week', label: 'Last week' },
  { id: 'this_month', label: 'This month' },
  { id: 'last_month', label: 'Last month' },
  { id: 'last_30', label: 'Last 30 days' },
  { id: 'this_year', label: 'This year' },
  { id: 'custom', label: 'Custom' }
]

type Tab = 'summary' | 'detailed' | 'timesheet' | 'types'

const TABS: { id: Tab; label: string }[] = [
  { id: 'summary', label: 'Summary' },
  { id: 'detailed', label: 'Detailed' },
  { id: 'timesheet', label: 'Weekly timesheet' },
  { id: 'types', label: 'Work types' }
]

/** Work type filter: every entry, entries with no work type, or one work type. */
type TypeFilter = 'all' | 'none' | number

const typeQuery = (f: TypeFilter): number | null | undefined => (f === 'all' ? undefined : f === 'none' ? null : f)

const GROUP_LABELS: Record<TimeGroupBy, string> = { day: 'Day', week: 'Week', month: 'Month' }

/** Colours for the per-project donut (work types bring their own). */
const PROJECT_COLORS = ['#3e8ef7', '#46a758', '#f5a524', '#e5484d', '#a35bd6', '#12a594', '#d6409f', '#8b8d98']

function monday(date: string): string {
  return addDays(date, -((parseLocalDate(date).getDay() + 6) % 7))
}

function presetRange(p: Preset, today: string): { from: string; to: string } {
  const d = parseLocalDate(today)
  const ym = (y: number, m: number): string => toLocalDateString(new Date(y, m, 1))
  switch (p) {
    case 'today':
      return { from: today, to: today }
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

const pad = (n: number): string => String(n).padStart(2, '0')
const hhmm = (iso: string): string => {
  const d = new Date(iso)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

interface Slice {
  key: string
  label: string
  color: string
  seconds: number
}

/** Donut chart (SVG) with a legend: share of the total per slice. */
function Donut(props: { slices: Slice[]; label: string }): React.JSX.Element {
  const total = props.slices.reduce((s, x) => s + x.seconds, 0)
  const r = 52
  const c = 2 * Math.PI * r
  let offset = 0
  return (
    <div className="donut-wrap">
      <svg viewBox="0 0 140 140" className="donut" role="img" aria-label={props.label}>
        <circle cx="70" cy="70" r={r} fill="none" stroke="var(--surface-2)" strokeWidth="18" />
        {total > 0 &&
          props.slices.map((s) => {
            const len = (s.seconds / total) * c
            const el = (
              <circle
                key={s.key}
                cx="70"
                cy="70"
                r={r}
                fill="none"
                stroke={s.color}
                strokeWidth="18"
                strokeDasharray={`${len} ${c - len}`}
                strokeDashoffset={-offset}
                transform="rotate(-90 70 70)"
              >
                <title>{`${s.label}: ${formatDuration(s.seconds)}`}</title>
              </circle>
            )
            offset += len
            return el
          })}
        <text x="70" y="74" textAnchor="middle" className="donut-total">
          {formatDuration(total)}
        </text>
      </svg>
      <ul className="donut-legend">
        {props.slices.map((s) => (
          <li key={s.key}>
            <span className="work-type-dot" style={{ background: s.color }} />
            <span className="donut-legend-label">{s.label}</span>
            <span className="muted">{total > 0 ? Math.round((s.seconds / total) * 100) : 0}%</span>
            <span className="donut-legend-value">{formatDuration(s.seconds)}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Horizontal bars, one per slice. */
function Bars(props: { slices: Slice[] }): React.JSX.Element {
  const max = Math.max(1, ...props.slices.map((s) => s.seconds))
  return (
    <div className="time-rows">
      {props.slices.map((s) => (
        <div key={s.key} className="time-row">
          <span className="time-row-title">{s.label}</span>
          <span className="time-row-bar">
            <span style={{ width: `${(s.seconds / max) * 100}%`, background: s.color }} />
          </span>
          <span className="time-row-secs">{formatDuration(s.seconds)}</span>
        </div>
      ))}
    </div>
  )
}

/**
 * Time page (Clockify-style reports): Summary (per period, per project, per milestone/task, per work
 * type), Detailed (editable entry list with filters + CSV), Weekly timesheet, Work types; Clockify import.
 */
export function TimeView(props: { onOpenTask: (id: number) => void }): React.JSX.Element {
  const forge = useForge()
  const today = forge.today?.today ?? toLocalDateString()
  const [tab, setTabState] = useState<Tab>(() => loadPref<Tab>('timeTab', 'summary'))
  const [preset, setPresetState] = useState<Preset>(() => loadPref<Preset>('timePreset', 'this_week'))
  const [custom, setCustom] = useState(() => loadPref('timeCustom', presetRange('this_week', today)))
  const [groupBy, setGroupBy] = useState<TimeGroupBy>(() => loadPref<TimeGroupBy>('timeGroup', 'day'))
  const [projectId, setProjectId] = useState<number | null>(() => loadPref<number | null>('timeProject', null))
  const [typeFilter, setTypeFilter] = useState<TypeFilter>(() => loadPref<TypeFilter>('timeWorkType', 'all'))
  const [report, setReport] = useState<TimeReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const { workTypes } = useWorkTypes()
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
  const setTab = (t: Tab): void => {
    setTabState(t)
    savePref('timeTab', t)
  }
  // A deleted work type falls back to "all".
  const typeValid = typeFilter === 'all' || typeFilter === 'none' || workTypes.length === 0 || workTypes.some((w) => w.id === typeFilter)
  const workTypeId = typeValid ? typeQuery(typeFilter) : undefined
  const query = { from: range.from, to: range.to, projectId, groupBy, workTypeId }

  useEffect(() => {
    let live = true
    if (range.to < range.from) return setError('The range ends before it starts.')
    api.time
      .report(query)
      .then((r) => {
        if (!live) return
        setReport(r)
        setError(null)
      })
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [range.from, range.to, projectId, groupBy, workTypeId, forge.version])

  const exportCsv = async (): Promise<void> => {
    try {
      const path = await api.time.exportCsv(query)
      if (path) setError(null)
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const rangeFilters = (
    <>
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
    </>
  )
  const typeSelect = (
    <select
      value={typeValid ? String(typeFilter) : 'all'}
      onChange={(e) => {
        const v = e.target.value
        const next: TypeFilter = v === 'all' || v === 'none' ? v : Number(v)
        setTypeFilter(next)
        savePref('timeWorkType', next)
      }}
      aria-label="Work type"
    >
      <option value="all">All work types</option>
      {workTypes.map((w) => (
        <option key={w.id} value={w.id}>
          {w.name}
        </option>
      ))}
      <option value="none">No work type</option>
    </select>
  )

  return (
    <div className="view time-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Time</h1>
            <p className="muted">
              {report && tab !== 'timesheet' && tab !== 'types'
                ? `${formatDuration(report.totalSeconds)} tracked · ${report.entryCount} entr${report.entryCount === 1 ? 'y' : 'ies'}`
                : ' '}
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

        <div className="money-tabs">
          <div className="segmented" role="tablist">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {(tab === 'summary' || tab === 'detailed') && (
          <div className="toolbar time-filters">
            {rangeFilters}
            {typeSelect}
            {tab === 'summary' && (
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
            )}
          </div>
        )}
        {tab === 'timesheet' && <div className="toolbar time-filters">{typeSelect}</div>}

        {error && <p className="time-error time-page-error">{error}</p>}

        <div className="today-scroll">
          {tab === 'summary' && report && <Summary report={report} groupBy={groupBy} onOpenTask={props.onOpenTask} />}
          {tab === 'detailed' && (
            <Detailed
              from={range.from}
              to={range.to}
              projectId={projectId}
              workTypeId={workTypeId}
              workTypes={workTypes}
              onOpenTask={props.onOpenTask}
            />
          )}
          {tab === 'timesheet' && <WeeklyTimesheet today={today} workTypeId={workTypeId} onOpenTask={props.onOpenTask} />}
          {tab === 'types' && <WorkTypeEditor />}
        </div>
      </div>
      {importing && <ClockifyImport projects={projects} onClose={() => setImporting(false)} />}
    </div>
  )
}

/** Summary tab: per period, per project and per work type (donut + bars), then project › milestone › task. */
function Summary(props: { report: TimeReport; groupBy: TimeGroupBy; onOpenTask: (id: number) => void }): React.JSX.Element {
  const { report, groupBy } = props
  const max = Math.max(1, ...report.buckets.map((b) => b.seconds))
  const projectSlices: Slice[] = report.rows
    .filter((r) => r.depth === 0)
    .sort((a, b) => b.seconds - a.seconds)
    .map((r, i) => ({ key: r.key, label: r.title, color: PROJECT_COLORS[i % PROJECT_COLORS.length], seconds: r.seconds }))
  const typeSlices: Slice[] = report.byWorkType.map((t) => ({
    key: String(t.workTypeId),
    label: t.name,
    color: t.color,
    seconds: t.seconds
  }))
  if (report.entryCount === 0) {
    return (
      <section className="today-section">
        <p className="muted section-empty">
          Nothing tracked in this range. Press ▶ on any item to start a timer, or add time in its detail panel.
        </p>
      </section>
    )
  }
  return (
    <>
      <section className="today-section">
        <h2 className="section-title">Per {GROUP_LABELS[groupBy].toLowerCase()}</h2>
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

      <div className="time-breakdowns">
        <section className="today-section">
          <h2 className="section-title">By project</h2>
          <Donut slices={projectSlices} label="Time per project" />
          <Bars slices={projectSlices} />
        </section>
        <section className="today-section">
          <h2 className="section-title">By work type</h2>
          <Donut slices={typeSlices} label="Time per work type" />
          <Bars slices={typeSlices} />
        </section>
      </div>

      <section className="today-section">
        <h2 className="section-title">By milestone and task</h2>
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
      </section>
    </>
  )
}

interface EntryDraft {
  date: string
  start: string
  end: string
  note: string
  workTypeId: number | null
}

/** Detailed tab: every entry in the range (newest first), filterable, editable inline. */
function Detailed(props: {
  from: string
  to: string
  projectId: number | null
  workTypeId: number | null | undefined
  workTypes: WorkType[]
  onOpenTask: (id: number) => void
}): React.JSX.Element {
  const forge = useForge()
  const [entries, setEntries] = useState<TimeEntryWithPath[]>([])
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState<EntryDraft | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    if (props.to < props.from) return
    api.time
      .entries({ from: props.from, to: props.to, workTypeId: props.workTypeId })
      .then((e) => live && setEntries(e))
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [props.from, props.to, props.workTypeId, forge.version])

  const words = search.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = entries.filter((e) => {
    if (props.projectId !== null && e.projectId !== props.projectId) return false
    const hay = [e.title, ...e.path, e.note, e.workType?.name ?? ''].join(' ').toLowerCase()
    return words.every((w) => hay.includes(w))
  })
  const total = shown.reduce((s, e) => s + e.seconds, 0)

  const edit = (e: TimeEntryWithPath): void => {
    setEditing(e.id)
    setDraft({
      date: toLocalDateString(new Date(e.startedAt)),
      start: hhmm(e.startedAt),
      end: e.endedAt ? hhmm(e.endedAt) : '',
      note: e.note,
      workTypeId: e.workTypeId
    })
    setError(null)
  }

  const save = async (e: TimeEntryWithPath): Promise<void> => {
    if (!draft || !draft.date || !draft.start || (e.endedAt !== null && !draft.end)) return setError('Fill in the date, start and end.')
    try {
      const start = new Date(`${draft.date}T${draft.start}`)
      if (e.endedAt === null) {
        await api.time.updateEntry(e.id, { startedAt: start.toISOString(), note: draft.note, workTypeId: draft.workTypeId })
      } else {
        const end = new Date(`${draft.date}T${draft.end}`)
        if (end <= start) end.setDate(end.getDate() + 1) // past midnight
        await api.time.updateEntry(e.id, {
          startedAt: start.toISOString(),
          endedAt: end.toISOString(),
          note: draft.note,
          workTypeId: draft.workTypeId
        })
      }
      setEditing(null)
      setError(null)
      await forge.refresh()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const setType = async (e: TimeEntryWithPath, id: number | null): Promise<void> => {
    try {
      await api.time.updateEntry(e.id, { workTypeId: id })
      await forge.refresh()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const remove = async (e: TimeEntryWithPath): Promise<void> => {
    if (!window.confirm(`Delete ${formatDuration(e.seconds)} on “${e.title}”?`)) return
    try {
      await api.time.deleteEntry(e.id)
      await forge.refresh()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return (
    <section className="today-section">
      <div className="toolbar detailed-head">
        <input
          type="search"
          className="detailed-search"
          placeholder="Search item, path, note…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="Search entries"
        />
        <span className="muted">
          {shown.length} entr{shown.length === 1 ? 'y' : 'ies'} · {formatDuration(total)}
        </span>
      </div>
      {error && <p className="time-error">{error}</p>}
      {shown.length === 0 ? (
        <p className="muted section-empty">No entries match.</p>
      ) : (
        <table className="time-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Item</th>
              <th>Work type</th>
              <th>Time</th>
              <th className="num">Duration</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.map((e) =>
              editing === e.id && draft ? (
                <tr key={e.id} className="editing">
                  <td>
                    <input type="date" value={draft.date} onChange={(x) => setDraft({ ...draft, date: x.target.value })} aria-label="Date" />
                  </td>
                  <td>
                    <div className="time-table-item">{e.title}</div>
                    <input
                      type="text"
                      placeholder="Note"
                      value={draft.note}
                      onChange={(x) => setDraft({ ...draft, note: x.target.value })}
                      onKeyDown={(x) => {
                        if (x.key === 'Enter') void save(e)
                        if (x.key === 'Escape') setEditing(null)
                      }}
                      aria-label="Note"
                    />
                  </td>
                  <td>
                    <WorkTypeSelect
                      value={draft.workTypeId}
                      workTypes={props.workTypes}
                      inherited={null}
                      emptyLabel="Item's work type"
                      onChange={(id) => setDraft({ ...draft, workTypeId: id })}
                    />
                  </td>
                  <td className="time-table-range">
                    <input type="time" value={draft.start} onChange={(x) => setDraft({ ...draft, start: x.target.value })} aria-label="Start" />
                    –
                    <input
                      type="time"
                      value={draft.end}
                      disabled={e.endedAt === null}
                      onChange={(x) => setDraft({ ...draft, end: x.target.value })}
                      aria-label="End"
                    />
                  </td>
                  <td />
                  <td className="time-table-actions">
                    <button type="button" className="btn primary small" onClick={() => void save(e)}>
                      Save
                    </button>
                    <button type="button" className="btn ghost small" onClick={() => setEditing(null)}>
                      Cancel
                    </button>
                  </td>
                </tr>
              ) : (
                <tr key={e.id} className={e.endedAt === null ? 'running' : ''}>
                  <td className="nowrap">
                    {parseLocalDate(toLocalDateString(new Date(e.startedAt))).toLocaleDateString(undefined, {
                      weekday: 'short',
                      month: 'short',
                      day: 'numeric'
                    })}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="link-btn time-table-item"
                      disabled={e.taskId === null}
                      onClick={() => e.taskId !== null && props.onOpenTask(e.taskId)}
                    >
                      {e.title}
                    </button>
                    {e.path.length > 0 && <div className="muted time-table-path">{e.path.join(' › ')}</div>}
                    {e.note && <div className="time-table-note">{e.note}</div>}
                    {e.source === 'clockify' && <span className="time-src">Clockify</span>}
                  </td>
                  <td>
                    <select
                      className="time-table-type"
                      value={e.workTypeId ?? ''}
                      onChange={(x) => void setType(e, x.target.value ? Number(x.target.value) : null)}
                      aria-label="Work type"
                      title={e.workTypeId !== null ? 'Set on this entry' : "The item's work type"}
                    >
                      <option value="">{e.workTypeId === null && e.workType ? `${e.workType.name} (item)` : e.workTypeId === null ? 'No work type' : "Item's work type"}</option>
                      {props.workTypes.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name}
                        </option>
                      ))}
                    </select>
                    {e.workType && <WorkTypeChip name="" color={e.workType.color} title={e.workType.name} />}
                  </td>
                  <td className="nowrap time-table-range">
                    {hhmm(e.startedAt)}–{e.endedAt ? hhmm(e.endedAt) : 'now'}
                  </td>
                  <td className="num nowrap">{formatDuration(e.seconds)}</td>
                  <td className="time-table-actions">
                    <button type="button" className="icon-btn" title="Edit" onClick={() => edit(e)}>
                      ✎
                    </button>
                    <button type="button" className="icon-btn" title="Delete" onClick={() => void remove(e)}>
                      ×
                    </button>
                  </td>
                </tr>
              )
            )}
          </tbody>
        </table>
      )}
    </section>
  )
}

/** Weekly timesheet tab: days × projects with row and column totals. */
function WeeklyTimesheet(props: {
  today: string
  workTypeId: number | null | undefined
  onOpenTask: (id: number) => void
}): React.JSX.Element {
  const forge = useForge()
  const [week, setWeek] = useState(() => monday(props.today))
  const [sheet, setSheet] = useState<Timesheet | null>(null)
  const [error, setError] = useState<string | null>(null)
  const thisWeek = monday(props.today)

  useEffect(() => {
    let live = true
    api.time
      .timesheet(week, props.workTypeId)
      .then((s) => {
        if (!live) return
        setSheet(s)
        setError(null)
      })
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [week, props.workTypeId, forge.version])

  const cell = (s: number): string => (s > 0 ? formatDuration(s) : '')
  return (
    <section className="today-section">
      <div className="toolbar">
        <div className="btn-group">
          <button type="button" className="btn" onClick={() => setWeek(addDays(week, -7))}>
            ‹ Prev
          </button>
          <button type="button" className="btn" disabled={week === thisWeek} onClick={() => setWeek(thisWeek)}>
            This week
          </button>
          <button type="button" className="btn" disabled={week >= thisWeek} onClick={() => setWeek(addDays(week, 7))}>
            Next ›
          </button>
        </div>
        <span className="muted">
          Week of {parseLocalDate(week).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
        </span>
      </div>
      {error && <p className="time-error">{error}</p>}
      {sheet && (
        <table className="time-table timesheet">
          <thead>
            <tr>
              <th>Project</th>
              {sheet.days.map((d) => (
                <th key={d} className={`num${d === props.today ? ' today' : ''}`}>
                  {parseLocalDate(d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })}
                </th>
              ))}
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {sheet.rows.length === 0 && (
              <tr>
                <td colSpan={9} className="muted">
                  Nothing tracked this week.
                </td>
              </tr>
            )}
            {sheet.rows.map((r) => (
              <tr key={r.projectId ?? r.title}>
                <td>
                  {r.projectId !== null ? (
                    <button type="button" className="link-btn" onClick={() => props.onOpenTask(r.projectId!)}>
                      {r.title}
                    </button>
                  ) : (
                    r.title
                  )}
                </td>
                {r.seconds.map((s, i) => (
                  <td key={sheet.days[i]} className="num">
                    {cell(s)}
                  </td>
                ))}
                <td className="num strong">{formatDuration(r.totalSeconds)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>Total</td>
              {sheet.dayTotals.map((s, i) => (
                <td key={sheet.days[i]} className="num">
                  {cell(s)}
                </td>
              ))}
              <td className="num strong">{formatDuration(sheet.totalSeconds)}</td>
            </tr>
          </tfoot>
        </table>
      )}
    </section>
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
