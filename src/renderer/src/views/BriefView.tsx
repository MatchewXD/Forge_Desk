import { useCallback, useEffect, useRef, useState } from 'react'
import { timeAgo, type Brief, type BriefCard, type BriefLine } from '@shared/brief/model.ts'
import { useForge } from '../store'
import { loadPref, savePref } from '../lib'
import { useHideAmounts } from '../money'
import { UpNextCard, UpNextToggle } from '../components/UpNext'
import { DayJobBanner } from '../components/DayJob'
import { HotTopicsCard } from '../components/HotTopics'
import { UndoAutoMergeButton } from '../components/AutoMerge'

const api = window.forge

/**
 * The Brief: "Since you were last here". Opening the page records a visit, but the cards keep
 * comparing against the visit before it until "Mark all seen" (or the next time the page opens),
 * so nothing disappears while it's on screen.
 */
export function BriefView(props: {
  onOpenTask: (id: number) => void
  onNavigate: (page: string) => void
  today: string
  onOpenUpNext: () => void
}): React.JSX.Element {
  const { version } = useForge()
  const [brief, setBrief] = useState<Brief | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<string[]>(() => loadPref<string[]>('briefCollapsed', []))
  // The visit this page compares against: the stored one when the page opened (which is then
  // replaced by "now" in the DB), or the "Mark all seen" time. One shared promise, so a double
  // mount can't record the visit before the baseline was read.
  const baseline = useRef<Promise<string | null> | null>(null)
  const [, setTick] = useState(0)

  const load = useCallback(async () => {
    try {
      baseline.current ??= api.getBrief().then(async (b) => {
        await api.markBriefSeen()
        return b.lastSeenAt
      })
      setBrief(await api.getBrief(await baseline.current))
      setError(null)
    } catch (e) {
      baseline.current = null
      setError((e as Error).message)
    }
  }, [])

  // Reload on every data change (own edits, MCP edits, feed checks).
  useEffect(() => {
    void load()
  }, [load, version])

  // Keep "x minutes ago" current.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 60_000)
    return () => clearInterval(t)
  }, [])

  const markAllSeen = async (): Promise<void> => {
    try {
      const at = await api.markBriefSeen()
      baseline.current = Promise.resolve(at)
      await load()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const toggle = (id: string): void => {
    setCollapsed((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
      savePref('briefCollapsed', next)
      return next
    })
  }

  return (
    <div className="view brief-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Since you were last here</h1>
            <p className="muted">
              {brief
                ? brief.lastSeenAt
                  ? `${timeAgo(brief.lastSeenAt)} · ${new Date(brief.lastSeenAt).toLocaleString(undefined, {
                      weekday: 'short',
                      hour: 'numeric',
                      minute: '2-digit'
                    })}`
                  : 'First visit: showing the last 24 hours'
                : 'Loading…'}
            </p>
          </div>
          <div className="toolbar">
            <button
              type="button"
              className="btn"
              onClick={() => void markAllSeen()}
              title="Start counting from now"
            >
              Mark all seen
            </button>
          </div>
        </header>
        <div className="brief-scroll">
          <DayJobBanner />
          {brief && <HotTopicsCard topics={brief.hotTopics ?? []} />}
          <UpNextCard today={props.today} onOpenTask={props.onOpenTask} onOpenPage={props.onOpenUpNext} />
          {error && <p className="section-empty brief-error">{error}</p>}
          {brief && brief.cards.length === 0 && !brief.hotTopics?.length && (
            <div className="empty">
              <h2>All caught up</h2>
              <p className="muted">Nothing new since your last visit.</p>
            </div>
          )}
          <div className="brief-grid">
            {brief?.cards.map((card) => (
              <Card
                key={card.id}
                card={card}
                collapsed={collapsed.includes(card.id)}
                onToggle={() => toggle(card.id)}
                onOpenTask={props.onOpenTask}
                onNavigate={props.onNavigate}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function Card(props: {
  card: BriefCard
  collapsed: boolean
  onToggle: () => void
  onOpenTask: (id: number) => void
  onNavigate: (page: string) => void
}): React.JSX.Element {
  const { card, collapsed } = props
  // Money amounts follow the Money page's "Hide amounts" setting: blurred until clicked.
  const [hideAmounts] = useHideAmounts()
  const [shown, setShown] = useState(false)
  const blur = Boolean(card.sensitive) && hideAmounts && !shown
  return (
    <section
      className={`brief-card${collapsed ? ' collapsed' : ''}${blur ? ' brief-blurred' : ''}`}
      onClickCapture={(e) => {
        if (!blur) return
        e.stopPropagation()
        e.preventDefault()
        setShown(true)
      }}
      title={blur ? 'Amounts hidden: click to show' : undefined}
    >
      <header className="brief-card-head">
        <button
          type="button"
          className="brief-toggle"
          onClick={props.onToggle}
          aria-expanded={!collapsed}
          title={collapsed ? 'Expand' : 'Collapse'}
        >
          <span className="brief-caret" aria-hidden>
            {collapsed ? '▸' : '▾'}
          </span>
          <span className="brief-card-title">{card.title}</span>
          <span className="brief-card-summary">{card.summary}</span>
        </button>
        <button type="button" className="btn ghost brief-open" onClick={() => props.onNavigate(card.page)}>
          Open ›
        </button>
      </header>
      {!collapsed && (
        <ul className="brief-lines">
          {card.lines.map((line, i) => (
            <Line key={i} line={line} onOpenTask={props.onOpenTask} />
          ))}
          {card.spark && card.spark.length > 1 && (
            <li className="brief-line brief-spark">
              <Sparkline values={card.spark} />
            </li>
          )}
          {card.more > 0 && (
            <li className="brief-line brief-more">
              <button type="button" className="link-btn" onClick={() => props.onNavigate(card.page)}>
                …and {card.more} more
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  )
}

/** ☆ on a Brief line about an open item (done items have no toggle). */
function BriefUpNextToggle(props: { taskId: number; title: string }): React.JSX.Element | null {
  const { tree, upNextIds } = useForge()
  const open = upNextIds.has(props.taskId) || findOpen(tree, props.taskId)
  return open ? <UpNextToggle task={{ id: props.taskId, title: props.title, status: 'todo' }} /> : null
}

function findOpen(nodes: ReturnType<typeof useForge>['tree'], id: number): boolean {
  for (const n of nodes) {
    if (n.id === id) return n.status !== 'done' && !n.isContext
    if (findOpen(n.children, id)) return true
  }
  return false
}

function Line(props: { line: BriefLine; onOpenTask: (id: number) => void }): React.JSX.Element {
  const { line } = props
  const content = (
    <>
      <span className="brief-line-text">{line.text}</span>
      {line.detail && <span className="brief-line-detail">{line.detail}</span>}
    </>
  )
  const cls = `brief-line tone-${line.tone ?? 'normal'}`
  if (line.url) {
    return (
      <li className={cls}>
        <a className="brief-line-link" href={line.url} target="_blank" rel="noreferrer">
          {content}
        </a>
      </li>
    )
  }
  if (line.taskId != null) {
    const id = line.taskId
    return (
      <li className={cls}>
        <button type="button" className="brief-line-link" onClick={() => props.onOpenTask(id)} title="Open in Tasks">
          {content}
        </button>
        {line.autoMergeId != null ? (
          <UndoAutoMergeButton entry={{ id: line.autoMergeId, taskTitle: line.text, mergeCommit: null }} />
        ) : (
          <BriefUpNextToggle taskId={id} title={line.text} />
        )}
      </li>
    )
  }
  return (
    <li className={cls}>
      <span className="brief-line-link">{content}</span>
    </li>
  )
}

/** A tiny line chart (e.g. the Health card's recent weigh-ins). */
function Sparkline(props: { values: number[] }): React.JSX.Element {
  const v = props.values
  const W = 160
  const H = 28
  const lo = Math.min(...v)
  const hi = Math.max(...v)
  const pts = v.map((x, i) => `${((i / (v.length - 1)) * (W - 4) + 2).toFixed(1)},${(H - 2 - ((x - lo) / Math.max(0.1, hi - lo)) * (H - 4)).toFixed(1)}`)
  return (
    <svg className="sparkline" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={`Recent: ${v.join(', ')}`}>
      <polyline points={pts.join(' ')} />
    </svg>
  )
}
