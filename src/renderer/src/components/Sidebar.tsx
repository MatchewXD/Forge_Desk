import { useEffect, useMemo, useState } from 'react'
import { moreHasAlert, movePinned, parseNavPrefs, resolveNav, setPinned, type NavPageDef, type NavPrefs } from '@shared/db/nav.ts'
// Same art as the window/taskbar icon (build/icon.ico), so the app has one logo.
import appIcon from '../../../../build/icon.png'
import { QueueBadge } from './QueueBadge'
import { MergeQueueBadge } from './MergeQueueBadge'
import { SyncBadge } from './SyncSettings'
import { loadPref, savePref } from '../lib'
import { TimerBadge } from './Timer'

/** Sidebar footer: when this bundle was built (Forge #175). */
const BUILD_DATE_LABEL = new Date(__BUILD_DATE__).toLocaleDateString(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric'
})

export const VIEWS = ['now', 'brief', 'upnext', 'today', 'tasks', 'review', 'board', 'timeline', 'completed', 'assets', 'website', 'watch', 'settings', 'email', 'money', 'recap', 'countdown', 'ideas', 'time', 'videos', 'map', 'health', 'news'] as const
export type View = (typeof VIEWS)[number]

interface NavItem extends NavPageDef {
  id: View
  label: string
  icon: React.JSX.Element
}

/** A count shown next to a page. `alert` = something new (feeds the dot on the "More" button). */
export interface NavBadge {
  count: number
  title: string
  tone?: 'danger' | 'muted'
  alert?: boolean
}

const icon = (d: string): React.JSX.Element => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
    <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

const PIN_ICON = 'M9 4h6M10 4v6l-3 4h10l-3-4V4M12 14v6'

/**
 * Every page, in "More" order. A page goes under "More" unless it has `pinned` (see nav.ts), so a new
 * page stays out of the way by default. Default pinned: Now (at the very top, also for saved layouts),
 * Brief (when it exists, else Today), Up Next, Tasks, Board, Review.
 */
const NAV: NavItem[] = [
  { id: 'now', label: 'Now', pinned: true, top: true, icon: icon('M12 21a9 9 0 100-18 9 9 0 000 18zM10 8.5v7l5.5-3.5z') },
  { id: 'brief', label: 'Brief', pinned: true, icon: icon('M5 4h14v16H5zM8 8h8M8 12h8M8 16h5') },
  { id: 'upnext', label: 'Up Next', pinned: true, icon: icon('M5 6h2M5 12h2M5 18h2M10 6h9M10 12h9M10 18h9M3.5 4.5l3 1.5-3 1.5z') },
  { id: 'today', label: 'Today', pinned: { unlessPage: 'brief' }, icon: icon('M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4M12 8a4 4 0 100 8 4 4 0 000-8z') },
  { id: 'tasks', label: 'Tasks', pinned: true, icon: icon('M4 5h4M4 12h4M4 19h4M11 5h9M14 12h6M14 19h6M8 5v14') },
  { id: 'review', label: 'Review', pinned: true, icon: icon('M6 3v12M6 15a3 3 0 100 6 3 3 0 000-6zM18 9a3 3 0 100-6 3 3 0 000 6zM18 9c0 6-12 3-12 9') },
  { id: 'board', label: 'Board', pinned: true, icon: icon('M4 4h4v16H4zM10 4h4v10h-4zM16 4h4v13h-4z') },
  { id: 'completed', label: 'Completed', icon: icon('M20 12a8 8 0 11-16 0 8 8 0 0116 0zM8.5 12.5l2.4 2.3 4.6-5') },
  { id: 'recap', label: 'Recap', icon: icon('M5 4h14v16H5zM8 9h8M8 13h8M8 17h5') },
  { id: 'map', label: 'Map', icon: icon('M5 5h5v4H5zM14 15h5v4h-5zM14 5h5v4h-5zM7.5 9v3.5h9V15M16.5 9v6') },
  { id: 'timeline', label: 'Timeline', icon: icon('M4 6h10M8 12h12M4 18h8') },
  { id: 'countdown', label: 'Countdown', icon: icon('M10 2h4M12 14l3-3M12 22a8 8 0 100-16 8 8 0 000 16z') },
  { id: 'time', label: 'Time', icon: icon('M12 21a8 8 0 100-16 8 8 0 000 16zM12 9v4l2.5 2.5M9.5 2.5h5') },
  { id: 'videos', label: 'Video Stats', icon: icon('M4 20V10M10 20V4M16 20v-7M22 20H2') },
  { id: 'news', label: 'AI News', icon: icon('M4 4h13v16H6a2 2 0 01-2-2zM17 8h3v10a2 2 0 01-2 2M8 8h5M8 12h5M8 16h3') },
  { id: 'health', label: 'Health', icon: icon('M3 12h4l2-5 4 10 2-5h6') },
  { id: 'assets', label: 'AI Assets', icon: icon('M12 3l2.5 5.5L20 11l-5.5 2.5L12 19l-2.5-5.5L4 11l5.5-2.5z') },
  { id: 'website', label: 'Website', icon: icon('M12 21a9 9 0 100-18 9 9 0 000 18zM3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 010 18M12 3a14 14 0 000 18') },
  { id: 'watch', label: 'Watch List', icon: icon('M4 6h16v12H4zM10 9.5v5l4.5-2.5z') },
  { id: 'settings', label: 'Settings', icon: icon('M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z') },
  { id: 'email', label: 'Email', icon: icon('M3 6h18v12H3zM3 6l9 7 9-7') },
  { id: 'money', label: 'Money', icon: icon('M3 7h18v10H3zM12 9.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5zM6 10v4M18 10v4') },
  { id: 'ideas', label: 'Idea Vault', icon: icon('M9 18h6M10 21h4M12 3a6 6 0 00-3.5 10.9c.6.5 1 1.2 1 2V16h5v-.1c0-.8.4-1.5 1-2A6 6 0 0012 3z') }
]
const BY_ID = new Map(NAV.map((p) => [p.id as string, p]))

