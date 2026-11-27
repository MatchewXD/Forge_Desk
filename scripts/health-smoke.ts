// Health autopilot (Forge #202): seed data, the "today's workout" planner over a simulated month
// (rotation, rest rules, no back-to-back heavy days, missed days), progressive overload, meal
// exceptions, the weekly nutrient check (gap → swap suggestion), menu rotation, grocery list totals,
// prep containers (fridge vs freezer), weigh-ins (note import, trend, calorie review), "Eat now",
// attaching the grocery checklist to the board, and the USDA FoodData Central reader (fake fetch).
// Plain Node against temp databases:
//   npm run test:health
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DayJobRepository,
  HealthRepository,
  SCHEMA_VERSION,
  TaskRepository,
  TimeRepository,
  UsdaApiError,
  addDays,
  checkRoutine,
  chooseMenu,
  daysBetween,
  dayOfWeek,
  getUsdaFood,
  openDatabase,
  parseRanges,
  parseUsdaNutrients,
  parseWeighInNotes,
  perServing,
  reviewCalories,
  searchUsdaFoods,
  suggestExercise,
  suggestFixes,
  weightProgress,
  DEFAULT_HEALTH_SETTINGS,
  type Routine,
  type Workout
} from '../src/shared/db/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-health-'))
let n = 0
const fresh = (): { db: ReturnType<typeof openDatabase>; clock: { t: Date }; health: HealthRepository; tasks: TaskRepository } => {
  const db = openDatabase(join(dir, `h${++n}.db`))
  const clock = { t: new Date(2026, 10, 22, 7, 0) } // Sun 2026-11-22, 7:00
  return { db, clock, health: new HealthRepository(db, { now: () => clock.t }), tasks: new TaskRepository(db) }
}
const at = (day: string, hh = 7, mm = 0): Date => {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d, hh, mm)
}

