// Health autopilot (Forge #202): types + pure rules. Renderer-safe (no Node imports).
//
// Principle: Matt never plans. The app decides, Matt acts. Everything here is a pure function of
// settings + logged data, so the app, the MCP server and the tests compute the same answers.
// HealthRepository (health-repository.ts) loads the data and calls these.
//
// General nutrition info, not medical advice (HEALTH_DISCLAIMER is shown wherever numbers are).
import { addDays, daysBetween, parseLocalDate } from './dates.ts'
import { DAY_JOB_SETTINGS_KEY } from './day-job.ts'

export const HEALTH_DISCLAIMER =
  'General nutrition and fitness info, not medical advice. Nutrient values are estimates (USDA FoodData Central where refreshed).'

/** app_settings keys */
export const HEALTH_SETTINGS_KEY = 'health.settings'
export const HEALTH_SEEDED_KEY = 'health.seeded'
export const HEALTH_WEIGHINS_IMPORTED_KEY = 'health.weighInsImported'
export const HEALTH_CALORIE_ADJUST_KEY = 'health.calorieAdjust'
export const HEALTH_GROCERY_ITEMS_KEY = 'health.groceryItems'
/** The day-job settings (Forge #198): Health reads its work days from them when they are saved. */
export const HEALTH_DAY_JOB_SETTINGS_KEY = DAY_JOB_SETTINGS_KEY

export const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

// ---------------------------------------------------------------- nutrients

export const NUTRIENT_KEYS = [
  'kcal',
  'protein',
  'fat',
  'carbs',
  'fiber',
  'iron',
  'calcium',
  'vitD',
  'b12',
  'magnesium',
  'zinc',
  'potassium',
  'vitC',
  'folate',
  'vitA',
  'sodium'
] as const
export type NutrientKey = (typeof NUTRIENT_KEYS)[number]
export type Nutrients = Partial<Record<NutrientKey, number>>

export interface NutrientDef {
  key: NutrientKey
  label: string
  unit: string
  /** 'min' = a target to reach (warn when under), 'max' = a limit (warn when over) */
  kind: 'min' | 'max'
}

export const NUTRIENTS: NutrientDef[] = [
  { key: 'kcal', label: 'Calories', unit: 'kcal', kind: 'min' },
  { key: 'protein', label: 'Protein', unit: 'g', kind: 'min' },
  { key: 'fat', label: 'Fat', unit: 'g', kind: 'min' },
  { key: 'carbs', label: 'Carbs', unit: 'g', kind: 'min' },
  { key: 'fiber', label: 'Fiber', unit: 'g', kind: 'min' },
  { key: 'iron', label: 'Iron', unit: 'mg', kind: 'min' },
  { key: 'calcium', label: 'Calcium', unit: 'mg', kind: 'min' },
  { key: 'vitD', label: 'Vitamin D', unit: 'µg', kind: 'min' },
  { key: 'b12', label: 'Vitamin B12', unit: 'µg', kind: 'min' },
  { key: 'magnesium', label: 'Magnesium', unit: 'mg', kind: 'min' },
  { key: 'zinc', label: 'Zinc', unit: 'mg', kind: 'min' },
  { key: 'potassium', label: 'Potassium', unit: 'mg', kind: 'min' },
  { key: 'vitC', label: 'Vitamin C', unit: 'mg', kind: 'min' },
  { key: 'folate', label: 'Folate', unit: 'µg', kind: 'min' },
  { key: 'vitA', label: 'Vitamin A', unit: 'µg RAE', kind: 'min' },
  { key: 'sodium', label: 'Sodium', unit: 'mg', kind: 'max' }
]
export const NUTRIENT_BY_KEY = new Map(NUTRIENTS.map((n) => [n.key, n]))

export function addNutrients(a: Nutrients, b: Nutrients, factor = 1): Nutrients {
  const out: Nutrients = { ...a }
  for (const k of NUTRIENT_KEYS) {
    const v = b[k]
    if (v) out[k] = (out[k] ?? 0) + v * factor
  }
  return out
}

export function scaleNutrients(a: Nutrients, factor: number): Nutrients {
  return addNutrients({}, a, factor)
}

export function cleanNutrients(raw: unknown): Nutrients {
  const out: Nutrients = {}
  if (!raw || typeof raw !== 'object') return out
  for (const k of NUTRIENT_KEYS) {
    const v = (raw as Record<string, unknown>)[k]
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v
  }
  return out
}

export const DRI_SOURCE =
  'Dietary Reference Intakes (RDA/AI), National Academies of Sciences, Engineering, and Medicine; summary tables from the NIH Office of Dietary Supplements. Potassium and sodium: 2019 DRI update (sodium = Chronic Disease Risk Reduction intake).'

/**
 * Standard DRI targets for an adult by age and sex (RDA where set, else AI). Calories and protein
 * come from calorieTargets() (bodyweight goal), not from here.
 */
export function driTargets(age: number | null, sex: 'male' | 'female'): Nutrients {
  const a = age ?? 30
  const m = sex === 'male'
  return {
    fiber: m ? (a > 50 ? 30 : 38) : a > 50 ? 21 : 25,
    iron: m ? 8 : a > 50 ? 8 : 18,
    calcium: m ? (a > 70 ? 1200 : 1000) : a > 50 ? 1200 : 1000,
    vitD: a > 70 ? 20 : 15,
    b12: 2.4,
    magnesium: m ? (a > 30 ? 420 : 400) : a > 30 ? 320 : 310,
    zinc: m ? 11 : 8,
    potassium: m ? 3400 : 2600,
    vitC: m ? 90 : 75,
    folate: 400,
    vitA: m ? 900 : 700,
    sodium: 2300
  }
}

// ---------------------------------------------------------------- settings

export const MEAL_SLOTS = ['breakfast', 'snack1', 'lunch', 'snack2', 'dinner'] as const
export type MealSlot = (typeof MEAL_SLOTS)[number]
export const MEAL_SLOT_LABELS: Record<MealSlot, string> = {
  breakfast: 'Breakfast',
  snack1: 'First break',
  lunch: 'Lunch',
  snack2: 'Snack',
  dinner: 'Dinner'
}
/** Which slot a recipe of each kind fills */
export const RECIPE_SLOTS = ['breakfast', 'lunch', 'dinner', 'snack'] as const
export type RecipeSlot = (typeof RECIPE_SLOTS)[number]
export const slotKind = (slot: MealSlot): RecipeSlot => (slot === 'snack1' || slot === 'snack2' ? 'snack' : slot)

export type DayType = 'workday' | 'dayoff'

export interface Supplement {
  name: string
  nutrients: Nutrients
}

export interface StrengthTarget {
  /** Exercise name it applies to */
  exercise: string
  /** Top-set weight as a multiple of bodyweight */
  ratio: number
  reps: string
  note?: string
}

export interface MeasurementTargets {
  waist: number | null
  chest: number | null
  shoulders: number | null
  arms: number | null
}

export interface HealthSettings {
  age: number | null
  sex: 'male' | 'female'
  heightIn: number
  /** Start weight (lb); the current weight is the latest weigh-in */
  startWeightLb: number
  startDate: string | null
  goalWeightLb: number
  /** Mifflin-St Jeor activity multiplier */
  activityFactor: number
  /** Lean-bulk surplus on top of maintenance */
  surplusKcal: number
  /** Matt's own number; null = maintenance + surplus */
  calorieTarget: number | null
  proteinPerLb: number
  /** Matt's own number; null = bodyweight × proteinPerLb */
  proteinTarget: number | null
  /** Target gain, lb/week */
  paceMinLb: number
  paceMaxLb: number
  /** Gym days, 0 = Sunday */
  gymDays: number[]
  gymTime: string
  /** Day-job days, 0 = Sunday (the day-job setting from Forge #198 wins when it exists) */
  workDays: number[]
  restPrimaryDays: number
  restSecondaryDays: number
  /** Minimum days between heavy sessions (2 = at most every other day) */
  heavyMinGapDays: number
  /** Back-to-back heavy days are fine when they alternate upper body and legs */
  allowUpperLowerBackToBack: boolean
  /** Keep the routine order (A → B → C); a missed day shifts it, never doubles up */
  strictOrder: boolean
  /** Muscles the rest rule ignores (core can be trained often) */
  exemptMuscles: string[]
  deloadPercent: number
  mealTimes: Record<DayType, Record<MealSlot, string>>
  /** Desktop "Eat now" notifications at meal times */
  eatReminders: boolean
  /** Minutes after a meal time that "Eat now" stays up */
  eatWindowMinutes: number
  maxActiveCookMinutes: number
  /** Cook day, 0 = Sunday */
  prepDay: number
  /** Food-safety window for cooked food in the fridge (days after cooking) */
  fridgeDays: number
  /** Day of the "move the freezer containers to the fridge" reminder */
  thawDay: number
  /** Hard excludes (lower case), e.g. "sweet potato" */
  allergens: string[]
  supplements: Supplement[]
  strengthTargets: StrengthTarget[]
  measurementTargets: MeasurementTargets
  /** Task the weekly grocery checklist goes under (null = find "Grocery shopping") */
  groceryTaskId: number | null
  /** Task the prep instructions go on (null = find "Meal prep") */
  mealPrepTaskId: number | null
}

