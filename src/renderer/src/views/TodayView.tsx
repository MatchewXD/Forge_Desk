import { useState } from 'react'
import type { CalendarEvent, GoalItem, GoalStatus, TaskWithPath } from '@shared/db/model.ts'
import { addDays } from '@shared/db/dates.ts'
import type { MoneyCheck, SubscriptionAlert } from '@shared/money/model.ts'
import { Amount, useHideAmounts } from '../money'
import { SubscriptionAlertRow } from './MoneySubscriptions'
import { useForge } from '../store'
import { eventTimeLabel, eventsOn, longDate, savePref } from '../lib'
import { CountdownCard } from '../components/CountdownCard'
import { TimerButton } from '../components/Timer'
import { UpNextCard, UpNextToggle } from '../components/UpNext'
import { formatDuration } from '@shared/db/model.ts'
import { AssigneeTag, CheckButton, DeadlineChip, LevelTag, PriorityDot, RecurrenceTag } from '../components/Badges'

export function TodayView(props: {
  onOpenTask: (id: number) => void
  moneyCheck?: MoneyCheck | null
  subscriptionAlerts?: SubscriptionAlert[]
  onOpenMoney?: () => void
  onOpenSettings: () => void
  onOpenCountdown: () => void
  onOpenUpNext: () => void
}): React.JSX.Element {
  const { today: view, tree, events, calendars, countdowns, weekTime } = useForge()
  if (!view) return <div className="view" />

  const total = view.overdue.length + view.dueToday.length + view.upcoming.length + view.goals.length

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
            {weekTime && (
              <div
                className="stat time-stat"
                title={
                  weekTime.byProject.length
                    ? weekTime.byProject.map((p) => `${p.title}: ${formatDuration(p.seconds)}`).join('\n')
                    : 'Nothing tracked this week yet'
                }
              >
                <span className="stat-value">{formatDuration(weekTime.totalSeconds)}</span>
                <span className="stat-label">Tracked this week</span>
              </div>
            )}
          </div>
        </header>

        <div className="today-scroll">
          <UpNextCard today={view.today} onOpenTask={props.onOpenTask} onOpenPage={props.onOpenUpNext} />
          <CalendarSection
            today={view.today}
            events={events}
            configured={calendars.length > 0}
            onOpenSettings={props.onOpenSettings}
          />
          {props.moneyCheck?.available && props.onOpenMoney && <MoneyCheckCard check={props.moneyCheck} onOpen={props.onOpenMoney} />}
          {props.subscriptionAlerts && props.subscriptionAlerts.length > 0 && props.onOpenMoney && (
            <SubscriptionAlertsCard alerts={props.subscriptionAlerts} onOpen={props.onOpenMoney} />
          )}
          {countdowns.map((c) => (
            <CountdownCard
              key={c.id}
              status={c}
              today={view.today}
              onOpenTask={props.onOpenTask}
              onOpenPage={props.onOpenCountdown}
              nextLimit={3}
            />
          ))}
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
              {view.goals.length > 0 && (
                <section className="today-section goals-section">
                  <h2 className="section-title">
                    Daily minimums <span className="count">{view.goals.length}</span>
                  </h2>
                  {view.goals.map((g) => (
                    <GoalCard key={g.goal.id} goal={g} onOpen={props.onOpenTask} />
                  ))}
                </section>
              )}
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

const ALERTS_SHOWN = 4

/** Subscription alerts (Forge #212): charges in the next 3 days, price rises, stopped, new recurring charges. */
function SubscriptionAlertsCard(props: { alerts: SubscriptionAlert[]; onOpen: () => void }): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const open = (): void => {
    savePref('moneyTab', 'subscriptions')
    props.onOpen()
  }
  const act = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      setError(null)
      return await fn()
    } catch (e) {
      setError((e as Error).message)
      return undefined
    }
  }
  const more = props.alerts.length - ALERTS_SHOWN
  return (
    <section className="money-check subs-today" onClick={open} title="Open Money › Subscriptions">
      <h2 className="section-title">Subscriptions</h2>
      {props.alerts.slice(0, ALERTS_SHOWN).map((a) => (
        <SubscriptionAlertRow key={a.id} alert={a} act={act} onOpen={open} />
      ))}
      {more > 0 && <span className="muted">…and {more} more</span>}
      {error && <span className="money-check-warn">{error}</span>}
    </section>
  )
}

