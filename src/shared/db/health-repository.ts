// HealthRepository (Forge #202): the Health autopilot's reads/writes and rules. The pure planning
// rules live in health.ts; this loads the data, calls them, and stores what Matt (or Claude) logs.
// The app and the MCP server both use it, so they behave the same.
import type { DatabaseSync } from 'node:sqlite'
import type { Assignee } from './model.ts'
import { addDays, daysBetween, isValidDate, toLocalDateString } from './dates.ts'
import type { TaskRepository } from './repository.ts'
import {
  AISLES,
  HEALTH_DAY_JOB_SETTINGS_KEY,
  DEFAULT_HEALTH_SETTINGS,
  HEALTH_CALORIE_ADJUST_KEY,
  HEALTH_DISCLAIMER,
  HEALTH_GROCERY_ITEMS_KEY,
  HEALTH_SEEDED_KEY,
  HEALTH_SETTINGS_KEY,
  HEALTH_WEIGHINS_IMPORTED_KEY,
  MEAL_SLOTS,
  RECIPE_SLOTS,
  SET_SCHEMES,
  calorieTargets,
  chooseMenu,
  cleanNutrients,
  dailyTargets,
  dayIntake,
  dayMeals,
  dayType,
  eatNowAt,
  estimateMeal,
  foodAllergens,
  groceryList,
  mealLine,
  normMuscle,
  normalizeSettings,
  nutrientRows,
  parseWeighInNotes,
  planWorkout,
  prepPlan,
  recipeView,
  reviewCalories,
  suggestFixes,
  upcomingWeekStart,
  weekContainers,
  weekDays,
  weekStartFor,
  weightProgress,
  type Aisle,
  type CalorieTargets,
  type Exercise,
  type FixSuggestion,
  type Food,
  type GroceryList,
  type HealthSettings,
  type HealthToday,
  type LoggedSet,
  type MealLogEntry,
  type MealSlot,
  type Measurement,
  type Menu,
  type Nutrients,
  type NutrientKey,
  type NutrientRow,
  type PrepPlan,
  type Recipe,
  type RecipeSlot,
  type RecipeStatus,
  type RecipeView,
  type RepRange,
  type Routine,
  type RoutineRegion,
  type SetScheme,
  type StrengthRow,
  type WeighIn,
  type WeightProgress,
  type Workout,
  type WorkoutPlan
} from './health.ts'
import { SEED_EXERCISES, SEED_FOODS, SEED_MENUS, SEED_RECIPES, SEED_ROUTINES, SEED_SETTINGS } from './health-seed.ts'

export class HealthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HealthError'
  }
}

export interface AddExerciseInput {
  name: string
  primary: string[]
  secondary?: string[]
  heavyCompound?: boolean
  bodyweight?: boolean
  notes?: string
}

export interface AddRoutineInput {
  name: string
  focus?: string
  /** Target muscles; default = the exercises' primary muscles */
  muscles?: string[]
  region?: RoutineRegion
  /** Position in the rotation; null = reference only. Default: the end of the rotation */
  rotationOrder?: number | null
  notes?: string
  exercises: { exercise: string; scheme?: SetScheme; ranges: RepRange[] | string; increment?: number; notes?: string }[]
  /** Replace an existing routine with the same name */
  replace?: boolean
}

export interface AddFoodInput {
  name: string
  aisle?: Aisle
  unitQty?: number
  unit?: string
  grams?: number | null
  purchaseUnit?: string
  servingsPerPurchase?: number
  pantry?: boolean
  nutrients: Nutrients
  allergens?: string[]
}

export interface AddRecipeInput {
  name: string
  slot: RecipeSlot
  prep?: 'batch' | 'fresh'
  /** Food names (or ids) with servings per portion */
  ingredients: { food: string | number; servings: number }[]
  status?: RecipeStatus
  tested?: boolean
  packable?: boolean
  activeMinutes?: number
  totalMinutes?: number
  fridgeDays?: number
  freezerOk?: boolean
  tips?: string
  replace?: boolean
}

export interface LogWorkoutInput {
  day?: string
  status: 'done' | 'skipped'
  /** Default: today's planned routine */
  routineId?: number | null
  /** Logged exercises (by id or name). Done without sets = done as planned (every set at the top of its range) */
  exercises?: { exercise: string | number; sets?: LoggedSet[] }[]
  note?: string
}

export interface WeeklyCheck {
  from: string
  to: string
  days: { day: string; nutrients: Nutrients; exceptions: number }[]
  rows: NutrientRow[]
  targets: Nutrients
  low: NutrientKey[]
  suggestions: FixSuggestion[]
  nextWeek: { weekStart: string; menuId: number | null; menuName: string | null; reason: string }
  calories: CalorieTargets
  disclaimer: string
  text: string
}

interface ExerciseRow {
  id: number
  name: string
  primary_muscles: string
  secondary_muscles: string
  heavy_compound: number
  bodyweight: number
  notes: string
}
interface FoodRow {
  id: number
  name: string
  aisle: string
  unit_qty: number
  unit: string
  grams: number | null
  purchase_unit: string
  servings_per_purchase: number
  pantry: number
  nutrients: string
  allergens: string
  fdc_id: number | null
  source: Food['source']
  updated_at: string
}
interface RecipeRow {
  id: number
  name: string
  slot: RecipeSlot
  prep: 'batch' | 'fresh'
  ingredients: string
  status: RecipeStatus
  tested: number
  packable: number
  active_minutes: number
  total_minutes: number
  fridge_days: number
  freezer_ok: number
  tips: string
  created_at: string
}

const list = (s: string): string[] => s.split(',').map(normMuscle).filter(Boolean)
const join = (a: string[]): string => [...new Set(a.map(normMuscle).filter(Boolean))].join(',')

/** "4-6, 6-8" / "3x10-15" / "12/10/8/6" → ranges */
export function parseRanges(raw: RepRange[] | string): RepRange[] {
  if (Array.isArray(raw)) {
    const out = raw.filter((r) => r && Number.isFinite(r.min) && Number.isFinite(r.max) && r.min > 0 && r.max >= r.min)
    if (!out.length) throw new HealthError('Give at least one set (min/max reps)')
    return out.map((r) => ({ min: Math.round(r.min), max: Math.round(r.max) }))
  }
  const s = raw.replace(/[–—]/g, '-').replace(/\s+/g, '')
  const m = /^(\d+)[x×](\d+)(?:-(\d+))?$/i.exec(s)
  if (m) {
    const min = Number(m[2])
    return Array.from({ length: Number(m[1]) }, () => ({ min, max: Number(m[3] ?? m[2]) }))
  }
  const parts = s.split(/[,/]/).filter(Boolean)
  const out = parts.map((p) => {
    const [a, b] = p.split('-').map(Number)
    return { min: a, max: Number.isFinite(b) ? b : a }
  })
  if (!out.length || out.some((r) => !Number.isFinite(r.min) || r.min <= 0 || r.max < r.min)) {
    throw new HealthError(`Couldn't read the sets "${raw}" (try "4-6, 6-8" or "3x10-15")`)
  }
  return out
}

export class HealthRepository {
  private readonly db: DatabaseSync
  private readonly now: () => Date