export const DEFAULT_HEALTH_SETTINGS: HealthSettings = {
  age: null,
  sex: 'male',
  heightIn: 66,
  startWeightLb: 135,
  startDate: null,
  goalWeightLb: 165,
  activityFactor: 1.55,
  surplusKcal: 400,
  calorieTarget: null,
  proteinPerLb: 1,
  proteinTarget: null,
  paceMinLb: 0.25,
  paceMaxLb: 0.5,
  gymDays: [0, 1, 3],
  gymTime: '06:30',
  workDays: [2, 4, 5, 6],
  restPrimaryDays: 4,
  restSecondaryDays: 2,
  heavyMinGapDays: 2,
  allowUpperLowerBackToBack: true,
  strictOrder: true,
  exemptMuscles: ['abs'],
  deloadPercent: 10,
  mealTimes: {
    workday: { breakfast: '06:00', snack1: '09:30', lunch: '12:00', snack2: '15:00', dinner: '19:00' },
    dayoff: { breakfast: '08:15', snack1: '10:30', lunch: '12:30', snack2: '15:30', dinner: '18:30' }
  },
  eatReminders: true,
  eatWindowMinutes: 90,
  maxActiveCookMinutes: 45,
  prepDay: 0,
  fridgeDays: 4,
  thawDay: 3,
  allergens: [],
  supplements: [],
  strengthTargets: [],
  measurementTargets: { waist: null, chest: null, shoulders: null, arms: null },
  groceryTaskId: null,
  mealPrepTaskId: null
}

const isDayList = (v: unknown): v is number[] =>
  Array.isArray(v) && v.every((x) => Number.isInteger(x) && x >= 0 && x <= 6)
const isTime = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)

/** Merge stored/patched settings over the defaults, dropping anything malformed. */
export function normalizeSettings(raw: unknown, base: HealthSettings = DEFAULT_HEALTH_SETTINGS): HealthSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: HealthSettings = structuredClone(base)
  const num = (k: keyof HealthSettings, min: number, max: number, nullable = false): void => {
    const v = r[k]
    if (v === null && nullable) (out as unknown as Record<string, unknown>)[k] = null
    else if (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max) (out as unknown as Record<string, unknown>)[k] = v
  }
  num('age', 14, 110, true)
  if (r.sex === 'male' || r.sex === 'female') out.sex = r.sex
  num('heightIn', 36, 96)
  num('startWeightLb', 60, 600)
  if (r.startDate === null || (typeof r.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.startDate))) out.startDate = r.startDate as string | null
  num('goalWeightLb', 60, 600)
  num('activityFactor', 1, 2.5)
  num('surplusKcal', -1500, 1500)
  num('calorieTarget', 800, 8000, true)
  num('proteinPerLb', 0.3, 2)
  num('proteinTarget', 20, 400, true)
  num('paceMinLb', -3, 3)
  num('paceMaxLb', -3, 3)
  if (isDayList(r.gymDays)) out.gymDays = [...new Set(r.gymDays)].sort()
  if (isTime(r.gymTime)) out.gymTime = r.gymTime
  if (isDayList(r.workDays)) out.workDays = [...new Set(r.workDays)].sort()
  num('restPrimaryDays', 0, 14)
  num('restSecondaryDays', 0, 14)
  num('heavyMinGapDays', 0, 7)
  if (typeof r.allowUpperLowerBackToBack === 'boolean') out.allowUpperLowerBackToBack = r.allowUpperLowerBackToBack
  if (typeof r.strictOrder === 'boolean') out.strictOrder = r.strictOrder
  if (Array.isArray(r.exemptMuscles)) out.exemptMuscles = r.exemptMuscles.filter((x): x is string => typeof x === 'string').map(normMuscle)
  num('deloadPercent', 0, 50)
  if (r.mealTimes && typeof r.mealTimes === 'object') {
    for (const t of ['workday', 'dayoff'] as const) {
      const src = (r.mealTimes as Record<string, unknown>)[t]
      if (!src || typeof src !== 'object') continue
      for (const s of MEAL_SLOTS) {
        const v = (src as Record<string, unknown>)[s]
        if (isTime(v)) out.mealTimes[t][s] = v
      }
    }
  }
  if (typeof r.eatReminders === 'boolean') out.eatReminders = r.eatReminders
  num('eatWindowMinutes', 10, 240)
  num('maxActiveCookMinutes', 5, 240)
  num('prepDay', 0, 6)
  num('fridgeDays', 1, 7)
  num('thawDay', 0, 6)
  if (Array.isArray(r.allergens)) {
    out.allergens = [...new Set(r.allergens.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim().toLowerCase()))]
  }
  if (Array.isArray(r.supplements)) {
    out.supplements = r.supplements
      .filter((s): s is Supplement => !!s && typeof s === 'object' && typeof (s as Supplement).name === 'string')
      .map((s) => ({ name: s.name, nutrients: cleanNutrients(s.nutrients) }))
  }
  if (Array.isArray(r.strengthTargets)) {
    out.strengthTargets = r.strengthTargets
      .filter((s): s is StrengthTarget => !!s && typeof s === 'object' && typeof (s as StrengthTarget).exercise === 'string' && typeof (s as StrengthTarget).ratio === 'number')
      .map((s) => ({ exercise: s.exercise, ratio: s.ratio, reps: String(s.reps ?? ''), ...(s.note ? { note: String(s.note) } : {}) }))
  }
  if (r.measurementTargets && typeof r.measurementTargets === 'object') {
    for (const k of ['waist', 'chest', 'shoulders', 'arms'] as const) {
      const v = (r.measurementTargets as Record<string, unknown>)[k]
      if (v === null || (typeof v === 'number' && v > 0 && v < 100)) out.measurementTargets[k] = v as number | null
    }
  }
  for (const k of ['groceryTaskId', 'mealPrepTaskId'] as const) {
    const v = r[k]
    if (v === null || (Number.isInteger(v) && (v as number) > 0)) out[k] = v as number | null
  }
  return out
}

export const dayOfWeek = (date: string): number => parseLocalDate(date).getDay()
export const isGymDay = (date: string, s: HealthSettings): boolean => s.gymDays.includes(dayOfWeek(date))
export const dayType = (date: string, s: HealthSettings): DayType => (s.workDays.includes(dayOfWeek(date)) ? 'workday' : 'dayoff')

// ---------------------------------------------------------------- calories / protein

export interface CalorieTargets {
  /** The daily calorie target in use (incl. the weigh-in adjustment) */
  kcal: number
  /** Before the weigh-in adjustment */
  baseKcal: number
  /** Added by the weekly weigh-in review (can be negative) */
  adjustment: number
  bmr: number | null
  maintenance: number | null
  protein: number
  /** How the numbers were worked out, in words */
  formula: string
  source: 'yours' | 'formula'
}

/** Mifflin-St Jeor BMR (kcal/day); needs age. */
export function mifflinBmr(weightLb: number, heightIn: number, age: number, sex: 'male' | 'female'): number {
  const kg = weightLb * 0.45359237
  const cm = heightIn * 2.54
  return 10 * kg + 6.25 * cm - 5 * age + (sex === 'male' ? 5 : -161)
}

export function calorieTargets(s: HealthSettings, weightLb: number, adjustment = 0): CalorieTargets {
  const round = (n: number): number => Math.round(n / 10) * 10
  let bmr: number | null = null
  let maintenance: number | null = null
  let formula: string
  if (s.age != null) {
    bmr = mifflinBmr(weightLb, s.heightIn, s.age, s.sex)
    maintenance = bmr * s.activityFactor
    formula =
      `Mifflin-St Jeor: 10 × ${(weightLb * 0.45359237).toFixed(1)} kg + 6.25 × ${(s.heightIn * 2.54).toFixed(1)} cm − 5 × ${s.age}` +
      ` ${s.sex === 'male' ? '+ 5' : '− 161'} = ${Math.round(bmr)} kcal BMR × ${s.activityFactor} activity = ${round(maintenance)} maintenance` +
      ` + ${s.surplusKcal} surplus`
  } else {
    formula = 'Add your age in Health settings to work out maintenance (Mifflin-St Jeor).'
  }
  const formulaKcal = maintenance != null ? round(maintenance + s.surplusKcal) : 2500
  const baseKcal = s.calorieTarget ?? formulaKcal
  if (s.calorieTarget != null) formula = `Your number: ${s.calorieTarget} kcal. ${formula}${maintenance != null ? ` = ${formulaKcal}` : ''}`
  else if (maintenance != null) formula += ` = ${formulaKcal} kcal`
  if (adjustment) formula += `. Weigh-in adjustment: ${adjustment > 0 ? '+' : ''}${adjustment} kcal`
  const protein = s.proteinTarget ?? Math.round(weightLb * s.proteinPerLb)
  return {
    kcal: baseKcal + adjustment,
    baseKcal,
    adjustment,
    bmr: bmr == null ? null : Math.round(bmr),
    maintenance: maintenance == null ? null : round(maintenance),
    protein,
    formula,
    source: s.calorieTarget != null ? 'yours' : 'formula'
  }
}

