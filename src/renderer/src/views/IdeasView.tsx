import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  IDEA_IMAGE_TYPES,
  IDEA_STATUSES,
  IDEA_STATUS_LABELS,
  PRIORITIES,
  type Idea,
  type IdeaImage,
  type IdeaSortUndo,
  type IdeaStatus,
  type Priority,
  type TaskNode
} from '@shared/db/model.ts'
import { markdownToPlain } from '@shared/db/markdown.ts'
import { useForge } from '../store'
import { formatTimestamp, loadPref, savePref } from '../lib'
import { Markdown } from '../components/Markdown'

const api = window.forge.ideas

type Tab = 'inbox' | 'all'

interface ProjectOption {
  id: number
  title: string
}
interface MilestoneOption {
  id: number
  title: string
  projectId: number | null
  projectTitle: string
}

/** Projects and open milestones from the full active tree (not the Tasks page's assignee filter). */
function useTreeOptions(version: number): { projects: ProjectOption[]; milestones: MilestoneOption[] } {
  const [tree, setTree] = useState<TaskNode[]>([])
  useEffect(() => {
    window.forge
      .getTree({ view: 'active' })
      .then(setTree)
      .catch(() => undefined)
  }, [version])
  return useMemo(() => {
    const projects: ProjectOption[] = []
    const milestones: MilestoneOption[] = []
    const walk = (nodes: TaskNode[], project: TaskNode | null): void => {
      for (const n of nodes) {
        if (n.level === 'project') projects.push({ id: n.id, title: n.title })
        if (n.level === 'milestone' && n.status !== 'done') {
          milestones.push({ id: n.id, title: n.title, projectId: project?.id ?? null, projectTitle: project?.title ?? '' })
        }
        if (n.level !== 'milestone') walk(n.children, n.level === 'project' ? n : project)
      }
    }
    walk(tree, null)
    return { projects, milestones }
  }, [tree])
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error ?? new Error('Could not read the file'))
    r.readAsDataURL(file)
  })
}

const typingIn = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null
  return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA'))
}

/** Idea Vault: ideas that aren't tasks yet, an Inbox to sort them, and "Turn into task". */
export function IdeasView(props: { onOpenTask: (id: number) => void }): React.JSX.Element {
  const { version, refresh, notify, ideaInbox } = useForge()
  const [tab, setTabState] = useState<Tab>(() => loadPref<Tab>('ideasTab', 'inbox'))
  const setTab = (t: Tab): void => {
    setTabState(t)
    savePref('ideasTab', t)
  }
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [tags, setTags] = useState<{ tag: string; count: number }[]>([])
  const [total, setTotal] = useState(0)
  const options = useTreeOptions(version)

  useEffect(() => {
    Promise.all([api.tags(), api.counts()])
      .then(([t, c]) => {
        setTags(t)
        setTotal(c.total)
      })
      .catch(() => undefined)
  }, [version])

  const act = useCallback(
    async <T,>(fn: () => Promise<T>, ok?: string): Promise<T | null> => {
      try {
        const out = await fn()
        if (ok) notify({ kind: 'info', text: ok })
        void refresh()
        return out
      } catch (e) {
        notify({ kind: 'error', text: (e as Error).message })
        return null
      }
    },
    [notify, refresh]
  )

  return (
    <div className="view ideas-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Idea Vault</h1>
            <p className="muted">
              {total} idea{total === 1 ? '' : 's'}
              {ideaInbox > 0 ? ` · ${ideaInbox} waiting in the Inbox` : ''}
            </p>
          </div>
          <div className="toolbar">
            <div className="segmented" role="tablist">
              <button type="button" className={tab === 'inbox' ? 'active' : ''} onClick={() => setTab('inbox')}>
                Inbox{ideaInbox > 0 ? ` (${ideaInbox})` : ''}
              </button>
              <button type="button" className={tab === 'all' ? 'active' : ''} onClick={() => setTab('all')}>
                All ideas
              </button>
            </div>
          </div>
        </header>
        {tab === 'inbox' ? (
          <InboxTab act={act} version={version} projects={options.projects} tags={tags} onOpen={setSelectedId} />
        ) : (
          <AllTab
            act={act}
            version={version}
            projects={options.projects}
            tags={tags}
            selectedId={selectedId}
            onSelect={setSelectedId}
          />
        )}
      </div>
      {selectedId !== null && (
        <IdeaDetail
          key={selectedId}
          ideaId={selectedId}
          version={version}
          act={act}
          projects={options.projects}
          milestones={options.milestones}
          tags={tags}
          onClose={() => setSelectedId(null)}
          onOpenTask={props.onOpenTask}
        />
      )}
    </div>
  )
}