try {
  assert.ok(SCHEMA_VERSION >= 22, 'the Health tables (migration 22) exist')
  assert.equal(dayOfWeek('2026-11-22'), 0, '2026-11-22 is a Sunday')

  // ---------- seed ----------
  {
    const { db, health } = fresh()
    const routines = health.listRoutines()
    const rotation = routines.filter((r) => r.rotationOrder != null).map((r) => r.name)
    assert.deepEqual(rotation, ['Heavy A', 'Heavy B', 'Heavy C'])
    assert.ok(routines.every((r) => r.rotationOrder == null || r.heavy), 'the rotation is all heavy days')
    assert.equal(routines.find((r) => r.name === 'Heavy B')!.region, 'lower')
    const s = health.getSettings()
    assert.deepEqual([s.age, s.calorieTarget, s.proteinTarget, s.goalWeightLb], [32, 2800, 140, 165])
    assert.deepEqual(s.allergens, ['sweet potato'])
    assert.deepEqual(s.gymDays, [0, 1, 3])
    assert.ok(health.listFoods().length > 30)
    assert.ok(health.listRecipes().some((r) => r.status === 'suggested'))
    assert.equal(health.listMenus().length, 3)
    // Seeding runs once (a second repository on the same DB adds nothing)
    const count = health.listRecipes().length
    new HealthRepository(db)
    assert.equal(new HealthRepository(db).listRecipes().length, count)
    // Day-job work days (Forge #198) win when that setting exists
    db.prepare("INSERT INTO app_settings (key, value) VALUES ('dayjob.settings', ?)").run(JSON.stringify({ workDays: [1, 2, 3, 4, 5] }))
    assert.deepEqual(health.getSettings().workDays, [1, 2, 3, 4, 5])
    assert.equal(health.workDaysSource(), 'day-job')
    // ...including when they are saved by the real DayJobRepository (integration branch, Forge #206)
    new DayJobRepository(db, new TimeRepository(db)).saveSettings({ workDays: [2, 4, 5, 6] })
    assert.deepEqual(health.getSettings().workDays, [2, 4, 5, 6])
    db.close()
  }

  // ---------- planner: a simulated month (rotation, rest rules, missed days) ----------
  {
    const { db, clock, health } = fresh()
    const start = '2026-11-22'
    const missed = new Set(['2026-11-30']) // a Monday: B moves to Wednesday
    const log: { day: string; name: string }[] = []
    for (let i = 0; i < 35; i++) {
      const day = addDays(start, i)
      clock.t = at(day)
      const plan = health.getWorkoutPlan(day)
      const gymDay = [0, 1, 3].includes(dayOfWeek(day))
      if (!gymDay) {
        assert.equal(plan.kind, 'rest', `${day} is not a gym day`)
        continue
      }
      if (missed.has(day)) continue // nothing logged, never a guilt trip: the plan just recomputes
      if (plan.kind === 'gym') {
        health.logWorkout({ day, status: 'done' })
        log.push({ day, name: plan.routine!.name })
      }
    }
    const names = log.map((l) => `${l.day.slice(5)} ${l.name.slice(-1)}`)
    // Week 1 + 2 normal: Sun A, Mon B, Wed C
    assert.deepEqual(names.slice(0, 6), ['11-22 A', '11-23 B', '11-25 C', '11-29 A', '12-02 B', '12-06 C'], names.join(', '))
    // Missed Mon 11-30: B moved to Wed 12-02 and C to Sun 12-06 (no doubling up).
    // Mon 12-07: A would be back-to-back upper days after C on Sunday → rest; A on Wed.
    assert.ok(!log.some((l) => l.day === '2026-12-07'), 'no back-to-back upper heavy days')
    assert.equal(log.find((l) => l.day === '2026-12-09')?.name, 'Heavy A')
    const routines = new Map(health.listRoutines().map((r) => [r.id, r]))
    const workouts = health.listWorkouts()
    // Every session respects every rule at the time it was done
    for (const w of workouts) {
      const r = routines.get(w.routineId!)!
      const ok = checkRoutine(r, w.day, workouts, routines, new Map(health.listExercises().map((e) => [e.id, e])), health.getSettings())
      assert.ok(ok.ok, `${w.day} ${r.name}: ${ok.reason}`)
    }
    // No heavy day directly after another unless it alternates upper/lower; same-muscle targets ≥ 4 days apart
    for (let i = 1; i < workouts.length; i++) {
      const a = workouts[i - 1]
      const b = workouts[i]
      const ra = routines.get(a.routineId!)!
      const rb = routines.get(b.routineId!)!
      if (daysBetween(a.day, b.day) < 2) assert.notEqual(ra.region, rb.region, `${a.day}/${b.day} back-to-back ${ra.region}`)
    }
    for (const m of ['chest', 'shoulders', 'quads']) {
      const days = workouts.filter((w) => routines.get(w.routineId!)!.muscles.includes(m)).map((w) => w.day)
      for (let i = 1; i < days.length; i++) assert.ok(daysBetween(days[i - 1], days[i]) >= 4, `${m} rested 4 days (${days[i - 1]} → ${days[i]})`)
    }
    // The card text
    clock.t = at('2026-12-27')
    const card = health.getWorkoutPlan('2026-12-27')
    assert.match(card.title, /^Today: Heavy [ABC]\. /)
    assert.match(card.text, /1\) /)
    assert.ok(card.next, 'shows the next session')
    db.close()
  }

  // ---------- strict "every other day" when upper/lower alternation is off; flexible order ----------
  {
    const { db, health } = fresh()
    health.updateSettings({ gymDays: [0, 1, 2, 3, 4, 5, 6], allowUpperLowerBackToBack: false })
    const days: string[] = []
    for (let i = 0; i < 21; i++) {
      const day = addDays('2026-11-22', i)
      const plan = health.getWorkoutPlan(day)
      if (plan.kind === 'gym') {
        health.logWorkout({ day, status: 'done' })
        days.push(day)
      }
    }
    for (let i = 1; i < days.length; i++) assert.ok(daysBetween(days[i - 1], days[i]) >= 2, `heavy days ${days[i - 1]} and ${days[i]} back to back`)
    assert.ok(days.length >= 7)
    db.close()
  }
  {
    const { db, health } = fresh()
    health.updateSettings({ strictOrder: false })
    const plan = health.getWorkoutPlan('2026-11-22')
    assert.equal(plan.kind, 'gym')
    assert.match(plan.reason, /most overdue/)
    db.close()
  }

  // ---------- progressive overload ----------
  {
    const re = { exerciseId: 1, name: 'Incline DB press', scheme: 'rpt' as const, ranges: parseRanges('4-6, 6-8'), increment: 5, notes: '' }
    const first = suggestExercise(re, { bodyweight: false }, [], 10)
    assert.equal(first.progression, 'first')
    assert.deepEqual(first.sets.map((s) => s.weight), [null, null])
    const up = suggestExercise(re, { bodyweight: false }, [[{ reps: 6, weight: 50 }, { reps: 8, weight: 45 }]], 10)
    assert.equal(up.progression, 'up')
    assert.deepEqual(up.sets.map((s) => s.weight), [55, 50], 'RPT: top +5, then −10%')
    assert.match(up.text, /RPT 4–6 @ 55 lb, 6–8 @ 50 lb/)
    const repeat = suggestExercise(re, { bodyweight: false }, [[{ reps: 5, weight: 50 }, { reps: 8, weight: 45 }]], 10)
    assert.deepEqual([repeat.progression, repeat.sets[0].weight], ['repeat', 50])
    const missOnce = suggestExercise(re, { bodyweight: false }, [[{ reps: 3, weight: 50 }, { reps: 6, weight: 45 }]], 10)
    assert.deepEqual([missOnce.progression, missOnce.sets[0].weight], ['repeat', 50])
    const deload = suggestExercise(re, { bodyweight: false }, [[{ reps: 3, weight: 50 }], [{ reps: 2, weight: 50 }]], 10)
    assert.equal(deload.progression, 'deload')
    assert.equal(deload.sets[0].weight, 45)
    const bw = suggestExercise({ ...re, scheme: 'straight', ranges: parseRanges('3x10-15') }, { bodyweight: true }, [[{ reps: 15, weight: null }]], 10)
    assert.equal(bw.progression, 'reps')
    assert.equal(bw.text, '3×10–15')

    // Through the repository: Done as planned (with a weight) → next time +5; quick edit with misses → repeat
    const { db, health } = fresh()
    const day1 = '2026-11-22'
    const a = health.getWorkoutPlan(day1)
    const incline = a.exercises.find((e) => e.name === 'Incline DB press')!
    health.logWorkout({ day: day1, status: 'done', exercises: [{ exercise: incline.exerciseId, sets: [{ reps: 6, weight: 50 }, { reps: 8, weight: 45 }] }] })
    let plan = health.getWorkoutPlan(day1)
    assert.equal(plan.kind, 'done')
    assert.ok(plan.exercises.find((e) => e.exerciseId === incline.exerciseId)!.done)
    // Next A (week later): +5
    for (const d of ['2026-11-23', '2026-11-25']) health.logWorkout({ day: d, status: 'done' })
    plan = health.getWorkoutPlan('2026-11-29')
    assert.equal(plan.routine!.name, 'Heavy A')
    assert.equal(plan.exercises.find((e) => e.exerciseId === incline.exerciseId)!.sets[0].weight, 55)
    // Done without sets = done as planned (top of every range at the suggested weight)
    health.logWorkout({ day: '2026-11-29', status: 'done', exercises: [{ exercise: 'Incline DB press' }] })
    const logged = health.listWorkouts('2026-11-29', '2026-11-29')[0].exercises[0].sets
    assert.deepEqual(logged, [{ reps: 6, weight: 55 }, { reps: 8, weight: 50 }])
    // Undo
    health.unlogExercise('2026-11-29', incline.exerciseId)
    assert.equal(health.getWorkoutPlan('2026-11-29').kind, 'gym')
    // Strength progress: top-set weights + bodyweight-ratio target
    const strength = health.strengthProgress().find((r) => r.name === 'Incline DB press')!
    assert.deepEqual(strength.points.map((p) => p.weight), [50])
    assert.equal(strength.target!.weight, Math.round((1.45 * 135) / 5) * 5)
    db.close()
  }

  // ---------- skip today: no guilt, same routine next gym day ----------
  {
    const { db, health } = fresh()
    const sun = health.getWorkoutPlan('2026-11-22')
    health.logWorkout({ day: '2026-11-22', status: 'skipped' })
    assert.equal(health.getWorkoutPlan('2026-11-22').kind, 'skipped')
    assert.match(health.getWorkoutPlan('2026-11-22').reason, /nothing piles up/)
    assert.equal(health.getWorkoutPlan('2026-11-23').routine!.name, sun.routine!.name, 'the skipped session moves to the next gym day')
    health.clearWorkout('2026-11-22')
    assert.equal(health.getWorkoutPlan('2026-11-22').kind, 'gym')
    assert.throws(() => health.logWorkout({ day: 'nope', status: 'done' }), /Invalid date/)
    db.close()
  }

  // ---------- add exercise / routine (Claude from dictation) ----------
  {
    const { db, health } = fresh()
    health.addExercise({ name: 'Barbell row', primary: ['back'], secondary: ['biceps'], heavyCompound: true })
    const r = health.addRoutine({ name: 'Pull', focus: 'Back + biceps', region: 'upper', exercises: [{ exercise: 'Barbell row', scheme: 'straight', ranges: '4x8' }, { exercise: 'Incline DB curl', ranges: '3x8-12' }] })
    assert.deepEqual(r.muscles, ['back', 'biceps'])
    assert.equal(r.rotationOrder, 4)
    assert.ok(r.heavy)
    assert.throws(() => health.addRoutine({ name: 'Pull', exercises: [{ exercise: 'Barbell row', ranges: '4x8' }] }), /already exists/)
    assert.throws(() => health.addRoutine({ name: 'X', exercises: [{ exercise: 'Nope', ranges: '4x8' }] }), /No exercise "Nope"/)
    health.setRotation(r.id, null)
    assert.equal(health.listRoutines().find((x) => x.id === r.id)!.rotationOrder, null)
    assert.deepEqual(parseRanges('12/10/8/6').map((x) => x.min), [12, 10, 8, 6])
    assert.throws(() => parseRanges('lots'), /Couldn't read/)
    db.close()
  }

  // ---------- meals: today, exceptions, allergy ----------
  {
    const { db, clock, health } = fresh()
    // Tue 2026-11-24 is a work day. Week of Sun 11-22: Mon = container 1/2, Tue = 3/4
    clock.t = at('2026-11-24', 12, 10)
    const today = health.getToday()
    assert.equal(today.dayType, 'workday')
    assert.equal(today.workout.kind, 'rest')
    assert.equal(today.eatNow?.slot, 'lunch')
    assert.equal(today.eatNow?.container, 3)
    assert.equal(today.eatNow?.storage, 'fridge')
    assert.match(today.text, /Eat now: Lunch: .* \(container 3\)/)
    assert.equal(today.nextMeal?.slot, 'snack2')
    assert.equal(today.calories.target, 2800)
    const planned = today.calories.planned
    assert.ok(planned > 2000, `planned ${planned}`)
    // "Ate fast food for lunch": replaces the lunch, rough estimate, no detail asked
    const e = health.logMealException({ slot: 'lunch', description: 'fast food burger and fries' })
    assert.equal(e.nutrients.kcal, 1000)
    const after = health.getToday()
    assert.ok(after.meals.find((m) => m.slot === 'lunch')!.exception)
    assert.notEqual(after.calories.planned, planned)
    // Claude's own numbers win
    const e2 = health.logMealException({ slot: 'lunch', description: 'Chipotle bowl', nutrients: { kcal: 1100, protein: 50 } })
    assert.equal(health.listMealLog('2026-11-24', '2026-11-24').length, 1, 'one exception per slot (replaced)')
    assert.deepEqual([e2.nutrients.kcal, e2.nutrients.protein], [1100, 50])
    health.removeMealException(e2.id)
    assert.equal(health.getToday().calories.planned, planned)
    // Allergy: sweet potato can never go into My meals
    health.addFood({ name: 'Sweet potato', aisle: 'produce', unit: 'cup', nutrients: { kcal: 115 } })
    assert.throws(() => health.addRecipe({ name: 'SP bowl', slot: 'lunch', ingredients: [{ food: 'Sweet potato', servings: 1 }] }), /Allergy/)
    const sp = health.addRecipe({ name: 'SP bowl', slot: 'lunch', status: 'suggested', ingredients: [{ food: 'Sweet potato', servings: 1 }] })
    assert.deepEqual(sp.allergens, ['sweet potato'])
    assert.throws(() => health.setRecipeStatus(sp.id, 'mine'), /Allergy/)
    assert.ok(!health.mealSuggestions().some((x) => x.recipe.id === sp.id), 'never suggested')
    // Suggestions: quick preps only, with why; Not for me is remembered
    const sugg = health.mealSuggestions()
    assert.ok(sugg.length > 0 && sugg.every((x) => x.recipe.activeMinutes <= 45))
    assert.ok(sugg[0].why.length > 0)
    health.setRecipeStatus(sugg[0].recipe.id, 'rejected')
    assert.ok(!health.mealSuggestions().some((x) => x.recipe.id === sugg[0].recipe.id))
    db.close()
  }

  // ---------- weekly nutrient check: a gap → a swap suggestion; menu rotation prefers the fix ----------
  {
    const { db, clock, health } = fresh()
    health.updateSettings({ supplements: [] })
    health.addRecipe({ name: 'Eggs only', slot: 'breakfast', ingredients: [{ food: 'Eggs', servings: 3 }] })
    health.addRecipe({ name: 'Plain rice bowl', slot: 'lunch', prep: 'batch', ingredients: [{ food: 'Brown rice', servings: 2 }, { food: 'Olive oil', servings: 2 }] })
    health.addRecipe({ name: 'Rice and tofu', slot: 'dinner', prep: 'batch', ingredients: [{ food: 'Brown rice', servings: 2 }, { food: 'Extra-firm tofu', servings: 2 }] })
    const low = health.saveMenu({
      name: 'Low fiber',
      workday: { breakfast: 'Eggs only', lunch: 'Plain rice bowl', dinner: 'Rice and tofu' },
      dayoff: { breakfast: 'Eggs only', lunch: 'Plain rice bowl', dinner: 'Rice and tofu' }
    })
    health.setWeekMenu('2026-11-15', low.id)
    health.setWeekMenu('2026-11-22', low.id)
    clock.t = at('2026-11-29', 9)
    const check = health.weeklyCheck() // 11-22 … 11-28
    assert.equal(check.days.length, 7)
    const fiber = check.rows.find((r) => r.key === 'fiber')!
    assert.equal(fiber.flag, 'low', `fiber ${fiber.average} / ${fiber.target}`)
    assert.ok(check.low.includes('fiber'))
    // Next week is chosen to fix it (rotation away from "Low fiber", toward more fiber)
    assert.notEqual(check.nextWeek.menuId, low.id)
    assert.match(check.nextWeek.reason, /fiber/)
    // With "Low fiber" forced for next week too, the fix is a concrete swap
    health.setWeekMenu(check.nextWeek.weekStart, low.id)
    const check2 = health.weeklyCheck()
    assert.ok(check2.suggestions.length > 0 && check2.suggestions.length <= 5)
    const swap = check2.suggestions.find((x) => x.kind === 'swap' && x.fromRecipeId != null)!
    assert.match(swap.text, /^Swap work-day \w+ .* for .*: \+[\d.]+ .* per meal\.$/)
    assert.match(check2.text, /For next week:/)
    // Only fiber low → the fix is a concrete swap toward a higher-fiber meal from My meals
    const onlyFiber = check2.rows.map((r) => ({ ...r, flag: r.key === 'fiber' ? ('low' as const) : null }))
    const recipesNow = new Map(health.listRecipes().map((r) => [r.id, r]))
    const fixes = suggestFixes(onlyFiber, low, recipesNow, health.listFoods(), health.getSettings())
    assert.equal(fixes.length, 1)
    assert.equal(fixes[0].kind, 'swap')
    assert.equal(fixes[0].nutrient, 'fiber')
    assert.match(fixes[0].text, /^Swap (work-day|day-off) (lunch|dinner|breakfast) .* for .*: \+[\d.]+ g fiber per meal\.$/)
    assert.ok(recipesNow.get(fixes[0].toRecipeId!)!.status === 'mine')
    // A gap no swap can fix → a simple add (vitamin D: only fortified almond milk has it)
    const onlyD = check2.rows.map((r) => ({ ...r, flag: r.key === 'vitD' ? ('low' as const) : null }))
    const dFix = suggestFixes(onlyD, low, recipesNow, health.listFoods(), health.getSettings())
    assert.equal(dFix[0].kind, 'add')
    assert.match(dFix[0].text, /almond milk/)
    // chooseMenu (pure): rotation without gaps, preference with gaps
    const recipes = new Map(health.listRecipes().map((r) => [r.id, r]))
    const menus = health.listMenus()
    const s = health.getSettings()
    const t = check.targets
    assert.equal(chooseMenu(menus, menus[0].id, [], recipes, t, s)!.id, menus[1].id, 'plain rotation: the next one')
    assert.notEqual(chooseMenu(menus, menus[0].id, ['fiber'], recipes, t, s)!.id, low.id)
    db.close()
  }

  // ---------- grocery list totals + prep plan ----------
  {
    const { db, clock, health } = fresh()
    clock.t = at('2026-11-21', 20) // Saturday evening → next week = Sun 11-22
    assert.equal(health.defaultWeekStart(), '2026-11-22')
    const growth = health.listMenus().find((m) => m.name.startsWith('Growth'))!
    health.setWeekMenu('2026-11-22', growth.id)
    const list = health.getGroceryList()
    const line = (name: string) => list.aisles.flatMap((a) => a.lines).find((l) => l.name === name)
    // Brown rice: lunch bowl 1 + stir-fry 1.5 per day × 7
    assert.equal(line('Brown rice')!.servings, 17.5)
    assert.equal(line('Brown rice')!.amount, '17.5 cup cooked')
    assert.equal(line('Brown rice')!.buy, '2 × bag (2 lb dry)')
    // Bananas: smoothie 2 + banana + PB, every day
    assert.equal(line('Banana')!.servings, 21)
    assert.equal(line('Banana')!.buy, '21 × banana')
    // Tofu: 2 servings (8 oz) × 7 = 14 servings → 4 blocks
    assert.equal(line('Extra-firm tofu')!.buy, '4 × block (14 oz)')
    assert.equal(list.aisles[0].aisle, 'produce', 'walk order: produce first')
    assert.ok(list.pantry.some((p) => p.name === 'Olive oil'), 'pantry items listed separately')
    assert.ok(list.warnings.some((w) => /Never sweet potatoes/.test(w)))
    assert.match(list.text, /⚠ Never sweet potatoes/)
    const prep = health.getPrepPlan()
    assert.equal(prep.containers.length, 14)
    assert.deepEqual(prep.containers.filter((c) => c.storage === 'fridge').map((c) => c.n), [1, 2, 3, 4, 5, 6, 7, 8])
    assert.deepEqual(prep.containers.filter((c) => c.storage === 'freezer').map((c) => c.n), [9, 10, 11, 12, 13, 14])
    assert.equal(prep.thawReminder, 'Move containers 9–14 (Fri–Sun) from the freezer to the fridge.')
    assert.match(prep.text, /Cook Cold grain bowl ×7 .*Brown rice 7 cup cooked/)
    // Wednesday reminder shows on Today
    clock.t = at('2026-11-25', 9)
    assert.ok(health.getToday().reminders.some((r) => r.startsWith('Move containers 9–14')))

    // Attach to the board: checklist under "Grocery shopping", prep note on "Meal prep"
    const tasks = new TaskRepository(db)
    const v = tasks.createTask({ title: 'Life' })
    const p = tasks.createTask({ title: 'Home', parentId: v.id })
    const m = tasks.createTask({ title: 'Weekly', parentId: p.id })
    const g = tasks.createTask({ title: 'Grocery shopping', parentId: m.id, recurrence: 'weekly' })
    const mp = tasks.createTask({ title: 'Meal prep', parentId: m.id })
    clock.t = at('2026-11-21', 20)
    const res = health.attachWeekTasks(tasks)
    assert.equal(res.groceryTaskId, g.id)
    assert.equal(res.mealPrepTaskId, mp.id)
    const items = tasks.listTasks({ parentId: g.id })
    assert.equal(items.length, res.items)
    assert.ok(items[0].title.startsWith('⚠ Never sweet potatoes'))
    assert.ok(items.some((t) => t.title === 'Produce: Banana, 21 × banana'))
    assert.match(tasks.listNotes(mp.id)[0].text, /Portion into 14 containers/)
    // Again: replaces its own items, keeps anything Matt added by hand
    tasks.createTask({ title: 'Paper towels', parentId: g.id })
    health.attachWeekTasks(tasks)
    const again = tasks.listTasks({ parentId: g.id })
    assert.equal(again.length, res.items + 1)
    assert.ok(again.some((t) => t.title === 'Paper towels'))
    db.close()
  }

  // ---------- weight: note import, trend, projection, calorie review ----------
  {
    assert.deepEqual(parseWeighInNotes('Weigh-in 2026-11-20: 135 lb\nWeigh-in 2026-11-27: 135.6 lb'), [
      { day: '2026-11-20', lb: 135 },
      { day: '2026-11-27', lb: 135.6 }
    ])
    const { db, clock, health } = fresh()
    const tasks = new TaskRepository(db)
    const v = tasks.createTask({ title: 'Life' })
    const hp = tasks.createTask({ title: 'Health', parentId: v.id })
    tasks.addNote(hp.id, 'Weigh-in 2026-11-20: 135 lb', 'claude')
    clock.t = at('2026-11-22', 7)
    const today = health.getToday()
    assert.deepEqual(health.listWeighIns(), [{ day: '2026-11-20', lb: 135 }])
    assert.equal(today.weighInDue, false)
    assert.equal(today.measurementsDue, true)
    assert.equal(health.importWeighInNotes(), 0, 'imports once')
    // Slow gain for 3 weeks → +150 kcal through the rotation, at most every 14 days
    clock.t = at('2026-11-27')
    health.logWeighIn(135.1, '2026-11-27')
    clock.t = at('2026-12-04')
    const r1 = health.logWeighIn(135.2, '2026-12-04')
    assert.equal(r1.progress.status, 'slow')
    assert.match(r1.calorieChange!, /\+150 kcal/)
    assert.equal(health.calorieInfo().kcal, 2950)
    clock.t = at('2026-12-11')
    assert.equal(health.logWeighIn(135.3, '2026-12-11').calorieChange, null, 'not again within 14 days')
    // Pure: on track, projection, band
    const s = { ...DEFAULT_HEALTH_SETTINGS, startDate: '2026-11-20', startWeightLb: 135 }
    const prog = weightProgress(
      [
        { day: '2026-11-20', lb: 135 },
        { day: '2026-11-27', lb: 135.4 },
        { day: '2026-12-04', lb: 135.8 },
        { day: '2026-12-11', lb: 136.2 }
      ],
      s,
      '2026-12-11'
    )
    assert.equal(prog.status, 'on-track')
    assert.ok(prog.ratePerWeek! > 0.3 && prog.ratePerWeek! < 0.5)
    assert.ok(prog.projectedDate && prog.projectedDate > '2027-12-01')
    assert.equal(prog.band[0].low, 135)
    assert.equal(reviewCalories(prog, { adjustment: 0, lastChangedAt: null }, '2026-12-11').changed, false)
    // Measurements
    health.logMeasurements({ waist: 29.5, arms: 13 })
    assert.equal(health.getToday().measurementsDue, false)
    assert.throws(() => health.logWeighIn(5), /60–600/)
    db.close()
  }

  // ---------- calorie formula ----------
  {
    const { db, health } = fresh()
    health.updateSettings({ calorieTarget: null, proteinTarget: null })
    const c = health.calorieInfo()
    // Mifflin-St Jeor, 135 lb, 66 in, 32, male: ~1,505 BMR × 1.55 + 400
    assert.equal(c.bmr, 1505)
    assert.equal(c.maintenance, 2330)
    assert.equal(c.kcal, 2730)
    assert.equal(c.protein, 135)
    assert.match(c.formula, /Mifflin-St Jeor/)
    db.close()
  }

  // ---------- USDA FoodData Central (fake fetch; the key never appears in errors) ----------
  {
    const KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'
    const calls: string[] = []
    const fake = async (url: string) => {
      calls.push(url)
      if (url.includes('/foods/search')) {
        return { ok: true, status: 200, json: async () => ({ foods: [{ fdcId: 173944, description: 'Bananas, raw', dataType: 'SR Legacy', foodNutrients: [{ nutrientNumber: '208', value: 89 }] }] }) }
      }
      if (url.includes('/food/173944')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fdcId: 173944,
            description: 'Bananas, raw',
            dataType: 'SR Legacy',
            foodNutrients: [
              { nutrient: { number: '208' }, amount: 89 },
              { nutrient: { number: '203' }, amount: 1.09 },
              { nutrient: { number: '306' }, amount: 358 },
              { nutrient: { number: '417' }, amount: 20 }
            ]
          })
        }
      }
      return { ok: false, status: 403, json: async () => ({ error: { message: `bad key ${KEY}` } }) }
    }
    const hits = await searchUsdaFoods(KEY, 'banana', fake)
    assert.deepEqual(hits, [{ fdcId: 173944, description: 'Bananas, raw', dataType: 'SR Legacy' }])
    assert.ok(calls[0].startsWith('https://api.nal.usda.gov/fdc/v1/foods/search?'))
    const food = await getUsdaFood(KEY, 173944, fake)
    assert.deepEqual(food.per100g, { kcal: 89, protein: 1.09, potassium: 358, folate: 20 })
    assert.deepEqual(perServing(food.per100g, 118), { kcal: 105.02, protein: 1.29, potassium: 422.44, folate: 23.6 })
    assert.deepEqual(parseUsdaNutrients([{ nutrientNumber: '303', value: 0.26 }]), { iron: 0.26 })
    await assert.rejects(getUsdaFood(KEY, 1, fake), (e: unknown) => e instanceof UsdaApiError && e.kind === 'auth' && !e.message.includes(KEY))
    await assert.rejects(searchUsdaFoods(KEY, 'x', async () => { throw new Error(`net ${KEY}`) }), (e: unknown) => e instanceof UsdaApiError && e.kind === 'network' && !e.message.includes(KEY))
    // Stored per serving + cached
    const { db, health } = fresh()
    const banana = health.listFoods().find((f) => f.name === 'Banana')!
    const updated = health.applyUsdaFood(banana.id, food.fdcId, perServing(food.per100g, banana.grams!), food.raw)
    assert.equal(updated.source, 'usda')
    assert.equal(updated.fdcId, 173944)
    assert.ok(health.getUsdaCache('food:173944'))
    db.close()
  }

  // ---------- rule check helper on a hand-built history ----------
  {
    const { db, health } = fresh()
    const routines = health.listRoutines()
    const byName = (n: string): Routine => routines.find((r) => r.name === n)!
    const map = new Map(routines.map((r) => [r.id, r]))
    const ex = new Map(health.listExercises().map((e) => [e.id, e]))
    const w = (day: string, r: Routine): Workout => ({ id: 0, day, routineId: r.id, status: 'done', note: '', exercises: [], createdAt: '' })
    const s = health.getSettings()
    // Upper after upper the next day: refused; legs after upper: fine
    assert.equal(checkRoutine(byName('Heavy C'), '2026-11-23', [w('2026-11-22', byName('Heavy A'))], map, ex, s).ok, false)
    assert.equal(checkRoutine(byName('Heavy B'), '2026-11-23', [w('2026-11-22', byName('Heavy A'))], map, ex, s).ok, true)
    // Same target muscles 3 days later: refused (4-day rest)
    const again = checkRoutine(byName('Heavy A'), '2026-11-25', [w('2026-11-22', byName('Heavy A'))], map, ex, s)
    assert.equal(again.ok, false)
    assert.match(again.reason, /rests 4 days/)
    db.close()
  }

  console.log('health-smoke: all checks passed')
} finally {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* a DB left open by a failed check; the OS temp cleanup gets it */
  }
}