/** Daily targets for every nutrient (DRI + the calorie/protein goal). */
export function dailyTargets(s: HealthSettings, cal: CalorieTargets): Nutrients {
  return {
    ...driTargets(s.age, s.sex),
    kcal: cal.kcal,
    protein: cal.protein,
    fat: Math.round((cal.kcal * 0.3) / 9),
    carbs: Math.round((cal.kcal * 0.45) / 4)
  }
}

// ---------------------------------------------------------------- workouts

export const SET_SCHEMES = ['rpt', 'rest_pause', 'straight', 'pyramid', 'timed'] as const
export type SetScheme = (typeof SET_SCHEMES)[number]
export const SCHEME_LABELS: Record<SetScheme, string> = {
  rpt: 'RPT',
  rest_pause: 'Rest-pause',
  straight: 'Sets',
  pyramid: 'Pyramid',
  timed: 'Timed'
}

export interface RepRange {
  min: number
  max: number
}

export interface Exercise {
  id: number
  name: string
  primary: string[]
  secondary: string[]
  heavyCompound: boolean
  /** No external weight (hanging leg raise, plank…) */
  bodyweight: boolean
  notes: string
}

export interface RoutineExercise {
  exerciseId: number
  name: string
  scheme: SetScheme
  /** One per set (RPT/pyramid: in order; straight: every set the same) */
  ranges: RepRange[]
  /** Weight added when every set hits the top of its range */
  increment: number
  notes: string
}

export type RoutineRegion = 'upper' | 'lower' | 'full' | 'core'

export interface Routine {
  id: number
  name: string
  /** Short label, e.g. "Chest + arms" */
  focus: string
  /** The muscles this session targets (the rest rule's "primary"); others it touches count as secondary */
  muscles: string[]
  region: RoutineRegion
  heavy: boolean
  /** Position in the rotation (1, 2, 3…); null = not in the rotation (reference only) */
  rotationOrder: number | null
  notes: string
  exercises: RoutineExercise[]
}

export interface LoggedSet {
  reps: number
  /** null = bodyweight / not recorded */
  weight: number | null
}

export interface WorkoutExerciseLog {
  exerciseId: number
  sets: LoggedSet[]
}

export interface Workout {
  id: number
  day: string
  routineId: number | null
  status: 'done' | 'skipped'
  note: string
  exercises: WorkoutExerciseLog[]
  createdAt: string
}

export interface PlannedSet {
  reps: RepRange
  weight: number | null
}

export interface PlannedExercise {
  exerciseId: number
  name: string
  scheme: SetScheme
  sets: PlannedSet[]
  /** 'first' = no history yet; 'up' = add weight; 'repeat'; 'deload'; 'reps' = bodyweight, add reps */
  progression: 'first' | 'up' | 'repeat' | 'deload' | 'reps'
  /** e.g. "+5 lb: every set hit the top of its range last time" */
  why: string
  /** e.g. "RPT 4–6 @ 50 lb, 6–8 @ 45 lb" */
  text: string
  /** Logged today (Done) */
  done: boolean
  logged: LoggedSet[] | null
  notes: string
}

export interface WorkoutPlan {
  day: string
  /** gym = a session is planned; rest = not a gym day / rules say rest; done / skipped = logged today */
  kind: 'gym' | 'rest' | 'done' | 'skipped'
  routine: { id: number; name: string; focus: string; region: RoutineRegion; heavy: boolean; notes: string } | null
  exercises: PlannedExercise[]
  /** "Today: Heavy A. Chest + arms." / "Rest day" */
  title: string
  /** Why this session (or why rest) */
  reason: string
  /** The next planned session after today */
  next: { day: string; routineName: string; focus: string } | null
  /** The card in plain text (MCP, Brief) */
  text: string
}

export const normMuscle = (m: string): string => m.trim().toLowerCase()

const rangeText = (r: RepRange): string => (r.min === r.max ? `${r.min}` : `${r.min}–${r.max}`)
const lb = (w: number | null): string => (w == null ? '? lb' : `${Number.isInteger(w) ? w : w.toFixed(1)} lb`)

/** Round a suggested weight to a plate/dumbbell step (5 lb; 2.5 lb under 20 lb). */
export function roundWeight(w: number): number {
  const step = w < 20 ? 2.5 : 5
  return Math.max(step, Math.round(w / step) * step)
}

/** Weight of each set from the top-set weight. RPT drops 10% per set; a pyramid climbs 10% per set to the top. */
export function setWeights(scheme: SetScheme, top: number | null, n: number): (number | null)[] {
  if (top == null) return Array.from({ length: n }, () => null)
  if (scheme === 'rpt') return Array.from({ length: n }, (_, i) => (i === 0 ? top : roundWeight(top * (1 - 0.1 * i))))
  if (scheme === 'pyramid') return Array.from({ length: n }, (_, i) => (i === n - 1 ? top : roundWeight(top * (1 - 0.1 * (n - 1 - i)))))
  return Array.from({ length: n }, () => top)
}

/** The set whose weight drives progression (RPT: first; pyramid: last; others: any). */
const topIndex = (scheme: SetScheme, n: number): number => (scheme === 'pyramid' ? n - 1 : 0)

function hitAll(ranges: RepRange[], sets: LoggedSet[], key: 'min' | 'max'): boolean {
  if (sets.length < ranges.length) return false
  return ranges.every((r, i) => sets[i].reps >= r[key])
}

/**
 * Progressive overload for one exercise from its history (most recent first):
 * - every set at the top of its range → add `increment` to the top set;
 * - the top set missed the bottom of its range two sessions running → deload by deloadPercent;
 * - otherwise repeat the weight and aim for more reps.
 */
export function suggestExercise(
  re: RoutineExercise,
  ex: Pick<Exercise, 'bodyweight'>,
  history: LoggedSet[][],
  deloadPercent: number
): Omit<PlannedExercise, 'done' | 'logged' | 'notes' | 'exerciseId' | 'name'> {
  const n = re.ranges.length
  const ti = topIndex(re.scheme, n)
  const last = history[0]
  let top: number | null = null
  let progression: PlannedExercise['progression']
  let why: string
  if (re.scheme === 'timed' || ex.bodyweight) {
    progression = !last ? 'first' : 'reps'
    why = !last ? 'First time: note what you manage.' : hitAll(re.ranges, last, 'max') ? 'Hit the top last time: add a rep or slow the tempo.' : 'Beat last time by a rep.'
    const weighted = last?.[ti]?.weight
    if (weighted) top = weighted
  } else if (!last || last[ti]?.weight == null) {
    progression = 'first'
    why = `No history yet: pick a weight you can lift for ${rangeText(re.ranges[ti])} reps.`
  } else {
    const prevTop = last[ti].weight as number
    if (hitAll(re.ranges, last, 'max')) {
      top = prevTop + re.increment
      progression = 'up'
      why = `+${re.increment} lb: every set hit the top of its range last time.`
    } else {
      const missed = (s: LoggedSet[] | undefined): boolean => !!s && (s[ti]?.reps ?? 0) < re.ranges[ti].min
      if (missed(last) && missed(history[1])) {
        top = roundWeight(prevTop * (1 - deloadPercent / 100))
        if (top >= prevTop) top = Math.max(0, prevTop - (prevTop < 20 ? 2.5 : 5))
        progression = 'deload'
        why = `Deload ${deloadPercent}%: the top set fell short twice in a row. Build back up from here.`
      } else {
        top = prevTop
        progression = 'repeat'
        why = missed(last) ? 'Same weight: the top set fell short last time.' : 'Same weight: add a rep where you can.'
      }
    }
  }
  const weights = setWeights(re.scheme, top, n)
  const sets = re.ranges.map((r, i) => ({ reps: r, weight: re.scheme === 'timed' || (ex.bodyweight && !top) ? null : weights[i] }))
  return { scheme: re.scheme, sets, progression, why, text: planText(re.scheme, sets, ex.bodyweight) }
}

export function planText(scheme: SetScheme, sets: PlannedSet[], bodyweight: boolean): string {
  const unit = scheme === 'timed' ? ' s' : ''
  if (scheme === 'straight' || scheme === 'timed') {
    const same = sets.every((s) => s.reps.min === sets[0].reps.min && s.reps.max === sets[0].reps.max && s.weight === sets[0].weight)
    if (same) return `${sets.length}×${rangeText(sets[0].reps)}${unit}${sets[0].weight != null ? ` @ ${lb(sets[0].weight)}` : bodyweight || scheme === 'timed' ? '' : ' @ ? lb'}`
  }
  if (scheme === 'rest_pause') {
    const [main, ...minis] = sets
    return `Rest-pause ${rangeText(main.reps)} + ${minis.length}×${minis.length ? rangeText(minis[0].reps) : ''}${main.weight != null ? ` @ ${lb(main.weight)}` : bodyweight ? '' : ' @ ? lb'} (15–20 s rests)`
  }
  const parts = sets.map((s) => `${rangeText(s.reps)}${unit}${s.weight != null ? ` @ ${lb(s.weight)}` : bodyweight ? '' : ' @ ? lb'}`)
  return `${SCHEME_LABELS[scheme]} ${parts.join(', ')}`
}