type Act = <T>(fn: () => Promise<T>, ok?: string) => Promise<T | null>

// ---------------- Inbox: quick capture + one-at-a-time sorting ----------------

function InboxTab(props: {
  act: Act
  version: number
  projects: ProjectOption[]
  tags: { tag: string; count: number }[]
  onOpen: (id: number) => void
}): React.JSX.Element {
  const { act, version } = props
  const [capture, setCapture] = useState('')
  const [inbox, setInbox] = useState<Idea[] | null>(null)
  // Local ordering on top of the server's oldest-first order: skipped ideas go last, an undone one first.
  const [skipped, setSkipped] = useState<number[]>([])
  const [pinned, setPinned] = useState<number | null>(null)
  const [done, setDone] = useState(0)
  const [history, setHistory] = useState<IdeaSortUndo[]>([])
  const busy = useRef(false)

  useEffect(() => {
    api
      .inbox()
      .then(setInbox)
      .catch(() => undefined)
  }, [version])

  const queue = useMemo(() => {
    if (!inbox) return []
    const rank = (i: Idea): number => (i.id === pinned ? -1 : skipped.includes(i.id) ? 1 + skipped.indexOf(i.id) : 0)
    return inbox
      .map((idea, n) => ({ idea, n }))
      .sort((a, b) => rank(a.idea) - rank(b.idea) || a.n - b.n)
      .map((x) => x.idea)
  }, [inbox, skipped, pinned])
  const current = queue[0] ?? null

  const addCapture = async (): Promise<void> => {
    const title = capture.trim()
    if (!title) return
    const idea = await act(() => api.create({ title, inbox: true }))
    if (idea) setCapture('')
  }

  const file = useCallback(
    async (choice: { projectId: number | null; tags: string[]; status: IdeaStatus }) => {
      if (!current || busy.current) return
      busy.current = true
      const undo = await act(() => api.file(current.id, choice))
      busy.current = false
      if (!undo) return
      setHistory((h) => [...h, undo])
      setDone((d) => d + 1)
      if (pinned === current.id) setPinned(null)
      setInbox((list) => (list ? list.filter((i) => i.id !== current.id) : list))
    },
    [current, act, pinned]
  )
  const skip = useCallback(() => {
    if (!current || queue.length < 2) return
    if (pinned === current.id) setPinned(null)
    setSkipped((s) => [...s.filter((id) => id !== current.id), current.id])
  }, [current, queue.length, pinned])
  const undoLast = useCallback(async () => {
    const last = history.at(-1)
    if (!last || busy.current) return
    busy.current = true
    const idea = await act(() => api.undoSort(last))
    busy.current = false
    if (!idea) return
    setHistory((h) => h.slice(0, -1))
    setDone((d) => Math.max(0, d - 1))
    if (idea.inbox) {
      setPinned(idea.id)
      setSkipped((s) => s.filter((id) => id !== idea.id))
      setInbox((list) => (list && !list.some((i) => i.id === idea.id) ? [idea, ...list] : list))
    }
  }, [history, act])

  return (
    <div className="today-scroll ideas-scroll">
      <form
        className="idea-capture"
        onSubmit={(e) => {
          e.preventDefault()
          void addCapture()
        }}
      >
        <input
          type="text"
          value={capture}
          placeholder="Quick capture: type an idea and press Enter. It waits here to be sorted."
          onChange={(e) => setCapture(e.target.value)}
        />
        <button type="submit" className="btn primary" disabled={!capture.trim()}>
          Add to Inbox
        </button>
      </form>

      {inbox === null ? null : !current ? (
        <div className="empty idea-sorted">
          <h2>{done > 0 ? 'Inbox sorted!' : 'Inbox is empty'}</h2>
          <p className="muted">
            {done > 0
              ? `You sorted ${done} idea${done === 1 ? '' : 's'}. Find them under All ideas.`
              : 'New ideas (captured here, or saved by Claude) wait here until you give them a project and tags.'}
          </p>
          {history.length > 0 && (
            <button type="button" className="btn" onClick={() => void undoLast()}>
              Undo last
            </button>
          )}
        </div>
      ) : (
        <SortCard
          key={current.id}
          idea={current}
          position={done + 1}
          total={done + queue.length}
          canSkip={queue.length > 1}
          canUndo={history.length > 0}
          projects={props.projects}
          tags={props.tags}
          onFile={file}
          onSkip={skip}
          onUndo={() => void undoLast()}
          onOpen={() => props.onOpen(current.id)}
        />
      )}
    </div>
  )
}

