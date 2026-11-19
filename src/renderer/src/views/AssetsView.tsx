import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ASSET_KINDS,
  ASSET_KIND_LABELS,
  isBlockedAssetPath,
  type Asset,
  type AssetFolder,
  type AssetKind,
  type AssetRoot,
  type AssetSearch,
  type AssetSort,
  type Status
} from '@shared/db/model.ts'
import { useForge } from '../store'
import { formatTimestamp } from '../lib'

const api = window.forge.assets
const PAGE = 200

const fileUrl = (a: Asset): string => `forge-asset://file/${a.id}?v=${a.size}-${Date.parse(a.modifiedAt)}`
const thumbUrl = (a: Asset): string => `forge-asset://thumb/${a.id}?v=${a.size}-${Date.parse(a.modifiedAt)}`

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`
}

export function formatDuration(s: number): string {
  const total = Math.round(s)
  const m = Math.floor(total / 60)
  const sec = total % 60
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
}

/** "Together_Forge › drafts › S05" for a folder under its root. */
function folderLabel(f: { dir: string; root: string }): string {
  const rootName = f.root.split(/[\\/]/).filter(Boolean).pop() ?? f.root
  const rel = f.dir.length > f.root.length ? f.dir.slice(f.root.length).replace(/^[\\/]+/, '') : ''
  return [rootName, ...rel.split(/[\\/]/).filter(Boolean)].join(' › ')
}

interface Filters {
  text: string
  kind: AssetKind | ''
  folder: string
  tag: string
  /** '' = any, 'none' = no project, else a project id */
  project: string
  from: string
  to: string
  sort: AssetSort
}

const EMPTY_FILTERS: Filters = { text: '', kind: '', folder: '', tag: '', project: '', from: '', to: '', sort: 'newest' }

function toQuery(f: Filters, text: string): AssetSearch {
  return {
    text: text || undefined,
    kind: f.kind || undefined,
    folder: f.folder || undefined,
    tag: f.tag || undefined,
    projectId: f.project === '' ? undefined : f.project === 'none' ? null : Number(f.project),
    from: f.from || undefined,
    to: f.to || undefined,
    sort: f.sort
  }
}

export function AssetsView(): React.JSX.Element {
  const { version } = useForge()
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const [text, setText] = useState('') // debounced copy of filters.text
  const [assets, setAssets] = useState<Asset[]>([])
  const [total, setTotal] = useState(0)
  const [limit, setLimit] = useState(PAGE)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [folders, setFolders] = useState<AssetFolder[]>([])
  const [tags, setTags] = useState<{ tag: string; count: number }[]>([])
  const [projects, setProjects] = useState<{ id: number; title: string; status: Status }[]>([])
  const [scanning, setScanning] = useState(false)
  const [scanInfo, setScanInfo] = useState<string>('')
  const [showRoots, setShowRoots] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)

  useEffect(() => {
    const t = setTimeout(() => setText(filters.text.trim()), 200)
    return () => clearTimeout(t)
  }, [filters.text])

  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      const [res, f, t, p] = await Promise.all([
        api.search({ ...toQuery(filters, text), limit }),
        api.folders(),
        api.tags(),
        api.projects()
      ])
      if (mine !== seq.current) return
      setAssets(res.assets.filter((a) => !isBlockedAssetPath(a.path)))
      setTotal(res.total)
      setFolders(f)
      setTags(t)
      setProjects(p)
      setError(null)
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message)
    }
  }, [filters, text, limit])

  // Reload when filters change, when another process (MCP) writes, and after watcher rescans.
  useEffect(() => void load(), [load, version])
  useEffect(() => api.onChange(() => void load()), [load])

  const rescan = useCallback(async () => {
    setScanning(true)
    try {
      const r = await api.rescan()
      setScanInfo(
        `scanned in ${r.ms} ms` +
          (r.added || r.removed || r.imported ? ` · ${r.added} new, ${r.removed} gone, ${r.imported} prompts imported` : '')
      )
      await load()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setScanning(false)
    }
  }, [load])

  // Rescan whenever the page is opened.
  useEffect(() => {
    void rescan()
  }, [])

  const set = <K extends keyof Filters>(k: K, v: Filters[K]): void => {
    setFilters((f) => ({ ...f, [k]: v }))
    setLimit(PAGE)
  }
  const filtered = JSON.stringify({ ...filters, sort: 'newest' }) !== JSON.stringify(EMPTY_FILTERS)

  const selected = assets.find((a) => a.id === selectedId) ?? null
  const onSaved = (a: Asset): void => {
    setAssets((list) => list.map((x) => (x.id === a.id ? a : x)))
    void load()
  }

  return (
    <div className="view assets-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>AI Assets</h1>
            <p className="muted">
              {total.toLocaleString()} {filtered ? 'matching' : ''} {total === 1 ? 'file' : 'files'}
              {scanInfo && ` · ${scanInfo}`}
            </p>
          </div>
          <div className="toolbar">
            <button type="button" className="btn ghost" onClick={() => void rescan()} disabled={scanning}>
              {scanning ? 'Scanning…' : 'Rescan'}
            </button>
            <button type="button" className={`btn${showRoots ? ' primary' : ''}`} onClick={() => setShowRoots((s) => !s)}>
              Scan folders
            </button>
          </div>
        </header>

        {showRoots && <RootsPanel onChanged={() => void rescan()} />}

        <div className="asset-filters">
          <input
            type="text"
            className="asset-search"
            placeholder="Search name, prompt, tags, notes…"
            value={filters.text}
            onChange={(e) => set('text', e.target.value)}
          />
          <select value={filters.kind} onChange={(e) => set('kind', e.target.value as AssetKind | '')} aria-label="Type">
            <option value="">All types</option>
            {ASSET_KINDS.map((k) => (
              <option key={k} value={k}>
                {ASSET_KIND_LABELS[k]}
              </option>
            ))}
          </select>
          <select value={filters.folder} onChange={(e) => set('folder', e.target.value)} aria-label="Folder">
            <option value="">All folders</option>
            {folders.map((f) => (
              <option key={f.dir} value={f.dir}>
                {folderLabel(f)} ({f.count})
              </option>
            ))}
          </select>
          <select value={filters.tag} onChange={(e) => set('tag', e.target.value)} aria-label="Tag">
            <option value="">All tags</option>
            {tags.map((t) => (
              <option key={t.tag} value={t.tag}>
                {t.tag} ({t.count})
              </option>
            ))}
          </select>
          <select value={filters.project} onChange={(e) => set('project', e.target.value)} aria-label="Project">
            <option value="">Any project</option>
            <option value="none">No project</option>
            {projects.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.title}
              </option>
            ))}
          </select>
          <label className="asset-date" title="Modified from">
            <span>From</span>
            <input type="date" value={filters.from} onChange={(e) => set('from', e.target.value)} />
          </label>
          <label className="asset-date" title="Modified to">
            <span>To</span>
            <input type="date" value={filters.to} onChange={(e) => set('to', e.target.value)} />
          </label>
          <select value={filters.sort} onChange={(e) => set('sort', e.target.value as AssetSort)} aria-label="Sort">
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="name">Name</option>
          </select>
          {filtered && (
            <button type="button" className="btn ghost" onClick={() => setFilters(EMPTY_FILTERS)}>
              Clear
            </button>
          )}
        </div>

        {error && <div className="asset-error">{error}</div>}

        <div className="asset-scroll">
          {assets.length === 0 ? (
            <div className="empty">
              <h2>{filtered ? 'No matching assets' : scanning ? 'Scanning…' : 'No assets yet'}</h2>
              <p className="muted">
                {filtered
                  ? 'Try fewer filters.'
                  : 'Images, videos and audio in your scan folders show up here. Use “Scan folders” to change them.'}
              </p>
            </div>
          ) : (
            <>
              <div className="asset-grid">
                {assets.map((a) => (
                  <AssetCard key={a.id} asset={a} selected={a.id === selectedId} onSelect={() => setSelectedId(a.id)} />
                ))}
              </div>
              {assets.length < total && (
                <div className="asset-more">
                  <button type="button" className="btn" onClick={() => setLimit((l) => l + PAGE)}>
                    Show more ({(total - assets.length).toLocaleString()} left)
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {selected && (
        <AssetDetail key={selected.id} asset={selected} projects={projects} onClose={() => setSelectedId(null)} onSaved={onSaved} />
      )}
    </div>
  )
}

function KindIcon({ kind }: { kind: AssetKind }): React.JSX.Element {
  const d =
    kind === 'audio'
      ? 'M9 18V5l11-2v13M9 18a3 3 0 11-6 0 3 3 0 016 0zM20 16a3 3 0 11-6 0 3 3 0 016 0z'
      : kind === 'video'
        ? 'M4 6h11v12H4zM15 10l5-3v10l-5-3'
        : 'M4 5h16v14H4zM4 15l4-4 4 4 3-3 5 5M15 9.5a1 1 0 100-.1'
  return (
    <svg viewBox="0 0 24 24" width="34" height="34" aria-hidden>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function AssetCard(props: { asset: Asset; selected: boolean; onSelect: () => void }): React.JSX.Element {
  const { asset: a } = props
  const [broken, setBroken] = useState(false)
  return (
    <button type="button" className={`asset-card${props.selected ? ' selected' : ''}`} onClick={props.onSelect} title={a.path}>
      <div className="asset-thumb">
        {a.kind === 'audio' || broken ? (
          <div className="asset-placeholder">
            <KindIcon kind={a.kind} />
          </div>
        ) : (
          <img src={thumbUrl(a)} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setBroken(true)} />
        )}
        {a.kind !== 'image' && (
          <span className="asset-kind-badge">
            {a.kind === 'video' ? '▶' : '♪'}
            {a.duration ? ` ${formatDuration(a.duration)}` : ''}
          </span>
        )}
      </div>
      <div className="asset-name">{a.name}</div>
      {(a.tags.length > 0 || a.prompt) && (
        <div className="asset-sub">{a.tags.length ? a.tags.join(', ') : a.prompt}</div>
      )}
    </button>
  )
}

function AssetDetail(props: {
  asset: Asset
  projects: { id: number; title: string }[]
  onClose: () => void
  onSaved: (a: Asset) => void
}): React.JSX.Element {
  const { asset: a } = props
  const [tags, setTags] = useState(a.tags.join(', '))
  const [prompt, setPrompt] = useState(a.prompt)
  const [tool, setTool] = useState(a.tool)
  const [project, setProject] = useState(a.projectId == null ? '' : String(a.projectId))
  const [notes, setNotes] = useState(a.notes)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const parsedTags = useMemo(
    () => [...new Set(tags.split(',').map((t) => t.trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean))],
    [tags]
  )
  const dirty =
    parsedTags.join('\n') !== a.tags.join('\n') ||
    prompt.trim() !== a.prompt ||
    tool.trim() !== a.tool ||
    project !== (a.projectId == null ? '' : String(a.projectId)) ||
    notes !== a.notes

  const save = async (): Promise<void> => {
    setSaving(true)
    setErr(null)
    try {
      const patch: Parameters<typeof api.update>[1] = {
        tags: parsedTags,
        tool: tool.trim(),
        projectId: project ? Number(project) : null,
        notes
      }
      if (prompt.trim() !== a.prompt) patch.prompt = prompt
      props.onSaved(await api.update(a.id, patch))
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  // Learn dimensions/duration from the player and remember them.
  const learn = (info: { width?: number; height?: number; duration?: number }): void => {
    const need =
      (info.duration && !a.duration) || (info.width && !a.width) || (info.height && !a.height)
    if (need) void api.setMediaInfo(a.id, info).then(props.onSaved).catch(() => undefined)
  }

  return (
    <aside className="detail asset-detail">
      <div className="detail-header">
        <div className="asset-detail-title" title={a.name}>
          {a.name}
        </div>
        <button type="button" className="icon-btn" onClick={props.onClose} aria-label="Close">
          ×
        </button>
      </div>

      <div className="asset-preview">
        {a.kind === 'image' && (
          <img
            src={fileUrl(a)}
            alt={a.name}
            draggable={false}
            onLoad={(e) => learn({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
          />
        )}
        {a.kind === 'video' && (
          <video
            src={fileUrl(a)}
            controls
            preload="metadata"
            onLoadedMetadata={(e) =>
              learn({ width: e.currentTarget.videoWidth, height: e.currentTarget.videoHeight, duration: e.currentTarget.duration })
            }
          />
        )}
        {a.kind === 'audio' && (
          <div className="asset-audio">
            <KindIcon kind="audio" />
            <audio
              src={fileUrl(a)}
              controls
              preload="metadata"
              onLoadedMetadata={(e) => learn({ duration: e.currentTarget.duration })}
            />
          </div>
        )}
      </div>

      <div className="asset-info">
        <div>
          <span>Type</span>
          {ASSET_KIND_LABELS[a.kind]} · {a.ext.toUpperCase()}
        </div>
        <div>
          <span>Size</span>
          {formatBytes(a.size)}
        </div>
        {a.width && a.height ? (
          <div>
            <span>Dimensions</span>
            {a.width} × {a.height}
          </div>
        ) : null}
        {a.duration ? (
          <div>
            <span>Duration</span>
            {formatDuration(a.duration)}
          </div>
        ) : null}
        <div>
          <span>Modified</span>
          {formatTimestamp(a.modifiedAt)}
        </div>
        <div className="asset-path">
          <span>Path</span>
          <code>{a.path}</code>
        </div>
      </div>
      <div className="detail-actions">
        <button type="button" className="btn" onClick={() => void api.showInFolder(a.id).catch((e) => setErr(String(e)))}>
          Show in Explorer
        </button>
      </div>

      <label className="field">
        <span>Tags</span>
        <input type="text" value={tags} placeholder="comma, separated" onChange={(e) => setTags(e.target.value)} />
      </label>
      <label className="field">
        <span>
          Prompt
          {a.promptSource === 'import' && a.importedFrom && (
            <em className="asset-imported" title={a.importedFrom}>
              {' '}
              · imported from {a.importedFrom.split(/[\\/]/).pop()}
            </em>
          )}
        </span>
        <textarea className="detail-desc asset-prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </label>
      <div className="field-grid">
        <label className="field">
          <span>AI tool</span>
          <input type="text" value={tool} placeholder="e.g. RFAB.ai" onChange={(e) => setTool(e.target.value)} />
        </label>
        <label className="field">
          <span>Project</span>
          <select value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">None</option>
            {props.projects.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.title}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="field">
        <span>Notes</span>
        <textarea className="detail-desc asset-notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      {err && <div className="asset-error">{err}</div>}
      <div className="detail-actions">
        <button type="button" className="btn primary" disabled={!dirty || saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        {dirty && <span className="muted">Unsaved changes</span>}
      </div>
      <div className="detail-footer muted">Metadata is stored in Forge Desk only; the file is never changed.</div>
    </aside>
  )
}

function RootsPanel(props: { onChanged: () => void }): React.JSX.Element {
  const [roots, setRoots] = useState<AssetRoot[]>([])
  const [path, setPath] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [ffmpeg, setFfmpeg] = useState<boolean | null>(null)

  useEffect(() => {
    void api.roots().then(setRoots)
    void api.hasFfmpeg().then(setFfmpeg)
  }, [])

  const add = async (p: string): Promise<void> => {
    setErr(null)
    try {
      setRoots(await api.addRoot(p))
      setPath('')
      props.onChanged()
    } catch (e) {
      setErr((e as Error).message)
    }
  }
  const remove = async (p: string): Promise<void> => {
    setErr(null)
    try {
      setRoots(await api.removeRoot(p))
      props.onChanged()
    } catch (e) {
      setErr((e as Error).message)
    }
  }
  const browse = async (): Promise<void> => {
    const p = await api.pickFolder()
    if (p) await add(p)
  }

  return (
    <section className="asset-roots">
      <h3>Scan folders</h3>
      <p className="muted">
        Images, video and audio under these folders are indexed. Files are only read, never moved, renamed or
        changed. Folders named “Explicit” are always skipped, even inside a scan folder.
      </p>
      <ul>
        {roots.map((r) => (
          <li key={r.path}>
            <code>{r.path}</code>
            <span className="muted">{r.exists ? `${r.count.toLocaleString()} files` : 'folder not found'}</span>
            <button type="button" className="btn ghost" onClick={() => void remove(r.path)}>
              Remove
            </button>
          </li>
        ))}
        {roots.length === 0 && <li className="muted">No scan folders.</li>}
      </ul>
      <form
        className="asset-root-add"
        onSubmit={(e) => {
          e.preventDefault()
          if (path.trim()) void add(path.trim())
        }}
      >
        <input type="text" value={path} placeholder="E:\Folder\To\Scan" onChange={(e) => setPath(e.target.value)} />
        <button type="button" className="btn" onClick={() => void browse()}>
          Browse…
        </button>
        <button type="submit" className="btn primary" disabled={!path.trim()}>
          Add
        </button>
      </form>
      {err && <div className="asset-error">{err}</div>}
      <p className="muted asset-ffmpeg">
        {ffmpeg === null
          ? ''
          : ffmpeg
            ? 'ffmpeg found: video thumbnails are on.'
            : 'ffmpeg not found: videos show a placeholder (install ffmpeg or set FFMPEG_PATH for video thumbnails).'}
      </p>
    </section>
  )
}