interface MenuState {
  id: View
  x: number
  y: number
}

export function Sidebar(props: {
  view: View
  onNavigate: (v: View) => void
  badges: Partial<Record<View, NavBadge[]>>
  onOpenTask: (id: number) => void
  onFocus: () => void
}): React.JSX.Element {
  const [prefs, setPrefsState] = useState<NavPrefs | null>(() => parseNavPrefs(loadPref<unknown>('nav', null)))
  const [moreOpen, setMoreOpenState] = useState<boolean>(() => loadPref<boolean>('navMoreOpen', false))
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [dragId, setDragId] = useState<View | null>(null)
  const [dropBefore, setDropBefore] = useState<string | null | undefined>(undefined)

  const layout = useMemo(() => resolveNav(NAV, prefs), [prefs])
  const setPrefs = (next: NavPrefs): void => {
    setPrefsState(next)
    savePref('nav', next)
  }
  const setMoreOpen = (open: boolean): void => {
    setMoreOpenState(open)
    savePref('navMoreOpen', open)
  }
  const togglePin = (id: View, pin: boolean): void => setPrefs(setPinned(NAV, prefs, id, pin))

  const alerts = useMemo(() => {
    const a: Record<string, boolean> = {}
    for (const [id, list] of Object.entries(props.badges)) a[id] = (list ?? []).some((b) => b.alert && b.count > 0)
    return a
  }, [props.badges])
  const moreDot = moreHasAlert(layout, alerts)
  const activeInMore = layout.more.includes(props.view)

  // Close the right-click menu on any outside click, scroll or Escape.
  useEffect(() => {
    if (!menu) return
    const close = (): void => setMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const endDrag = (): void => {
    setDragId(null)
    setDropBefore(undefined)
  }
  const drop = (beforeId: string | null): void => {
    if (dragId) setPrefs(movePinned(NAV, prefs, dragId, beforeId))
    endDrag()
  }

  const renderItem = (id: string, pinned: boolean, index: number): React.JSX.Element | null => {
    const item = BY_ID.get(id)
    if (!item) return null
    const active = item.id === props.view
    const nextId = pinned ? (layout.pinned[index + 1] ?? null) : null
    const badges = (props.badges[item.id] ?? []).filter((b) => b.count > 0)
    return (
      <div
        key={item.id}
        className={`nav-row${dragId === item.id ? ' dragging' : ''}${pinned && dropBefore === item.id ? ' drop-before' : ''}`}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', item.id)
          setDragId(item.id)
        }}
        onDragEnd={endDrag}
        onDragOver={
          pinned && dragId
            ? (e) => {
                e.preventDefault()
                const r = e.currentTarget.getBoundingClientRect()
                setDropBefore(e.clientY < r.top + r.height / 2 ? item.id : nextId)
              }
            : undefined
        }
        onDrop={
          pinned && dragId
            ? (e) => {
                e.preventDefault()
                e.stopPropagation()
                drop(dropBefore === undefined ? item.id : dropBefore)
              }
            : undefined
        }
        onContextMenu={(e) => {
          e.preventDefault()
          setMenu({ id: item.id, x: e.clientX, y: e.clientY })
        }}
      >
        <button
          type="button"
          className={`nav-item${active ? ' active' : ''}`}
          onClick={() => props.onNavigate(item.id)}
        >
          {item.icon}
          <span className="nav-label">{item.label}</span>
          {badges.map((b) => (
            <span
              key={b.title}
              className={`nav-badge${b.tone === 'danger' ? ' danger' : b.tone === 'muted' ? ' muted-badge' : ''}`}
              title={b.title}
            >
              {b.count}
            </span>
          ))}
        </button>
        <button
          type="button"
          className={`nav-pin${pinned ? ' pinned' : ''}`}
          title={pinned ? 'Unpin (move to More)' : 'Pin to sidebar'}
          aria-label={pinned ? `Unpin ${item.label}` : `Pin ${item.label}`}
          onClick={() => togglePin(item.id, !pinned)}
        >
          {icon(PIN_ICON)}
        </button>
      </div>
    )
  }

  const menuItem = menu ? BY_ID.get(menu.id) : undefined
  const menuPinnedAt = menu ? layout.pinned.indexOf(menu.id) : -1

  return (
    <aside className="sidebar">
      <div className="brand">
        <img className="brand-mark" src={appIcon} alt="" width={30} height={30} draggable={false} />
        <span className="brand-name">Forge Desk</span>
      </div>
      <nav
        className={`nav${dragId ? ' drag-active' : ''}`}
        onDragOver={
          dragId
            ? (e) => {
                e.preventDefault()
                if (e.target === e.currentTarget) setDropBefore(null)
              }
            : undefined
        }
        onDrop={
          dragId
            ? (e) => {
                e.preventDefault()
                drop(dropBefore === undefined ? null : dropBefore)
              }
            : undefined
        }
        aria-label="Pinned pages"
      >
        {layout.pinned.map((id, i) => renderItem(id, true, i))}
        {layout.pinned.length === 0 && <div className="nav-empty">Drag a page here or use its pin to keep it in view.</div>}
        {dragId && <div className={`nav-drop-end${dropBefore === null ? ' over' : ''}`} />}
      </nav>
      {layout.more.length > 0 && (
        <div
          className={`nav-more${dragId && layout.pinned.includes(dragId) ? ' unpin-target' : ''}`}
          onDragOver={
            dragId && layout.pinned.includes(dragId)
              ? (e) => {
                  e.preventDefault()
                  setDropBefore(undefined)
                }
              : undefined
          }
          onDrop={
            dragId && layout.pinned.includes(dragId)
              ? (e) => {
                  e.preventDefault()
                  togglePin(dragId, false)
                  endDrag()
                }
              : undefined
          }
        >
          <button
            type="button"
            className={`nav-item nav-more-btn${activeInMore && !moreOpen ? ' active' : ''}`}
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen(!moreOpen)}
          >
            {icon('M6 12h.01M12 12h.01M18 12h.01')}
            <span className="nav-label">More</span>
            {moreDot && !moreOpen && <span className="nav-dot" title="Something new under More" />}
            <span className={`nav-caret${moreOpen ? ' open' : ''}`} aria-hidden>
              ▸
            </span>
          </button>
          {moreOpen && <div className="nav nav-more-list">{layout.more.map((id, i) => renderItem(id, false, i))}</div>}
        </div>
      )}
      <div className="sidebar-bottom">
        <TimerBadge onOpen={props.onOpenTask} onFocus={props.onFocus} />
        <QueueBadge />
        <MergeQueueBadge onOpen={() => props.onNavigate('review')} />
        <SyncBadge onOpen={() => props.onNavigate('settings')} />
        <div className="sidebar-footer" title={`Forge Desk ${__APP_VERSION__}, built ${new Date(__BUILD_DATE__).toLocaleString()}`}>
          v{__APP_VERSION__} · built {BUILD_DATE_LABEL}
        </div>
      </div>
      {menu && menuItem && (
        <div
          className="nav-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              togglePin(menu.id, menuPinnedAt < 0)
              setMenu(null)
            }}
          >
            {menuPinnedAt < 0 ? 'Pin to sidebar' : 'Unpin (move to More)'}
          </button>
          {menuPinnedAt > 0 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setPrefs(movePinned(NAV, prefs, menu.id, layout.pinned[menuPinnedAt - 1]))
                setMenu(null)
              }}
            >
              Move up
            </button>
          )}
          {menuPinnedAt >= 0 && menuPinnedAt < layout.pinned.length - 1 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setPrefs(movePinned(NAV, prefs, menu.id, layout.pinned[menuPinnedAt + 2] ?? null))
                setMenu(null)
              }}
            >
              Move down
            </button>
          )}
        </div>
      )}
    </aside>
  )
}
