// Health page (Forge #202): the autopilot's log, rotation, weekly nutrient chart, weight progress and
// settings. Every screen answers "what do I do right now?"; Matt only taps Done / Skip / "ate
// something else". Rules live in HealthRepository (src/shared/db/health-repository.ts). UI only.
import { useEffect, useMemo, useState } from 'react'
import {
  AISLE_LABELS,
  DRI_SOURCE,
  HEALTH_DISCLAIMER,
  MEAL_SLOTS,
  MEAL_SLOT_LABELS,
  NUTRIENT_BY_KEY,
  WEEKDAY_LABELS,
  fmtAmount,
  mealLine,
  type DayMeal,
  type HealthSettings,
  type LoggedSet,
  type MealSlot,
  type PlannedExercise,
  type RecipeView,
  type WeightProgress
} from '@shared/db/health.ts'
import { addDays } from '@shared/db/dates.ts'
import type { HealthOverview } from '../../../preload/api'
import { useForge } from '../store'
import { loadPref, savePref } from '../lib'

const api = window.forge

type Tab = 'today' | 'log' | 'meals' | 'week' | 'weight' | 'settings'
const TABS: { id: Tab; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'log', label: 'Log' },
  { id: 'meals', label: 'Meals' },
  { id: 'week', label: 'Nutrients' },
  { id: 'weight', label: 'Progress' },
  { id: 'settings', label: 'Settings' }
]