  constructor(db: DatabaseSync, opts: { now?: () => Date; seed?: boolean } = {}) {
    this.db = db
    this.now = opts.now ?? (() => new Date())
    if (opts.seed !== false) this.ensureSeeded()
  }

  private today(): string {
    return toLocalDateString(this.now())
  }
  private iso(): string {
    return this.now().toISOString()
  }

  // ------------------------------------------------------------ settings

  private getSetting(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
    return r?.value ?? null
  }
  private setSetting(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
    else this.db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }
  private getJson<T>(key: string, fallback: T): T {
    const v = this.getSetting(key)
    if (v == null) return fallback
    try {
      return JSON.parse(v) as T
    } catch {
      return fallback
    }
  }

  /** Stored settings (what the Settings form edits). */
  getStoredSettings(): HealthSettings {
    return normalizeSettings(this.getJson<unknown>(HEALTH_SETTINGS_KEY, {}))
  }

  /** Settings in effect: the day-job work days (Forge #198) win over Health's own when that feature is set up. */
  getSettings(): HealthSettings {
    const s = this.getStoredSettings()
    const dj = this.getJson<{ workDays?: unknown } | null>(HEALTH_DAY_JOB_SETTINGS_KEY, null)
    if (dj && Array.isArray(dj.workDays) && dj.workDays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      s.workDays = [...new Set(dj.workDays as number[])].sort()
    }
    return s
  }

  workDaysSource(): 'day-job' | 'health' {
    const dj = this.getJson<{ workDays?: unknown } | null>(HEALTH_DAY_JOB_SETTINGS_KEY, null)
    return dj && Array.isArray(dj.workDays) ? 'day-job' : 'health'
  }

  updateSettings(patch: Partial<HealthSettings>): HealthSettings {
    const next = normalizeSettings({ ...this.getStoredSettings(), ...patch })
    this.setSetting(HEALTH_SETTINGS_KEY, JSON.stringify(next))
    return this.getSettings()
  }

  // ------------------------------------------------------------ seed

