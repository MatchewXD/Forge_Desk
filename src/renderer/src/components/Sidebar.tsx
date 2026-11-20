// Same art as the window/taskbar icon (build/icon.ico), so the app has one logo.
import appIcon from '../../../../build/icon.png'
import { QueueBadge } from './QueueBadge'

export type View = 'today' | 'tasks' | 'board' | 'timeline' | 'completed' | 'assets' | 'website' | 'watch' | 'settings' | 'email' | 'money'

interface NavItem {
  id: View
  label: string
  icon: React.JSX.Element
  soon?: string
}

const icon = (d: string): React.JSX.Element => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
    <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

const NAV: NavItem[] = [
  { id: 'today', label: 'Today', icon: icon('M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4M12 8a4 4 0 100 8 4 4 0 000-8z') },
  { id: 'tasks', label: 'Tasks', icon: icon('M4 5h4M4 12h4M4 19h4M11 5h9M14 12h6M14 19h6M8 5v14') },
  { id: 'completed', label: 'Completed', icon: icon('M20 12a8 8 0 11-16 0 8 8 0 0116 0zM8.5 12.5l2.4 2.3 4.6-5') },
  { id: 'board', label: 'Board', icon: icon('M4 4h4v16H4zM10 4h4v10h-4zM16 4h4v13h-4z') },
  { id: 'timeline', label: 'Timeline', icon: icon('M4 6h10M8 12h12M4 18h8') },
  { id: 'assets', label: 'AI Assets', icon: icon('M12 3l2.5 5.5L20 11l-5.5 2.5L12 19l-2.5-5.5L4 11l5.5-2.5z') },
  { id: 'website', label: 'Website', icon: icon('M12 21a9 9 0 100-18 9 9 0 000 18zM3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 010 18M12 3a14 14 0 000 18') },
  { id: 'watch', label: 'Watch List', icon: icon('M4 6h16v12H4zM10 9.5v5l4.5-2.5z') },
  { id: 'settings', label: 'Settings', icon: icon('M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z') },
  { id: 'email', label: 'Email', icon: icon('M3 6h18v12H3zM3 6l9 7 9-7') },
  { id: 'money', label: 'Money', icon: icon('M3 7h18v10H3zM12 9.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5zM6 10v4M18 10v4') }
]

export function Sidebar(props: {
  view: View
  onNavigate: (v: View) => void
  counts: { overdue: number; today: number; completed: number; watch: number; email: number; money: number }
}): React.JSX.Element {
  return (
    <aside className="sidebar">
      <div className="brand">
        <img className="brand-mark" src={appIcon} alt="" width={30} height={30} draggable={false} />
        <span className="brand-name">Forge Desk</span>
      </div>
      <nav className="nav">
        {NAV.map((item) => {
          const active = item.id === props.view
          const disabled = Boolean(item.soon)
          return (
            <button
              key={item.id}
              type="button"
              className={`nav-item${active ? ' active' : ''}`}
              disabled={disabled}
              title={item.soon ? `Coming in ${item.soon}` : undefined}
              onClick={() => !disabled && props.onNavigate(item.id as View)}
            >
              {item.icon}
              <span className="nav-label">{item.label}</span>
              {item.id === 'today' && props.counts.overdue > 0 && (
                <span className="nav-badge danger" title="Overdue">{props.counts.overdue}</span>
              )}
              {item.id === 'today' && props.counts.today > 0 && (
                <span className="nav-badge" title="Due today">{props.counts.today}</span>
              )}
              {item.id === 'completed' && props.counts.completed > 0 && (
                <span className="nav-badge muted-badge" title="Completed items">{props.counts.completed}</span>
              )}
              {item.id === 'watch' && props.counts.watch > 0 && (
                <span className="nav-badge" title="Unwatched videos">{props.counts.watch}</span>
              )}
              {item.id === 'email' && props.counts.email > 0 && (
                <span className="nav-badge" title="Unread in Primary">{props.counts.email}</span>
              )}
              {item.id === 'money' && props.counts.money > 0 && (
                <span className="nav-badge" title="Uncategorized transactions to sort">{props.counts.money}</span>
              )}
              {item.soon && <span className="nav-soon">{item.soon}</span>}
            </button>
          )
        })}
      </nav>
      <div className="sidebar-bottom">
        <QueueBadge />
        <div className="sidebar-footer">v0.1 · Phase 1</div>
      </div>
    </aside>
  )
}