/** Small "Money check": spent this week and transactions waiting to be sorted. */
function MoneyCheckCard(props: { check: MoneyCheck; onOpen: () => void }): React.JSX.Element {
  const { check: c } = props
  const [hide, setHide] = useHideAmounts()
  return (
    <section className="money-check" onClick={props.onOpen} title="Open Money">
      <h2 className="section-title">Money check</h2>
      <div className="money-check-body">
        <span>
          Spent this week <Amount cents={c.spentThisWeekCents} className="money-check-amt" />
        </span>
        {c.uncategorized > 0 ? (
          <span className="money-check-review">
            {c.uncategorized} new transaction{c.uncategorized === 1 ? '' : 's'} to review
          </span>
        ) : (
          <span className="muted">All sorted</span>
        )}
        {c.lastError && <span className="money-check-warn">SimpleFIN problem — see Money</span>}
        <button
          type="button"
          className="link-btn money-check-hide"
          onClick={(e) => {
            e.stopPropagation()
            setHide(!hide)
          }}
        >
          {hide ? 'Show amounts' : 'Hide amounts'}
        </button>
      </div>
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
      <UpNextToggle task={t} />
      <TimerButton task={t} />
      <RecurrenceTag recurrence={t.recurrence} />
      <LevelTag level={t.level} />
      <PriorityDot priority={t.priority} />
      <DeadlineChip deadline={t.deadline} today={props.today} />
    </div>
  )
}

function GoalCard(props: { goal: GoalStatus; onOpen: (id: number) => void }): React.JSX.Element {
  const { goal: g } = props
  const finishByLabel = g.finishBy ? longDate(g.finishBy) : ''
  return (
    <div className={`goal-card${g.metToday ? ' met' : ''}`}>
      <div className="goal-head" onClick={() => props.onOpen(g.goal.id)} title="Open in Tasks">
        <div className="today-main">
          <div className="today-title">Today's {g.dailyMinimum}: {g.goal.title}</div>
          {g.goal.path.length > 0 && <div className="today-path">{g.goal.path.join(' › ')}</div>}
        </div>
        {g.streak > 0 && (
          <span className="goal-streak" title="Days in a row the minimum was met">
            {g.streak}-day streak
          </span>
        )}
        <span className="goal-count">
          {g.doneToday} of {g.dailyMinimum} done today
        </span>
      </div>
      {g.todayItems.length === 0 ? (
        <p className="muted goal-empty">Nothing left under this goal.</p>
      ) : (
        g.todayItems.map((t) => <GoalRow key={t.id} item={t} onOpen={props.onOpen} />)
      )}
      <div className="goal-foot muted">
        {g.remaining === 0
          ? 'Everything under this goal is done.'
          : `${g.remaining} of ${g.total} left · on pace to finish ${longDate(g.projectedFinish!)}`}
        {g.behind &&
          (g.requiredPace !== null ? (
            <span className="goal-pace">
              {' '}
              · To finish by {finishByLabel}, about {g.requiredPace} a day would do it.
            </span>
          ) : (
            <span className="goal-pace"> · The finish-by date ({finishByLabel}) has passed; set a new one when you're ready.</span>
          ))}
      </div>
    </div>
  )
}

function GoalRow(props: { item: GoalItem; onOpen: (id: number) => void }): React.JSX.Element {
  const { item: t } = props
  const forge = useForge()
  const done = t.status === 'done'
  return (
    <div className={`today-row goal-row${done ? ' done' : ''}`} onClick={() => props.onOpen(t.id)} title="Open in Tasks">
      <CheckButton checked={done} onToggle={() => void (done ? forge.reopen(t) : forge.complete(t))} />
      <div className="today-main">
        <div className="today-title">
          {t.title}
          {t.status === 'in_progress' && <span className="mini-status in_progress">In progress</span>}
          {t.status === 'blocked' && <span className="mini-status blocked">Blocked</span>}
          {t.status === 'review' && <span className="mini-status review">Review</span>}
        </div>
        {t.path.length > 0 && <div className="today-path">{t.path.join(' › ')}</div>}
      </div>
      {!done && <UpNextToggle task={t} />}
      {!done && <TimerButton task={t} />}
      <LevelTag level={t.level} />
    </div>
  )
}