interface MuscleHits {
  /** Last day each muscle was a session's target */
  primary: Map<string, string>
  /** Last day each muscle was touched without being the target */
  secondary: Map<string, string>
}

function muscleHits(done: Workout[], routines: Map<number, Routine>, exercises: Map<number, Exercise>): MuscleHits {
  const primary = new Map<string, string>()
  const secondary = new Map<string, string>()
  const later = (m: Map<string, string>, k: string, day: string): void => {
    const cur = m.get(k)
    if (!cur || cur < day) m.set(k, day)
  }
  for (const w of done) {
    const r = w.routineId != null ? routines.get(w.routineId) : undefined
    const targets = new Set(r?.muscles ?? [])
    const touched = new Set<string>()
    const exIds = w.exercises.length ? w.exercises.map((e) => e.exerciseId) : (r?.exercises.map((e) => e.exerciseId) ?? [])
    for (const id of exIds) {
      const ex = exercises.get(id)
      if (!ex) continue
      for (const m of [...ex.primary, ...ex.secondary]) touched.add(m)
    }
    for (const m of targets) later(primary, m, w.day)
    for (const m of touched) if (!targets.has(m)) later(secondary, m, w.day)
  }
  return { primary, secondary }
}

export interface RuleCheck {
  ok: boolean
  /** Why not, in words */
  reason: string
}

/** Can `routine` be done on `day` given the finished sessions before it? */
export function checkRoutine(
  routine: Routine,
  day: string,
  done: Workout[],
  routines: Map<number, Routine>,
  exercises: Map<number, Exercise>,
  s: HealthSettings
): RuleCheck {
  const before = done.filter((w) => w.status === 'done' && w.day < day)
  if (routine.heavy) {
    const lastHeavy = [...before].reverse().find((w) => w.routineId != null && routines.get(w.routineId)?.heavy)
    if (lastHeavy) {
      const gap = daysBetween(lastHeavy.day, day)
      if (gap < s.heavyMinGapDays) {
        const prev = routines.get(lastHeavy.routineId!)!
        const alternates =
          s.allowUpperLowerBackToBack &&
          gap >= 1 &&
          ((prev.region === 'upper' && routine.region === 'lower') || (prev.region === 'lower' && routine.region === 'upper'))
        if (!alternates) {
          return { ok: false, reason: `${prev.name} was ${gap === 0 ? 'today' : 'yesterday'}: no back-to-back heavy ${prev.region === routine.region ? `${routine.region}-body ` : ''}days.` }
        }
      }
    }
  }
  const hits = muscleHits(before, routines, exercises)
  const exempt = new Set(s.exemptMuscles)
  for (const m of routine.muscles) {
    if (exempt.has(m)) continue
    const p = hits.primary.get(m)
    if (p && daysBetween(p, day) < s.restPrimaryDays) {
      return { ok: false, reason: `${cap(m)} was trained ${daysAgo(daysBetween(p, day))}; it rests ${s.restPrimaryDays} days.` }
    }
    const sec = hits.secondary.get(m)
    if (sec && daysBetween(sec, day) < s.restSecondaryDays) {
      return { ok: false, reason: `${cap(m)} was worked ${daysAgo(daysBetween(sec, day))}; it needs ${s.restSecondaryDays} days.` }
    }
  }
  return { ok: true, reason: '' }
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)
const daysAgo = (n: number): string => (n === 0 ? 'today' : n === 1 ? 'yesterday' : `${n} days ago`)

/** The rotation's next routine after the last finished session (the first one when there's none). */
export function nextInRotation(rotation: Routine[], done: Workout[], day: string): Routine | null {
  if (!rotation.length) return null
  const last = [...done].reverse().find((w) => w.status === 'done' && w.day < day && rotation.some((r) => r.id === w.routineId))
  if (!last) return rotation[0]
  const i = rotation.findIndex((r) => r.id === last.routineId)
  return rotation[(i + 1) % rotation.length]
}

export interface PlannerInput {
  day: string
  settings: HealthSettings
  routines: Routine[]
  exercises: Exercise[]
  /** Every logged session (any order) */
  workouts: Workout[]
}

/** Pick today's session: which routine (or rest) and why, without the per-exercise suggestions. */
export function pickSession(input: PlannerInput): { routine: Routine | null; reason: string } {
  const { day, settings: s } = input
  const routines = new Map(input.routines.map((r) => [r.id, r]))
  const exercises = new Map(input.exercises.map((e) => [e.id, e]))
  const done = input.workouts.filter((w) => w.status === 'done' && w.day < day).sort((a, b) => a.day.localeCompare(b.day))
  const rotation = input.routines.filter((r) => r.rotationOrder != null).sort((a, b) => a.rotationOrder! - b.rotationOrder!)
  if (!isGymDay(day, s)) return { routine: null, reason: `Not a gym day (gym days: ${s.gymDays.map((d) => WEEKDAY_LABELS[d]).join(', ')}).` }
  if (!rotation.length) return { routine: null, reason: 'No routines in the rotation yet.' }
  const next = nextInRotation(rotation, done, day)!
  if (s.strictOrder) {
    const check = checkRoutine(next, day, done, routines, exercises, s)
    if (check.ok) {
      const lastDone = done[done.length - 1]
      const missed = missedGymDays(day, lastDone?.day ?? null, input.workouts, s)
      return { routine: next, reason: missed ? `Next in the rotation (it moved to today; nothing piles up).` : 'Next in the rotation.' }
    }
    return { routine: null, reason: `Rest day: ${check.reason} ${next.name} moves to your next gym day.` }
  }
  // Flexible order: the rested routine whose target muscles are most overdue.
  const hits = muscleHits(done, routines, exercises)
  const overdue = (r: Routine): number => {
    const days = r.muscles.map((m) => {
      const p = hits.primary.get(m)
      return p ? daysBetween(p, day) : 999
    })
    return days.length ? Math.min(...days) : 0
  }
  const start = rotation.indexOf(next)
  const ordered = rotation.map((_, i) => rotation[(start + i) % rotation.length])
  const ok = ordered.filter((r) => checkRoutine(r, day, done, routines, exercises, s).ok)
  if (!ok.length) return { routine: null, reason: `Rest day: ${checkRoutine(next, day, done, routines, exercises, s).reason}` }
  let best = ok[0]
  for (const r of ok) if (overdue(r) > overdue(best)) best = r
  return { routine: best, reason: `${best.muscles.map(cap).join(' + ')} rested and most overdue.` }
}

/** Gym days between the last session and today with nothing logged (for wording only; never a guilt trip). */
function missedGymDays(day: string, lastDay: string | null, workouts: Workout[], s: HealthSettings): number {
  if (!lastDay) return 0
  let n = 0
  for (let d = addDays(lastDay, 1); d < day; d = addDays(d, 1)) {
    if (isGymDay(d, s) && !workouts.some((w) => w.day === d)) n++
  }
  return n
}

/** History of one exercise's logged sets, most recent first, from sessions before `day`. */
export function exerciseHistory(exerciseId: number, workouts: Workout[], day: string): LoggedSet[][] {
  return workouts
    .filter((w) => w.status === 'done' && w.day < day)
    .sort((a, b) => b.day.localeCompare(a.day))
    .map((w) => w.exercises.find((e) => e.exerciseId === exerciseId)?.sets)
    .filter((s): s is LoggedSet[] => !!s && s.length > 0)
}

