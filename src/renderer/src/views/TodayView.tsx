import type { CalendarEvent, TaskWithPath } from '@shared/db/model.ts'
import { addDays } from '@shared/db/dates.ts'
import { useForge } from '../store'
import { eventTimeLabel, eventsOn, longDate } from '../lib'
import { AssigneeTag, CheckButton, DeadlineChip, LevelTag, PriorityDot, RecurrenceTag } from '../components/Badges'

export function TodayView(props: { onOpenTask: (id: number) => void; onOpenSettings: () => void }): React.JSX.Element {
  const { today: view, tree, events, calendars } = useForge()
  if (!view) return <div className="view" />

  const total = view.overdue.length + view.dueToday.length + view.upcoming.length

  // Group upcoming items by date.
  const upcomingByDate = new Map<string, TaskWithPath[]>()
  for (const t of view.upcoming) {
    const list = upcomingByDate.get(t.deadline!) ?? []
    list.push(t)
    upcomingByDate.set(t.deadline!, list)
  }

  return (
    <div className="view today-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Today</h1>
            <p className="muted">{longDate(view.today)}</p>
          </div>
          <div className="stat-row">
            <Stat label="Overdue" value={view.overdue.length} tone="danger" />
            <Stat label="Due today" value={view.dueToday.length} tone="accent" />
            <Stat label="Next 7 days" value={view.upcoming.length} />
          </div>
        </header>

        <div className="today-scroll">
          <CalendarSection
            today={view.today}
            events={events}
            configured={calendars.length > 0}
            onOpenSettings={props.onOpenSettings}
          />
          {total === 0 ? (
            <div className="empty">
              <h2>{tree.length === 0 ? 'Nothing here yet' : 'All clear'}</h2>
              <p className="muted">
                {tree.length === 0
                  ? 'Create a vision in Tasks and give items deadlines — they will show up here.'
                  : 'Nothing overdue or due in the next 7 days.'}
              </p>
            </div>
          ) : (
            <>
              {view.overdue.length > 0 && (
                <Section title="Overdue" tone="danger" items={view.overdue} today={view.today} onOpen={props.onOpenTask} />
              )}
              <Section
                title="Due today"
                tone="accent"
                items={view.dueToday}
                today={view.today}
                onOpen={props.onOpenTask}
                emptyText="Nothing due today."
              />
              <section className="today-section">
                <h2 className="section-title">
                  Next 7 days <span className="count">{view.upcoming.length}</span>
                </h2>
                {view.upcoming.length === 0 && <p className="muted section-empty">Nothing scheduled.</p>}
                {[...upcomingByDate].map(([date, items]) => (
                  <div key={date} className="date-group">
                    <h3 className="date-heading">{longDate(date)}</h3>
                    {items.map((t) => (
                      <TodayRow key={t.id} task={t} today={view.today} onOpen={props.onOpenTask} />
                    ))}
                  </div>
                ))}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** Read-only events from Google Calendar for today and tomorrow, styled apart from tasks. */
function CalendarSection(props: {
  today: string
  events: CalendarEvent[]
  configured: boolean
  onOpenSettings: () => void
}): React.JSX.Element {
  if (!props.configured) {
    return (
      <p className="muted calendar-hint">
        <button type="button" className="link-btn inline" onClick={props.onOpenSettings}>
          Connect Google Calendar
        </button>{' '}
        to see your appointments here.
      </p>
    )
  }
  const tomorrow = addDays(props.today, 1)
  const days: [string, string][] = [
    [props.today, 'Today'],
    [tomorrow, 'Tomorrow']
  ]
  const count = eventsOn(props.events, props.today).length
  return (
    <section className="today-section calendar-section">
      <h2 className="section-title">
        Calendar <span className="count">{count}</span>
      </h2>
      {days.map(([day, label]) => {
        const list = eventsOn(props.events, day)
        return (
          <div key={day} className="date-group">
            <h3 className="date-heading">
              {label} · {longDate(day)}
            </h3>
            {list.length === 0 ? (
              <p className="muted event-empty">No events.</p>
            ) : (
              list.map((e) => <EventRow key={e.id} event={e} day={day} />)
            )}
          </div>
        )
      })}
    </section>
  )
}

function EventRow(props: { event: CalendarEvent; day: string }): React.JSX.Element {
  const e = props.event
  return (
    <div className={`event-row${e.allDay ? ' all-day' : ''}`} title={e.description ?? undefined}>
      <span className="event-time">{eventTimeLabel(e, props.day)}</span>
      <div className="today-main">
        <div className="today-title">{e.title}</div>
        {e.location && <div className="today-path">{e.location}</div>}
      </div>
      <span className="event-cal">{e.calendarName}</span>
    </div>
  )
}

function Stat(props: { label: string; value: number; tone?: 'danger' | 'accent' }): React.JSX.Element {
  return (
    <div className={`stat${props.tone && props.value > 0 ? ` ${props.tone}` : ''}`}>
      <span className="stat-value">{props.value}</span>
      <span className="stat-label">{props.label}</span>
    </div>
  )
}

function Section(props: {
  title: string
  tone: 'danger' | 'accent'
  items: TaskWithPath[]
  today: string
  onOpen: (id: number) => void
  emptyText?: string
}): React.JSX.Element {
  return (
    <section className={`today-section tone-${props.tone}`}>
      <h2 className="section-title">
        {props.title} <span className="count">{props.items.length}</span>
      </h2>
      {props.items.length === 0 && props.emptyText && <p className="muted section-empty">{props.emptyText}</p>}
      {props.items.map((t) => (
        <TodayRow key={t.id} task={t} today={props.today} onOpen={props.onOpen} />
      ))}
    </section>
  )
}

function TodayRow(props: { task: TaskWithPath; today: string; onOpen: (id: number) => void }): React.JSX.Element {
  const { task: t } = props
  const forge = useForge()
  return (
    <div className="today-row" onClick={() => props.onOpen(t.id)} title="Open in Tasks">
      <CheckButton
        checked={false}
        onToggle={() => void forge.complete(t)}
        title={t.recurrence ? 'Complete this occurrence' : 'Mark as done'}
      />
      <div className="today-main">
        <div className="today-title">
          {t.title}
          {t.status === 'in_progress' && <span className="mini-status in_progress">In progress</span>}
          {t.status === 'blocked' && <span className="mini-status blocked">Blocked</span>}
          {t.status === 'review' && <span className="mini-status review">Review</span>}
          <AssigneeTag assignee={t.assignee} />
        </div>
        {t.path.length > 0 && <div className="today-path">{t.path.join(' › ')}</div>}
      </div>
      <RecurrenceTag recurrence={t.recurrence} />
      <LevelTag level={t.level} />
      <PriorityDot priority={t.priority} />
      <DeadlineChip deadline={t.deadline} today={props.today} />
    </div>
  )
}
