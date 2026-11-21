// Video Stats page (Forge #180; followed channels Forge #209): time spent vs views per YouTube video. Rules live in
// VideoRepository (src/shared/db/videos.ts); stats are fetched by the main process. UI only.
import { useEffect, useMemo, useState } from 'react'
import { formatHours } from '@shared/db/model.ts'
import {
  describeCorrelation,
  formatCompact,
  summarizeVideos,
  type VideoChannel,
  type VideoHistoryPoint,
  type VideoStat,
  type VideoStatsList
} from '@shared/db/video-model.ts'
import { useForge } from '../store'
import { loadPref, savePref } from '../lib'
import { ItemSelect, useTimeCategories, useTimerItems } from '../components/TimeCategories'

const api = window.forge

type SortKey = 'title' | 'group' | 'hours' | 'views' | 'vph' | 'likes' | 'days'
const COLUMNS: { key: SortKey; label: string; num?: boolean; title?: string }[] = [
  { key: 'title', label: 'Video' },
  { key: 'group', label: 'Channel / client' },
  { key: 'hours', label: 'Hours', num: true },
  { key: 'views', label: 'Views', num: true },
  { key: 'vph', label: 'Views / h', num: true, title: 'Views per hour of work' },
  { key: 'likes', label: 'Likes / 1k', num: true, title: 'Likes per 1,000 views' },
  { key: 'days', label: 'Days', num: true, title: 'Days since publishing' }
]
const PALETTE = ['#f08a3c', '#5b9cf0', '#3fbf7f', '#b07cf0', '#e7b343', '#3fbfb0', '#ef5d5d', '#a9afbd']

function sortValue(v: VideoStat, key: SortKey): number | string {
  switch (key) {
    case 'title':
      return (v.title || v.videoId).toLowerCase()
    case 'group':
      return v.group.toLowerCase()
    case 'hours':
      return v.trackedSeconds
    case 'views':
      return v.views ?? -1
    case 'vph':
      return v.viewsPerHour ?? -1
    case 'likes':
      return v.likesPer1k ?? -1
    case 'days':
      return v.daysSincePublish ?? -1
  }
}

