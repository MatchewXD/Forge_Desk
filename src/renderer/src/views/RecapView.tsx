import { useEffect, useState } from 'react'
import { LEVEL_LABELS, formatDuration, type Level } from '@shared/db/model.ts'
import { addDays, toLocalDateString } from '@shared/db/dates.ts'
import { startOfWeek } from '@shared/db/timeline.ts'
import { recapDayLabel, recapToMarkdown, recapWeekLabel, workTypeSummary, type WeeklyRecap } from '@shared/db/recap.ts'
import { useForge } from '../store'

const LEVEL_ORDER: Level[] = ['task', 'microtask', 'milestone', 'project', 'vision']

/** Weekly recap: everything completed in a chosen week (Mon–Sun), with a Markdown export. */
export function RecapView(): React.JSX.Element {
  const { version } = useForge()
  const today = toLocalDateString()
  const thisWeek = startOfWeek(today)
  const [weekStart, setWeekStart] = useState(thisWeek)
  const [recap, setRecap] = useState<WeeklyRecap | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  // Re-fetch on week change and whenever the data changes (incl. edits made through MCP).
  useEffect(() => {
    let live = true
    window.forge
      .getWeeklyRecap(weekStart)
      .then((r) => {
        if (!live) return
        setRecap(r)
        setError(null)
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)))
    return () => {
      live = false
    }
  }, [weekStart, version])

  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(t)
  }, [copied])

  const copy = async (): Promise<void> => {
    if (!recap) return
    try {
      await navigator.clipboard.writeText(recapToMarkdown(recap))
      setCopied(true)
    } catch (e) {
      setError(`Couldn't copy: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const r = recap && recap.weekStart === weekStart ? recap : null
  const maxDay = r ? Math.max(1, ...r.days.map((d) => d.count)) : 1

  return (
    <div className="view recap-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Recap</h1>
            <p className="muted">
              {recapWeekLabel(weekStart)}
              {weekStart === thisWeek ? ' · this week' : ''}
            </p>
          </div>
          <div className="toolbar recap-toolbar">
            <div className="btn-group">
              <button type="button" className="btn" onClick={() => setWeekStart(addDays(weekStart, -7))} title="Previous week">
                ‹ Prev
              </button>
              <button
                type="button"
                className="btn"
                disabled={weekStart >= thisWeek}
                onClick={() => setWeekStart(addDays(weekStart, 7))}
                title="Next week"
              >
                Next ›
              </button>
            </div>
            <button type="button" className="btn ghost" disabled={weekStart === thisWeek} onClick={() => setWeekStart(thisWeek)}>
              This week
            </button>
            <input
              type="date"
              className="recap-date"
              aria-label="Jump to the week of a date"
              value={weekStart}
              max={addDays(thisWeek, 6)}
              onChange={(e) => e.target.value && setWeekStart(startOfWeek(e.target.value))}
            />
            <button type="button" className="btn primary" disabled={!r} onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy as text'}
            </button>
          </div>
        </header>

        <div className="today-scroll">
          {error && <p className="recap-error">{error}</p>}
          {r && (
            <>
              <div className="stat-row recap-stats">
                <div className="stat accent">
                  <span className="stat-value">{r.total}</span>
                  <span className="stat-label">completed</span>
                </div>
                {LEVEL_ORDER.filter((l) => r.byLevel[l] > 0).map((l) => (
                  <div className="stat" key={l}>
                    <span className="stat-value">{r.byLevel[l]}</span>
                    <span className="stat-label">{LEVEL_LABELS[l].toLowerCase()}s</span>
                  </div>
                ))}
                {r.recurring > 0 && (
                  <div className="stat">
                    <span className="stat-value">{r.recurring}</span>
                    <span className="stat-label">recurring</span>
                  </div>
                )}
                {r.time.entryCount > 0 && (
                  <div className="stat">
                    <span className="stat-value">{formatDuration(r.time.totalSeconds)}</span>
                    <span className="stat-label">tracked</span>
                  </div>
                )}
              </div>

              <div className="recap-days" aria-label="Completed per day">
                {r.days.map((d) => (
                  <div key={d.date} className={`recap-day${d.date === today ? ' today' : ''}${d.date > today ? ' future' : ''}`}>
                    <div className="recap-day-bar">
                      <div className="recap-day-fill" style={{ height: `${(d.count / maxDay) * 100}%` }} />
                    </div>
                    <span className="recap-day-count">{d.count}</span>
                    <span className="recap-day-label">{recapDayLabel(d.date).split(' ')[0]}</span>
                  </div>
                ))}
              </div>

              {r.total === 0 && (
                <div className="empty">
                  <h2>Nothing completed</h2>
                  <p className="muted">Items you finish this week show up here, grouped by project and milestone.</p>
                </div>
              )}

              {r.highlights.length > 0 && (
                <section className="today-section tone-accent">
                  <h2 className="section-title">
                    Highlights <span className="count">{r.highlights.length}</span>
                  </h2>
                  {r.highlights.map((h) => (
                    <div className="today-row recap-row" key={`${h.level}-${h.id}`}>
                      <span className="recap-when">{recapDayLabel(h.day)}</span>
                      <div className="today-main">
                        <div className="today-title">
                          Finished {LEVEL_LABELS[h.level].toLowerCase()} <strong>{h.title}</strong>
                        </div>
                        {h.path.length > 0 && <div className="today-path">{h.path.join(' › ')}</div>}
                      </div>
                    </div>
                  ))}
                </section>
              )}

              {r.streaks.length > 0 && (
                <section className="today-section">
                  <h2 className="section-title">
                    Daily minimums <span className="count">{r.streaks.length}</span>
                  </h2>
                  {r.streaks.map((s) => (
                    <div className="today-row recap-row" key={s.goalId}>
                      <div className="today-main">
                        <div className="today-title">
                          {s.title} <span className="muted">· {s.dailyMinimum}/day</span>
                        </div>
                        {s.path.length > 0 && <div className="today-path">{s.path.join(' › ')}</div>}
                      </div>
                      <div className="recap-dots">
                        {r.days.map((d) => {
                          const day = s.days.find((x) => x.date === d.date)
                          const cls = !day ? 'future' : day.met ? 'met' : day.done > 0 ? 'partial' : 'miss'
                          return (
                            <span
                              key={d.date}
                              className={`recap-dot ${cls}`}
                              title={`${recapDayLabel(d.date)}: ${day ? `${day.done} of ${s.dailyMinimum}` : 'not yet'}`}
                            />
                          )
                        })}
                      </div>
                      <span className="recap-streak-meta">
                        met {s.daysMet}/{s.days.length} · {s.doneThisWeek} done · streak {s.streak}
                      </span>
                    </div>
                  ))}
                </section>
              )}

              {r.time.entryCount > 0 && (
                <section className="today-section recap-time">
                  <h2 className="section-title">
                    Time tracked <span className="count">{formatDuration(r.time.totalSeconds)}</span>
                  </h2>
                  {r.time.byWorkType.some((t) => t.workTypeId !== null) && (
                    <p className="muted recap-work-types">By work type: {workTypeSummary(r.time.byWorkType, 99)}</p>
                  )}
                  {r.time.projects.map((p) => (
                    <div className="recap-time-project" key={p.projectId ?? `x:${p.title}`}>
                      <TimeBar title={p.title} seconds={p.seconds} max={r.time.projects[0].seconds} strong />
                      {p.milestones.map((m) => (
                        <TimeBar key={m.milestoneId ?? 'self'} title={m.title} seconds={m.seconds} max={r.time.projects[0].seconds} />
                      ))}
                    </div>
                  ))}
                </section>
              )}

              {r.projects.map((p) => (
                <section className="today-section" key={p.id}>
                  <h2 className="section-title">
                    {p.title}
                    {p.finished && <span className="recap-finished">finished</span>}
                    <span className="count">{p.count}</span>
                    {p.vision && <span className="timeline-week-range">{p.vision}</span>}
                  </h2>
                  {p.milestones.map((m) => (
                    <div className="recap-milestone" key={m.id}>
                      <h3 className="recap-ms-title">
                        {m.title}
                        {m.finished && <span className="recap-finished">finished</span>}
                        {m.items.length > 0 && <span className="count">{m.items.length}</span>}
                      </h3>
                      {m.items.map((it, i) => (
                        <div className="today-row recap-row" key={`${it.id}-${i}`}>
                          <span className="recap-when">{recapDayLabel(it.day)}</span>
                          <div className="today-main">
                            <div className="today-title">
                              {it.title}
                              {it.recurring && <span className="recur-tag">recurring</span>}
                            </div>
                            {it.path.length > 0 && <div className="today-path">{it.path.join(' › ')}</div>}
                          </div>
                          <span className={`level-tag level-${it.level}`}>{LEVEL_LABELS[it.level]}</span>
                        </div>
                      ))}
                    </div>
                  ))}
                </section>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** One row of the "Time tracked" section: a project (strong) or one of its milestones, with a bar. */
function TimeBar(props: { title: string; seconds: number; max: number; strong?: boolean }): React.JSX.Element {
  return (
    <div className={`recap-time-row${props.strong ? ' project' : ''}`}>
      <span className="recap-time-title" title={props.title}>
        {props.title}
      </span>
      <div className="recap-time-bar">
        <div className="recap-time-fill" style={{ width: `${(props.seconds / Math.max(1, props.max)) * 100}%` }} />
      </div>
      <span className="recap-time-value">{formatDuration(props.seconds)}</span>
    </div>
  )
}