export function HealthView(props: { onOpenTask: (id: number) => void }): React.JSX.Element {
  const forge = useForge()
  const [data, setData] = useState<HealthOverview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTabState] = useState<Tab>(() => loadPref<Tab>('healthTab', 'today'))
  const [tick, setTick] = useState(0)
  const reload = (): void => setTick((t) => t + 1)
  const setTab = (t: Tab): void => {
    setTabState(t)
    savePref('healthTab', t)
  }

  useEffect(() => {
    let live = true
    api.health
      .overview()
      .then((d) => {
        if (!live) return
        setData(d)
        setError(null)
      })
      .catch((e: Error) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [tick])
  // Changes from Claude (MCP) and the minute ticking over (meal times)
  useEffect(() => {
    const off = api.onExternalChange(reload)
    const t = setInterval(reload, 60_000)
    return () => {
      off()
      clearInterval(t)
    }
  }, [])

  /** Run an action, then reload; errors go to the toast. A string the action returns is shown as info. */
  const act = async (fn: () => Promise<unknown>, ok?: string): Promise<void> => {
    try {
      const r = await fn()
      const text = typeof r === 'string' ? r : ok
      if (text) forge.notify({ kind: 'info', text })
    } catch (e) {
      forge.notify({ kind: 'error', text: (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') })
    }
    reload()
  }

  return (
    <div className="view health-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Health</h1>
            <p className="muted">The app decides, you act: tap Done, Skip, or "ate something else".</p>
          </div>
        </header>
        <div className="money-tabs">
          <div className="segmented" role="tablist">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
        </div>
        <div className="today-scroll health-scroll">
          {error && <div className="health-panel danger-text">{error}</div>}
          {data && tab === 'today' && <TodayTab data={data} act={act} />}
          {data && tab === 'log' && <LogTab data={data} act={act} />}
          {data && tab === 'meals' && <MealsTab data={data} act={act} onOpenTask={props.onOpenTask} />}
          {data && tab === 'week' && <WeekTab data={data} />}
          {data && tab === 'weight' && <ProgressTab data={data} act={act} />}
          {data && tab === 'settings' && <SettingsTab data={data} act={act} />}
          <p className="muted health-disclaimer">{HEALTH_DISCLAIMER}</p>
        </div>
      </div>
    </div>
  )
}

type Act = (fn: () => Promise<unknown>, ok?: string) => Promise<void>

// ---------------------------------------------------------------- Today

function TodayTab(props: { data: HealthOverview; act: Act }): React.JSX.Element {
  const { data, act } = props
  const h = data.today
  const w = h.workout
  const [lb, setLb] = useState('')
  return (
    <>
      <section className="health-panel health-workout">
        <div className="health-panel-head">
          <h2>{w.title}</h2>
          <div className="toolbar">
            {w.kind === 'gym' && (
              <button type="button" className="btn ghost" onClick={() => void act(() => api.health.logWorkout({ day: h.date, status: 'skipped' }), 'Skipped. The plan just moves on.')}>
                Skip today
              </button>
            )}
            {(w.kind === 'done' || w.kind === 'skipped') && (
              <button type="button" className="btn ghost" onClick={() => void act(() => api.health.clearWorkout(h.date))}>
                Undo
              </button>
            )}
          </div>
        </div>
        <p className="muted">{w.reason}</p>
        {w.exercises.length > 0 && (
          <ol className="health-exercises">
            {w.exercises.map((e) => (
              <ExerciseRow key={e.exerciseId} ex={e} day={h.date} act={act} canLog={w.kind !== 'skipped'} />
            ))}
          </ol>
        )}
        {w.routine?.notes && <p className="muted small">{w.routine.notes}</p>}
        {w.next && (
          <p className="health-next">
            Next: {WEEKDAY_LABELS[new Date(`${w.next.day}T12:00`).getDay()]} {w.next.day} at {data.settings.gymTime}: <b>{w.next.routineName}</b> ({w.next.focus})
          </p>
        )}
      </section>

      <section className="health-panel">
        <div className="health-panel-head">
          <h2>{h.eatNow ? `Eat now: ${mealLine(h.eatNow)}` : h.nextMeal ? `Next meal ${h.nextMeal.time}: ${mealLine(h.nextMeal)}` : 'Meals today'}</h2>
        </div>
        <ul className="health-meals">
          {h.meals.map((m) => (
            <MealRow key={m.slot} meal={m} day={h.date} act={act} now={h.eatNow?.slot === m.slot} />
          ))}
        </ul>
        <CalorieBar planned={h.calories.planned} target={h.calories.target} protein={h.protein} />
      </section>

      {h.reminders.length > 0 && (
        <section className="health-panel">
          <ul className="health-reminders">
            {h.reminders.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </section>
      )}

      <section className="health-panel">
        <div className="health-panel-head">
          <h2>Weight</h2>
          <form
            className="toolbar"
            onSubmit={(e) => {
              e.preventDefault()
              const v = Number(lb)
              if (!v) return
              void act(async () => {
                const r = await api.health.weighIn(v)
                setLb('')
                return `Weigh-in saved: ${v} lb.${r.calorieChange ? ` ${r.calorieChange}` : ''}`
              })
            }}
          >
            <input type="number" step="0.1" placeholder="lb" value={lb} onChange={(e) => setLb(e.target.value)} className="health-num" aria-label="Today's weight in lb" />
            <button type="submit" className="btn">
              Weigh in
            </button>
          </form>
        </div>
        <p className="muted">{data.weight.summary}</p>
        {data.weight.points.length > 1 && <WeightChart progress={data.weight} range="3m" height={140} />}
      </section>
    </>
  )
}

function ExerciseRow(props: { ex: PlannedExercise; day: string; act: Act; canLog: boolean }): React.JSX.Element {
  const { ex, day, act } = props
  const [editing, setEditing] = useState(false)
  const [sets, setSets] = useState<LoggedSet[]>(() => (ex.logged ?? ex.sets.map((s) => ({ reps: s.reps.max, weight: s.weight }))).map((s) => ({ ...s })))
  return (
    <li className={`health-exercise${ex.done ? ' done' : ''}`}>
      <div className="health-exercise-main">
        <div>
          <b>{ex.name}</b> <span>{ex.text}</span>
          <div className="muted small">
            {ex.why}
            {ex.notes ? ` · ${ex.notes}` : ''}
          </div>
          {ex.logged && (
            <div className="small health-logged">
              Logged: {ex.logged.map((s) => `${s.reps}${s.weight != null ? ` @ ${s.weight} lb` : ''}`).join(', ')}
            </div>
          )}
        </div>
        {props.canLog && (
          <div className="toolbar">
            {ex.done ? (
              <button type="button" className="btn ghost small" onClick={() => void act(() => api.health.unlogExercise(day, ex.exerciseId))}>
                Undo
              </button>
            ) : (
              <button type="button" className="btn primary small" onClick={() => void act(() => api.health.logWorkout({ day, status: 'done', exercises: [{ exercise: ex.exerciseId }] }))}>
                Done
              </button>
            )}
            <button type="button" className="btn ghost small" onClick={() => setEditing((v) => !v)}>
              {editing ? 'Cancel' : 'Edit'}
            </button>
          </div>
        )}
      </div>
      {editing && (
        <form
          className="health-edit-sets"
          onSubmit={(e) => {
            e.preventDefault()
            setEditing(false)
            void act(() => api.health.logWorkout({ day, status: 'done', exercises: [{ exercise: ex.exerciseId, sets }] }))
          }}
        >
          {sets.map((s, i) => (
            <span key={i} className="health-set">
              <input type="number" min={0} value={s.reps} aria-label={`Set ${i + 1} reps`} onChange={(e) => setSets(sets.map((x, j) => (j === i ? { ...x, reps: Number(e.target.value) } : x)))} />
              ×
              <input
                type="number"
                min={0}
                step="2.5"
                placeholder="lb"
                value={s.weight ?? ''}
                aria-label={`Set ${i + 1} weight`}
                onChange={(e) => setSets(sets.map((x, j) => (j === i ? { ...x, weight: e.target.value === '' ? null : Number(e.target.value) } : x)))}
              />
            </span>
          ))}
          <button type="submit" className="btn primary small">
            Save
          </button>
        </form>
      )}
    </li>
  )
}

function MealRow(props: { meal: DayMeal; day: string; act: Act; now: boolean }): React.JSX.Element {
  const { meal: m, day, act } = props
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [kcal, setKcal] = useState('')
  return (
    <li className={`health-meal${props.now ? ' now' : ''}`}>
      <span className="health-meal-time">{m.time}</span>
      <span className="health-meal-name">{mealLine(m)}</span>
      {m.exception ? (
        <button type="button" className="btn ghost small" onClick={() => void act(() => api.health.removeMeal(m.exception!.id))}>
          Undo
        </button>
      ) : (
        <button type="button" className="btn ghost small" onClick={() => setOpen((v) => !v)}>
          Ate something else
        </button>
      )}
      {open && (
        <form
          className="health-meal-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (!text.trim()) return
            setOpen(false)
            void act(() => api.health.logMeal({ day, slot: m.slot, description: text, nutrients: kcal ? { kcal: Number(kcal) } : undefined }))
            setText('')
            setKcal('')
          }}
        >
          <input autoFocus placeholder="e.g. fast food burger" value={text} onChange={(e) => setText(e.target.value)} />
          <input type="number" placeholder="kcal (optional)" value={kcal} onChange={(e) => setKcal(e.target.value)} className="health-num" />
          <button type="submit" className="btn small">
            Log
          </button>
        </form>
      )}
    </li>
  )
}

function CalorieBar(props: { planned: number; target: number; protein: { planned: number; target: number } }): React.JSX.Element {
  const pct = Math.min(100, (props.planned / Math.max(1, props.target)) * 100)
  const under = props.target - props.planned
  return (
    <div className="health-cal">
      <div className="health-bar" title={`${props.planned} of ${props.target} kcal`}>
        <span style={{ width: `${pct}%` }} className={under > 100 ? 'warn' : ''} />
      </div>
      <span className="small">
        {props.planned} / {props.target} kcal{under > 100 ? ` (${under} under target)` : ''} · protein {props.protein.planned} / {props.protein.target} g
      </span>
    </div>
  )
}

// ---------------------------------------------------------------- Log

function LogTab(props: { data: HealthOverview; act: Act }): React.JSX.Element {
  const { data } = props
  const routines = new Map(data.routines.map((r) => [r.id, r]))
  const exercises = new Map(data.exercises.map((e) => [e.id, e]))
  const workouts = [...data.workouts].reverse()
  return (
    <>
      <section className="health-panel">
        <h2>Sessions</h2>
        {workouts.length === 0 && <p className="muted">Nothing logged yet. Tap Done on the Today tab after the gym.</p>}
        <ul className="health-log">
          {workouts.map((w) => (
            <li key={w.id}>
              <b>
                {WEEKDAY_LABELS[new Date(`${w.day}T12:00`).getDay()]} {w.day}
              </b>{' '}
              {w.routineId != null ? routines.get(w.routineId)?.name : 'Workout'} · {w.status === 'skipped' ? 'skipped' : 'done'}
              {w.exercises.length > 0 && (
                <div className="muted small">
                  {w.exercises
                    .map((e) => `${exercises.get(e.exerciseId)?.name ?? '?'} ${e.sets.map((s) => `${s.reps}${s.weight != null ? `@${s.weight}` : ''}`).join('/')}`)
                    .join(' · ')}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
      <section className="health-panel">
        <h2>Rotation</h2>
        <ul className="health-log">
          {data.routines.map((r) => (
            <li key={r.id}>
              <b>
                {r.rotationOrder != null ? `${r.rotationOrder}. ` : ''}
                {r.name}
              </b>{' '}
              {r.focus} · {r.region}
              {r.heavy ? ' · heavy' : ''}
              {r.rotationOrder == null ? ' · not in the rotation' : ''}
              <div className="muted small">{r.exercises.map((e) => e.name).join(', ')}</div>
            </li>
          ))}
        </ul>
        <p className="muted small">Claude adds and changes routines from your dictation (add_routine).</p>
      </section>
    </>
  )
}

// ---------------------------------------------------------------- Meals

function MealsTab(props: { data: HealthOverview; act: Act; onOpenTask: (id: number) => void }): React.JSX.Element {
  const { data, act } = props
  const recipes = new Map(data.recipes.map((r) => [r.id, r]))
  const mine = data.recipes.filter((r) => r.status === 'mine')
  const suggestions = data.suggestions.map((s) => ({ ...s, recipe: recipes.get(s.recipeId)! })).filter((s) => s.recipe)
  const name = (id: number | null | undefined): string => (id != null ? (recipes.get(id)?.name ?? '?') : '—')
  return (
    <>
      <section className="health-panel">
        <div className="health-panel-head">
          <h2>Week of {data.weekStart}</h2>
          <div className="toolbar">
            <select
              value={data.weekMenu.menuId ?? ''}
              onChange={(e) => void act(() => api.health.setWeekMenu(data.weekStart, e.target.value ? Number(e.target.value) : null))}
              aria-label="Menu for the coming week"
            >
              <option value="">Let the app choose</option>
              {data.menus.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
            <button type="button" className="btn" onClick={() => void act(async () => (await api.health.attachTasks(data.weekStart)).message)}>
              Attach to Grocery shopping task
            </button>
          </div>
        </div>
        <p className="muted">{data.weekMenu.reason}</p>
        <div className="health-columns">
          <div>
            <h3>Grocery list</h3>
            {data.grocery.warnings.map((w) => (
              <p key={w} className="danger-text small">
                ⚠ {w}
              </p>
            ))}
            {data.grocery.aisles.map((g) => (
              <div key={g.aisle}>
                <h4>{g.label}</h4>
                <ul className="health-grocery">
                  {g.lines.map((l) => (
                    <li key={l.foodId}>
                      {l.name}: <b>{l.buy}</b> <span className="muted">({l.amount})</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {data.grocery.pantry.length > 0 && (
              <>
                <h4>Check you have</h4>
                <p className="muted small">{data.grocery.pantry.map((l) => l.name).join(', ')}</p>
              </>
            )}
          </div>
          <div>
            <h3>Prep plan</h3>
            <pre className="health-pre">{data.prep.text}</pre>
          </div>
        </div>
      </section>

      <section className="health-panel">
        <h2>Menus (rotation)</h2>
        <div className="health-table-wrap">
          <table className="health-table">
            <thead>
              <tr>
                <th>Menu</th>
                {MEAL_SLOTS.map((s) => (
                  <th key={s}>{MEAL_SLOT_LABELS[s]}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.menus.flatMap((m) =>
                (['workday', 'dayoff'] as const).map((t) => (
                  <tr key={`${m.id}-${t}`} className={data.weekMenu.menuId === m.id ? 'current' : ''}>
                    <td>
                      {t === 'workday' ? <b>{m.name}</b> : null}
                      <div className="muted small">{t === 'workday' ? 'Work days' : 'Days off'}</div>
                    </td>
                    {MEAL_SLOTS.map((s) => (
                      <td key={s}>{name(m.slots[t][s])}</td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {suggestions.length > 0 && (
        <section className="health-panel">
          <h2>Suggestions</h2>
          <p className="muted small">Quick preps (≤ {data.settings.maxActiveCookMinutes} min active) that would fill current gaps. Only "My meals" go into the rotation.</p>
          <ul className="health-recipes">
            {suggestions.map((s) => (
              <li key={s.recipeId}>
                <RecipeLine r={s.recipe} />
                <span className="health-why">{s.why}</span>
                <span className="toolbar">
                  <button type="button" className="btn small" onClick={() => void act(() => api.health.setRecipeStatus(s.recipeId, 'mine'), `${s.recipe.name} added to My meals`)}>
                    Add to my meals
                  </button>
                  <button type="button" className="btn ghost small" onClick={() => void act(() => api.health.setRecipeStatus(s.recipeId, 'rejected'))}>
                    Not for me
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="health-panel">
        <h2>My meals</h2>
        <ul className="health-recipes">
          {mine.map((r) => (
            <li key={r.id}>
              <RecipeLine r={r} />
              {r.tips && <div className="muted small">{r.tips}</div>}
            </li>
          ))}
        </ul>
        <p className="muted small">Claude adds meals from your dictation (add_recipe). Allergens ({data.settings.allergens.join(', ') || 'none'}) are never planned.</p>
      </section>
    </>
  )
}

function RecipeLine(props: { r: RecipeView }): React.JSX.Element {
  const r = props.r
  return (
    <span className="health-recipe">
      <b>{r.name}</b>{' '}
      <span className="muted small">
        {r.slot} · {r.prep === 'batch' ? 'batch prep' : 'fresh'} · {Math.round(r.perPortion.kcal ?? 0)} kcal · {Math.round(r.perPortion.protein ?? 0)} g protein · {r.activeMinutes} min
        {r.tested ? ' · tested' : ' · untested'}
        {r.allergens.length ? ` · ⚠ ${r.allergens.join(', ')}` : ''}
      </span>
    </span>
  )
}

// ---------------------------------------------------------------- Weekly nutrients

function WeekTab(props: { data: HealthOverview }): React.JSX.Element {
  const w = props.data.week
  return (
    <>
      <section className="health-panel">
        <h2>
          Nutrients, {w.from} – {w.to}
        </h2>
        <p className="muted small">Daily average vs target. Planned meals count as eaten unless you logged something else.</p>
        <div className="health-nutrients">
          {w.rows.map((r) => {
            const pct = Math.round(r.ratio * 100)
            return (
              <div key={r.key} className={`health-nutrient${r.flag ? ` ${r.flag}` : ''}`}>
                <span className="health-nutrient-label">{r.label}</span>
                <span className="health-bar" title={`${pct}%`}>
                  <span style={{ width: `${Math.min(100, pct)}%` }} />
                  <i style={{ left: '100%' }} />
                </span>
                <span className="small">
                  {fmtAmount(r.average)} / {fmtAmount(r.target)} {r.unit} ({pct}%){r.flag === 'low' ? ' · low' : r.flag === 'high' ? ' · high' : ''}
                </span>
              </div>
            )
          })}
        </div>
      </section>
      <section className="health-panel">
        <h2>For next week</h2>
        {w.suggestions.length === 0 ? <p className="muted">Nothing consistently low. Keep rotating.</p> : (
          <ul className="health-reminders">
            {w.suggestions.map((s) => (
              <li key={s.text}>{s.text}</li>
            ))}
          </ul>
        )}
        <p>
          Next week ({w.nextWeek.weekStart}): <b>{w.nextWeek.menuName ?? 'no menu'}</b>. <span className="muted">{w.nextWeek.reason}</span>
        </p>
      </section>
      <section className="health-panel">
        <h3>Sources</h3>
        <p className="muted small">
          Targets: {DRI_SOURCE} Calories and protein: your goal (Settings). Food values: USDA FoodData Central (foods marked "usda") or approximate
          USDA/label values (marked "estimate").
        </p>
      </section>
    </>
  )
}

// ---------------------------------------------------------------- Progress (weight, measurements, strength)

type Range = '1m' | '3m' | 'all'

export function WeightChart(props: { progress: WeightProgress; range: Range; height?: number }): React.JSX.Element {
  const p = props.progress
  const W = 640
  const H = props.height ?? 220
  const pad = { l: 36, r: 10, t: 10, b: 20 }
  const last = p.points[p.points.length - 1]?.day ?? new Date().toISOString().slice(0, 10)
  const first = [p.start?.day, p.points[0]?.day].filter((d): d is string => !!d).sort()[0] ?? last
  const from = props.range === 'all' ? first : addDays(last, props.range === '1m' ? -31 : -92)
  const pts = p.points.filter((x) => x.day >= from)
  const band = p.band.filter((x) => x.day >= from)
  const days = (d: string): number => Math.round((Date.parse(`${d}T12:00`) - Date.parse(`${from}T12:00`)) / 86_400_000)
  const span = Math.max(7, days(last))
  const ys = [...pts.map((x) => x.lb), ...band.flatMap((b) => [b.low, b.high]), p.goal]
  const showGoal = p.goal - Math.max(...pts.map((x) => x.lb), 0) < 8
  const yValues = showGoal ? ys : ys.filter((y) => y !== p.goal)
  const lo = Math.floor(Math.min(...yValues) - 1)
  const hi = Math.ceil(Math.max(...yValues) + 1)
  const x = (d: string): number => pad.l + (days(d) / span) * (W - pad.l - pad.r)
  const y = (v: number): number => pad.t + (1 - (v - lo) / Math.max(1, hi - lo)) * (H - pad.t - pad.b)
  const path = (arr: [number, number][]): string => arr.map(([a, b], i) => `${i ? 'L' : 'M'}${a.toFixed(1)},${b.toFixed(1)}`).join(' ')
  const bandPath = band.length > 1 ? `${path(band.map((b) => [x(b.day), y(b.high)]))} ${band.slice().reverse().map((b) => `L${x(b.day).toFixed(1)},${y(b.low).toFixed(1)}`).join(' ')} Z` : ''
  return (
    <svg className="health-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Weight over time">
      {[lo, Math.round((lo + hi) / 2), hi].map((v) => (
        <g key={v}>
          <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} className="grid" />
          <text x={4} y={y(v) + 4} className="axis">
            {v}
          </text>
        </g>
      ))}
      {bandPath && <path d={bandPath} className="band" />}
      {showGoal && (
        <>
          <line x1={pad.l} x2={W - pad.r} y1={y(p.goal)} y2={y(p.goal)} className="goal" />
          <text x={W - pad.r - 4} y={y(p.goal) - 4} textAnchor="end" className="axis">
            goal {p.goal} lb
          </text>
        </>
      )}
      {pts.length > 1 && <path d={path(pts.map((q) => [x(q.day), y(q.trend)]))} className="trend" />}
      {pts.map((q) => (
        <circle key={q.day} cx={x(q.day)} cy={y(q.lb)} r={3} className="dot">
          <title>
            {q.day}: {q.lb} lb (trend {q.trend.toFixed(1)})
          </title>
        </circle>
      ))}
      <text x={pad.l} y={H - 4} className="axis">
        {from}
      </text>
      <text x={W - pad.r} y={H - 4} textAnchor="end" className="axis">
        {last}
      </text>
    </svg>
  )
}

function ProgressTab(props: { data: HealthOverview; act: Act }): React.JSX.Element {
  const { data, act } = props
  const [range, setRangeState] = useState<Range>(() => loadPref<Range>('healthRange', '3m'))
  const setRange = (r: Range): void => {
    setRangeState(r)
    savePref('healthRange', r)
  }
  const [m, setM] = useState<{ waist: string; chest: string; shoulders: string; arms: string }>({ waist: '', chest: '', shoulders: '', arms: '' })
  const p = data.weight
  const targets = data.settings.measurementTargets
  const lastM = data.measurements[data.measurements.length - 1]
  return (
    <>
      <section className="health-panel">
        <div className="health-panel-head">
          <h2>Weight</h2>
          <div className="toolbar">
            {(['1m', '3m', 'all'] as Range[]).map((r) => (
              <button key={r} type="button" className={`chip${range === r ? ' active' : ''}`} onClick={() => setRange(r)}>
                {r === '1m' ? '1 month' : r === '3m' ? '3 months' : 'All'}
              </button>
            ))}
          </div>
        </div>
        <p>
          {p.summary}{' '}
          <span className={`health-status ${p.status}`}>{p.status === 'on-track' ? 'On track' : p.status === 'slow' ? 'Below target pace' : p.status === 'fast' ? 'Above target pace' : ''}</span>
        </p>
        {p.points.length > 0 ? <WeightChart progress={p} range={range} /> : <p className="muted">No weigh-ins yet.</p>}
        <p className="muted small">Dots: weigh-ins · line: 7-day average · shaded: target pace {data.settings.paceMinLb}–{data.settings.paceMaxLb} lb/week from the start · dashed: goal.</p>
        {data.calories.adjustment !== 0 && <p className="small">Weigh-in adjustment in effect: {data.calories.adjustment > 0 ? '+' : ''}{data.calories.adjustment} kcal/day.</p>}
      </section>

      <section className="health-panel">
        <div className="health-panel-head">
          <h2>Measurements</h2>
          <span className="muted small">{lastM ? `Last: ${lastM.day}` : 'Monthly'}</span>
        </div>
        <form
          className="toolbar health-measure"
          onSubmit={(e) => {
            e.preventDefault()
            const n = (v: string): number | null => (v ? Number(v) : null)
            void act(() => api.health.measure({ waist: n(m.waist), chest: n(m.chest), shoulders: n(m.shoulders), arms: n(m.arms) }), 'Measurements saved')
            setM({ waist: '', chest: '', shoulders: '', arms: '' })
          }}
        >
          {(['waist', 'chest', 'shoulders', 'arms'] as const).map((k) => (
            <label key={k}>
              <span className="muted small">
                {k} {targets[k] ? `(goal ${targets[k]}")` : ''}
                {lastM?.[k] ? ` · last ${lastM[k]}"` : ''}
              </span>
              <input type="number" step="0.1" className="health-num" value={m[k]} onChange={(e) => setM({ ...m, [k]: e.target.value })} />
            </label>
          ))}
          <button type="submit" className="btn">
            Save
          </button>
        </form>
      </section>

      <section className="health-panel">
        <h2>Strength</h2>
        <div className="health-table-wrap">
          <table className="health-table">
            <thead>
              <tr>
                <th>Lift</th>
                <th>Latest top set</th>
                <th>Best</th>
                <th>Target</th>
                <th>Progress</th>
              </tr>
            </thead>
            <tbody>
              {data.strength.map((r) => {
                const latest = r.points[r.points.length - 1]
                const best = r.points.reduce((b, x) => Math.max(b, x.weight), 0)
                return (
                  <tr key={r.exerciseId}>
                    <td>{r.name}</td>
                    <td>{latest ? `${latest.weight} lb × ${latest.reps} (${latest.day})` : '—'}</td>
                    <td>{best ? `${best} lb` : '—'}</td>
                    <td>{r.target ? `${r.target.weight} lb × ${r.target.reps} (${r.target.ratio}× BW${r.target.note ? `, ${r.target.note}` : ''})` : '—'}</td>
                    <td>{r.target?.weight && best ? `${Math.round((best / r.target.weight) * 100)}%` : '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  )
}

// ---------------------------------------------------------------- Settings

function SettingsTab(props: { data: HealthOverview; act: Act }): React.JSX.Element {
  const { data, act } = props
  const s = data.settings
  const save = (patch: Partial<HealthSettings>): void => void act(() => api.health.updateSettings(patch))
  const [hasKey, setHasKey] = useState<boolean | null>(null)
  const [key, setKey] = useState('')
  useEffect(() => {
    api.health.usdaKeyStatus().then((r) => setHasKey(r.hasKey), () => setHasKey(false))
  }, [])
  const foods = useMemo(() => [...data.foods].sort((a, b) => a.name.localeCompare(b.name)), [data.foods])
  const days = (field: 'gymDays' | 'workDays', disabled = false): React.JSX.Element => (
    <span className="health-days">
      {WEEKDAY_LABELS.map((d, i) => (
        <label key={d}>
          <input
            type="checkbox"
            disabled={disabled}
            checked={s[field].includes(i)}
            onChange={(e) => save({ [field]: e.target.checked ? [...s[field], i] : s[field].filter((x) => x !== i) })}
          />
          {d}
        </label>
      ))}
    </span>
  )
  return (
    <>
      <section className="health-panel">
        <h2>You</h2>
        <div className="health-form">
          <Num label="Age" value={s.age} onSave={(v) => save({ age: v })} nullable />
          <label>
            <span>Sex</span>
            <select value={s.sex} onChange={(e) => save({ sex: e.target.value as 'male' | 'female' })}>
              <option value="male">Male</option>
              <option value="female">Female</option>
            </select>
          </label>
          <Num label="Height (in)" value={s.heightIn} onSave={(v) => v && save({ heightIn: v })} />
          <Num label="Start weight (lb)" value={s.startWeightLb} onSave={(v) => v && save({ startWeightLb: v })} />
          <label>
            <span>Start date</span>
            <input type="date" value={s.startDate ?? ''} onChange={(e) => save({ startDate: e.target.value || null })} />
          </label>
          <Num label="Goal weight (lb)" value={s.goalWeightLb} onSave={(v) => v && save({ goalWeightLb: v })} />
          <Num label="Gain pace min (lb/wk)" value={s.paceMinLb} onSave={(v) => v != null && save({ paceMinLb: v })} step={0.05} />
          <Num label="Gain pace max (lb/wk)" value={s.paceMaxLb} onSave={(v) => v != null && save({ paceMaxLb: v })} step={0.05} />
        </div>
      </section>

      <section className="health-panel">
        <h2>Food targets</h2>
        <div className="health-form">
          <Num label="Calories (blank = formula)" value={s.calorieTarget} onSave={(v) => save({ calorieTarget: v })} nullable />
          <Num label="Surplus (kcal)" value={s.surplusKcal} onSave={(v) => v != null && save({ surplusKcal: v })} />
          <Num label="Activity factor" value={s.activityFactor} onSave={(v) => v && save({ activityFactor: v })} step={0.05} />
          <Num label="Protein g (blank = per lb)" value={s.proteinTarget} onSave={(v) => save({ proteinTarget: v })} nullable />
          <Num label="Protein g per lb" value={s.proteinPerLb} onSave={(v) => v && save({ proteinPerLb: v })} step={0.05} />
          <label>
            <span>Allergies (never planned)</span>
            <input
              type="text"
              defaultValue={s.allergens.join(', ')}
              key={s.allergens.join(',')}
              onBlur={(e) => save({ allergens: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })}
            />
          </label>
          <Num label="Max active cook time (min)" value={s.maxActiveCookMinutes} onSave={(v) => v && save({ maxActiveCookMinutes: v })} />
        </div>
        <p className="small">
          In use: <b>{data.calories.kcal} kcal</b>, <b>{data.calories.protein} g protein</b>. <span className="muted">{data.calories.formula}</span>
        </p>
      </section>

      <section className="health-panel">
        <h2>Gym</h2>
        <div className="health-form">
          <label>
            <span>Gym days</span>
            {days('gymDays')}
          </label>
          <label>
            <span>Work days{data.workDaysSource === 'day-job' ? ' (from the day-job setting)' : ''}</span>
            {days('workDays', data.workDaysSource === 'day-job')}
          </label>
          <label>
            <span>Gym time</span>
            <input type="time" value={s.gymTime} onChange={(e) => e.target.value && save({ gymTime: e.target.value })} />
          </label>
          <Num label="Rest days, targeted muscle" value={s.restPrimaryDays} onSave={(v) => v != null && save({ restPrimaryDays: v })} />
          <Num label="Rest days, worked as secondary" value={s.restSecondaryDays} onSave={(v) => v != null && save({ restSecondaryDays: v })} />
          <Num label="Min days between heavy days" value={s.heavyMinGapDays} onSave={(v) => v != null && save({ heavyMinGapDays: v })} />
          <label className="health-check">
            <input type="checkbox" checked={s.allowUpperLowerBackToBack} onChange={(e) => save({ allowUpperLowerBackToBack: e.target.checked })} />
            Back-to-back heavy days OK when upper/legs alternate
          </label>
          <label className="health-check">
            <input type="checkbox" checked={s.strictOrder} onChange={(e) => save({ strictOrder: e.target.checked })} />
            Keep the routine order (A → B → C)
          </label>
          <Num label="Deload %" value={s.deloadPercent} onSave={(v) => v != null && save({ deloadPercent: v })} />
        </div>
      </section>

      <section className="health-panel">
        <h2>Meals + prep</h2>
        <div className="health-table-wrap">
          <table className="health-table">
            <thead>
              <tr>
                <th />
                {MEAL_SLOTS.map((m) => (
                  <th key={m}>{MEAL_SLOT_LABELS[m]}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(['workday', 'dayoff'] as const).map((t) => (
                <tr key={t}>
                  <td>{t === 'workday' ? 'Work days' : 'Days off'}</td>
                  {MEAL_SLOTS.map((m: MealSlot) => (
                    <td key={m}>
                      <input
                        type="time"
                        value={s.mealTimes[t][m]}
                        onChange={(e) => e.target.value && save({ mealTimes: { ...s.mealTimes, [t]: { ...s.mealTimes[t], [m]: e.target.value } } })}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="health-form">
          <label className="health-check">
            <input type="checkbox" checked={s.eatReminders} onChange={(e) => save({ eatReminders: e.target.checked })} />
            "Eat now" desktop notifications at meal times
          </label>
          <label>
            <span>Prep day</span>
            <select value={s.prepDay} onChange={(e) => save({ prepDay: Number(e.target.value) })}>
              {WEEKDAY_LABELS.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>Freezer → fridge reminder</span>
            <select value={s.thawDay} onChange={(e) => save({ thawDay: Number(e.target.value) })}>
              {WEEKDAY_LABELS.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          </label>
          <Num label="Fridge days (food safety)" value={s.fridgeDays} onSave={(v) => v && save({ fridgeDays: v })} />
          <Num label="Grocery shopping task #" value={s.groceryTaskId} onSave={(v) => save({ groceryTaskId: v })} nullable />
          <Num label="Meal prep task #" value={s.mealPrepTaskId} onSave={(v) => save({ mealPrepTaskId: v })} nullable />
        </div>
      </section>

      <section className="health-panel">
        <h2>USDA FoodData Central</h2>
        <p className="muted small">
          Free API key from api.data.gov. Saved in Windows Credential Manager only. Results are cached locally. Without a key the built-in estimates are used.
        </p>
        <div className="toolbar">
          {hasKey ? (
            <>
              <span>Key saved.</span>
              <button type="button" className="btn ghost" onClick={() => void act(async () => void setHasKey((await api.health.removeUsdaKey()).hasKey))}>
                Remove key
              </button>
            </>
          ) : (
            <form
              className="toolbar"
              onSubmit={(e) => {
                e.preventDefault()
                void act(async () => {
                  setHasKey((await api.health.setUsdaKey(key)).hasKey)
                  setKey('')
                  return 'Key saved'
                })
              }}
            >
              <input type="password" placeholder="FoodData Central API key" value={key} onChange={(e) => setKey(e.target.value)} className="video-key" />
              <button type="submit" className="btn">
                Save key
              </button>
            </form>
          )}
        </div>
        <div className="health-table-wrap">
          <table className="health-table">
            <thead>
              <tr>
                <th>Food</th>
                <th>Serving</th>
                <th>kcal</th>
                <th>Protein</th>
                <th>Source</th>
                <th>Aisle</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {foods.map((f) => (
                <tr key={f.id}>
                  <td>{f.name}</td>
                  <td>
                    {fmtAmount(f.unitQty)} {f.unit}
                  </td>
                  <td>{Math.round(f.nutrients.kcal ?? 0)}</td>
                  <td>{fmtAmount(f.nutrients.protein ?? 0)} g</td>
                  <td>{f.source}</td>
                  <td>{AISLE_LABELS[f.aisle]}</td>
                  <td>
                    {hasKey && f.grams ? (
                      <button type="button" className="btn ghost small" onClick={() => void act(() => api.health.refreshFood(f.id), `${f.name} updated from USDA`)}>
                        Refresh from USDA
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted small">Nutrients tracked: {[...NUTRIENT_BY_KEY.values()].map((n) => n.label).join(', ')}.</p>
      </section>
    </>
  )
}

function Num(props: { label: string; value: number | null; onSave: (v: number | null) => void; nullable?: boolean; step?: number }): React.JSX.Element {
  return (
    <label>
      <span>{props.label}</span>
      <input
        type="number"
        step={props.step ?? 1}
        defaultValue={props.value ?? ''}
        key={String(props.value)}
        className="health-num"
        onBlur={(e) => {
          const raw = e.target.value.trim()
          if (raw === '') {
            if (props.nullable && props.value !== null) props.onSave(null)
            return
          }
          const v = Number(raw)
          if (Number.isFinite(v) && v !== props.value) props.onSave(v)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
      />
    </label>
  )
}