/** The whole "Today's workout" card. */
export function planWorkout(input: PlannerInput): WorkoutPlan {
  const { day, settings: s } = input
  const exercises = new Map(input.exercises.map((e) => [e.id, e]))
  const routines = new Map(input.routines.map((r) => [r.id, r]))
  const logged = input.workouts.find((w) => w.day === day)
  let routine: Routine | null
  let reason: string
  let kind: WorkoutPlan['kind']
  if (logged) {
    routine = logged.routineId != null ? (routines.get(logged.routineId) ?? null) : null
    kind = logged.status
    reason = logged.status === 'skipped' ? 'Skipped today. The plan just recomputes; nothing piles up.' : 'Logged today.'
  } else {
    const pick = pickSession(input)
    routine = pick.routine
    reason = pick.reason
    kind = routine ? 'gym' : 'rest'
  }
  const planned: PlannedExercise[] = routine
    ? routine.exercises.map((re) => {
        const ex = exercises.get(re.exerciseId)
        const sug = suggestExercise(re, { bodyweight: ex?.bodyweight ?? false }, exerciseHistory(re.exerciseId, input.workouts, day), s.deloadPercent)
        const log = logged?.exercises.find((e) => e.exerciseId === re.exerciseId)
        return { exerciseId: re.exerciseId, name: re.name, ...sug, done: !!log, logged: log?.sets ?? null, notes: re.notes }
      })
    : []
  const next = nextSession(input)
  const title = routine
    ? `${kind === 'skipped' ? 'Skipped' : kind === 'done' ? 'Done' : 'Today'}: ${routine.name}. ${routine.focus}.`
    : 'Rest day'
  const lines = [title, ...planned.map((p, i) => `${i + 1}) ${p.name} ${p.text}${p.done ? ' ✓' : ''}`)]
  if (kind === 'rest') lines.push(reason)
  if (next) lines.push(`Next: ${WEEKDAY_LABELS[dayOfWeek(next.day)]} ${next.day}: ${next.routineName} (${next.focus})`)
  return {
    day,
    kind,
    routine: routine
      ? { id: routine.id, name: routine.name, focus: routine.focus, region: routine.region, heavy: routine.heavy, notes: routine.notes }
      : null,
    exercises: planned,
    title,
    reason,
    next,
    text: lines.join('\n')
  }
}

/** The next gym session after `day`, assuming today's plan happens. */
export function nextSession(input: PlannerInput): WorkoutPlan['next'] {
  const { day } = input
  let workouts = input.workouts
  const today = workouts.find((w) => w.day === day)
  if (!today) {
    const pick = pickSession(input)
    if (pick.routine) workouts = [...workouts, { id: -1, day, routineId: pick.routine.id, status: 'done', note: '', exercises: [], createdAt: '' }]
  }
  for (let d = addDays(day, 1), i = 0; i < 14; d = addDays(d, 1), i++) {
    if (!isGymDay(d, input.settings)) continue
    const pick = pickSession({ ...input, day: d, workouts })
    if (pick.routine) return { day: d, routineName: pick.routine.name, focus: pick.routine.focus }
  }
  return null
}

// ---------------------------------------------------------------- foods, recipes, menus

export const AISLES = ['produce', 'grains', 'canned', 'condiments', 'nuts', 'bakery', 'cooler', 'frozen', 'supplements', 'other'] as const
export type Aisle = (typeof AISLES)[number]
/** Fred Meyer walk order */
export const AISLE_LABELS: Record<Aisle, string> = {
  produce: 'Produce',
  grains: 'Center: grains & dry goods',
  canned: 'Center: canned & boxed',
  condiments: 'Oils, spices & condiments',
  nuts: 'Nuts & seeds',
  bakery: 'Bread',
  cooler: 'Cooler',
  frozen: 'Frozen',
  supplements: 'Supplements',
  other: 'Other'
}

export interface Food {
  id: number
  name: string
  aisle: Aisle
  /** One serving = unitQty × unit, e.g. 1 × "cup cooked" */
  unitQty: number
  unit: string
  grams: number | null
  /** What you buy, e.g. "can (15 oz)", and how many servings it holds */
  purchaseUnit: string
  servingsPerPurchase: number
  /** Kept at home; listed under "check you have" instead of bought every week */
  pantry: boolean
  nutrients: Nutrients
  allergens: string[]
  fdcId: number | null
  source: 'estimate' | 'usda' | 'manual'
  updatedAt: string
}

export interface Ingredient {
  foodId: number
  /** Servings of the food per portion of the recipe */
  servings: number
}

export type RecipeStatus = 'mine' | 'suggested' | 'rejected'

export interface Recipe {
  id: number
  name: string
  slot: RecipeSlot
  /** 'batch' = cooked on prep day and portioned into containers; 'fresh' = made when eaten */
  prep: 'batch' | 'fresh'
  ingredients: Ingredient[]
  status: RecipeStatus
  tested: boolean
  /** OK to take to work */
  packable: boolean
  activeMinutes: number
  totalMinutes: number
  fridgeDays: number
  freezerOk: boolean
  tips: string
  createdAt: string
}

export interface RecipeView extends Recipe {
  perPortion: Nutrients
  /** Allergens it contains (from its foods); a recipe with any is never planned */
  allergens: string[]
}

export interface Menu {
  id: number
  name: string
  slots: Record<DayType, Partial<Record<MealSlot, number | null>>>
  active: boolean
  sortOrder: number
}

export function foodAllergens(food: Pick<Food, 'name' | 'allergens'>, allergens: string[]): string[] {
  const name = food.name.toLowerCase()
  return allergens.filter((a) => food.allergens.includes(a) || name.includes(a))
}

export function recipeView(r: Recipe, foods: Map<number, Food>, allergens: string[]): RecipeView {
  let n: Nutrients = {}
  const found = new Set<string>()
  for (const ing of r.ingredients) {
    const f = foods.get(ing.foodId)
    if (!f) continue
    n = addNutrients(n, f.nutrients, ing.servings)
    for (const a of foodAllergens(f, allergens)) found.add(a)
  }
  return { ...r, perPortion: n, allergens: [...found] }
}

export interface DayMeal {
  slot: MealSlot
  label: string
  time: string
  recipeId: number | null
  name: string | null
  /** Batch container number in the week's prep (1-based), null for fresh meals */
  container: number | null
  storage: 'fridge' | 'freezer' | null
  /** An exception replaced this meal */
  exception: MealLogEntry | null
}

export interface MealLogEntry {
  id: number
  day: string
  /** The slot it replaces; null = an extra on top of the plan */
  slot: MealSlot | null
  description: string
  nutrients: Nutrients
  createdAt: string
}

/** The prep day a date's batch meals were cooked on: the prep day strictly before it. */
export function weekStartFor(date: string, prepDay: number): string {
  let d = addDays(date, -1)
  while (dayOfWeek(d) !== prepDay) d = addDays(d, -1)
  return d
}

/** The next prep day on or after `date` (shopping + cooking for the coming week). */
export function upcomingWeekStart(date: string, prepDay: number): string {
  let d = date
  while (dayOfWeek(d) !== prepDay) d = addDays(d, 1)
  return d
}

/** The 7 days a prep week feeds: prep day + 1 … prep day + 7. */
export const weekDays = (weekStart: string): string[] => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i + 1))

export interface Container {
  n: number
  day: string
  slot: MealSlot
  recipeId: number
  name: string
  storage: 'fridge' | 'freezer' | 'cook fresh'
}

/** The week's batch containers in eating order, with fridge vs freezer from the food-safety window. */
export function weekContainers(weekStart: string, menu: Menu | null, recipes: Map<number, RecipeView>, s: HealthSettings): Container[] {
  if (!menu) return []
  const out: Container[] = []
  for (const day of weekDays(weekStart)) {
    const t = dayType(day, s)
    for (const slot of MEAL_SLOTS) {
      const id = menu.slots[t][slot]
      const r = id != null ? recipes.get(id) : undefined
      if (!r || r.prep !== 'batch') continue
      const age = daysBetween(weekStart, day)
      const limit = Math.min(r.fridgeDays, s.fridgeDays)
      out.push({
        n: out.length + 1,
        day,
        slot,
        recipeId: r.id,
        name: r.name,
        storage: age <= limit ? 'fridge' : r.freezerOk ? 'freezer' : 'cook fresh'
      })
    }
  }
  return out
}

/** A recipe can be planned: it's in "My meals" and has no allergen. */
export const plannable = (r: RecipeView | undefined): r is RecipeView => !!r && r.status === 'mine' && r.allergens.length === 0

export function dayMeals(
  day: string,
  menu: Menu | null,
  recipes: Map<number, RecipeView>,
  containers: Container[],
  exceptions: MealLogEntry[],
  s: HealthSettings
): DayMeal[] {
  const t = dayType(day, s)
  return MEAL_SLOTS.map((slot) => {
    const id = menu?.slots[t][slot] ?? null
    const r = id != null ? recipes.get(id) : undefined
    const ok = plannable(r)
    const c = containers.find((x) => x.day === day && x.slot === slot)
    return {
      slot,
      label: MEAL_SLOT_LABELS[slot],
      time: s.mealTimes[t][slot],
      recipeId: ok ? r.id : null,
      name: ok ? r.name : null,
      container: c ? c.n : null,
      storage: c && c.storage !== 'cook fresh' ? c.storage : null,
      exception: exceptions.find((e) => e.day === day && e.slot === slot) ?? null
    }
  })
}

/** What he ate that day: the plan, minus replaced meals, plus exceptions/extras, plus supplements. */
export function dayIntake(meals: DayMeal[], recipes: Map<number, RecipeView>, exceptions: MealLogEntry[], s: HealthSettings): Nutrients {
  let n: Nutrients = {}
  for (const m of meals) {
    if (m.exception) continue
    const r = m.recipeId != null ? recipes.get(m.recipeId) : undefined
    if (r) n = addNutrients(n, r.perPortion)
  }
  for (const e of exceptions) n = addNutrients(n, e.nutrients)
  for (const sup of s.supplements) n = addNutrients(n, sup.nutrients)
  return n
}