function SortCard(props: {
  idea: Idea
  position: number
  total: number
  canSkip: boolean
  canUndo: boolean
  projects: ProjectOption[]
  tags: { tag: string; count: number }[]
  onFile: (choice: { projectId: number | null; tags: string[]; status: IdeaStatus }) => void
  onSkip: () => void
  onUndo: () => void
  onOpen: () => void
}): React.JSX.Element {
  const { idea } = props
  const [projectId, setProjectId] = useState<number | null>(idea.projectId)
  const [tags, setTags] = useState<string[]>(idea.tags)
  const [status, setStatus] = useState<IdeaStatus>(idea.status)
  const [images, setImages] = useState<IdeaImage[]>([])
  const quickProjects = props.projects.slice(0, 9)

  useEffect(() => {
    if (!idea.imageCount) return
    api
      .images(idea.id)
      .then(setImages)
      .catch(() => undefined)
  }, [idea.id, idea.imageCount])

  const fileIt = useCallback(() => props.onFile({ projectId, tags, status }), [props, projectId, tags, status])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (typingIn(e.target)) return
      if ((e.ctrlKey && e.key.toLowerCase() === 'z') || (!e.ctrlKey && e.key.toLowerCase() === 'u')) {
        e.preventDefault()
        props.onUndo()
      } else if (e.key.toLowerCase() === 's' || e.key === 'ArrowRight') {
        e.preventDefault()
        props.onSkip()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        fileIt()
      } else if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.altKey) {
        const p = quickProjects[Number(e.key) - 1]
        if (p) setProjectId((cur) => (cur === p.id ? null : p.id))
      } else if (e.key === '0') {
        setProjectId(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [props, fileIt, quickProjects])

  return (
    <div className="idea-sort">
      <div className="idea-sort-progress">
        <span>
          Idea {props.position} of {props.total}
        </span>
        <div className="progress-track">
          <div className="progress-fill" style={{ width: `${((props.position - 1) / Math.max(props.total, 1)) * 100}%` }} />
        </div>
        <button type="button" className="btn ghost" onClick={props.onSkip} disabled={!props.canSkip} title="Move to the end (S)">
          Skip
        </button>
        <button type="button" className="btn ghost" onClick={props.onUndo} disabled={!props.canUndo} title="Undo last (U or Ctrl+Z)">
          Undo last
        </button>
      </div>

      <div className="idea-sort-card">
        <div className="idea-sort-title">{idea.title}</div>
        <div className="idea-meta muted">
          {formatTimestamp(idea.createdAt)}
          {idea.addedBy !== 'me' && ` · saved by ${idea.addedBy === 'claude' ? 'Claude' : 'Claude Code'}`}
        </div>
        {idea.body.trim() ? <Markdown source={idea.body} className="idea-sort-body" /> : <p className="muted">No details.</p>}
        {images.length > 0 && <ImageStrip images={images} />}
        <button type="button" className="link-btn" onClick={props.onOpen}>
          Edit details
        </button>
      </div>

      <div className="idea-sort-pick">
        <div className="field-label">Project</div>
        <div className="idea-chips">
          <button type="button" className={`idea-chip${projectId === null ? ' active' : ''}`} onClick={() => setProjectId(null)} title="0">
            No project
          </button>
          {props.projects.map((p, i) => (
            <button
              key={p.id}
              type="button"
              className={`idea-chip${projectId === p.id ? ' active' : ''}`}
              onClick={() => setProjectId(projectId === p.id ? null : p.id)}
              title={i < 9 ? String(i + 1) : undefined}
            >
              {i < 9 && <kbd>{i + 1}</kbd>}
              {p.title}
            </button>
          ))}
        </div>

        <div className="field-label">Tags</div>
        <TagPicker value={tags} onChange={setTags} suggestions={props.tags} />

        <div className="field-label">Status</div>
        <div className="segmented">
          {IDEA_STATUSES.map((s) => (
            <button key={s} type="button" className={status === s ? 'active' : ''} onClick={() => setStatus(s)}>
              {IDEA_STATUS_LABELS[s]}
            </button>
          ))}
        </div>

        <div className="idea-sort-actions">
          <button type="button" className="btn primary" onClick={fileIt} title="Enter">
            File it, next
          </button>
          <span className="muted idea-keys">Enter files · 1–9 picks a project · S skips · U undoes</span>
        </div>
      </div>
    </div>
  )
}