  /** First run: Matt's plan (exercises, routines, foods, meals, menus, settings). Runs once. */
  ensureSeeded(): void {
    if (this.getSetting(HEALTH_SEEDED_KEY)) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.getSetting(HEALTH_SEEDED_KEY)) {
        this.db.exec('COMMIT')
        return
      }
      const now = this.iso()
      const ex = this.db.prepare(
        'INSERT OR IGNORE INTO health_exercises (name, primary_muscles, secondary_muscles, heavy_compound, bodyweight, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      for (const e of SEED_EXERCISES) ex.run(e.name, join(e.primary), join(e.secondary), e.heavyCompound ? 1 : 0, e.bodyweight ? 1 : 0, now)
      for (const r of SEED_ROUTINES) {
        this.insertRoutine({ ...r, exercises: r.exercises.map((x) => ({ exercise: x.name, scheme: x.scheme, ranges: x.ranges, increment: x.increment, notes: x.notes })) }, now)
      }
      const food = this.db.prepare(
        `INSERT OR IGNORE INTO health_foods (name, aisle, unit_qty, unit, grams, purchase_unit, servings_per_purchase, pantry, nutrients, allergens, source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'estimate', ?)`
      )
      for (const f of SEED_FOODS) {
        food.run(f.name, f.aisle, f.unitQty, f.unit, f.grams, f.purchaseUnit, f.servingsPerPurchase, f.pantry ? 1 : 0, JSON.stringify(f.nutrients), join(f.allergens ?? []), now)
      }
      for (const r of SEED_RECIPES) {
        this.insertRecipe(
          {
            name: r.name,
            slot: r.slot,
            prep: r.prep,
            status: r.status,
            tested: r.tested,
            packable: r.packable,
            activeMinutes: r.activeMinutes,
            totalMinutes: r.totalMinutes,
            fridgeDays: r.fridgeDays,
            freezerOk: r.freezerOk,
            tips: r.tips,
            ingredients: r.ingredients.map(([food, servings]) => ({ food, servings }))
          },
          now,
          false
        )
      }
      SEED_MENUS.forEach((m, i) => {
        const slots = { workday: this.slotIds(m.workday), dayoff: this.slotIds(m.dayoff) }
        this.db.prepare('INSERT OR IGNORE INTO health_menus (name, slots, active, sort_order) VALUES (?, ?, 1, ?)').run(m.name, JSON.stringify(slots), i)
      })
      if (this.getSetting(HEALTH_SETTINGS_KEY) == null) {
        this.setSetting(HEALTH_SETTINGS_KEY, JSON.stringify(normalizeSettings({ ...DEFAULT_HEALTH_SETTINGS, ...SEED_SETTINGS })))
      }
      this.setSetting(HEALTH_SEEDED_KEY, now)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private slotIds(names: Record<string, string>): Partial<Record<MealSlot, number | null>> {
    const out: Partial<Record<MealSlot, number | null>> = {}
    for (const s of MEAL_SLOTS) {
      const name = names[s]
      if (!name) continue
      const r = this.db.prepare('SELECT id FROM health_recipes WHERE name = ?').get(name) as { id: number } | undefined
      out[s] = r?.id ?? null
    }
    return out
  }

  // ------------------------------------------------------------ exercises + routines

  listExercises(): Exercise[] {
    const rows = this.db.prepare('SELECT * FROM health_exercises ORDER BY name').all() as unknown as ExerciseRow[]
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      primary: list(r.primary_muscles),
      secondary: list(r.secondary_muscles),
      heavyCompound: !!r.heavy_compound,
      bodyweight: !!r.bodyweight,
      notes: r.notes
    }))
  }

  private exerciseId(ref: string | number): number {
    const row = (
      typeof ref === 'number'
        ? this.db.prepare('SELECT id FROM health_exercises WHERE id = ?').get(ref)
        : this.db.prepare('SELECT id FROM health_exercises WHERE name = ?').get(ref.trim())
    ) as { id: number } | undefined
    if (!row) throw new HealthError(`No exercise "${ref}". Add it first (add_exercise).`)
    return row.id
  }

  /** Add an exercise, or update the one with the same name. */
  addExercise(input: AddExerciseInput): Exercise {
    const name = input.name?.trim()
    if (!name) throw new HealthError('Exercise name is required')
    if (!input.primary?.length) throw new HealthError('Give at least one primary muscle group')
    this.db
      .prepare(
        `INSERT INTO health_exercises (name, primary_muscles, secondary_muscles, heavy_compound, bodyweight, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET primary_muscles = excluded.primary_muscles, secondary_muscles = excluded.secondary_muscles,
           heavy_compound = excluded.heavy_compound, bodyweight = excluded.bodyweight, notes = excluded.notes`
      )
      .run(name, join(input.primary), join(input.secondary ?? []), input.heavyCompound ? 1 : 0, input.bodyweight ? 1 : 0, input.notes ?? '', this.iso())
    return this.listExercises().find((e) => e.name.toLowerCase() === name.toLowerCase())!
  }

  listRoutines(): Routine[] {
    const exercises = new Map(this.listExercises().map((e) => [e.id, e]))
    const rows = this.db.prepare('SELECT * FROM health_routines ORDER BY rotation_order IS NULL, rotation_order, name').all() as unknown as {
      id: number
      name: string
      focus: string
      muscles: string
      region: RoutineRegion
      rotation_order: number | null
      notes: string
    }[]
    const items = this.db.prepare('SELECT * FROM health_routine_exercises ORDER BY routine_id, position').all() as unknown as {
      routine_id: number
      exercise_id: number
      scheme: SetScheme
      ranges: string
      increment: number
      notes: string
    }[]
    return rows.map((r) => {
      const exs = items
        .filter((i) => i.routine_id === r.id)
        .map((i) => ({
          exerciseId: i.exercise_id,
          name: exercises.get(i.exercise_id)?.name ?? '?',
          scheme: i.scheme,
          ranges: JSON.parse(i.ranges) as RepRange[],
          increment: i.increment,
          notes: i.notes
        }))
      return {
        id: r.id,
        name: r.name,
        focus: r.focus,
        muscles: list(r.muscles),
        region: r.region,
        heavy: exs.some((e) => exercises.get(e.exerciseId)?.heavyCompound),
        rotationOrder: r.rotation_order,
        notes: r.notes,
        exercises: exs
      }
    })
  }

  private insertRoutine(input: AddRoutineInput, now: string): number {
    const name = input.name?.trim()
    if (!name) throw new HealthError('Routine name is required')
    if (!input.exercises?.length) throw new HealthError('A routine needs at least one exercise')
    const items = input.exercises.map((x) => {
      const scheme = x.scheme ?? 'straight'
      if (!(SET_SCHEMES as readonly string[]).includes(scheme)) throw new HealthError(`Unknown set scheme "${scheme}"`)
      return { id: this.exerciseId(x.exercise), scheme, ranges: parseRanges(x.ranges), increment: x.increment ?? 5, notes: x.notes ?? '' }
    })
    const exById = new Map(this.listExercises().map((e) => [e.id, e]))
    const muscles = input.muscles?.length ? input.muscles : items.flatMap((i) => exById.get(i.id)?.primary ?? []).filter((m) => m !== 'abs')
    let rotation = input.rotationOrder
    if (rotation === undefined) {
      const max = this.db.prepare('SELECT MAX(rotation_order) AS m FROM health_routines').get() as { m: number | null }
      rotation = (max.m ?? 0) + 1
    }
    const existing = this.db.prepare('SELECT id FROM health_routines WHERE name = ?').get(name) as { id: number } | undefined
    if (existing && !input.replace) throw new HealthError(`A routine named "${name}" already exists (pass replace to overwrite it)`)
    let id: number
    if (existing) {
      id = existing.id
      this.db
        .prepare('UPDATE health_routines SET focus = ?, muscles = ?, region = ?, rotation_order = ?, notes = ? WHERE id = ?')
        .run(input.focus ?? '', join(muscles), input.region ?? 'full', rotation, input.notes ?? '', id)
      this.db.prepare('DELETE FROM health_routine_exercises WHERE routine_id = ?').run(id)
    } else {
      id = Number(
        this.db
          .prepare('INSERT INTO health_routines (name, focus, muscles, region, rotation_order, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(name, input.focus ?? '', join(muscles), input.region ?? 'full', rotation, input.notes ?? '', now).lastInsertRowid
      )
    }
    const ins = this.db.prepare('INSERT INTO health_routine_exercises (routine_id, position, exercise_id, scheme, ranges, increment, notes) VALUES (?, ?, ?, ?, ?, ?, ?)')
    items.forEach((it, i) => ins.run(id, i, it.id, it.scheme, JSON.stringify(it.ranges), it.increment, it.notes))
    return id
  }

  addRoutine(input: AddRoutineInput): Routine {
    if (input.region && !['upper', 'lower', 'full', 'core'].includes(input.region)) throw new HealthError('region must be upper, lower, full or core')
    const id = this.tx(() => this.insertRoutine(input, this.iso()))
    return this.listRoutines().find((r) => r.id === id)!
  }

  /** Change a routine's place in the rotation (null takes it out). */
  setRotation(routineId: number, rotationOrder: number | null): Routine {
    const r = this.db.prepare('UPDATE health_routines SET rotation_order = ? WHERE id = ?').run(rotationOrder, routineId)
    if (!r.changes) throw new HealthError(`Routine ${routineId} not found`)
    return this.listRoutines().find((x) => x.id === routineId)!
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  // ------------------------------------------------------------ workouts

  listWorkouts(from?: string, to?: string): Workout[] {
    const rows = this.db
      .prepare('SELECT * FROM health_workouts WHERE day >= ? AND day <= ? ORDER BY day')
      .all(from ?? '0000-01-01', to ?? '9999-12-31') as unknown as { id: number; day: string; routine_id: number | null; status: 'done' | 'skipped'; note: string; created_at: string }[]
    const sets = this.db.prepare('SELECT * FROM health_workout_sets').all() as unknown as { workout_id: number; exercise_id: number; sets: string }[]
    return rows.map((r) => ({
      id: r.id,
      day: r.day,
      routineId: r.routine_id,
      status: r.status,
      note: r.note,
      createdAt: r.created_at,
      exercises: sets.filter((s) => s.workout_id === r.id).map((s) => ({ exerciseId: s.exercise_id, sets: JSON.parse(s.sets) as LoggedSet[] }))
    }))
  }

  /** The "Today's workout" card for a day (default today). */
  getWorkoutPlan(day: string = this.today()): WorkoutPlan {
    return planWorkout({ day, settings: this.getSettings(), routines: this.listRoutines(), exercises: this.listExercises(), workouts: this.listWorkouts() })
  }

  /**
   * Log a session: Done (all or some exercises; sets optional = done as planned) or Skipped. Logging
   * Done on a day that already has a session adds/replaces those exercises.
   */
  logWorkout(input: LogWorkoutInput): WorkoutPlan {
    const day = input.day ?? this.today()
    if (!isValidDate(day)) throw new HealthError(`Invalid date "${day}"`)
    if (input.status !== 'done' && input.status !== 'skipped') throw new HealthError("status must be 'done' or 'skipped'")
    const plan = this.getWorkoutPlan(day)
    const routineId = input.routineId !== undefined ? input.routineId : (plan.routine?.id ?? null)
    if (routineId != null && !this.listRoutines().some((r) => r.id === routineId)) throw new HealthError(`Routine ${routineId} not found`)
    this.tx(() => {
      const now = this.iso()
      const existing = this.db.prepare('SELECT id, status FROM health_workouts WHERE day = ?').get(day) as { id: number; status: string } | undefined
      let id: number
      if (existing) {
        id = existing.id
        this.db
          .prepare('UPDATE health_workouts SET status = ?, routine_id = ?, note = COALESCE(?, note), updated_at = ? WHERE id = ?')
          .run(input.status, routineId, input.note ?? null, now, id)
        if (input.status === 'skipped') this.db.prepare('DELETE FROM health_workout_sets WHERE workout_id = ?').run(id)
      } else {
        id = Number(
          this.db
            .prepare('INSERT INTO health_workouts (day, routine_id, status, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(day, routineId, input.status, input.note ?? '', now, now).lastInsertRowid
        )
      }
      if (input.status === 'done') {
        const routine = this.listRoutines().find((r) => r.id === routineId)
        // Plan for this routine on this day (to fill in "done as planned")
        const planned = plan.routine?.id === routineId ? plan.exercises : []
        const wanted: { exercise: string | number; sets?: LoggedSet[] }[] = input.exercises ?? (routine ? routine.exercises.map((e) => ({ exercise: e.exerciseId })) : [])
        const put = this.db.prepare(
          'INSERT INTO health_workout_sets (workout_id, exercise_id, sets) VALUES (?, ?, ?) ON CONFLICT(workout_id, exercise_id) DO UPDATE SET sets = excluded.sets'
        )
        for (const w of wanted) {
          const exId = this.exerciseId(w.exercise)
          let sets = w.sets
          if (!sets?.length) {
            const p = planned.find((x) => x.exerciseId === exId)
            const re = routine?.exercises.find((x) => x.exerciseId === exId)
            const ranges = p ? p.sets.map((s) => s.reps) : (re?.ranges ?? [{ min: 1, max: 1 }])
            sets = ranges.map((r, i) => ({ reps: r.max, weight: p?.sets[i]?.weight ?? null }))
          }
          const clean = sets.map((s) => {
            if (!Number.isFinite(s.reps) || s.reps < 0) throw new HealthError('Reps must be a number ≥ 0')
            if (s.weight != null && (!Number.isFinite(s.weight) || s.weight < 0)) throw new HealthError('Weight must be a number ≥ 0')
            return { reps: Math.round(s.reps), weight: s.weight ?? null }
          })
          put.run(id, exId, JSON.stringify(clean))
        }
      }
    })
    return this.getWorkoutPlan(day)
  }

  /** Undo a day's log (Done or Skipped). */
  clearWorkout(day: string): WorkoutPlan {
    this.db.prepare('DELETE FROM health_workouts WHERE day = ?').run(day)
    return this.getWorkoutPlan(day)
  }

  /** Remove one exercise from a day's log (undo its Done). */
  unlogExercise(day: string, exerciseId: number): WorkoutPlan {
    const w = this.db.prepare('SELECT id FROM health_workouts WHERE day = ?').get(day) as { id: number } | undefined
    if (w) {
      this.db.prepare('DELETE FROM health_workout_sets WHERE workout_id = ? AND exercise_id = ?').run(w.id, exerciseId)
      const left = this.db.prepare('SELECT COUNT(*) AS n FROM health_workout_sets WHERE workout_id = ?').get(w.id) as { n: number }
      if (!left.n) this.db.prepare('DELETE FROM health_workouts WHERE id = ?').run(w.id)
    }
    return this.getWorkoutPlan(day)
  }

  /** Top-set weight over time per exercise, with the bodyweight-ratio targets. */
  strengthProgress(): StrengthRow[] {
    const s = this.getSettings()
    const bw = this.latestWeight() ?? s.startWeightLb
    const exercises = this.listExercises()
    const workouts = this.listWorkouts().filter((w) => w.status === 'done')
    const rows: StrengthRow[] = []
    for (const ex of exercises) {
      const points = workouts.flatMap((w) => {
        const e = w.exercises.find((x) => x.exerciseId === ex.id)
        const top = e?.sets.reduce<LoggedSet | null>((best, set) => (set.weight != null && (!best || set.weight > (best.weight ?? 0)) ? set : best), null)
        return top && top.weight != null ? [{ day: w.day, weight: top.weight, reps: top.reps }] : []
      })
      const t = s.strengthTargets.find((x) => x.exercise.toLowerCase() === ex.name.toLowerCase())
      if (!points.length && !t) continue
      rows.push({
        exerciseId: ex.id,
        name: ex.name,
        points,
        target: t ? { ratio: t.ratio, reps: t.reps, weight: Math.round((t.ratio * bw) / 5) * 5, note: t.note } : null
      })
    }
    return rows
  }

  // ------------------------------------------------------------ foods + recipes + menus

  listFoods(): Food[] {
    const rows = this.db.prepare('SELECT * FROM health_foods ORDER BY name').all() as unknown as FoodRow[]
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      aisle: ((AISLES as readonly string[]).includes(r.aisle) ? r.aisle : 'other') as Aisle,
      unitQty: r.unit_qty,
      unit: r.unit,
      grams: r.grams,
      purchaseUnit: r.purchase_unit,
      servingsPerPurchase: r.servings_per_purchase,
      pantry: !!r.pantry,
      nutrients: cleanNutrients(JSON.parse(r.nutrients)),
      allergens: list(r.allergens),
      fdcId: r.fdc_id,
      source: r.source,
      updatedAt: r.updated_at
    }))
  }

  private foodId(ref: string | number): number {
    const row = (
      typeof ref === 'number'
        ? this.db.prepare('SELECT id FROM health_foods WHERE id = ?').get(ref)
        : this.db.prepare('SELECT id FROM health_foods WHERE name = ?').get(ref.trim())
    ) as { id: number } | undefined
    if (!row) throw new HealthError(`No food "${ref}". Add it first (add_food).`)
    return row.id
  }

  addFood(input: AddFoodInput): Food {
    const name = input.name?.trim()
    if (!name) throw new HealthError('Food name is required')
    const aisle = input.aisle ?? 'other'
    if (!(AISLES as readonly string[]).includes(aisle)) throw new HealthError(`aisle must be one of ${AISLES.join(', ')}`)
    this.db
      .prepare(
        `INSERT INTO health_foods (name, aisle, unit_qty, unit, grams, purchase_unit, servings_per_purchase, pantry, nutrients, allergens, source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?)
         ON CONFLICT(name) DO UPDATE SET aisle = excluded.aisle, unit_qty = excluded.unit_qty, unit = excluded.unit, grams = excluded.grams,
           purchase_unit = excluded.purchase_unit, servings_per_purchase = excluded.servings_per_purchase, pantry = excluded.pantry,
           nutrients = excluded.nutrients, allergens = excluded.allergens, source = 'manual', updated_at = excluded.updated_at`
      )
      .run(
        name,
        aisle,
        input.unitQty ?? 1,
        input.unit ?? 'serving',
        input.grams ?? null,
        input.purchaseUnit ?? 'pack',
        Math.max(0.1, input.servingsPerPurchase ?? 1),
        input.pantry ? 1 : 0,
        JSON.stringify(cleanNutrients(input.nutrients)),
        join((input.allergens ?? []).map((a) => a.toLowerCase())),
        this.iso()
      )
    return this.listFoods().find((f) => f.name.toLowerCase() === name.toLowerCase())!
  }

  /** Store nutrients fetched from USDA FoodData Central (per serving), and cache the raw response. */
  applyUsdaFood(foodId: number, fdcId: number, perServing: Nutrients, raw: unknown): Food {
    const r = this.db
      .prepare("UPDATE health_foods SET nutrients = ?, fdc_id = ?, source = 'usda', updated_at = ? WHERE id = ?")
      .run(JSON.stringify(cleanNutrients(perServing)), fdcId, this.iso(), foodId)
    if (!r.changes) throw new HealthError(`Food ${foodId} not found`)
    this.cacheUsda(`food:${fdcId}`, raw)
    return this.listFoods().find((f) => f.id === foodId)!
  }

  cacheUsda(key: string, raw: unknown): void {
    this.db
      .prepare('INSERT INTO health_usda_cache (key, json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at')
      .run(key, JSON.stringify(raw), this.iso())
  }

  getUsdaCache(key: string): unknown | null {
    const r = this.db.prepare('SELECT json FROM health_usda_cache WHERE key = ?').get(key) as { json: string } | undefined
    return r ? JSON.parse(r.json) : null
  }

  private recipeRows(): Recipe[] {
    const rows = this.db.prepare('SELECT * FROM health_recipes ORDER BY slot, name').all() as unknown as RecipeRow[]
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      slot: r.slot,
      prep: r.prep,
      ingredients: JSON.parse(r.ingredients),
      status: r.status,
      tested: !!r.tested,
      packable: !!r.packable,
      activeMinutes: r.active_minutes,
      totalMinutes: r.total_minutes,
      fridgeDays: r.fridge_days,
      freezerOk: !!r.freezer_ok,
      tips: r.tips,
      createdAt: r.created_at
    }))
  }

  listRecipes(): RecipeView[] {
    const s = this.getSettings()
    const foods = new Map(this.listFoods().map((f) => [f.id, f]))
    return this.recipeRows().map((r) => recipeView(r, foods, s.allergens))
  }

  private insertRecipe(input: AddRecipeInput, now: string, checkAllergens = true): number {
    const name = input.name?.trim()
    if (!name) throw new HealthError('Recipe name is required')
    if (!(RECIPE_SLOTS as readonly string[]).includes(input.slot)) throw new HealthError(`slot must be one of ${RECIPE_SLOTS.join(', ')}`)
    if (!input.ingredients?.length) throw new HealthError('A recipe needs at least one ingredient')
    const ingredients = input.ingredients.map((i) => {
      if (!Number.isFinite(i.servings) || i.servings <= 0) throw new HealthError('Ingredient servings must be > 0')
      return { foodId: this.foodId(i.food), servings: i.servings }
    })
    const status = input.status ?? 'mine'
    if (checkAllergens && status === 'mine') {
      const s = this.getSettings()
      const foods = new Map(this.listFoods().map((f) => [f.id, f]))
      const hit = ingredients.flatMap((i) => (foods.get(i.foodId) ? foodAllergens(foods.get(i.foodId)!, s.allergens) : []))
      if (hit.length) throw new HealthError(`Allergy: "${name}" contains ${[...new Set(hit)].join(', ')}. It can't go into My meals.`)
    }
    const existing = this.db.prepare('SELECT id FROM health_recipes WHERE name = ?').get(name) as { id: number } | undefined
    if (existing && !input.replace) throw new HealthError(`A recipe named "${name}" already exists (pass replace to overwrite it)`)
    const vals = [
      input.slot,
      input.prep ?? 'fresh',
      JSON.stringify(ingredients),
      status,
      input.tested ? 1 : 0,
      input.packable === false ? 0 : 1,
      Math.max(0, Math.round(input.activeMinutes ?? 0)),
      Math.max(0, Math.round(input.totalMinutes ?? input.activeMinutes ?? 0)),
      Math.max(1, Math.round(input.fridgeDays ?? 4)),
      input.freezerOk === false ? 0 : 1,
      input.tips ?? ''
    ]
    if (existing) {
      this.db
        .prepare(
          `UPDATE health_recipes SET slot = ?, prep = ?, ingredients = ?, status = ?, tested = ?, packable = ?, active_minutes = ?, total_minutes = ?,
           fridge_days = ?, freezer_ok = ?, tips = ? WHERE id = ?`
        )
        .run(...vals, existing.id)
      return existing.id
    }
    return Number(
      this.db
        .prepare(
          `INSERT INTO health_recipes (slot, prep, ingredients, status, tested, packable, active_minutes, total_minutes, fridge_days, freezer_ok, tips, name, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(...vals, name, now).lastInsertRowid
    )
  }

  addRecipe(input: AddRecipeInput): RecipeView {
    const id = this.tx(() => this.insertRecipe(input, this.iso()))
    return this.listRecipes().find((r) => r.id === id)!
  }

  /** Suggestions: "Add to my meals" (mine) / "Not for me" (rejected, remembered). */
  setRecipeStatus(id: number, status: RecipeStatus, tested?: boolean): RecipeView {
    const r = this.listRecipes().find((x) => x.id === id)
    if (!r) throw new HealthError(`Recipe ${id} not found`)
    if (status === 'mine' && r.allergens.length) throw new HealthError(`Allergy: "${r.name}" contains ${r.allergens.join(', ')}`)
    this.db.prepare('UPDATE health_recipes SET status = ?, tested = COALESCE(?, tested) WHERE id = ?').run(status, tested === undefined ? null : tested ? 1 : 0, id)
    return this.listRecipes().find((x) => x.id === id)!
  }

  listMenus(): Menu[] {
    const rows = this.db.prepare('SELECT * FROM health_menus ORDER BY sort_order, id').all() as unknown as { id: number; name: string; slots: string; active: number; sort_order: number }[]
    return rows.map((r) => {
      const slots = JSON.parse(r.slots) as Menu['slots']
      return { id: r.id, name: r.name, slots: { workday: slots.workday ?? {}, dayoff: slots.dayoff ?? {} }, active: !!r.active, sortOrder: r.sort_order }
    })
  }

  /** Create or update a weekly menu: recipe ids (or names) per slot for work days and days off. */
  saveMenu(input: { id?: number; name: string; workday: Partial<Record<MealSlot, number | string | null>>; dayoff: Partial<Record<MealSlot, number | string | null>>; active?: boolean }): Menu {
    const name = input.name?.trim()
    if (!name) throw new HealthError('Menu name is required')
    const recipes = this.listRecipes()
    const resolve = (src: Partial<Record<MealSlot, number | string | null>>): Partial<Record<MealSlot, number | null>> => {
      const out: Partial<Record<MealSlot, number | null>> = {}
      for (const s of MEAL_SLOTS) {
        const v = src?.[s]
        if (v == null || v === '') {
          out[s] = null
          continue
        }
        const r = recipes.find((x) => (typeof v === 'number' ? x.id === v : x.name.toLowerCase() === String(v).trim().toLowerCase()))
        if (!r) throw new HealthError(`No recipe "${v}"`)
        if (r.allergens.length) throw new HealthError(`Allergy: "${r.name}" contains ${r.allergens.join(', ')}`)
        out[s] = r.id
      }
      return out
    }
    const slots = JSON.stringify({ workday: resolve(input.workday), dayoff: resolve(input.dayoff) })
    let id = input.id
    if (id) {
      const r = this.db.prepare('UPDATE health_menus SET name = ?, slots = ?, active = ? WHERE id = ?').run(name, slots, input.active === false ? 0 : 1, id)
      if (!r.changes) throw new HealthError(`Menu ${id} not found`)
    } else {
      const max = this.db.prepare('SELECT MAX(sort_order) AS m FROM health_menus').get() as { m: number | null }
      id = Number(this.db.prepare('INSERT INTO health_menus (name, slots, active, sort_order) VALUES (?, ?, ?, ?)').run(name, slots, input.active === false ? 0 : 1, (max.m ?? -1) + 1).lastInsertRowid)
    }
    return this.listMenus().find((m) => m.id === id)!
  }

  /** The menu for a prep week. Chosen (and remembered) the first time it's needed. */
  menuForWeek(weekStart: string): { menu: Menu | null; reason: string } {
    const row = this.db.prepare('SELECT menu_id, reason FROM health_menu_weeks WHERE week_start = ?').get(weekStart) as { menu_id: number | null; reason: string } | undefined
    const menus = this.listMenus()
    if (row) return { menu: menus.find((m) => m.id === row.menu_id) ?? null, reason: row.reason }
    const s = this.getSettings()
    const prevStart = addDays(weekStart, -7)
    const prev = this.db.prepare('SELECT menu_id FROM health_menu_weeks WHERE week_start = ?').get(prevStart) as { menu_id: number | null } | undefined
    // Last week's gaps (only once there's a previous week to look at)
    let low: NutrientKey[] = []
    if (prev) low = this.nutrientCheckRows(weekDays(prevStart)).rows.filter((r) => r.flag === 'low').map((r) => r.key)
    const recipes = new Map(this.listRecipes().map((r) => [r.id, r]))
    const cal = calorieTargets(s, this.latestWeight() ?? s.startWeightLb, this.calorieAdjustment().adjustment)
    const menu = chooseMenu(menus, prev?.menu_id ?? null, low, recipes, dailyTargets(s, cal), s)
    const reason = !menu ? 'No active menus.' : low.length ? `Rotation; best fix for last week's low ${low.join(', ')}.` : prev ? 'Next in the rotation.' : 'First week.'
    this.db
      .prepare('INSERT OR IGNORE INTO health_menu_weeks (week_start, menu_id, chosen_at, reason) VALUES (?, ?, ?, ?)')
      .run(weekStart, menu?.id ?? null, this.iso(), reason)
    return { menu, reason }
  }

  /** Pick a different menu for a week by hand (or let it re-choose with null). */
  setWeekMenu(weekStart: string, menuId: number | null): { menu: Menu | null; reason: string } {
    this.db.prepare('DELETE FROM health_menu_weeks WHERE week_start = ?').run(weekStart)
    if (menuId == null) return this.menuForWeek(weekStart)
    if (!this.listMenus().some((m) => m.id === menuId)) throw new HealthError(`Menu ${menuId} not found`)
    this.db.prepare('INSERT INTO health_menu_weeks (week_start, menu_id, chosen_at, reason) VALUES (?, ?, ?, ?)').run(weekStart, menuId, this.iso(), 'Picked by hand.')
    return this.menuForWeek(weekStart)
  }

  // ------------------------------------------------------------ meal log

  listMealLog(from: string, to: string): MealLogEntry[] {
    const rows = this.db.prepare('SELECT * FROM health_meal_log WHERE day >= ? AND day <= ? ORDER BY day, id').all(from, to) as unknown as {
      id: number
      day: string
      slot: MealSlot | null
      description: string
      nutrients: string
      created_at: string
    }[]
    return rows.map((r) => ({ id: r.id, day: r.day, slot: r.slot, description: r.description, nutrients: cleanNutrients(JSON.parse(r.nutrients)), createdAt: r.created_at }))
  }

  /**
   * "Ate something else": replaces that slot's planned meal (or, with slot null, adds an extra). No
   * detail needed: without numbers it uses a rough generic estimate.
   */
  logMealException(input: { day?: string; slot?: MealSlot | null; description: string; nutrients?: Nutrients }): MealLogEntry {
    const day = input.day ?? this.today()
    if (!isValidDate(day)) throw new HealthError(`Invalid date "${day}"`)
    const slot = input.slot ?? null
    if (slot != null && !(MEAL_SLOTS as readonly string[]).includes(slot)) throw new HealthError(`slot must be one of ${MEAL_SLOTS.join(', ')}`)
    const description = input.description?.trim()
    if (!description) throw new HealthError('Say what was eaten (a rough description is fine)')
    const given = cleanNutrients(input.nutrients ?? {})
    const nutrients = Object.keys(given).length ? { ...estimateMeal(description, slot), ...given } : estimateMeal(description, slot)
    const id = this.tx(() => {
      if (slot) this.db.prepare('DELETE FROM health_meal_log WHERE day = ? AND slot = ?').run(day, slot)
      return Number(
        this.db
          .prepare('INSERT INTO health_meal_log (day, slot, description, nutrients, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(day, slot, description, JSON.stringify(nutrients), this.iso()).lastInsertRowid
      )
    })
    return this.listMealLog(day, day).find((e) => e.id === id)!
  }

  removeMealException(id: number): void {
    this.db.prepare('DELETE FROM health_meal_log WHERE id = ?').run(id)
  }

  // ------------------------------------------------------------ plan views

  private mealContext(day: string): { menu: Menu | null; recipes: Map<number, RecipeView>; containers: ReturnType<typeof weekContainers> } {
    const s = this.getSettings()
    const ws = weekStartFor(day, s.prepDay)
    const { menu } = this.menuForWeek(ws)
    const recipes = new Map(this.listRecipes().map((r) => [r.id, r]))
    return { menu, recipes, containers: weekContainers(ws, menu, recipes, s) }
  }

  private nutrientCheckRows(days: string[]): { rows: NutrientRow[]; perDay: WeeklyCheck['days']; targets: Nutrients; cal: CalorieTargets } {
    const s = this.getSettings()
    const exceptions = this.listMealLog(days[0], days[days.length - 1])
    const perDay = days.map((day) => {
      const ctx = this.mealContext(day)
      const ex = exceptions.filter((e) => e.day === day)
      const meals = dayMeals(day, ctx.menu, ctx.recipes, ctx.containers, ex, s)
      return { day, nutrients: dayIntake(meals, ctx.recipes, ex, s), exceptions: ex.length }
    })
    const cal = calorieTargets(s, this.latestWeight() ?? s.startWeightLb, this.calorieAdjustment().adjustment)
    const targets = dailyTargets(s, cal)
    return { rows: nutrientRows(perDay.map((d) => d.nutrients), targets), perDay, targets, cal }
  }

  /** The 7 days ending `to` (default yesterday): totals vs targets, gaps, fixes for next week's menu. */
  weeklyCheck(to: string = addDays(this.today(), -1)): WeeklyCheck {
    const s = this.getSettings()
    const days = Array.from({ length: 7 }, (_, i) => addDays(to, i - 6))
    const { rows, perDay, targets, cal } = this.nutrientCheckRows(days)
    const low = rows.filter((r) => r.flag === 'low').map((r) => r.key)
    const nextStart = upcomingWeekStart(this.today(), s.prepDay)
    const next = this.menuForWeek(nextStart)
    const recipes = new Map(this.listRecipes().map((r) => [r.id, r]))
    const suggestions = suggestFixes(rows, next.menu, recipes, this.listFoods(), s)
    const text = [
      `Nutrients ${days[0]} – ${to} (daily average vs target):`,
      ...rows.map((r) => `- ${r.label}: ${Math.round(r.average)} / ${Math.round(r.target)} ${r.unit}${r.flag ? ` (${r.flag})` : ''}`),
      ...(suggestions.length ? ['', 'For next week:', ...suggestions.map((x) => `- ${x.text}`)] : []),
      '',
      `Next week (${nextStart}): ${next.menu?.name ?? 'no menu'}. ${next.reason}`,
      HEALTH_DISCLAIMER
    ].join('\n')
    return {
      from: days[0],
      to,
      days: perDay,
      rows,
      targets,
      low,
      suggestions,
      nextWeek: { weekStart: nextStart, menuId: next.menu?.id ?? null, menuName: next.menu?.name ?? null, reason: next.reason },
      calories: cal,
      disclaimer: HEALTH_DISCLAIMER,
      text
    }
  }

  /** Default week: the coming prep day (today if it's the prep day). */
  defaultWeekStart(): string {
    return upcomingWeekStart(this.today(), this.getSettings().prepDay)
  }

  getGroceryList(weekStart: string = this.defaultWeekStart()): GroceryList {
    const s = this.getSettings()
    const { menu } = this.menuForWeek(weekStart)
    const recipes = new Map(this.listRecipes().map((r) => [r.id, r]))
    const foods = new Map(this.listFoods().map((f) => [f.id, f]))
    return groceryList(weekStart, menu, recipes, foods, s)
  }

  getPrepPlan(weekStart: string = this.defaultWeekStart()): PrepPlan {
    const s = this.getSettings()
    const { menu } = this.menuForWeek(weekStart)
    const recipes = new Map(this.listRecipes().map((r) => [r.id, r]))
    const foods = new Map(this.listFoods().map((f) => [f.id, f]))
    return prepPlan(weekStart, menu, recipes, foods, s)
  }

  /**
   * Put the week's grocery list under the Grocery shopping task as a checklist (micro-tasks; the
   * previous week's are replaced) and the prep instructions on the Meal prep task as a note.
   */
  attachWeekTasks(tasks: TaskRepository, weekStart: string = this.defaultWeekStart(), author: Assignee = 'me'): { groceryTaskId: number | null; mealPrepTaskId: number | null; items: number; message: string } {
    const s = this.getSettings()
    const find = (id: number | null, re: RegExp): number | null => {
      if (id && tasks.getTask(id)) return id
      const t = tasks.listTasks({ includeDone: true }).find((x) => (x.level === 'task' || x.level === 'microtask') && re.test(x.title))
      return t?.id ?? null
    }
    const groceryId = find(s.groceryTaskId, /grocer(y|ies) shopping/i)
    const prepId = find(s.mealPrepTaskId, /meal prep/i)
    const list = this.getGroceryList(weekStart)
    const prep = this.getPrepPlan(weekStart)
    let items = 0
    if (groceryId) {
      const grocery = tasks.getTask(groceryId)!
      const old = this.getJson<number[]>(HEALTH_GROCERY_ITEMS_KEY, [])
      for (const id of old) if (tasks.getTask(id)?.parentId === groceryId) tasks.deleteTask(id)
      const created: number[] = []
      if (grocery.level === 'task') {
        for (const w of list.warnings) created.push(tasks.createTask({ parentId: groceryId, level: 'microtask', title: `⚠ ${w}` }).id)
        for (const g of list.aisles) {
          for (const l of g.lines) created.push(tasks.createTask({ parentId: groceryId, level: 'microtask', title: `${g.label}: ${l.name}, ${l.buy}` }).id)
        }
        items = created.length
      }
      this.setSetting(HEALTH_GROCERY_ITEMS_KEY, JSON.stringify(created))
      tasks.addNote(groceryId, list.text, author)
    }
    if (prepId) tasks.addNote(prepId, prep.text, author)
    else if (groceryId) tasks.addNote(groceryId, prep.text, author)
    const message = [
      groceryId ? `Grocery list (${items} items) on #${groceryId}.` : 'No "Grocery shopping" task found (set it in Health settings).',
      prepId ? `Prep instructions on #${prepId}.` : groceryId ? `No "Meal prep" task found; prep instructions went on #${groceryId}.` : ''
    ]
      .filter(Boolean)
      .join(' ')
    return { groceryTaskId: groceryId, mealPrepTaskId: prepId, items, message }
  }

  /** New meals that would fill current gaps: quick suggestions, scored by what they add. */
  mealSuggestions(): { recipe: RecipeView; why: string; score: number }[] {
    const s = this.getSettings()
    const check = this.weeklyCheck()
    const gaps = check.rows.filter((r) => r.kind === 'min' && r.ratio < 1).map((r) => r.key)
    const want = [...new Set<NutrientKey>(['protein', 'kcal', ...gaps])]
    return this.listRecipes()
      .filter((r) => r.status === 'suggested' && !r.allergens.length && r.activeMinutes <= s.maxActiveCookMinutes)
      .map((r) => {
        const adds = want
          .map((k) => ({ k, share: (r.perPortion[k] ?? 0) / (check.targets[k] || 1) }))
          .filter((x) => x.share >= 0.15)
          .sort((a, b) => b.share - a.share)
        const label = (k: NutrientKey): string => (k === 'kcal' ? 'calories' : k === 'vitD' ? 'vitamin D' : k === 'vitC' ? 'vitamin C' : k === 'vitA' ? 'vitamin A' : k)
        return {
          recipe: r,
          score: adds.reduce((a, x) => a + Math.min(1, x.share), 0),
          why: adds.length ? adds.slice(0, 4).map((x) => `+${label(x.k)}`).join(', ') : 'variety'
        }
      })
      .sort((a, b) => b.score - a.score)
  }

  // ------------------------------------------------------------ weight + measurements

  listWeighIns(): WeighIn[] {
    const rows = this.db.prepare('SELECT day, lb FROM health_weighins ORDER BY day').all() as unknown as WeighIn[]
    return rows.map((r) => ({ day: r.day, lb: r.lb }))
  }

  latestWeight(): number | null {
    const r = this.db.prepare('SELECT lb FROM health_weighins ORDER BY day DESC LIMIT 1').get() as { lb: number } | undefined
    return r?.lb ?? null
  }

  calorieAdjustment(): { adjustment: number; lastChangedAt: string | null; reason: string } {
    return this.getJson(HEALTH_CALORIE_ADJUST_KEY, { adjustment: 0, lastChangedAt: null, reason: '' })
  }

  /** Log a weigh-in (one per day; a second one that day replaces it) and run the pace review. */
  logWeighIn(lb: number, day: string = this.today(), source = 'app'): { weighIn: WeighIn; progress: WeightProgress; calorieChange: string | null } {
    if (!Number.isFinite(lb) || lb < 60 || lb > 600) throw new HealthError('Weight must be in lb (60–600)')
    if (!isValidDate(day)) throw new HealthError(`Invalid date "${day}"`)
    this.db
      .prepare('INSERT INTO health_weighins (day, lb, source, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET lb = excluded.lb, source = excluded.source')
      .run(day, Math.round(lb * 10) / 10, source, this.iso())
    const progress = this.getWeightProgress()
    const adj = this.calorieAdjustment()
    const review = reviewCalories(progress, adj, this.today())
    if (review.changed) {
      this.setSetting(HEALTH_CALORIE_ADJUST_KEY, JSON.stringify({ adjustment: review.adjustment, lastChangedAt: this.today(), reason: review.reason }))
    }
    return { weighIn: { day, lb }, progress, calorieChange: review.changed ? review.reason : null }
  }

  removeWeighIn(day: string): void {
    this.db.prepare('DELETE FROM health_weighins WHERE day = ?').run(day)
  }

  getWeightProgress(): WeightProgress {
    return weightProgress(this.listWeighIns(), this.getSettings(), this.today())
  }

  /**
   * One-time import of weigh-ins Matt logged as task notes before this page existed
   * ("Weigh-in YYYY-MM-DD: NNN lb"). Existing days are kept.
   */
  importWeighInNotes(): number {
    if (this.getSetting(HEALTH_WEIGHINS_IMPORTED_KEY)) return 0
    const rows = this.db.prepare("SELECT text FROM task_notes WHERE text LIKE '%Weigh-in %'").all() as { text: string }[]
    let n = 0
    const ins = this.db.prepare("INSERT OR IGNORE INTO health_weighins (day, lb, source, created_at) VALUES (?, ?, 'note', ?)")
    for (const r of rows) {
      for (const w of parseWeighInNotes(r.text)) {
        if (isValidDate(w.day) && w.lb >= 60 && w.lb <= 600) n += Number(ins.run(w.day, w.lb, this.iso()).changes)
      }
    }
    this.setSetting(HEALTH_WEIGHINS_IMPORTED_KEY, this.iso())
    return n
  }

  listMeasurements(): Measurement[] {
    const rows = this.db.prepare('SELECT day, waist, chest, shoulders, arms FROM health_measurements ORDER BY day').all() as unknown as Measurement[]
    return rows.map((r) => ({ day: r.day, waist: r.waist, chest: r.chest, shoulders: r.shoulders, arms: r.arms }))
  }

  logMeasurements(input: Partial<Omit<Measurement, 'day'>> & { day?: string }): Measurement {
    const day = input.day ?? this.today()
    if (!isValidDate(day)) throw new HealthError(`Invalid date "${day}"`)
    const v = (x: number | null | undefined): number | null => (x != null && Number.isFinite(x) && x > 0 && x < 100 ? x : null)
    const m = { waist: v(input.waist), chest: v(input.chest), shoulders: v(input.shoulders), arms: v(input.arms) }
    if (Object.values(m).every((x) => x == null)) throw new HealthError('Give at least one measurement (inches)')
    this.db
      .prepare(
        `INSERT INTO health_measurements (day, waist, chest, shoulders, arms, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET waist = COALESCE(excluded.waist, waist), chest = COALESCE(excluded.chest, chest),
           shoulders = COALESCE(excluded.shoulders, shoulders), arms = COALESCE(excluded.arms, arms)`
      )
      .run(day, m.waist, m.chest, m.shoulders, m.arms, this.iso())
    return this.listMeasurements().find((x) => x.day === day)!
  }

  // ------------------------------------------------------------ today

  /** Everything "what do I do right now?" for the Brief, Now page, notifications and MCP. */
  getToday(now: Date = this.now()): HealthToday {
    this.importWeighInNotes()
    const s = this.getSettings()
    const date = toLocalDateString(now)
    const workout = this.getWorkoutPlan(date)
    const ctx = this.mealContext(date)
    const ex = this.listMealLog(date, date)
    const meals = dayMeals(date, ctx.menu, ctx.recipes, ctx.containers, ex, s)
    const intake = dayIntake(meals, ctx.recipes, ex, s)
    const weight = this.latestWeight() ?? s.startWeightLb
    const adj = this.calorieAdjustment()
    const cal = calorieTargets(s, weight, adj.adjustment)
    const minutes = now.getHours() * 60 + now.getMinutes()
    const { now: eatNow, next: nextMeal } = eatNowAt(meals, minutes, s.eatWindowMinutes)
    const weighIns = this.listWeighIns()
    const lastWeigh = weighIns[weighIns.length - 1]
    const weighInDue = !lastWeigh || daysBetween(lastWeigh.day, date) >= 7
    const measures = this.listMeasurements()
    const lastMeasure = measures[measures.length - 1]
    const measurementsDue = !lastMeasure || daysBetween(lastMeasure.day, date) >= 30
    const planned = Math.round(intake.kcal ?? 0)
    const reminders: string[] = []
    if (planned < cal.kcal - 100) reminders.push(`Today's plan is ${cal.kcal - planned} kcal under target: add a calorie-dense snack (PB & banana sandwich, a shake).`)
    const ws = weekStartFor(date, s.prepDay)
    if (new Date(now).getDay() === s.thawDay) {
      const thaw = prepPlan(ws, ctx.menu, ctx.recipes, new Map(this.listFoods().map((f) => [f.id, f])), s).thawReminder
      if (thaw) reminders.push(thaw)
    }
    if (new Date(now).getDay() === s.prepDay) reminders.push('Prep day: shop, then cook (see the grocery list and prep plan on the Health page).')
    if (weighInDue) reminders.push('Weigh-in due: one tap on the Health page, or tell Claude "weighed 137".')
    if (measurementsDue) reminders.push('Monthly measurements due (waist, chest, shoulders, arms).')
    if (adj.reason && adj.lastChangedAt && daysBetween(adj.lastChangedAt, date) < 7) reminders.push(adj.reason)
    const progress = weightProgress(weighIns, s, date)
    const text = [
      workout.text,
      '',
      eatNow ? `Eat now: ${mealLine(eatNow)}` : nextMeal ? `Next meal ${nextMeal.time}: ${mealLine(nextMeal)}` : 'No more meals planned today.',
      ...meals.map((m) => `- ${m.time} ${mealLine(m)}`),
      `Planned: ${planned} / ${cal.kcal} kcal, ${Math.round(intake.protein ?? 0)} / ${cal.protein} g protein`,
      ...reminders.map((r) => `• ${r}`),
      `Weight: ${progress.summary}`,
      HEALTH_DISCLAIMER
    ].join('\n')
    return {
      date,
      dayType: dayType(date, s),
      workout,
      meals,
      eatNow,
      nextMeal,
      calories: { planned, target: cal.kcal, under: Math.max(0, cal.kcal - planned) },
      protein: { planned: Math.round(intake.protein ?? 0), target: cal.protein },
      reminders,
      weighInDue,
      measurementsDue,
      weight: { trend: progress.trend, goal: progress.goal, summary: progress.summary, recent: progress.points.slice(-12).map((p) => p.lb) },
      disclaimer: HEALTH_DISCLAIMER,
      text
    }
  }

  calorieInfo(): CalorieTargets {
    const s = this.getSettings()
    return calorieTargets(s, this.latestWeight() ?? s.startWeightLb, this.calorieAdjustment().adjustment)
  }
}
