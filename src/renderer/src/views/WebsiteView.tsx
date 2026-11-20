import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  WEBSITE_REFRESH_MS,
  type ActivityItem,
  type GroupProgress,
  type WebsiteConfig,
  type WebsiteTaskboard
} from '@shared/website/model.ts'
import { pct } from '../lib'

const api = window.forge

const KIND_LABEL: Record<ActivityItem['kind'], string> = {
  claimed: 'claimed',
  submitted: 'submitted for review',
  completed: 'completed',
  returned: 'returned'
}

function timeAgo(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.round(h / 24)
  if (d < 14) return `${d} d ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

function timeOfDay(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/**
 * Read-only view of the togetherforge.net taskboard. All fetching and caching happens in the main
 * process (WebsiteTaskboardService); this page asks for the cached result on mount and every
 * 5 minutes, and "Refresh now" bypasses the cache at most once a minute.
 */
export function WebsiteView(): React.JSX.Element {
  const [board, setBoard] = useState<WebsiteTaskboard | null>(null)
  const [config, setConfig] = useState<WebsiteConfig | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())

  const load = useCallback(async (refresh = false) => {
    setLoading(true)
    try {
      setBoard(await api.getWebsiteTaskboard(refresh))
      setLoadError(null)
    } catch (e) {
      setLoadError((e as Error).message)
    } finally {
      setLoading(false)
      setNow(Date.now())
    }
  }, [])

  useEffect(() => {
    void api.getWebsiteConfig().then((c) => {
      setConfig(c)
      if (!c) setShowSettings(true)
    })
    void load()
    const id = setInterval(() => void load(), WEBSITE_REFRESH_MS)
    const tick = setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      clearInterval(id)
      clearInterval(tick)
    }
  }, [load])

  const canRefreshAt = board?.nextRefreshAt ? Date.parse(board.nextRefreshAt) : 0
  const refreshWait = Math.max(0, Math.ceil((canRefreshAt - now) / 1000))
  const data = board?.data ?? null

  return (
    <div className="view website-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Website</h1>
            <p className="muted">togetherforge.net taskboard · view-only</p>
          </div>
          <div className="toolbar">
            {board?.fetchedAt && (
              <span className="muted web-updated" title={new Date(board.fetchedAt).toLocaleString()}>
                Last updated {timeAgo(board.fetchedAt, now)}
              </span>
            )}
            <button
              type="button"
              className="btn"
              disabled={loading || !config || refreshWait > 0}
              title={refreshWait > 0 ? `Gentle on the site: available again in ${refreshWait}s` : 'Fetch now'}
              onClick={() => void load(true)}
            >
              {loading ? 'Refreshing…' : 'Refresh now'}
            </button>
            <button type="button" className="btn ghost" onClick={() => setShowSettings((v) => !v)}>
              Settings
            </button>
          </div>
        </header>

        <div className="web-scroll">
          {showSettings && (
            <SettingsForm
              initial={config}
              onSaved={(c) => {
                setConfig(c)
                setShowSettings(false)
                void load(true)
              }}
              onCancel={config ? () => setShowSettings(false) : undefined}
            />
          )}

          {board?.offline && (
            <div className="web-banner warn" role="status">
              <strong>Offline</strong> — couldn’t reach the site{data ? `; showing the copy from ${timeOfDay(board.fetchedAt!)}` : ''}.
              {board.error && <span className="muted"> ({board.error})</span>}
            </div>
          )}
          {loadError && <div className="web-banner warn">{loadError}</div>}

          {board?.state === 'unconfigured' && !showSettings && (
            <div className="empty">
              <h2>Not connected</h2>
              <p className="muted">Add the site’s Supabase URL and public anon key in Settings.</p>
            </div>
          )}

          {data && (
            <>
              <div className="stat-row web-stats">
                <Stat label="Open" value={data.summary.open} tone="accent" />
                <Stat label="Claimed" value={data.summary.inProgress} tone="info" />
                <Stat label="In review" value={data.summary.inReview} />
                <Stat label="Done" value={data.summary.done} tone="success" />
                <Stat label="Total" value={data.summary.total} />
              </div>

              <div className="web-grid">
                <section className="web-card">
                  <h2 className="section-title">By project</h2>
                  <GroupBars groups={data.projects} />
                </section>
                <section className="web-card">
                  <h2 className="section-title">By category</h2>
                  <GroupBars groups={data.categories} />
                </section>
              </div>

              <section className="web-card">
                <h2 className="section-title">
                  Recent activity <span className="count">{data.recent.length}</span>
                </h2>
                {data.recent.length === 0 && <p className="muted section-empty">No recent claims or completions.</p>}
                <ul className="web-activity">
                  {data.recent.slice(0, 25).map((a) => (
                    <li key={a.id} className={`kind-${a.kind}`}>
                      <span className="web-dot" />
                      <span className="web-activity-text">
                        <strong>{a.user ?? 'Someone'}</strong> {KIND_LABEL[a.kind]} <em>{a.taskTitle}</em>
                        {a.project && <span className="muted"> · {a.project}</span>}
                      </span>
                      <span className="muted web-time" title={new Date(a.at).toLocaleString()}>
                        {timeAgo(a.at, now)}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>

              <OpenTasks board={data} />
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function Stat(props: { label: string; value: number; tone?: string }): React.JSX.Element {
  return (
    <div className={`stat ${props.tone ?? ''}`}>
      <span className="stat-value">{props.value}</span>
      <span className="stat-label">{props.label}</span>
    </div>
  )
}

function GroupBars(props: { groups: GroupProgress[] }): React.JSX.Element {
  if (props.groups.length === 0) return <p className="muted section-empty">No tasks.</p>
  return (
    <div className="web-bars">
      {props.groups.map((g) => (
        <div key={g.name} className="web-bar-row" title={`${g.open} open · ${g.inProgress} claimed · ${g.inReview} in review · ${g.done} done`}>
          <span className="web-bar-name">{g.name}</span>
          <span className="progress-track web-track">
            <span className={`progress-fill${g.progress >= 1 ? ' complete' : ''}`} style={{ width: pct(g.progress) }} />
          </span>
          <span className="progress-label">
            {g.done}/{g.total}
          </span>
        </div>
      ))}
    </div>
  )
}

function OpenTasks(props: { board: NonNullable<WebsiteTaskboard['data']> }): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('all')
  const [project, setProject] = useState('all')
  const tasks = props.board.openTasks
  const categories = useMemo(() => [...new Set(tasks.map((t) => t.category))].sort(), [tasks])
  const projects = useMemo(() => [...new Set(tasks.map((t) => t.project))].sort(), [tasks])
  const q = query.trim().toLowerCase()
  const shown = tasks.filter(
    (t) =>
      (category === 'all' || t.category === category) &&
      (project === 'all' || t.project === project) &&
      (!q || t.title.toLowerCase().includes(q) || t.path.some((p) => p.toLowerCase().includes(q)))
  )
  return (
    <section className="web-card">
      <h2 className="section-title">
        Open tasks <span className="count">{shown.length === tasks.length ? tasks.length : `${shown.length} / ${tasks.length}`}</span>
      </h2>
      <div className="web-filters">
        <input type="text" placeholder="Filter by title…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
          <option value="all">All projects</option>
          {projects.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category">
          <option value="all">All categories</option>
          {categories.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
      </div>
      {shown.length === 0 && <p className="muted section-empty">No open tasks match.</p>}
      <ul className="web-tasks">
        {shown.map((t) => (
          <li key={t.id}>
            <div className="web-task-main">
              <div className="web-task-title">
                {t.title}
                {t.staffOnly && <span className="mini-status">Staff only</span>}
              </div>
              <div className="today-path">{[t.project, ...t.path].join(' › ')}</div>
            </div>
            <span className="mini-status">{t.category}</span>
            {t.difficulty && <span className="muted web-meta">{t.difficulty}</span>}
            {t.effort && <span className="muted web-meta">{t.effort}</span>}
          </li>
        ))}
      </ul>
    </section>
  )
}

function SettingsForm(props: {
  initial: WebsiteConfig | null
  onSaved: (c: WebsiteConfig) => void
  onCancel?: () => void
}): React.JSX.Element {
  const [url, setUrl] = useState(props.initial?.url ?? '')
  const [anonKey, setAnonKey] = useState(props.initial?.anonKey ?? '')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const save = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setSaving(true)
    try {
      props.onSaved(await api.saveWebsiteConfig({ url, anonKey }))
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <form className="web-card web-settings" onSubmit={(e) => void save(e)}>
      <h2 className="section-title">Website connection</h2>
      <p className="muted">
        The site’s <strong>public</strong> Supabase URL and anon key (the same ones every visitor’s browser uses, e.g.
        <code> VITE_SUPABASE_URL</code> / <code>VITE_SUPABASE_ANON_KEY</code>). Forge Desk only reads; service-role and
        secret keys are refused. Saved in <code>%APPDATA%\ForgeDesk\website-config.json</code>.
      </p>
      <label className="field">
        <span>Supabase URL</span>
        <input type="text" value={url} placeholder="https://abcd.supabase.co" onChange={(e) => setUrl(e.target.value)} />
      </label>
      <label className="field">
        <span>Anon / publishable key</span>
        <input type="text" value={anonKey} placeholder="eyJ… or sb_publishable_…" onChange={(e) => setAnonKey(e.target.value)} />
      </label>
      {error && <p className="web-error">{error}</p>}
      <div className="detail-actions">
        <button type="submit" className="btn primary" disabled={saving}>
          Save
        </button>
        {props.onCancel && (
          <button type="button" className="btn ghost" onClick={props.onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  )
}