/**
 * Rough generic estimates for "ate something else" (Claude passes its own numbers when it has
 * them; this is the fallback so no detail is ever asked).
 */
export function estimateMeal(description: string, slot: MealSlot | null): Nutrients {
  const d = description.toLowerCase()
  const table: [RegExp, Nutrients][] = [
    [/burger|fast food|mcdonald|wendy|burger king|fries/, { kcal: 1000, protein: 35, fat: 50, carbs: 100, fiber: 5, sodium: 1800, iron: 4, calcium: 200, potassium: 800 }],
    [/pizza/, { kcal: 850, protein: 35, fat: 35, carbs: 95, fiber: 5, sodium: 1900, iron: 5, calcium: 450, potassium: 500 }],
    [/burrito|taco|chipotle|mexican/, { kcal: 950, protein: 40, fat: 35, carbs: 115, fiber: 15, sodium: 2000, iron: 6, calcium: 300, potassium: 1000 }],
    [/sandwich|sub|subway/, { kcal: 650, protein: 30, fat: 22, carbs: 75, fiber: 6, sodium: 1500, iron: 4, calcium: 200, potassium: 600 }],
    [/salad/, { kcal: 450, protein: 15, fat: 25, carbs: 35, fiber: 8, sodium: 700, iron: 3, calcium: 150, potassium: 900, vitC: 40, vitA: 400 }],
    [/skip|nothing|didn'?t eat|missed/, {}],
    [/snack|chips|candy|bar/, { kcal: 300, protein: 5, fat: 15, carbs: 35, fiber: 2, sodium: 300 }]
  ]
  for (const [re, n] of table) if (re.test(d)) return n
  const kcal = slot === 'snack1' || slot === 'snack2' ? 300 : slot === 'breakfast' ? 500 : 750
  return { kcal, protein: Math.round(kcal / 25), fat: Math.round((kcal * 0.35) / 9), carbs: Math.round((kcal * 0.45) / 4), fiber: 5, sodium: Math.round(kcal * 1.5) }
}

// ---------------------------------------------------------------- weekly nutrient check

export interface NutrientRow {
  key: NutrientKey
  label: string
  unit: string
  kind: 'min' | 'max'
  /** Average per day over the window */
  average: number
  target: number
  /** average / target, 0..∞ */
  ratio: number
  /** Days under target (min) / over the limit (max) */
  offDays: number
  /** Consistently low (min) or high (max) */
  flag: 'low' | 'high' | null
}

export interface FixSuggestion {
  kind: 'swap' | 'add'
  nutrient: NutrientKey
  text: string
  /** swap: the menu slot and recipes */
  dayType?: DayType
  slot?: MealSlot
  fromRecipeId?: number | null
  toRecipeId?: number
  /** add: the food to add */
  foodId?: number
  /** Extra per day on average */
  gainPerDay: number
}

/** Low = average under 90% of target and under target on at least 4 of the days. */
export function nutrientRows(days: Nutrients[], targets: Nutrients): NutrientRow[] {
  const n = Math.max(1, days.length)
  return NUTRIENTS.filter((d) => targets[d.key] != null).map((d) => {
    const target = targets[d.key]!
    const total = days.reduce((sum, x) => sum + (x[d.key] ?? 0), 0)
    const average = total / n
    const ratio = target ? average / target : 0
    const offDays = days.filter((x) => (d.kind === 'min' ? (x[d.key] ?? 0) < target : (x[d.key] ?? 0) > target)).length
    const flag =
      d.kind === 'min'
        ? ratio < 0.9 && offDays >= Math.min(4, n)
          ? 'low'
          : null
        : ratio > 1.1 && offDays >= Math.min(4, n)
          ? 'high'
          : null
    return { key: d.key, label: d.label, unit: d.unit, kind: d.kind, average, target, ratio, offDays, flag }
  })
}

/** Simple add-ons per nutrient: food name (matched case-insensitively) + how to say it. */
export const ADD_ONS: { nutrient: NutrientKey; food: string; amount: string; slot: MealSlot; servings: number }[] = [
  { nutrient: 'iron', food: 'spinach', amount: 'a handful of spinach', slot: 'dinner', servings: 1 },
  { nutrient: 'folate', food: 'spinach', amount: 'a handful of spinach', slot: 'dinner', servings: 1 },
  { nutrient: 'fiber', food: 'chia', amount: '1 Tbsp chia seeds', slot: 'breakfast', servings: 1 },
  { nutrient: 'calcium', food: 'almond milk', amount: 'a glass of fortified almond milk', slot: 'snack2', servings: 1 },
  { nutrient: 'vitD', food: 'almond milk', amount: 'a glass of fortified almond milk', slot: 'snack2', servings: 1 },
  { nutrient: 'potassium', food: 'banana', amount: 'a banana', slot: 'snack2', servings: 1 },
  { nutrient: 'magnesium', food: 'hemp', amount: '1 Tbsp hemp hearts', slot: 'breakfast', servings: 1 },
  { nutrient: 'zinc', food: 'hemp', amount: '1 Tbsp hemp hearts', slot: 'breakfast', servings: 1 },
  { nutrient: 'vitC', food: 'bell pepper', amount: '½ cup bell pepper', slot: 'lunch', servings: 1 },
  { nutrient: 'vitA', food: 'carrot', amount: '½ cup carrots', slot: 'lunch', servings: 1 },
  { nutrient: 'protein', food: 'protein powder', amount: 'an extra scoop of protein in the smoothie', slot: 'snack1', servings: 1 },
  { nutrient: 'kcal', food: 'peanut butter', amount: '2 Tbsp peanut butter', slot: 'snack2', servings: 1 },
  { nutrient: 'fat', food: 'olive oil', amount: '1 Tbsp olive oil on lunch', slot: 'lunch', servings: 1 }
]

/** How many days of the week use each day type. */
export function dayTypeCounts(s: HealthSettings): Record<DayType, number> {
  const work = s.workDays.length
  return { workday: work, dayoff: 7 - work }
}

/**
 * For each consistently low nutrient (worst first, up to 3): the best swap within next week's menu
 * (same slot, from "My meals", not cutting calories by more than 10%), else a simple add.
 */
export function suggestFixes(
  rows: NutrientRow[],
  menu: Menu | null,
  recipes: Map<number, RecipeView>,
  foods: Food[],
  s: HealthSettings
): FixSuggestion[] {
  const low = rows.filter((r) => r.flag === 'low').sort((a, b) => a.ratio - b.ratio).slice(0, 5)
  const out: FixSuggestion[] = []
  const counts = dayTypeCounts(s)
  const usedSwaps = new Set<string>()
  for (const row of low) {
    const k = row.key
    let best: FixSuggestion | null = null
    if (menu) {
      for (const t of ['workday', 'dayoff'] as const) {
        for (const slot of MEAL_SLOTS) {
          if (usedSwaps.has(`${t}:${slot}`)) continue
          const curId = menu.slots[t][slot] ?? null
          const cur = curId != null ? recipes.get(curId) : undefined
          for (const c of recipes.values()) {
            if (!plannable(c) || c.slot !== slotKind(slot) || c.id === curId) continue
            if (t === 'workday' && (slot === 'lunch' || slot === 'snack1') && !c.packable) continue
            const gainPortion = (c.perPortion[k] ?? 0) - (cur?.perPortion[k] ?? 0)
            const kcalChange = (c.perPortion.kcal ?? 0) - (cur?.perPortion.kcal ?? 0)
            if (gainPortion <= 0 || kcalChange < -0.1 * (cur?.perPortion.kcal ?? 0)) continue
            const gainPerDay = (gainPortion * counts[t]) / 7
            if (!best || gainPerDay > best.gainPerDay) {
              const def = NUTRIENT_BY_KEY.get(k)!
              best = {
                kind: 'swap',
                nutrient: k,
                dayType: t,
                slot,
                fromRecipeId: curId,
                toRecipeId: c.id,
                gainPerDay,
                text: cur
                  ? `Swap ${t === 'workday' ? 'work-day' : 'day-off'} ${MEAL_SLOT_LABELS[slot].toLowerCase()} ${cur.name} for ${c.name}: +${fmtAmount(gainPortion)} ${def.unit} ${nutrientWord(def)} per meal.`
                  : `Add ${c.name} as the ${t === 'workday' ? 'work-day' : 'day-off'} ${MEAL_SLOT_LABELS[slot].toLowerCase()}: +${fmtAmount(gainPortion)} ${def.unit} ${nutrientWord(def)}.`
              }
            }
          }
        }
      }
    }
    // A swap must close a meaningful share of the gap, else an add is simpler.
    const gap = row.target - row.average
    if (best && best.gainPerDay >= gap * 0.25) {
      usedSwaps.add(`${best.dayType}:${best.slot}`)
      out.push(best)
      continue
    }
    const add = ADD_ONS.find((a) => a.nutrient === k)
    const food = add ? foods.find((f) => f.name.toLowerCase().includes(add.food) && foodAllergens(f, s.allergens).length === 0) : undefined
    if (add && food) {
      const def = NUTRIENT_BY_KEY.get(k)!
      const gain = (food.nutrients[k] ?? 0) * add.servings
      out.push({
        kind: 'add',
        nutrient: k,
        foodId: food.id,
        slot: add.slot,
        gainPerDay: gain,
        text: `Add ${add.amount} to ${MEAL_SLOT_LABELS[add.slot].toLowerCase()} each day: +${fmtAmount(gain)} ${def.unit} ${nutrientWord(def)}.`
      })
    } else if (best) {
      usedSwaps.add(`${best.dayType}:${best.slot}`)
      out.push(best)
    }
  }
  return out
}

/** "fiber", "iron", but "Vitamin C", "Vitamin B12" */
export const nutrientWord = (d: NutrientDef): string => (d.label.startsWith('Vitamin') ? d.label : d.label.toLowerCase())

export function fmtAmount(n: number): string {
  if (n >= 100) return String(Math.round(n))
  if (n >= 10) return (Math.round(n * 10) / 10).toString()
  return (Math.round(n * 100) / 100).toString()
}

/** Average daily intake if a menu is eaten for a week (work days and days off weighted). */
export function menuDailyAverage(menu: Menu, recipes: Map<number, RecipeView>, s: HealthSettings): Nutrients {
  const counts = dayTypeCounts(s)
  let n: Nutrients = {}
  for (const t of ['workday', 'dayoff'] as const) {
    for (const slot of MEAL_SLOTS) {
      const id = menu.slots[t][slot]
      const r = id != null ? recipes.get(id) : undefined
      if (plannable(r)) n = addNutrients(n, r.perPortion, counts[t] / 7)
    }
  }
  for (const sup of s.supplements) n = addNutrients(n, sup.nutrients)
  return n
}

/**
 * Next week's menu: rotate among the active menus (never the same one twice in a row when there's
 * a choice), preferring the menu that best fixes last week's low nutrients.
 */
export function chooseMenu(menus: Menu[], lastMenuId: number | null, lowNutrients: NutrientKey[], recipes: Map<number, RecipeView>, targets: Nutrients, s: HealthSettings): Menu | null {
  const active = menus.filter((m) => m.active).sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
  if (!active.length) return null
  const lastIdx = active.findIndex((m) => m.id === lastMenuId)
  // Rotation order after last week's menu
  const ordered = active.map((_, i) => active[(Math.max(lastIdx, -1) + 1 + i) % active.length])
  const candidates = ordered.length > 1 ? ordered.filter((m) => m.id !== lastMenuId) : ordered
  if (!lowNutrients.length) return candidates[0]
  const score = (m: Menu): number => {
    const avg = menuDailyAverage(m, recipes, s)
    return lowNutrients.reduce((sum, k) => sum + Math.min(1.2, (avg[k] ?? 0) / (targets[k] || 1)), 0)
  }
  let best = candidates[0]
  for (const m of candidates) if (score(m) > score(best) + 1e-9) best = m
  return best
}

// ---------------------------------------------------------------- grocery list + prep

export interface GroceryLine {
  foodId: number
  name: string
  aisle: Aisle
  servings: number
  /** "10.5 cup cooked" */
  amount: string
  /** "4 × can (15 oz)" */
  buy: string
  pantry: boolean
}

export interface GroceryList {
  weekStart: string
  menuName: string | null
  aisles: { aisle: Aisle; label: string; lines: GroceryLine[] }[]
  /** Pantry items the week uses (check you have them) */
  pantry: GroceryLine[]
  /** "Never sweet potatoes (allergy)" */
  warnings: string[]
  text: string
}

/** Portions of each plannable recipe eaten in the week (batch + fresh). */
export function weekPortions(weekStart: string, menu: Menu | null, recipes: Map<number, RecipeView>, s: HealthSettings): Map<number, number> {
  const out = new Map<number, number>()
  if (!menu) return out
  for (const day of weekDays(weekStart)) {
    const t = dayType(day, s)
    for (const slot of MEAL_SLOTS) {
      const id = menu.slots[t][slot]
      const r = id != null ? recipes.get(id) : undefined
      if (plannable(r)) out.set(r.id, (out.get(r.id) ?? 0) + 1)
    }
  }
  return out
}

const amountText = (f: Food, servings: number): string => `${fmtAmount(servings * f.unitQty)} ${f.unit}`

export function groceryList(weekStart: string, menu: Menu | null, recipes: Map<number, RecipeView>, foods: Map<number, Food>, s: HealthSettings): GroceryList {
  const totals = new Map<number, number>()
  for (const [rid, portions] of weekPortions(weekStart, menu, recipes, s)) {
    const r = recipes.get(rid)!
    for (const ing of r.ingredients) totals.set(ing.foodId, (totals.get(ing.foodId) ?? 0) + ing.servings * portions)
  }
  const lines: GroceryLine[] = []
  for (const [foodId, servings] of totals) {
    const f = foods.get(foodId)
    if (!f || foodAllergens(f, s.allergens).length) continue
    const units = Math.max(1, Math.ceil(servings / f.servingsPerPurchase - 0.05))
    lines.push({ foodId, name: f.name, aisle: f.aisle, servings, amount: amountText(f, servings), buy: `${units} × ${f.purchaseUnit}`, pantry: f.pantry })
  }
  lines.sort((a, b) => a.name.localeCompare(b.name))
  const aisles = AISLES.map((a) => ({ aisle: a, label: AISLE_LABELS[a], lines: lines.filter((l) => l.aisle === a && !l.pantry) })).filter((g) => g.lines.length)
  const pantry = lines.filter((l) => l.pantry)
  const warnings = s.allergens.map((a) => `Never ${a}${a.endsWith('s') ? '' : a.endsWith('o') ? 'es' : 's'} (allergy)`)
  const text = [
    `Groceries for the week of ${weekStart}${menu ? ` (${menu.name})` : ''}`,
    ...warnings.map((w) => `⚠ ${w}`),
    ...aisles.flatMap((g) => [``, `${g.label}:`, ...g.lines.map((l) => `- ${l.name}: ${l.buy} (${l.amount})`)]),
    ...(pantry.length ? ['', 'Check you have:', ...pantry.map((l) => `- ${l.name} (${l.amount})`)] : [])
  ].join('\n')
  return { weekStart, menuName: menu?.name ?? null, aisles, pantry, warnings, text }
}

export interface PrepPlan {
  weekStart: string
  /** Each batch recipe: portions + scaled ingredients */
  batches: { recipeId: number; name: string; portions: number; activeMinutes: number; ingredients: { name: string; amount: string }[]; tips: string }[]
  containers: Container[]
  /** "Wed: move containers 9–14 (Fri–Sun) from the freezer to the fridge" */
  thawReminder: string | null
  text: string
}

export function prepPlan(weekStart: string, menu: Menu | null, recipes: Map<number, RecipeView>, foods: Map<number, Food>, s: HealthSettings): PrepPlan {
  const containers = weekContainers(weekStart, menu, recipes, s)
  const portions = new Map<number, number>()
  for (const c of containers) portions.set(c.recipeId, (portions.get(c.recipeId) ?? 0) + 1)
  const batches = [...portions].map(([rid, n]) => {
    const r = recipes.get(rid)!
    return {
      recipeId: rid,
      name: r.name,
      portions: n,
      activeMinutes: r.activeMinutes,
      ingredients: r.ingredients.flatMap((ing) => {
        const f = foods.get(ing.foodId)
        return f ? [{ name: f.name, amount: amountText(f, ing.servings * n) }] : []
      }),
      tips: r.tips
    }
  })
  const frozen = containers.filter((c) => c.storage === 'freezer')
  const thawDate = frozen.length ? weekDays(weekStart).find((d) => dayOfWeek(d) === s.thawDay) ?? null : null
  const span = (list: Container[]): string => {
    const days = [...new Set(list.map((c) => WEEKDAY_LABELS[dayOfWeek(c.day)]))]
    return days.length > 1 ? `${days[0]}–${days[days.length - 1]}` : days[0]
  }
  const nums = (list: Container[]): string => (list.length > 1 ? `${list[0].n}–${list[list.length - 1].n}` : `${list[0].n}`)
  const thawReminder = frozen.length && thawDate ? `Move containers ${nums(frozen)} (${span(frozen)}) from the freezer to the fridge.` : null
  const fridge = containers.filter((c) => c.storage === 'fridge')
  const fresh = containers.filter((c) => c.storage === 'cook fresh')
  const text = [
    `Meal prep (${WEEKDAY_LABELS[dayOfWeek(weekStart)]} ${weekStart})${menu ? `: ${menu.name}` : ''}`,
    ...batches.map((b) => `Cook ${b.name} ×${b.portions} (~${b.activeMinutes} min active): ${b.ingredients.map((i) => `${i.name} ${i.amount}`).join(', ')}${b.tips ? `. Tips: ${b.tips}` : ''}`),
    containers.length ? `Portion into ${containers.length} containers, numbered in eating order:` : 'No batch meals this week.',
    ...(fridge.length ? [`- Fridge: #${nums(fridge)} (${span(fridge)})`] : []),
    ...(frozen.length ? [`- Freezer: #${nums(frozen)} (${span(frozen)})`] : []),
    ...(fresh.length ? [`- Cook fresh (doesn't freeze): #${nums(fresh)} (${span(fresh)})`] : []),
    ...(thawReminder ? [`${WEEKDAY_LABELS[s.thawDay]}: ${thawReminder}`] : [])
  ].join('\n')
  return { weekStart, batches, containers, thawReminder, text }
}

// ---------------------------------------------------------------- weight + measurements

export interface WeighIn {
  day: string
  lb: number
}

export interface Measurement {
  day: string
  waist: number | null
  chest: number | null
  shoulders: number | null
  arms: number | null
}

export interface WeightProgress {
  points: { day: string; lb: number; trend: number }[]
  current: number | null
  /** Smoothed (7-day average) current weight */
  trend: number | null
  start: { day: string; lb: number } | null
  goal: number
  /** lb/week over the last 3 weeks of the trend (null with under a week of data) */
  ratePerWeek: number | null
  /** At the current pace */
  projectedDate: string | null
  /** The target-pace band from the start: [low, high] at each point's day */
  band: { day: string; low: number; high: number }[]
  status: 'on-track' | 'slow' | 'fast' | 'unknown'
  /** In words */
  summary: string
}

/** Trailing 7-day average at each weigh-in. */
export function smoothWeights(points: WeighIn[]): { day: string; lb: number; trend: number }[] {
  const sorted = [...points].sort((a, b) => a.day.localeCompare(b.day))
  return sorted.map((p) => {
    const window = sorted.filter((q) => q.day <= p.day && daysBetween(q.day, p.day) < 7)
    return { day: p.day, lb: p.lb, trend: window.reduce((s, q) => s + q.lb, 0) / window.length }
  })
}

/** Least-squares slope (lb/day) of the trend over the last `days` days. */
function slopePerDay(points: { day: string; trend: number }[], days: number): number | null {
  if (points.length < 2) return null
  const end = points[points.length - 1].day
  const win = points.filter((p) => daysBetween(p.day, end) <= days)
  if (win.length < 2 || daysBetween(win[0].day, end) < 7) return null
  const xs = win.map((p) => daysBetween(win[0].day, p.day))
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length
  const my = win.reduce((a, p) => a + p.trend, 0) / win.length
  let num = 0
  let den = 0
  win.forEach((p, i) => {
    num += (xs[i] - mx) * (p.trend - my)
    den += (xs[i] - mx) ** 2
  })
  return den ? num / den : null
}

export function weightProgress(weighIns: WeighIn[], s: HealthSettings, today: string): WeightProgress {
  const points = smoothWeights(weighIns)
  const last = points[points.length - 1]
  const start = s.startDate ? { day: s.startDate, lb: s.startWeightLb } : points[0] ? { day: points[0].day, lb: points[0].lb } : null
  const slope = slopePerDay(points, 21)
  const ratePerWeek = slope == null ? null : slope * 7
  const trend = last ? last.trend : null
  let projectedDate: string | null = null
  if (trend != null && ratePerWeek && ratePerWeek > 0 && trend < s.goalWeightLb) {
    projectedDate = addDays(today, Math.ceil(((s.goalWeightLb - trend) / ratePerWeek) * 7))
  }
  const band = start
    ? [start.day, ...points.map((p) => p.day), today]
        .filter((d, i, arr) => arr.indexOf(d) === i && d >= start.day)
        .sort()
        .map((day) => {
          const weeks = daysBetween(start.day, day) / 7
          return { day, low: start.lb + s.paceMinLb * weeks, high: start.lb + s.paceMaxLb * weeks }
        })
    : []
  let status: WeightProgress['status'] = 'unknown'
  if (ratePerWeek != null) status = ratePerWeek < s.paceMinLb ? 'slow' : ratePerWeek > s.paceMaxLb ? 'fast' : 'on-track'
  const summary =
    trend == null
      ? 'No weigh-ins yet. Weigh in once a week (same time of day).'
      : ratePerWeek == null
        ? `${trend.toFixed(1)} lb. Need a couple of weeks of weigh-ins to see the pace.`
        : `${trend.toFixed(1)} lb, ${ratePerWeek >= 0 ? '+' : ''}${ratePerWeek.toFixed(2)} lb/week (target ${s.paceMinLb}–${s.paceMaxLb}).` +
          (projectedDate ? ` ${s.goalWeightLb} lb around ${projectedDate} at this pace.` : '')
  return { points, current: last?.lb ?? null, trend, start, goal: s.goalWeightLb, ratePerWeek, projectedDate, band, status, summary }
}

/** Step the calorie adjustment makes when the weekly pace is off target. */
export const CALORIE_STEP = 150

/**
 * The weigh-in review: when the pace has been off target (judged on at least 14 days of weigh-ins),
 * nudge calories by CALORIE_STEP, at most once every 14 days. Returns the new adjustment (unchanged when nothing to do).
 */
export function reviewCalories(
  progress: WeightProgress,
  current: { adjustment: number; lastChangedAt: string | null },
  today: string
): { adjustment: number; changed: boolean; reason: string } {
  if (progress.ratePerWeek == null || progress.status === 'on-track' || progress.status === 'unknown') {
    return { adjustment: current.adjustment, changed: false, reason: '' }
  }
  // Two weeks of weigh-ins before judging the pace (water swings), and two weeks between changes.
  const pts = progress.points
  if (pts.length < 2 || daysBetween(pts[0].day, pts[pts.length - 1].day) < 14) {
    return { adjustment: current.adjustment, changed: false, reason: '' }
  }
  if (current.lastChangedAt && daysBetween(current.lastChangedAt, today) < 14) {
    return { adjustment: current.adjustment, changed: false, reason: '' }
  }
  const delta = progress.status === 'slow' ? CALORIE_STEP : -CALORIE_STEP
  const next = Math.max(-1000, Math.min(1500, current.adjustment + delta))
  return {
    adjustment: next,
    changed: next !== current.adjustment,
    reason:
      progress.status === 'slow'
        ? `Gaining ${progress.ratePerWeek.toFixed(2)} lb/week, under the target pace: +${CALORIE_STEP} kcal a day (bigger portions or a calorie-dense snack).`
        : `Gaining ${progress.ratePerWeek.toFixed(2)} lb/week, faster than the target pace: −${CALORIE_STEP} kcal a day.`
  }
}

/** Parse "Weigh-in YYYY-MM-DD: NNN lb" lines from note text. */
export function parseWeighInNotes(text: string): WeighIn[] {
  const out: WeighIn[] = []
  for (const m of text.matchAll(/Weigh-in (\d{4}-\d{2}-\d{2}):\s*(\d{2,3}(?:\.\d+)?)\s*lb/gi)) {
    out.push({ day: m[1], lb: Number(m[2]) })
  }
  return out
}

// ---------------------------------------------------------------- "today" (Brief / Now / MCP)

export interface StrengthPoint {
  day: string
  weight: number
  reps: number
}

export interface StrengthRow {
  exerciseId: number
  name: string
  points: StrengthPoint[]
  target: { ratio: number; reps: string; weight: number | null; note?: string } | null
}

export interface HealthToday {
  date: string
  dayType: DayType
  workout: WorkoutPlan
  meals: DayMeal[]
  /** The meal to eat right now (within the eat window of its time), if any */
  eatNow: DayMeal | null
  /** The next meal later today */
  nextMeal: DayMeal | null
  calories: { planned: number; target: number; under: number }
  protein: { planned: number; target: number }
  /** One-liners: thaw reminder, weigh-in due, measurements due, calorie warning… */
  reminders: string[]
  weighInDue: boolean
  measurementsDue: boolean
  weight: { trend: number | null; goal: number; summary: string; recent: number[] }
  disclaimer: string
  /** Plain text (MCP / Brief) */
  text: string
}

const toMinutes = (t: string): number => {
  const [h, m] = t.split(':').map(Number)
  return h * 60 + m
}

export function eatNowAt(meals: DayMeal[], minutes: number, windowMin: number): { now: DayMeal | null; next: DayMeal | null } {
  let now: DayMeal | null = null
  let next: DayMeal | null = null
  for (const m of meals) {
    if (!m.name && !m.exception) continue
    const t = toMinutes(m.time)
    if (t <= minutes && minutes - t < windowMin) now = m
    if (t > minutes && !next) next = m
  }
  return { now, next }
}

export function mealLine(m: DayMeal): string {
  if (m.exception) return `${m.label}: ${m.exception.description} (logged)`
  if (!m.name) return `${m.label}: nothing planned`
  const where = m.container ? ` (container ${m.container}${m.storage === 'freezer' ? ', freezer' : ''})` : ''
  return `${m.label}: ${m.name}${where}`
}