export function VideoStatsView(props: { onOpenTask: (id: number) => void }): React.JSX.Element {
  const forge = useForge()
  const [data, setData] = useState<VideoStatsList | null>(null)
  const [hasKey, setHasKey] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [group, setGroupState] = useState<string>(() => loadPref('videoGroup', ''))
  const [sort, setSortState] = useState<{ key: SortKey; desc: boolean }>(() => loadPref('videoSort', { key: 'vph' as SortKey, desc: true }))
  const [logScale, setLogScaleState] = useState<boolean>(() => loadPref('videoLog', true))
  const [selected, setSelected] = useState<number | null>(null)
  const [adding, setAdding] = useState(false)
  const [showChannels, setShowChannels] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [tick, setTick] = useState(0)
  const reload = (): void => setTick((t) => t + 1)

  useEffect(() => {
    let live = true
    api.videos
      .list()
      .then((d) => live && setData(d))
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [forge.version, tick])
  useEffect(() => {
    api.videos
      .keyStatus()
      .then((s) => setHasKey(s.hasKey))
      .catch(() => setHasKey(false))
  }, [tick])

  const groupValid = !group || (data?.groups ?? []).includes(group)
  const visible = useMemo(() => {
    const list = (data?.videos ?? []).filter((v) => !group || !groupValid || v.group === group)
    const dir = sort.desc ? -1 : 1
    return [...list].sort((a, b) => {
      const x = sortValue(a, sort.key)
      const y = sortValue(b, sort.key)
      return (x < y ? -1 : x > y ? 1 : 0) * dir || a.id - b.id
    })
  }, [data, group, groupValid, sort])
  // Same rules as VideoRepository's summary, over the filtered list.
  const summary = useMemo(() => (data ? summarizeVideos(visible) : null), [data, visible])
  const colors = useMemo(() => new Map((data?.groups ?? []).map((g, i) => [g, PALETTE[i % PALETTE.length]])), [data])

  const setGroup = (g: string): void => {
    setGroupState(g)
    savePref('videoGroup', g)
  }
  const setSort = (key: SortKey): void => {
    const next = { key, desc: sort.key === key ? !sort.desc : key !== 'title' && key !== 'group' }
    setSortState(next)
    savePref('videoSort', next)
  }
  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    setError(null)
    try {
      const r = await api.videos.refresh(true)
      if (r.error) setError(r.error)
      else setNotice(`Updated ${r.updated} video${r.updated === 1 ? '' : 's'}${r.missing.length ? `; ${r.missing.length} not found` : ''}.`)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setRefreshing(false)
      reload()
    }
  }

  const selectedVideo = visible.find((v) => v.id === selected) ?? data?.videos.find((v) => v.id === selected) ?? null

  return (
    <div className="view video-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Video Stats</h1>
            <p className="muted">
              {summary
                ? `${summary.count} video${summary.count === 1 ? '' : 's'} · ${formatHours(summary.totalSeconds)} of work · ${formatCompact(summary.totalViews)} views`
                : ' '}
              {data?.lastRefreshAt && ` · stats from ${new Date(data.lastRefreshAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`}
            </p>
          </div>
          <div className="toolbar">
            {data && data.groups.length > 1 && (
              <select value={groupValid ? group : ''} onChange={(e) => setGroup(e.target.value)} aria-label="Channel or client">
                <option value="">All channels / clients</option>
                {data.groups.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            )}
            <button type="button" className="btn ghost" onClick={() => setShowKey((s) => !s)}>
              API key
            </button>
            <button type="button" className="btn" onClick={() => void refresh()} disabled={!hasKey || refreshing || !data?.videos.length}>
              {refreshing ? 'Refreshing…' : 'Refresh stats'}
            </button>
            <button type="button" className="btn" onClick={() => setShowChannels((a) => !a)} title="Follow a whole YouTube channel: every upload, new ones daily">
              {data?.channels.length ? `Channels (${data.channels.length})` : 'Add channel'}
            </button>
            <button type="button" className="btn primary" onClick={() => setAdding((a) => !a)}>
              Add videos
            </button>
          </div>
        </header>

        <div className="today-scroll">
          {error && <p className="time-error">{error}</p>}
          {!error && data?.lastRefreshError && <p className="time-error">Last refresh failed: {data.lastRefreshError}</p>}
          {notice && (
            <p className="muted video-notice" onClick={() => setNotice(null)}>
              {notice}
            </p>
          )}
          {(showKey || hasKey === false) && (
            <KeyPanel
              hasKey={!!hasKey}
              onChange={() => {
                setShowKey(false)
                reload()
              }}
            />
          )}
          {showChannels && data && (
            <ChannelsPanel channels={data.channels} hasKey={!!hasKey} onNotice={setNotice} onChanged={reload} />
          )}
          {adding && (
            <AddPanel
              onDone={(msg) => {
                setAdding(false)
                setNotice(msg)
                reload()
              }}
            />
          )}

          {data && data.videos.length === 0 && !adding && (
            <p className="muted section-empty">No videos yet. Click Add channel to follow a whole channel, or Add videos and paste YouTube links, one per line.</p>
          )}
          {data && data.hiddenShorts > 0 && (
            <p className="muted video-notice">
              {data.hiddenShorts} Short{data.hiddenShorts === 1 ? '' : 's'} hidden (Hide Shorts is on for{' '}
              {data.channels
                .filter((c) => c.hideShorts)
                .map((c) => c.title)
                .join(', ')}
              ).
            </p>
          )}

          {summary && visible.length > 0 && (
            <section className="today-section video-section">
              <div className="video-stats-row">
                <Stat label="Hours of work" value={formatHours(summary.totalSeconds)} />
                <Stat label="Views" value={formatCompact(summary.totalViews)} />
                <Stat label="Views per hour" value={formatCompact(summary.viewsPerHour)} hint="Total views / total hours, videos with both" />
                <Stat label="Median views / h" value={formatCompact(summary.medianViewsPerHour)} />
              </div>
              <p className="muted video-corr">Hours vs views: {describeCorrelation(summary.logCorrelation)}.</p>
              <div className="video-chart-head">
                <h2 className="section-title">Hours vs views</h2>
                <label className="video-check">
                  <input
                    type="checkbox"
                    checked={logScale}
                    onChange={(e) => {
                      setLogScaleState(e.target.checked)
                      savePref('videoLog', e.target.checked)
                    }}
                  />
                  Log scale
                </label>
              </div>
              <Scatter videos={visible} log={logScale} colors={colors} selected={selected} onSelect={setSelected} />
            </section>
          )}

          {visible.length > 0 && (
            <section className="today-section video-section">
              <table className="time-table video-table">
                <thead>
                  <tr>
                    {COLUMNS.map((c) => (
                      <th key={c.key} className={c.num ? 'num' : ''} title={c.title}>
                        <button type="button" className="video-sort" onClick={() => setSort(c.key)}>
                          {c.label}
                          {sort.key === c.key ? (sort.desc ? ' ▾' : ' ▴') : ''}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {visible.map((v) => (
                    <tr key={v.id} className={v.id === selected ? 'video-selected' : ''} onClick={() => setSelected(v.id === selected ? null : v.id)}>
                      <td>
                        <div className="video-title-cell">
                          {v.thumbnailUrl && <img src={v.thumbnailUrl} alt="" className="video-thumb" />}
                          <div>
                            <div className="strong">
                              {v.title || v.videoId}
                              {v.isShort && <span className="video-short">Short</span>}
                            </div>
                            <div className="muted time-table-path">
                              {v.categoryLabel ?? v.taskTitle ?? (v.suggestion ? `Suggested: ${v.suggestion.label}` : 'No time linked')}
                              {v.lastError && <span className="video-warn"> · {v.lastError}</span>}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <span className="video-dot" style={{ background: colors.get(v.group) }} />
                        {v.group}
                      </td>
                      <td className="num">{v.trackedSeconds ? formatHours(v.trackedSeconds) : '–'}</td>
                      <td className="num">{formatCompact(v.views)}</td>
                      <td className="num strong">{formatCompact(v.viewsPerHour)}</td>
                      <td className="num">{v.likesPer1k === null ? '–' : v.likesPer1k.toFixed(1)}</td>
                      <td className="num">{v.daysSincePublish ?? '–'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {selectedVideo && (
            <VideoDetail key={selectedVideo.id} video={selectedVideo} onOpenTask={props.onOpenTask} onChanged={reload} onClose={() => setSelected(null)} />
          )}
        </div>
      </div>
    </div>
  )
}

function Stat(props: { label: string; value: string; hint?: string }): React.JSX.Element {
  return (
    <div className="video-stat" title={props.hint}>
      <div className="video-stat-value">{props.value}</div>
      <div className="muted">{props.label}</div>
    </div>
  )
}

/** Hours (x) vs views (y), one dot per video with time and views. */
function Scatter(props: {
  videos: VideoStat[]
  log: boolean
  colors: Map<string, string>
  selected: number | null
  onSelect: (id: number) => void
}): React.JSX.Element {
  const W = 640
  const H = 300
  const pad = { l: 56, r: 16, t: 12, b: 36 }
  const pts = props.videos.filter((v) => v.trackedSeconds > 0 && v.views !== null && (!props.log || v.views > 0))
  if (!pts.length) return <p className="muted">Link time to a video (a time category or an item) to see it here.</p>
  const hx = pts.map((v) => v.trackedSeconds / 3600)
  const vy = pts.map((v) => v.views ?? 0)
  const tf = (x: number): number => (props.log ? Math.log10(Math.max(x, 1e-3)) : x)
  const range = (vals: number[]): [number, number] => {
    let lo = Math.min(...vals.map(tf))
    let hi = Math.max(...vals.map(tf))
    if (!props.log) lo = 0
    if (hi === lo) {
      hi += props.log ? 0.5 : 1
      lo -= props.log ? 0.5 : 0
    }
    if (props.log) {
      lo = Math.floor(lo)
      hi = Math.ceil(hi)
    }
    return [lo, hi]
  }
  const [x0, x1] = range(hx)
  const [y0, y1] = range(vy)
  const sx = (x: number): number => pad.l + ((tf(x) - x0) / (x1 - x0)) * (W - pad.l - pad.r)
  const sy = (y: number): number => H - pad.b - ((tf(y) - y0) / (y1 - y0)) * (H - pad.t - pad.b)
  const ticks = (lo: number, hi: number): number[] => {
    if (props.log) {
      const out: number[] = []
      for (let e = lo; e <= hi; e++) out.push(10 ** e)
      return out
    }
    return [0, 0.25, 0.5, 0.75, 1].map((f) => lo + f * (hi - lo))
  }
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="video-scatter" role="img" aria-label="Hours of work vs views">
      {ticks(y0, y1).map((t) => (
        <g key={`y${t}`}>
          <line x1={pad.l} x2={W - pad.r} y1={sy(t)} y2={sy(t)} stroke="var(--border)" />
          <text x={pad.l - 6} y={sy(t) + 4} textAnchor="end" className="video-axis">
            {formatCompact(t)}
          </text>
        </g>
      ))}
      {ticks(x0, x1).map((t) => (
        <g key={`x${t}`}>
          <line x1={sx(t)} x2={sx(t)} y1={pad.t} y2={H - pad.b} stroke="var(--border)" />
          <text x={sx(t)} y={H - pad.b + 14} textAnchor="middle" className="video-axis">
            {formatCompact(t)}h
          </text>
        </g>
      ))}
      <text x={(W + pad.l) / 2} y={H - 4} textAnchor="middle" className="video-axis">
        Hours of work
      </text>
      <text x={12} y={(H - pad.b) / 2} textAnchor="middle" className="video-axis" transform={`rotate(-90 12 ${(H - pad.b) / 2})`}>
        Views
      </text>
      {pts.map((v) => (
        <circle
          key={v.id}
          cx={sx(v.trackedSeconds / 3600)}
          cy={sy(v.views ?? 0)}
          r={v.id === props.selected ? 7 : 5}
          fill={props.colors.get(v.group) ?? 'var(--accent)'}
          stroke={v.id === props.selected ? 'var(--text)' : 'none'}
          strokeWidth="2"
          className="video-point"
          onClick={() => props.onSelect(v.id)}
        >
          <title>{`${v.title || v.videoId}\n${formatHours(v.trackedSeconds)} · ${formatCompact(v.views)} views · ${formatCompact(v.viewsPerHour)} views/h`}</title>
        </circle>
      ))}
    </svg>
  )
}

function KeyPanel(props: { hasKey: boolean; onChange: () => void }): React.JSX.Element {
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await api.videos.setKey(key)
      setKey('')
      props.onChange()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="today-section video-panel">
      <h2 className="section-title">YouTube Data API key</h2>
      <p className="muted">
        {props.hasKey ? 'A key is saved in Windows Credential Manager. Paste a new one to replace it.' : 'Stats come from the YouTube Data API v3.'} Get a key at
        Google Cloud Console: create a project, enable "YouTube Data API v3" (APIs &amp; Services › Library), then APIs &amp; Services › Credentials › Create
        credentials › API key. The free quota (10,000 units a day) is far more than this page uses.
      </p>
      <div className="toolbar">
        <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="AIza…" aria-label="YouTube Data API key" className="video-key" />
        <button type="button" className="btn primary" disabled={busy || !key.trim()} onClick={() => void save()}>
          {busy ? 'Checking…' : 'Save key'}
        </button>
        {props.hasKey && (
          <button
            type="button"
            className="btn danger"
            onClick={() => {
              void api.videos.removeKey().then(props.onChange)
            }}
          >
            Remove key
          </button>
        )}
      </div>
      {error && <p className="time-error">{error}</p>}
    </section>
  )
}

function ChannelsPanel(props: {
  channels: VideoChannel[]
  hasKey: boolean
  onNotice: (message: string) => void
  onChanged: () => void
}): React.JSX.Element {
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const add = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const r = await api.videos.addChannel(input)
      setInput('')
      const name = r.channel?.title ?? 'the channel'
      props.onNotice(
        r.error
          ? `Following ${name}, but reading its uploads failed: ${r.error}. It is tried again within the hour.`
          : `Following ${name}: ${r.added} video${r.added === 1 ? '' : 's'} imported${r.existing ? `, ${r.existing} already in the list (kept as they were)` : ''}. Stats are being fetched.`
      )
      props.onChanged()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const update = async (id: number, patch: Parameters<typeof api.videos.updateChannel>[1]): Promise<void> => {
    setError(null)
    try {
      await api.videos.updateChannel(id, patch)
      props.onChanged()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const remove = async (c: VideoChannel): Promise<void> => {
    if (!confirm(`Stop following ${c.title}? Its ${c.videoCount} video${c.videoCount === 1 ? '' : 's'} stay in the list.`)) return
    const removeVideos =
      c.videoCount > 0 &&
      confirm(
        `Also remove the videos imported from ${c.title}? Videos you added by hand, linked to time or wrote notes on are kept either way. OK = remove them, Cancel = keep all.`
      )
    setError(null)
    try {
      const r = await api.videos.removeChannel(c.id, removeVideos)
      props.onNotice(
        `Stopped following ${c.title}.${removeVideos ? ` Removed ${r.removedVideos} video${r.removedVideos === 1 ? '' : 's'}; ${r.keptVideos} kept.` : ''}`
      )
      props.onChanged()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <section className="today-section video-panel">
      <h2 className="section-title">Followed channels</h2>
      <p className="muted">
        Follow a channel to track every public upload: they are imported now and new ones are picked up once a day. Videos already in the list keep their notes
        and time links. Each channel is a group on this page.
      </p>
      <div className="toolbar">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && input.trim() && !busy && props.hasKey) void add()
          }}
          placeholder="Channel URL, @handle or UC… id"
          aria-label="YouTube channel"
          className="video-key"
        />
        <button type="button" className="btn primary" disabled={busy || !input.trim() || !props.hasKey} onClick={() => void add()}>
          {busy ? 'Importing…' : 'Add channel'}
        </button>
      </div>
      {!props.hasKey && <p className="muted">Save a YouTube Data API key first (API key button).</p>}
      {props.channels.length > 0 && (
        <ul className="video-channel-list">
          {props.channels.map((c) => (
            <li key={c.id}>
              <div className="video-channel-main">
                <a href={c.url} target="_blank" rel="noreferrer" className="strong">
                  {c.title || c.channelId}
                </a>
                <div className="muted">
                  {c.videoCount} video{c.videoCount === 1 ? '' : 's'}
                  {c.shortsCount > 0 && ` (${c.shortsCount} Short${c.shortsCount === 1 ? '' : 's'})`}
                  {c.lastSyncedAt
                    ? ` · checked ${new Date(c.lastSyncedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
                    : ' · not checked yet'}
                  {c.lastError && <span className="video-warn"> · {c.lastError}</span>}
                </div>
              </div>
              <GroupInput channel={c} onSave={(groupName) => void update(c.id, { groupName })} />
              <label className="video-check">
                <input type="checkbox" checked={c.hideShorts} onChange={(e) => void update(c.id, { hideShorts: e.target.checked })} />
                Hide Shorts
              </label>
              <button type="button" className="btn small danger" onClick={() => void remove(c)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="time-error">{error}</p>}
    </section>
  )
}

function GroupInput(props: { channel: VideoChannel; onSave: (groupName: string) => void }): React.JSX.Element {
  const [value, setValue] = useState(props.channel.groupName)
  useEffect(() => setValue(props.channel.groupName), [props.channel.groupName])
  return (
    <input
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => {
        if (value.trim() !== props.channel.groupName) props.onSave(value)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
      }}
      placeholder={props.channel.title}
      title="Group name on this page (empty = the channel title)"
      aria-label={`Group for ${props.channel.title}`}
      className="video-channel-group"
    />
  )
}

function AddPanel(props: { onDone: (message: string) => void }): React.JSX.Element {
  const { categories } = useTimeCategories()
  const [text, setText] = useState('')
  const [categoryId, setCategoryId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const add = async (): Promise<void> => {
    setError(null)
    try {
      const r = await api.videos.add(text.split(/\r?\n/), { categoryId })
      const parts = [`Added ${r.added.length} video${r.added.length === 1 ? '' : 's'}`]
      if (r.existing.length) parts.push(`${r.existing.length} already in the list`)
      if (r.invalid.length) parts.push(`not a YouTube link: ${r.invalid.slice(0, 3).join(', ')}`)
      if (r.added.length === 0 && r.invalid.length && !r.existing.length) return setError(parts.slice(1).join('; '))
      props.onDone(`${parts.join('; ')}.`)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <section className="today-section video-panel">
      <h2 className="section-title">Add videos</h2>
      <textarea
        rows={4}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'https://www.youtube.com/watch?v=…\nhttps://youtu.be/…'}
        aria-label="YouTube links"
        className="video-textarea"
      />
      <div className="toolbar">
        <select value={categoryId ?? ''} onChange={(e) => setCategoryId(e.target.value ? Number(e.target.value) : null)} aria-label="Time category">
          <option value="">Link time later (suggested by title)</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.client ? `${c.client} › ${c.name}` : c.name}
            </option>
          ))}
        </select>
        <button type="button" className="btn primary" disabled={!text.trim()} onClick={() => void add()}>
          Add
        </button>
      </div>
      {error && <p className="time-error">{error}</p>}
    </section>
  )
}

function VideoDetail(props: { video: VideoStat; onOpenTask: (id: number) => void; onChanged: () => void; onClose: () => void }): React.JSX.Element {
  const v = props.video
  const { categories } = useTimeCategories()
  const items = useTimerItems()
  const [history, setHistory] = useState<VideoHistoryPoint[]>([])
  const [concept, setConcept] = useState(v.concept)
  const [thumb, setThumb] = useState(v.thumbnailIdea)
  const [notes, setNotes] = useState(v.notes)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    api.videos
      .history(v.id)
      .then(setHistory)
      .catch(() => setHistory([]))
  }, [v.id, v.statsUpdatedAt])
  const update = async (patch: Parameters<typeof api.videos.update>[1]): Promise<void> => {
    setError(null)
    try {
      await api.videos.update(v.id, patch)
      props.onChanged()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <section className="today-section video-panel video-detail">
      <div className="video-chart-head">
        <h2 className="section-title">{v.title || v.videoId}</h2>
        <div className="toolbar">
          <a className="btn ghost" href={v.url} target="_blank" rel="noreferrer">
            Open on YouTube
          </a>
          <button type="button" className="btn ghost" onClick={props.onClose}>
            Close
          </button>
        </div>
      </div>
      <p className="muted">
        {v.channelTitle || 'Stats not fetched yet'}
        {v.isShort && ' · Short'}
        {v.source === 'channel' && ' · imported from the followed channel'}
        {v.publishedAt && ` · published ${new Date(v.publishedAt).toLocaleDateString()}`}
        {v.durationSeconds !== null && ` · ${Math.floor(v.durationSeconds / 60)}:${String(v.durationSeconds % 60).padStart(2, '0')} long`}
        {v.comments !== null && ` · ${formatCompact(v.comments)} comments`}
        {v.likes !== null && ` · ${formatCompact(v.likes)} likes`}
      </p>

      <div className="video-form">
        <label>
          Time category
          <select value={v.categoryId ?? ''} onChange={(e) => void update({ categoryId: e.target.value ? Number(e.target.value) : null })}>
            <option value="">None</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.client ? `${c.client} › ${c.name}` : c.name}
              </option>
            ))}
          </select>
        </label>
        {v.suggestion && (
          <button type="button" className="btn small" onClick={() => void update({ categoryId: v.suggestion!.categoryId })}>
            Link suggested: {v.suggestion.label}
          </button>
        )}
        <label>
          Forge Desk item
          <ItemSelect value={v.taskId} items={items} emptyLabel="None" onChange={(id) => void update({ taskId: id })} ariaLabel="Forge Desk item" />
        </label>
        {v.taskId !== null && (
          <button type="button" className="btn small ghost" onClick={() => props.onOpenTask(v.taskId!)}>
            Open item
          </button>
        )}
      </div>
      <p className="muted">
        Time spent: {v.trackedSeconds ? formatHours(v.trackedSeconds) : 'none linked'} (the category's entries plus everything tracked on the item and under it,
        each entry counted once).
      </p>

      <div className="video-notes">
        <label>
          Concept
          <textarea rows={2} value={concept} onChange={(e) => setConcept(e.target.value)} onBlur={() => concept !== v.concept && void update({ concept })} />
        </label>
        <label>
          Thumbnail idea
          <textarea rows={2} value={thumb} onChange={(e) => setThumb(e.target.value)} onBlur={() => thumb !== v.thumbnailIdea && void update({ thumbnailIdea: thumb })} />
        </label>
        <label>
          Notes
          <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={() => notes !== v.notes && void update({ notes })} />
        </label>
      </div>

      <h2 className="section-title">Views over time</h2>
      <HistoryChart points={history} />

      <div className="toolbar video-detail-foot">
        <button
          type="button"
          className="btn danger"
          onClick={() => {
            if (!confirm(`Remove "${v.title || v.videoId}" and its stats history? Time entries are kept.`)) return
            void api.videos.remove(v.id).then(() => {
              props.onClose()
              props.onChanged()
            })
          }}
        >
          Remove video
        </button>
      </div>
      {error && <p className="time-error">{error}</p>}
    </section>
  )
}

function HistoryChart(props: { points: VideoHistoryPoint[] }): React.JSX.Element {
  const pts = props.points.filter((p) => p.views !== null)
  if (pts.length < 2) return <p className="muted">One snapshot is kept per day; the growth line appears after the second day.</p>
  const W = 640
  const H = 140
  const pad = { l: 56, r: 12, t: 10, b: 22 }
  const max = Math.max(...pts.map((p) => p.views ?? 0))
  const min = Math.min(...pts.map((p) => p.views ?? 0))
  const span = max - min || 1
  const x = (i: number): number => pad.l + (i / (pts.length - 1)) * (W - pad.l - pad.r)
  const y = (v: number): number => H - pad.b - ((v - min) / span) * (H - pad.t - pad.b)
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.views ?? 0).toFixed(1)}`).join(' ')
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="video-scatter" role="img" aria-label="Views over time">
      <text x={pad.l - 6} y={y(max) + 4} textAnchor="end" className="video-axis">
        {formatCompact(max)}
      </text>
      <text x={pad.l - 6} y={y(min) + 4} textAnchor="end" className="video-axis">
        {formatCompact(min)}
      </text>
      <text x={pad.l} y={H - 4} className="video-axis">
        {pts[0].day}
      </text>
      <text x={W - pad.r} y={H - 4} textAnchor="end" className="video-axis">
        {pts[pts.length - 1].day}
      </text>
      <path d={d} fill="none" stroke="var(--accent)" strokeWidth="2" />
      {pts.map((p, i) => (
        <circle key={p.day} cx={x(i)} cy={y(p.views ?? 0)} r="3" fill="var(--accent)">
          <title>{`${p.day}: ${formatCompact(p.views)} views`}</title>
        </circle>
      ))}
    </svg>
  )
}
