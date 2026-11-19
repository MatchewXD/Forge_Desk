import { useEffect, useMemo, useState } from 'react'
import { moreHasAlert, movePinned, parseNavPrefs, resolveNav, setPinned, type NavPageDef, type NavPrefs } from '@shared/db/nav.ts'
// Same art as the window/taskbar icon (build/icon.ico), so the app has one logo.
import appIcon from '../../../../build/icon.png'
import { QueueBadge } from './QueueBadge'
import { loadPref, savePref } from '../lib'

export type View = 'today' | 'tasks' | 'board' | 'timeline' | 'completed' | 'assets' | 'website' | 'watch'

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
 * page stays out of the way by default. Default pinned: Brief (when it exists, else Today), Tasks,
 * Board, Review (when it exists): give a future Brief page `pinned: true` (Today already yields to
 * it) and a Review page `pinned: true`.
 */
const NAV: NavItem[] = [
  { id: 'today', label: 'Today', pinned: { unlessPage: 'brief' }, icon: icon('M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4M12 8a4 4 0 100 8 4 4 0 000-8z') },
  { id: 'tasks', label: 'Tasks', pinned: true, icon: icon('M4 5h4M4 12h4M4 19h4M11 5h9M14 12h6M14 19h6M8 5v14') },
  { id: 'board', label: 'Board', pinned: true, icon: icon('M4 4h4v16H4zM10 4h4v10h-4zM16 4h4v13h-4z') },
  { id: 'completed', label: 'Completed', icon: icon('M20 12a8 8 0 11-16 0 8 8 0 0116 0zM8.5 12.5l2.4 2.3 4.6-5') },
  { id: 'timeline', label: 'Timeline', icon: icon('M4 6h10M8 12h12M4 18h8') },
  { id: 'assets', label: 'AI Assets', icon: icon('M12 3l2.5 5.5L20 11l-5.5 2.5L12 19l-2.5-5.5L4 11l5.5-2.5z') },
  { id: 'website', label: 'Website', icon: icon('M12 21a9 9 0 100-18 9 9 0 000 18zM3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 010 18M12 3a14 14 0 000 18') },
  { id: 'watch', label: 'Watch List', icon: icon('M4 6h16v12H4zM10 9.5v5l4.5-2.5z') }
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
        <QueueBadge />
        <div className="sidebar-footer">v0.1 · Phase 1</div>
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