// ---------------- Tags ----------------

function TagPicker(props: {
  value: string[]
  onChange: (tags: string[]) => void
  suggestions: { tag: string; count: number }[]
}): React.JSX.Element {
  const [text, setText] = useState('')
  const add = (raw: string): void => {
    const next = [...props.value]
    for (const part of raw.split(',')) {
      const t = part.trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 64)
      if (t && !next.includes(t)) next.push(t)
    }
    if (next.length !== props.value.length) props.onChange(next.sort())
    setText('')
  }
  const remove = (t: string): void => props.onChange(props.value.filter((x) => x !== t))
  const suggestions = props.suggestions.filter((s) => !props.value.includes(s.tag)).slice(0, 14)
  return (
    <div className="tag-picker">
      <div className="idea-chips">
        {props.value.map((t) => (
          <span key={t} className="idea-tag">
            {t}
            <button type="button" aria-label={`Remove ${t}`} onClick={() => remove(t)}>
              ×
            </button>
          </span>
        ))}
        <input
          type="text"
          className="tag-input"
          value={text}
          placeholder={props.value.length ? 'Add tag' : 'Add tags (Enter or comma)'}
          onChange={(e) => {
            const v = e.target.value
            if (v.includes(',')) add(v)
            else setText(v)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              add(text)
            } else if (e.key === 'Backspace' && !text && props.value.length) {
              remove(props.value[props.value.length - 1])
            }
          }}
          onBlur={() => text.trim() && add(text)}
        />
      </div>
      {suggestions.length > 0 && (
        <div className="idea-chips tag-suggestions">
          {suggestions.map((s) => (
            <button key={s.tag} type="button" className="idea-chip small" onClick={() => add(s.tag)}>
              + {s.tag}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------------- All ideas: search + filters + list ----------------

interface Filters {
  text: string
  tag: string
  /** '' = any, 'none' = no project, else an id */
  project: string
  status: IdeaStatus | ''
  /** '' = all, 'inbox', 'filed' */
  where: '' | 'inbox' | 'filed'
}
const EMPTY: Filters = { text: '', tag: '', project: '', status: '', where: '' }

function AllTab(props: {
  act: Act
  version: number
  projects: ProjectOption[]
  tags: { tag: string; count: number }[]
  selectedId: number | null
  onSelect: (id: number | null) => void
}): React.JSX.Element {
  const { act, version } = props
  const [filters, setFilters] = useState<Filters>(() => loadPref<Filters>('ideasFilters', EMPTY))
  const [text, setText] = useState(filters.text)
  const [ideas, setIdeas] = useState<Idea[] | null>(null)
  const [newTitle, setNewTitle] = useState('')
  const seq = useRef(0)

  useEffect(() => {
    const t = setTimeout(() => setText(filters.text.trim()), 200)
    return () => clearTimeout(t)
  }, [filters.text])
  useEffect(() => savePref('ideasFilters', filters), [filters])

  useEffect(() => {
    const mine = ++seq.current
    api
      .search({
        text: text || undefined,
        tag: filters.tag || undefined,
        projectId: filters.project === '' ? undefined : filters.project === 'none' ? null : Number(filters.project),
        status: filters.status || undefined,
        inbox: filters.where === '' ? undefined : filters.where === 'inbox'
      })
      .then((r) => mine === seq.current && setIdeas(r.ideas))
      .catch(() => undefined)
  }, [text, filters.tag, filters.project, filters.status, filters.where, version])

  const set = <K extends keyof Filters>(k: K, v: Filters[K]): void => setFilters((f) => ({ ...f, [k]: v }))
  const filtered = JSON.stringify(filters) !== JSON.stringify(EMPTY)

  const create = async (): Promise<void> => {
    const title = newTitle.trim()
    if (!title) return
    const projectId = filters.project && filters.project !== 'none' ? Number(filters.project) : null
    const idea = await act(() =>
      api.create({ title, inbox: false, projectId, tags: filters.tag ? [filters.tag] : [], status: filters.status || undefined })
    )
    if (idea) {
      setNewTitle('')
      props.onSelect(idea.id)
    }
  }

  return (
    <>
      <div className="asset-filters idea-filters">
        <input
          type="text"
          className="asset-search"
          value={filters.text}
          placeholder="Search titles, details and tags…"
          onChange={(e) => set('text', e.target.value)}
        />
        <select value={filters.tag} onChange={(e) => set('tag', e.target.value)} aria-label="Tag">
          <option value="">All tags</option>
          {props.tags.map((t) => (
            <option key={t.tag} value={t.tag}>
              {t.tag} ({t.count})
            </option>
          ))}
        </select>
        <select value={filters.project} onChange={(e) => set('project', e.target.value)} aria-label="Project">
          <option value="">All projects</option>
          <option value="none">No project</option>
          {props.projects.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.title}
            </option>
          ))}
        </select>
        <select value={filters.status} onChange={(e) => set('status', e.target.value as IdeaStatus | '')} aria-label="Status">
          <option value="">Any status</option>
          {IDEA_STATUSES.map((s) => (
            <option key={s} value={s}>
              {IDEA_STATUS_LABELS[s]}
            </option>
          ))}
        </select>
        <select value={filters.where} onChange={(e) => set('where', e.target.value as Filters['where'])} aria-label="Inbox">
          <option value="">Inbox and sorted</option>
          <option value="inbox">Inbox only</option>
          <option value="filed">Sorted only</option>
        </select>
        {filtered && (
          <button type="button" className="btn ghost" onClick={() => setFilters(EMPTY)}>
            Clear
          </button>
        )}
      </div>

      <div className="today-scroll ideas-scroll">
        <form
          className="idea-capture"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <input type="text" value={newTitle} placeholder="New idea title…" onChange={(e) => setNewTitle(e.target.value)} />
          <button type="submit" className="btn primary" disabled={!newTitle.trim()}>
            New idea
          </button>
        </form>

        {ideas === null ? null : ideas.length === 0 ? (
          <div className="empty">
            <h2>{filtered ? 'No matching ideas' : 'No ideas yet'}</h2>
            <p className="muted">
              {filtered ? 'Try clearing the filters.' : 'Capture one above, or ask Claude in chat to save ideas as they come up.'}
            </p>
          </div>
        ) : (
          <ul className="idea-list">
            {ideas.map((i) => (
              <IdeaCard key={i.id} idea={i} selected={i.id === props.selectedId} onSelect={() => props.onSelect(i.id)} />
            ))}
          </ul>
        )}
      </div>
    </>
  )
}

function IdeaCard(props: { idea: Idea; selected: boolean; onSelect: () => void }): React.JSX.Element {
  const i = props.idea
  const snippet = useMemo(() => markdownToPlain(i.body).slice(0, 220), [i.body])
  return (
    <li>
      <button type="button" className={`idea-card${props.selected ? ' selected' : ''}`} onClick={props.onSelect}>
        <div className="idea-card-top">
          <span className="idea-card-title">{i.title}</span>
          <span className={`idea-status idea-status-${i.status}`}>{IDEA_STATUS_LABELS[i.status]}</span>
        </div>
        {snippet && <div className="idea-card-snippet muted">{snippet}</div>}
        <div className="idea-card-meta">
          {i.inbox && <span className="idea-inbox-tag">Inbox</span>}
          {i.projectTitle && <span className="idea-project">{i.projectTitle}</span>}
          {i.tags.map((t) => (
            <span key={t} className="idea-tag static">
              {t}
            </span>
          ))}
          {i.taskId !== null && <span className="idea-task-tag">Task #{i.taskId}</span>}
          {i.imageCount > 0 && (
            <span className="muted">
              {i.imageCount} image{i.imageCount === 1 ? '' : 's'}
            </span>
          )}
          <span className="spacer" />
          <span className="muted">{formatTimestamp(i.createdAt)}</span>
        </div>
      </button>
    </li>
  )
}

// ---------------- Images ----------------

function ImageStrip(props: { images: IdeaImage[]; onRemove?: (img: IdeaImage) => void }): React.JSX.Element {
  const [open, setOpen] = useState<IdeaImage | null>(null)
  return (
    <>
      <div className="idea-images">
        {props.images.map((img) => (
          <div key={img.id} className="idea-image">
            <button type="button" className="idea-image-btn" onClick={() => setOpen(img)} title={img.name}>
              <img src={img.dataUrl} alt={img.name} />
            </button>
            {props.onRemove && (
              <button type="button" className="icon-btn idea-image-remove" aria-label={`Remove ${img.name}`} onClick={() => props.onRemove!(img)}>
                ×
              </button>
            )}
          </div>
        ))}
      </div>
      {open && (
        <div className="idea-lightbox" role="dialog" onClick={() => setOpen(null)}>
          <img src={open.dataUrl} alt={open.name} />
        </div>
      )}
    </>
  )
}

// ---------------- Detail panel ----------------

function IdeaDetail(props: {
  ideaId: number
  version: number
  act: Act
  projects: ProjectOption[]
  milestones: MilestoneOption[]
  tags: { tag: string; count: number }[]
  onClose: () => void
  onOpenTask: (id: number) => void
}): React.JSX.Element | null {
  const { ideaId, act } = props
  const [idea, setIdea] = useState<Idea | null>(null)
  const [images, setImages] = useState<IdeaImage[]>([])
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [editing, setEditing] = useState(false)
  const [milestoneId, setMilestoneId] = useState<number | ''>('')
  const [priority, setPriority] = useState<Priority>('medium')
  const [allMilestones, setAllMilestones] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const loaded = useRef(false)

  useEffect(() => {
    let live = true
    Promise.all([api.get(ideaId), api.images(ideaId).catch(() => [] as IdeaImage[])])
      .then(([i, imgs]) => {
        if (!live) return
        if (!i) {
          props.onClose()
          return
        }
        setIdea(i)
        setImages(imgs)
        if (!loaded.current) {
          loaded.current = true
          setTitle(i.title)
          setBody(i.body)
          setEditing(!i.body.trim())
        }
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [ideaId, props.version])

  const update = async (patch: Parameters<typeof api.update>[1]): Promise<void> => {
    const out = await act(() => api.update(ideaId, patch))
    if (out) setIdea(out)
  }

  const addFiles = async (files: Iterable<File>): Promise<void> => {
    for (const f of files) {
      if (!(IDEA_IMAGE_TYPES as readonly string[]).includes(f.type)) continue
      await act(async () => api.addImage(ideaId, f.name || 'pasted image', await readFile(f)))
    }
  }

  const milestones = useMemo(() => {
    const list =
      idea?.projectId != null && !allMilestones ? props.milestones.filter((m) => m.projectId === idea.projectId) : props.milestones
    return list
  }, [props.milestones, idea?.projectId, allMilestones])
  const byProject = useMemo(() => {
    const groups = new Map<string, MilestoneOption[]>()
    for (const m of milestones) groups.set(m.projectTitle, [...(groups.get(m.projectTitle) ?? []), m])
    return [...groups]
  }, [milestones])

  if (!idea) return <aside className="detail idea-detail" />

  const saveTitle = (): void => {
    const t = title.trim()
    if (!t) setTitle(idea.title)
    else if (t !== idea.title) void update({ title: t })
  }
  const saveBody = (): void => {
    if (body !== idea.body) void update({ body })
  }

  return (
    <aside
      className="detail idea-detail"
      onPaste={(e) => {
        if (typingIn(e.target)) return
        const files = [...e.clipboardData.files]
        if (files.length) {
          e.preventDefault()
          void addFiles(files)
        }
      }}
    >
      <div className="detail-header">
        <span className="detail-crumbs muted">
          Idea #{idea.id}
          {idea.inbox ? ' · in the Inbox' : ''}
        </span>
        <button type="button" className="icon-btn" onClick={props.onClose} aria-label="Close">
          ×
        </button>
      </div>

      <textarea
        className="detail-title"
        value={title}
        rows={1}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={saveTitle}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            ;(e.target as HTMLTextAreaElement).blur()
          }
        }}
      />

      <div className="field-grid">
        <label className="field">
          <span>Status</span>
          <select value={idea.status} onChange={(e) => void update({ status: e.target.value as IdeaStatus })}>
            {IDEA_STATUSES.map((s) => (
              <option key={s} value={s}>
                {IDEA_STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Project</span>
          <select
            value={idea.projectId ?? ''}
            onChange={(e) => void update({ projectId: e.target.value === '' ? null : Number(e.target.value) })}
          >
            <option value="">No project</option>
            {idea.projectId !== null && !props.projects.some((p) => p.id === idea.projectId) && (
              <option value={idea.projectId}>{idea.projectTitle}</option>
            )}
            {props.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="field">
        <span>Tags</span>
        <TagPicker value={idea.tags} onChange={(tags) => void update({ tags })} suggestions={props.tags} />
      </div>

      <div className="field">
        <span className="idea-body-head">
          Details
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              if (editing) saveBody()
              setEditing((v) => !v)
            }}
          >
            {editing ? 'Preview' : 'Edit'}
          </button>
        </span>
        {editing ? (
          <textarea
            className="detail-desc"
            value={body}
            placeholder="Markdown: **bold**, *italic*, - lists, # headings, [links](https://…)"
            onChange={(e) => setBody(e.target.value)}
            onBlur={saveBody}
          />
        ) : body.trim() ? (
          <div className="idea-body-view" onDoubleClick={() => setEditing(true)} title="Double-click to edit">
            <Markdown source={body} />
          </div>
        ) : (
          <button type="button" className="link-btn" onClick={() => setEditing(true)}>
            Add details
          </button>
        )}
      </div>

      <div className="field">
        <span className="idea-body-head">
          Images
          <button type="button" className="link-btn" onClick={() => fileInput.current?.click()}>
            Add image
          </button>
        </span>
        <input
          ref={fileInput}
          type="file"
          hidden
          multiple
          accept={IDEA_IMAGE_TYPES.join(',')}
          onChange={(e) => {
            const files = [...(e.target.files ?? [])]
            e.target.value = ''
            void addFiles(files)
          }}
        />
        {images.length > 0 ? (
          <ImageStrip images={images} onRemove={(img) => void act(() => api.removeImage(img.id))} />
        ) : (
          <span className="muted idea-hint">None. Add one, or paste an image here.</span>
        )}
      </div>

      <div className="field idea-to-task">
        <span>Task</span>
        {idea.taskId !== null ? (
          <div className="idea-linked-task">
            <span>
              #{idea.taskId} {idea.taskTitle}
              {idea.taskStatus && <span className="muted"> · {idea.taskStatus.replace('_', ' ')}</span>}
            </span>
            {idea.taskStatus !== 'done' && (
              <button type="button" className="btn" onClick={() => props.onOpenTask(idea.taskId!)}>
                Open task
              </button>
            )}
          </div>
        ) : (
          <>
            <select value={milestoneId} onChange={(e) => setMilestoneId(e.target.value === '' ? '' : Number(e.target.value))}>
              <option value="">Pick a milestone…</option>
              {byProject.map(([project, list]) => (
                <optgroup key={project} label={project || 'No project'}>
                  {list.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.title}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {idea.projectId !== null && (
              <label className="toggle">
                <input type="checkbox" checked={allMilestones} onChange={(e) => setAllMilestones(e.target.checked)} />
                Show milestones of every project
              </label>
            )}
            <div className="detail-actions">
              <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)} aria-label="Priority">
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {p[0].toUpperCase() + p.slice(1)} priority
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn primary"
                disabled={milestoneId === ''}
                onClick={async () => {
                  if (milestoneId === '') return
                  saveBody()
                  const out = await act(
                    () => api.toTask(ideaId, { milestoneId, priority }),
                    'Task created. The idea links to it and is marked Approved.'
                  )
                  if (out) setIdea(out.idea)
                }}
              >
                Turn into task
              </button>
            </div>
          </>
        )}
      </div>

      <div className="detail-actions">
        {idea.inbox ? (
          <button type="button" className="btn" onClick={() => void update({ inbox: false })}>
            Mark sorted
          </button>
        ) : (
          <button type="button" className="btn ghost" onClick={() => void update({ inbox: true })}>
            Back to Inbox
          </button>
        )}
        <span className="spacer" />
        <button
          type="button"
          className="btn danger"
          onClick={() => {
            if (confirm(`Delete the idea “${idea.title}”? This can't be undone.`)) {
              void act(() => api.delete(ideaId), 'Idea deleted.').then(() => props.onClose())
            }
          }}
        >
          Delete
        </button>
      </div>

      <div className="detail-footer muted">
        Added {formatTimestamp(idea.createdAt)}
        {idea.addedBy !== 'me' && ` by ${idea.addedBy === 'claude' ? 'Claude' : 'Claude Code'}`} · updated{' '}
        {formatTimestamp(idea.updatedAt)}
      </div>
    </aside>
  )
}
