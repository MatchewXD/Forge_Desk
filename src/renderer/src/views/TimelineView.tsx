import { useMemo, useState } from 'react'
import { ASSIGNEE_LABELS, PRIORITY_LABELS } from '@shared/db/model.ts'
import { addDays, parseLocalDate } from '@shared/db/dates.ts'
import { buildTimeline, type TimelineGroup, type TimelineItem } from '@shared/db/timeline.ts'
import { useForge } from '../store'
import { indexTree, loadPref, savePref } from '../lib'
import { DetailPanel } from '../components/DetailPanel'
import { AssigneeFilterToggle, ProjectFilter } from '../components/ViewFilters'
import { CheckButton, LevelTag, PriorityDot, RecurrenceTag, StatusPill } from '../components/Badges'
import { TimerButton } from '../components/Timer'

interface Props {
  today: string
  selectedId: number | null
  onSelect: (id: number | null) => void
  /** "Add sub-item" from the detail panel: continue in the Tasks tree. */
  onAddChild: (id: number) => void
}

const shortDate = (d: string, opts: Intl.DateTimeFormatOptions = {}): string =>
  parseLocalDate(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...opts })

function groupTitle(g: TimelineGroup): string {
  if (g.kind === 'overdue') return 'Overdue'
  if (g.kind === 'this_week') return 'This week'
  if (g.kind === 'next_week') return 'Next week'
  return `Week of ${shortDate(g.weekStart!)}`
}

export function TimelineView(p: Props): React.JSX.Element {
  const forge = useForge()
  const { tree, projectFilter } = forge
  const index = useMemo(() => indexTree(tree), [tree])
  const selected = p.selectedId != null ? (index.get(p.selectedId)?.node ?? null) : null
  const timeline = useMemo(
    () => buildTimeline(tree, p.today, { projectId: projectFilter }),
    [tree, p.today, projectFilter]
  )
  const dated = timeline.groups.reduce((s, g) => s + g.items.length, 0)

  const [showNoDeadline, setShowNoDeadlineState] = useState<boolean>(() => loadPref('timelineShowNoDeadline', false))
  const setShowNoDeadline = (v: boolean): void => {
    setShowNoDeadlineState(v)
    savePref('timelineShowNoDeadline', v)
  }

  const complete = (item: TimelineItem): void => {
    const n = item.node
    if (!n.recurrence && item.openDescendants > 0) {
      const ok = window.confirm(`Mark "${n.title}" and its ${item.openDescendants} open sub-item(s) as done?`)
      if (!ok) return
      void forge.complete(n, true)
    } else {
      void forge.complete(n)
    }
  }

  const row = (item: TimelineItem): React.JSX.Element => (
    <TimelineRow
      key={item.node.id}
      item={item}
      today={p.today}
      selected={item.node.id === p.selectedId}
      onOpen={() => p.onSelect(item.node.id)}
      onComplete={() => complete(item)}
    />
  )

  return (
    <div className="view timeline-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Timeline</h1>
            <p className="muted">
              {dated} open item{dated === 1 ? '' : 's'} with a deadline · {timeline.noDeadline.length} without
            </p>
          </div>
          <div className="toolbar board-toolbar">
            <ProjectFilter />
            <AssigneeFilterToggle />
          </div>
        </header>

        <div className="today-scroll">
          {dated === 0 && (
            <div className="empty">
              <h2>No deadlines</h2>
              <p className="muted">Open items with a deadline show up here, grouped by week.</p>
            </div>
          )}
          {timeline.groups.map((g) => (
            <section
              key={g.weekStart ?? g.kind}
              className={`today-section timeline-section${g.kind === 'overdue' ? ' tone-danger' : g.kind === 'this_week' ? ' tone-accent' : ''}`}
            >
              <h2 className="section-title">
                {groupTitle(g)} <span className="count">{g.items.length}</span>
                {g.weekStart && g.kind !== 'later' && (
                  <span className="timeline-week-range">
                    {shortDate(g.weekStart)} – {shortDate(addDays(g.weekStart, 6))}
                  </span>
                )}
              </h2>
              {g.items.map(row)}
            </section>
          ))}

          <section className="today-section timeline-section timeline-nodeadline">
            <h2 className="section-title">
              No deadline <span className="count">{timeline.noDeadline.length}</span>
              {timeline.noDeadline.length > 0 && (
                <button
                  type="button"
                  className="link-btn timeline-toggle"
                  aria-expanded={showNoDeadline}
                  onClick={() => setShowNoDeadline(!showNoDeadline)}
                >
                  {showNoDeadline ? 'Hide' : 'Show them'}
                </button>
              )}
            </h2>
            {timeline.noDeadline.length === 0 && <p className="muted section-empty">Every open item has a deadline.</p>}
            {showNoDeadline && timeline.noDeadline.map(row)}
          </section>
        </div>
      </div>

      {selected && (
        <DetailPanel
          node={selected}
          index={index}
          onClose={() => p.onSelect(null)}
          onSelect={p.onSelect}
          onAddChild={p.onAddChild}
        />
      )}
    </div>
  )
}

function TimelineRow(props: {
  item: TimelineItem
  today: string
  selected: boolean
  onOpen: () => void
  onComplete: () => void
}): React.JSX.Element {
  const { node: n, path } = props.item
  const overdue = n.deadline != null && n.deadline < props.today
  const sameYear = n.deadline != null && n.deadline.slice(0, 4) === props.today.slice(0, 4)
  return (
    <div
      className={`today-row timeline-row${props.selected ? ' selected' : ''}`}
      role="button"
      tabIndex={0}
      onClick={props.onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          props.onOpen()
        }
      }}
    >
      <CheckButton
        checked={false}
        onToggle={props.onComplete}
        title={n.recurrence ? 'Complete this occurrence' : 'Mark as done'}
      />
      <span className={`timeline-date${overdue ? ' overdue' : ''}`} title={n.deadline ?? undefined}>
        {n.deadline ? shortDate(n.deadline, { weekday: 'short', ...(sameYear ? {} : { year: 'numeric' }) }) : '—'}
      </span>
      <div className="today-main">
        <div className="today-title">
          <span className="timeline-title">{n.title}</span>
          <RecurrenceTag recurrence={n.recurrence} compact />
        </div>
        {path.length > 0 && <div className="today-path">{path.join(' › ')}</div>}
      </div>
      <TimerButton task={n} />
      <LevelTag level={n.level} />
      <StatusPill status={n.status} />
      <span className="timeline-priority" title={`${PRIORITY_LABELS[n.priority]} priority`}>
        <PriorityDot priority={n.priority} />
        {PRIORITY_LABELS[n.priority]}
      </span>
      <span className={`assignee-tag assignee-${n.assignee}`} title={`Assigned to ${ASSIGNEE_LABELS[n.assignee]}`}>
        {ASSIGNEE_LABELS[n.assignee]}
      </span>
    </div>
  )
}
