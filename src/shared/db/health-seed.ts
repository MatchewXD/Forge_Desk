// Health autopilot seed data (Forge #202), from Matt's merged health plan (docs/health-seed.md).
// Nutrient values per serving are approximate USDA SR Legacy / label values ("estimate"); the app
// can refresh any food from USDA FoodData Central once a key is saved.
import type { Aisle, Nutrients, RecipeSlot, RepRange, RoutineRegion, SetScheme } from './health.ts'

/** kcal, protein, fat, carbs, fiber (g), iron, calcium (mg), vitD, b12 (µg), magnesium, zinc, potassium, vitC (mg), folate, vitA (µg), sodium (mg) */
function n(...v: number[]): Nutrients {
  const keys = ['kcal', 'protein', 'fat', 'carbs', 'fiber', 'iron', 'calcium', 'vitD', 'b12', 'magnesium', 'zinc', 'potassium', 'vitC', 'folate', 'vitA', 'sodium'] as const
  const out: Nutrients = {}
  keys.forEach((k, i) => {
    if (v[i]) out[k] = v[i]
  })
  return out
}

export interface SeedFood {
  name: string
  aisle: Aisle
  unitQty: number
  unit: string
  grams: number | null
  purchaseUnit: string
  servingsPerPurchase: number
  pantry?: boolean
  nutrients: Nutrients
  allergens?: string[]
}

export const SEED_FOODS: SeedFood[] = [
  // Produce
  { name: 'Banana', aisle: 'produce', unitQty: 1, unit: 'medium', grams: 118, purchaseUnit: 'banana', servingsPerPurchase: 1, nutrients: n(105, 1.3, 0.4, 27, 3.1, 0.3, 6, 0, 0, 32, 0.2, 422, 10, 24, 4, 1) },
  { name: 'Red potatoes', aisle: 'produce', unitQty: 1, unit: 'cup cubed', grams: 150, purchaseUnit: 'bag (5 lb)', servingsPerPurchase: 15, nutrients: n(135, 3.5, 0.2, 30, 2.7, 1.2, 15, 0, 0, 33, 0.5, 820, 15, 25, 0, 10) },
  { name: 'Russet potatoes', aisle: 'produce', unitQty: 1, unit: 'cup cubed', grams: 150, purchaseUnit: 'bag (5 lb)', servingsPerPurchase: 15, nutrients: n(115, 3, 0.1, 26, 2.5, 1.3, 18, 0, 0, 35, 0.4, 620, 14, 21, 0, 8) },
  { name: 'Broccoli', aisle: 'produce', unitQty: 1, unit: 'cup chopped', grams: 91, purchaseUnit: 'crown', servingsPerPurchase: 3, nutrients: n(31, 2.5, 0.3, 6, 2.4, 0.7, 43, 0, 0, 19, 0.4, 288, 81, 57, 28, 30) },
  { name: 'Kale', aisle: 'produce', unitQty: 1, unit: 'cup chopped', grams: 21, purchaseUnit: 'bunch', servingsPerPurchase: 6, nutrients: n(7, 0.6, 0.3, 0.9, 0.8, 0.3, 52, 0, 0, 7, 0.1, 72, 19, 13, 50, 11) },
  { name: 'Spinach', aisle: 'produce', unitQty: 1, unit: 'cup raw', grams: 30, purchaseUnit: 'bag (10 oz)', servingsPerPurchase: 9, nutrients: n(7, 0.9, 0.1, 1.1, 0.7, 0.8, 30, 0, 0, 24, 0.2, 167, 8.4, 58, 141, 24) },
  { name: 'Bell pepper', aisle: 'produce', unitQty: 0.5, unit: 'cup chopped', grams: 75, purchaseUnit: 'pepper', servingsPerPurchase: 2, nutrients: n(20, 0.7, 0.2, 4.5, 1.5, 0.3, 5, 0, 0, 9, 0.2, 160, 95, 34, 117, 3) },
  { name: 'Carrots', aisle: 'produce', unitQty: 0.5, unit: 'cup chopped', grams: 64, purchaseUnit: 'bag (2 lb)', servingsPerPurchase: 14, nutrients: n(26, 0.6, 0.2, 6, 1.8, 0.2, 21, 0, 0, 8, 0.2, 205, 3.8, 12, 535, 44) },
  { name: 'Onion', aisle: 'produce', unitQty: 0.5, unit: 'cup chopped', grams: 80, purchaseUnit: 'onion', servingsPerPurchase: 2, nutrients: n(32, 0.9, 0.1, 7.5, 1.4, 0.2, 18, 0, 0, 8, 0.1, 117, 6, 15, 0, 3) },
  { name: 'Avocado', aisle: 'produce', unitQty: 0.25, unit: 'avocado', grams: 50, purchaseUnit: 'avocado', servingsPerPurchase: 4, nutrients: n(80, 1, 7.3, 4.3, 3.4, 0.3, 6, 0, 0, 15, 0.3, 243, 5, 41, 4, 4) },
  { name: 'Lime', aisle: 'produce', unitQty: 0.5, unit: 'lime', grams: 33, purchaseUnit: 'lime', servingsPerPurchase: 2, nutrients: n(10, 0.2, 0, 3.5, 0.9, 0.2, 11, 0, 0, 2, 0, 34, 10, 3, 1, 1) },
  { name: 'Garlic', aisle: 'produce', unitQty: 1, unit: 'clove', grams: 3, purchaseUnit: 'head', servingsPerPurchase: 10, nutrients: n(4, 0.2, 0, 1, 0.1, 0, 5, 0, 0, 1, 0, 12, 0.9, 0, 0, 1) },
  { name: 'Ginger', aisle: 'produce', unitQty: 1, unit: 'tsp grated', grams: 2, purchaseUnit: 'root', servingsPerPurchase: 15, nutrients: n(2, 0, 0, 0.4, 0, 0, 0, 0, 0, 1, 0, 8, 0, 0, 0, 0) },
  // Center aisles
  { name: 'Rolled oats', aisle: 'grains', unitQty: 0.5, unit: 'cup dry', grams: 40, purchaseUnit: 'canister (42 oz)', servingsPerPurchase: 30, nutrients: n(150, 5, 2.5, 27, 4, 1.7, 20, 0, 0, 55, 1.5, 150, 0, 14, 0, 0) },
  { name: 'Brown rice', aisle: 'grains', unitQty: 1, unit: 'cup cooked', grams: 195, purchaseUnit: 'bag (2 lb dry)', servingsPerPurchase: 13, nutrients: n(218, 4.5, 1.6, 46, 3.5, 0.8, 20, 0, 0, 84, 1.2, 154, 0, 8, 0, 2) },
  { name: 'Quinoa', aisle: 'grains', unitQty: 1, unit: 'cup cooked', grams: 185, purchaseUnit: 'bag (1 lb dry)', servingsPerPurchase: 8, nutrients: n(222, 8.1, 3.6, 39, 5.2, 2.8, 31, 0, 0, 118, 2, 318, 0, 78, 0, 13) },
  { name: 'Lentils', aisle: 'grains', unitQty: 1, unit: 'cup cooked', grams: 198, purchaseUnit: 'bag (1 lb dry)', servingsPerPurchase: 7, nutrients: n(230, 18, 0.8, 40, 15.6, 6.6, 38, 0, 0, 71, 2.5, 731, 3, 358, 0, 4) },
  { name: 'Brown sugar', aisle: 'grains', unitQty: 1, unit: 'tsp', grams: 4, purchaseUnit: 'bag (2 lb)', servingsPerPurchase: 225, pantry: true, nutrients: n(15, 0, 0, 4) },
  { name: 'Black beans', aisle: 'canned', unitQty: 1, unit: 'cup', grams: 172, purchaseUnit: 'can (15 oz)', servingsPerPurchase: 1.5, nutrients: n(227, 15, 0.9, 41, 15, 3.6, 46, 0, 0, 120, 1.9, 611, 0, 256, 0, 300) },
  { name: 'Chickpeas', aisle: 'canned', unitQty: 1, unit: 'cup', grams: 164, purchaseUnit: 'can (15 oz)', servingsPerPurchase: 1.5, nutrients: n(269, 14.5, 4.2, 45, 12.5, 4.7, 80, 0, 0, 79, 2.5, 477, 2, 282, 0, 300) },
  { name: 'Diced tomatoes', aisle: 'canned', unitQty: 0.5, unit: 'cup', grams: 120, purchaseUnit: 'can (14.5 oz)', servingsPerPurchase: 3.5, nutrients: n(20, 1, 0.2, 4.5, 1.2, 1.3, 35, 0, 0, 13, 0.2, 230, 11, 10, 7, 150) },
  { name: 'Vegetable broth (low sodium)', aisle: 'canned', unitQty: 1, unit: 'cup', grams: 240, purchaseUnit: 'carton (32 oz)', servingsPerPurchase: 4, nutrients: n(15, 0.5, 0, 3, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 140) },
  { name: 'Salsa', aisle: 'canned', unitQty: 0.25, unit: 'cup', grams: 65, purchaseUnit: 'jar (16 oz)', servingsPerPurchase: 7, nutrients: n(20, 1, 0, 4, 1, 0.3, 20, 0, 0, 10, 0.2, 180, 3, 10, 15, 400) },
  // Oils, spices, condiments
  { name: 'Olive oil', aisle: 'condiments', unitQty: 1, unit: 'Tbsp', grams: 14, purchaseUnit: 'bottle (17 oz)', servingsPerPurchase: 33, pantry: true, nutrients: n(119, 0, 13.5) },
  { name: 'Toasted sesame oil', aisle: 'condiments', unitQty: 1, unit: 'Tbsp', grams: 14, purchaseUnit: 'bottle', servingsPerPurchase: 30, pantry: true, nutrients: n(120, 0, 13.6) },
  { name: 'Low-sodium soy sauce', aisle: 'condiments', unitQty: 1, unit: 'Tbsp', grams: 16, purchaseUnit: 'bottle', servingsPerPurchase: 30, pantry: true, nutrients: n(10, 1, 0, 1, 0, 0.3, 3, 0, 0, 6, 0, 35, 0, 2, 0, 575) },
  { name: 'Tahini', aisle: 'condiments', unitQty: 1, unit: 'Tbsp', grams: 15, purchaseUnit: 'jar (16 oz)', servingsPerPurchase: 30, nutrients: n(89, 2.6, 8, 3, 1.4, 1.3, 64, 0, 0, 14, 0.7, 62, 0, 15, 0, 17) },
  { name: 'Honey', aisle: 'condiments', unitQty: 1, unit: 'Tbsp', grams: 21, purchaseUnit: 'bottle (12 oz)', servingsPerPurchase: 16, pantry: true, nutrients: n(64, 0, 0, 17) },
  { name: 'Cumin + chili powder', aisle: 'condiments', unitQty: 1, unit: 'tsp', grams: 2, purchaseUnit: 'jar', servingsPerPurchase: 60, pantry: true, nutrients: n(6, 0.3, 0.3, 0.8, 0.4, 0.6, 15) },
  { name: 'Turmeric + black pepper', aisle: 'condiments', unitQty: 0.5, unit: 'tsp', grams: 1.5, purchaseUnit: 'jar', servingsPerPurchase: 60, pantry: true, nutrients: n(5, 0.1, 0.1, 1, 0.3, 0.8) },
  { name: 'Apple cider vinegar', aisle: 'condiments', unitQty: 1, unit: 'Tbsp', grams: 15, purchaseUnit: 'bottle', servingsPerPurchase: 30, pantry: true, nutrients: n(3) },
  // Nuts & seeds
  { name: 'Peanut butter', aisle: 'nuts', unitQty: 2, unit: 'Tbsp', grams: 32, purchaseUnit: 'jar (16 oz)', servingsPerPurchase: 14, nutrients: n(190, 7, 16, 7, 2, 0.6, 15, 0, 0, 50, 0.9, 210, 0, 24, 0, 140) },
  { name: 'Mixed nuts', aisle: 'nuts', unitQty: 2, unit: 'Tbsp', grams: 18, purchaseUnit: 'jar (16 oz)', servingsPerPurchase: 25, nutrients: n(110, 3.5, 10, 4, 1.2, 0.5, 15, 0, 0, 45, 0.7, 110, 0, 10, 0, 0) },
  { name: 'Ground flaxseed', aisle: 'nuts', unitQty: 1, unit: 'Tbsp', grams: 7, purchaseUnit: 'bag (16 oz)', servingsPerPurchase: 64, nutrients: n(37, 1.3, 3, 2, 1.9, 0.4, 18, 0, 0, 27, 0.3, 57, 0, 6, 0, 2) },
  { name: 'Hemp hearts', aisle: 'nuts', unitQty: 1, unit: 'Tbsp', grams: 10, purchaseUnit: 'bag (12 oz)', servingsPerPurchase: 34, nutrients: n(55, 3.2, 4.9, 0.9, 0.4, 0.8, 7, 0, 0, 70, 1, 120, 0, 11, 0, 0) },
  { name: 'Chia seeds', aisle: 'nuts', unitQty: 1, unit: 'Tbsp', grams: 12, purchaseUnit: 'bag (12 oz)', servingsPerPurchase: 28, nutrients: n(58, 2, 3.7, 5, 4.1, 0.9, 76, 0, 0, 40, 0.6, 49, 0, 6, 0, 2) },
  // Bread
  { name: 'Whole-wheat bread', aisle: 'bakery', unitQty: 2, unit: 'slices', grams: 64, purchaseUnit: 'loaf', servingsPerPurchase: 10, nutrients: n(160, 8, 2.2, 28, 4, 1.6, 100, 0, 0, 48, 1.2, 160, 0, 40, 0, 300) },
  { name: 'Whole-wheat tortilla', aisle: 'bakery', unitQty: 1, unit: 'large tortilla', grams: 70, purchaseUnit: 'pack of 8', servingsPerPurchase: 8, nutrients: n(210, 6, 5, 35, 5, 2, 80, 0, 0, 25, 0.6, 120, 0, 60, 0, 450) },
  // Cooler
  { name: 'Extra-firm tofu', aisle: 'cooler', unitQty: 4, unit: 'oz', grams: 113, purchaseUnit: 'block (14 oz)', servingsPerPurchase: 3.5, nutrients: n(163, 19.5, 9.8, 3.2, 2.6, 3, 350, 0, 0, 66, 1.8, 268, 0, 33, 0, 16) },
  { name: 'Unsweetened almond milk', aisle: 'cooler', unitQty: 1, unit: 'cup', grams: 240, purchaseUnit: 'half gallon', servingsPerPurchase: 8, nutrients: n(35, 1.5, 2.5, 1.5, 0.5, 0.7, 450, 2.4, 0, 15, 0.2, 170, 0, 0, 150, 170) },
  { name: 'Hummus', aisle: 'cooler', unitQty: 0.25, unit: 'cup', grams: 62, purchaseUnit: 'tub (10 oz)', servingsPerPurchase: 4.5, nutrients: n(140, 4, 10, 8, 3.5, 1.2, 30, 0, 0, 40, 0.8, 140, 0, 50, 0, 250) },
  { name: 'Eggs', aisle: 'cooler', unitQty: 1, unit: 'large egg', grams: 50, purchaseUnit: 'dozen', servingsPerPurchase: 12, nutrients: n(72, 6.3, 4.8, 0.4, 0, 0.9, 28, 1.1, 0.45, 6, 0.6, 69, 0, 24, 80, 71) },
  // Frozen
  { name: 'Frozen berries', aisle: 'frozen', unitQty: 1, unit: 'cup', grams: 140, purchaseUnit: 'bag (48 oz)', servingsPerPurchase: 9, nutrients: n(70, 1, 0.5, 17, 4, 0.5, 20, 0, 0, 15, 0.2, 150, 30, 20, 5, 1) },
  // Supplements & other
  { name: 'Vegan protein powder', aisle: 'supplements', unitQty: 1, unit: 'scoop', grams: 33, purchaseUnit: 'tub', servingsPerPurchase: 25, nutrients: n(130, 25, 2.5, 3, 1, 4, 50, 0, 0, 20, 1, 100, 0, 0, 0, 250) },
  { name: 'Creatine', aisle: 'supplements', unitQty: 5, unit: 'g', grams: 5, purchaseUnit: 'tub', servingsPerPurchase: 60, nutrients: {} }
]

export interface SeedRecipe {
  name: string
  slot: RecipeSlot
  prep: 'batch' | 'fresh'
  status: 'mine' | 'suggested'
  tested: boolean
  packable: boolean
  activeMinutes: number
  totalMinutes: number
  fridgeDays?: number
  freezerOk?: boolean
  tips?: string
  /** [food name, servings per portion] */
  ingredients: [string, number][]
}

export const SEED_RECIPES: SeedRecipe[] = [
  // Breakfast
  { name: 'Loaded oatmeal', slot: 'breakfast', prep: 'fresh', status: 'mine', tested: true, packable: false, activeMinutes: 5, totalMinutes: 8, tips: 'Made fresh each morning.', ingredients: [['Rolled oats', 1.5], ['Unsweetened almond milk', 1], ['Peanut butter', 1], ['Mixed nuts', 1], ['Brown sugar', 1]] },
  { name: 'Daily protein smoothie v3', slot: 'snack', prep: 'fresh', status: 'mine', tested: true, packable: true, activeMinutes: 5, totalMinutes: 5, tips: 'Work days: take it in a large glass jar. No chia (it gels). Keep it in the fridge or with an ice pack, shake before drinking, best within 4–6 h.', ingredients: [['Unsweetened almond milk', 1], ['Banana', 2], ['Frozen berries', 1], ['Kale', 1], ['Spinach', 1], ['Vegan protein powder', 1], ['Creatine', 1], ['Ground flaxseed', 1], ['Hemp hearts', 1], ['Turmeric + black pepper', 1], ['Apple cider vinegar', 1]] },
  { name: 'Calorie smoothie 850', slot: 'snack', prep: 'fresh', status: 'mine', tested: false, packable: true, activeMinutes: 5, totalMinutes: 5, ingredients: [['Unsweetened almond milk', 2], ['Banana', 2], ['Peanut butter', 2], ['Rolled oats', 1], ['Vegan protein powder', 1]] },
  { name: 'Super-seed chocolate oatmeal', slot: 'breakfast', prep: 'fresh', status: 'mine', tested: false, packable: false, activeMinutes: 5, totalMinutes: 8, ingredients: [['Rolled oats', 1.5], ['Unsweetened almond milk', 1], ['Chia seeds', 1], ['Ground flaxseed', 1], ['Hemp hearts', 1], ['Peanut butter', 1]] },
  { name: 'Overnight oats', slot: 'breakfast', prep: 'fresh', status: 'mine', tested: false, packable: true, activeMinutes: 5, totalMinutes: 5, tips: 'Mix the night before; keeps 4 days in the fridge.', ingredients: [['Rolled oats', 1], ['Unsweetened almond milk', 1], ['Chia seeds', 1], ['Peanut butter', 1], ['Banana', 1]] },
  { name: 'Egg muffins', slot: 'breakfast', prep: 'batch', status: 'mine', tested: false, packable: true, activeMinutes: 15, totalMinutes: 40, fridgeDays: 4, freezerOk: true, ingredients: [['Eggs', 2], ['Spinach', 0.5], ['Bell pepper', 0.5], ['Onion', 0.25]] },
  // Lunch
  { name: 'Cold grain bowl', slot: 'lunch', prep: 'batch', status: 'mine', tested: true, packable: true, activeMinutes: 25, totalMinutes: 50, fridgeDays: 4, freezerOk: true, tips: 'Roast the red potatoes. Freezer portions: leave out the avocado and lime and add them fresh. Eaten cold at work.', ingredients: [['Brown rice', 1], ['Black beans', 1], ['Red potatoes', 1], ['Bell pepper', 1], ['Avocado', 1], ['Olive oil', 1], ['Lime', 1], ['Cumin + chili powder', 1]] },
  { name: 'Vegan power bowl', slot: 'lunch', prep: 'batch', status: 'mine', tested: false, packable: true, activeMinutes: 25, totalMinutes: 45, fridgeDays: 4, freezerOk: true, tips: 'Red potatoes and carrots instead of sweet potato (allergy). Tahini dressing goes on after reheating.', ingredients: [['Quinoa', 1], ['Lentils', 0.5], ['Red potatoes', 0.5], ['Carrots', 1], ['Broccoli', 0.5], ['Tahini', 1], ['Olive oil', 0.5], ['Lime', 1]] },
  { name: 'Quinoa chickpea lunch bowl', slot: 'lunch', prep: 'batch', status: 'mine', tested: true, packable: true, activeMinutes: 20, totalMinutes: 30, fridgeDays: 4, freezerOk: true, ingredients: [['Quinoa', 1], ['Chickpeas', 1], ['Bell pepper', 1], ['Spinach', 1], ['Olive oil', 1], ['Lime', 1]] },
  // Dinner
  { name: 'Tofu–kale stir-fry', slot: 'dinner', prep: 'batch', status: 'mine', tested: true, packable: true, activeMinutes: 30, totalMinutes: 45, fridgeDays: 4, freezerOk: true, tips: 'Press the tofu 15 min. Add the sauce after reheating. Vitamin C (peppers) helps iron absorption.', ingredients: [['Brown rice', 1.5], ['Extra-firm tofu', 2], ['Broccoli', 2], ['Bell pepper', 1], ['Carrots', 1], ['Kale', 1], ['Toasted sesame oil', 1], ['Low-sodium soy sauce', 1], ['Garlic', 1], ['Ginger', 1]] },
  { name: 'Beans & rice stir-fry', slot: 'dinner', prep: 'batch', status: 'mine', tested: false, packable: true, activeMinutes: 20, totalMinutes: 35, fridgeDays: 4, freezerOk: true, ingredients: [['Brown rice', 1.5], ['Black beans', 1], ['Bell pepper', 1], ['Onion', 1], ['Broccoli', 1], ['Olive oil', 1], ['Low-sodium soy sauce', 0.5]] },
  { name: 'Hearty lentil stew', slot: 'dinner', prep: 'batch', status: 'mine', tested: true, packable: true, activeMinutes: 20, totalMinutes: 65, fridgeDays: 4, freezerOk: true, tips: '~20 min active + 45 min simmer; freezes well. Red or russet potatoes.', ingredients: [['Lentils', 1], ['Russet potatoes', 1], ['Carrots', 1], ['Onion', 0.5], ['Diced tomatoes', 1], ['Vegetable broth (low sodium)', 1], ['Olive oil', 0.5], ['Garlic', 1], ['Whole-wheat bread', 1]] },
  { name: 'Burrito Max (4-day prep)', slot: 'dinner', prep: 'batch', status: 'mine', tested: true, packable: true, activeMinutes: 30, totalMinutes: 45, fridgeDays: 4, freezerOk: true, tips: 'Rice with 2 tsp salt; cook the tortilla.', ingredients: [['Whole-wheat tortilla', 1], ['Brown rice', 0.75], ['Black beans', 0.75], ['Salsa', 1], ['Avocado', 1], ['Bell pepper', 1]] },
  // Snacks
  { name: 'Banana + peanut butter', slot: 'snack', prep: 'fresh', status: 'mine', tested: true, packable: true, activeMinutes: 1, totalMinutes: 1, ingredients: [['Banana', 1], ['Peanut butter', 0.5]] },
  { name: 'PB & banana sandwich', slot: 'snack', prep: 'fresh', status: 'mine', tested: true, packable: true, activeMinutes: 3, totalMinutes: 3, ingredients: [['Whole-wheat bread', 1], ['Peanut butter', 2], ['Banana', 1]] },
  { name: 'Veggies & hummus', slot: 'snack', prep: 'fresh', status: 'mine', tested: true, packable: true, activeMinutes: 5, totalMinutes: 5, ingredients: [['Hummus', 1], ['Carrots', 2], ['Bell pepper', 1]] },
  { name: 'PB & honey sandwich', slot: 'snack', prep: 'fresh', status: 'mine', tested: false, packable: true, activeMinutes: 3, totalMinutes: 3, ingredients: [['Whole-wheat bread', 1], ['Peanut butter', 1.5], ['Honey', 1]] },
  // Suggestions (not in "My meals" until Matt adds them): quick preps that fill common gaps
  { name: 'Lentil spinach dal', slot: 'dinner', prep: 'batch', status: 'suggested', tested: false, packable: true, activeMinutes: 25, totalMinutes: 40, fridgeDays: 4, freezerOk: true, tips: 'One pot; freezes well.', ingredients: [['Lentils', 1], ['Spinach', 2], ['Diced tomatoes', 1], ['Onion', 0.5], ['Garlic', 1], ['Olive oil', 0.5], ['Brown rice', 1]] },
  { name: 'Tofu scramble wrap', slot: 'breakfast', prep: 'fresh', status: 'suggested', tested: false, packable: true, activeMinutes: 12, totalMinutes: 12, ingredients: [['Extra-firm tofu', 1.5], ['Spinach', 1], ['Bell pepper', 1], ['Whole-wheat tortilla', 1], ['Salsa', 1]] },
  { name: 'Black bean quinoa salad', slot: 'lunch', prep: 'batch', status: 'suggested', tested: false, packable: true, activeMinutes: 15, totalMinutes: 25, fridgeDays: 4, freezerOk: false, ingredients: [['Quinoa', 1], ['Black beans', 1], ['Bell pepper', 1], ['Lime', 1], ['Olive oil', 1], ['Spinach', 1]] },
  { name: 'Chickpea tahini sandwich', slot: 'snack', prep: 'fresh', status: 'suggested', tested: false, packable: true, activeMinutes: 10, totalMinutes: 10, ingredients: [['Chickpeas', 0.75], ['Tahini', 1], ['Whole-wheat bread', 1], ['Spinach', 1]] }
]

export interface SeedMenu {
  name: string
  workday: Record<string, string>
  dayoff: Record<string, string>
}

// Snack = the plan's "flex" slot (banana + PB ~200 kcal; a sandwich when the rest of the day is lighter).
const day = (lunch: string, dinner: string, snack2: string): Record<string, string> => ({
  breakfast: 'Loaded oatmeal',
  snack1: 'Daily protein smoothie v3',
  lunch,
  snack2,
  dinner
})

export const SEED_MENUS: SeedMenu[] = [
  { name: 'Growth plan (default day)', workday: day('Cold grain bowl', 'Tofu–kale stir-fry', 'Banana + peanut butter'), dayoff: day('Cold grain bowl', 'Tofu–kale stir-fry', 'Banana + peanut butter') },
  { name: 'Quinoa + lentil stew', workday: day('Quinoa chickpea lunch bowl', 'Hearty lentil stew', 'PB & banana sandwich'), dayoff: day('Quinoa chickpea lunch bowl', 'Hearty lentil stew', 'Veggies & hummus') },
  { name: 'Burrito week', workday: day('Cold grain bowl', 'Burrito Max (4-day prep)', 'Banana + peanut butter'), dayoff: day('Cold grain bowl', 'Burrito Max (4-day prep)', 'PB & honey sandwich') }
]

export interface SeedExercise {
  name: string
  primary: string[]
  secondary: string[]
  heavyCompound?: boolean
  bodyweight?: boolean
}

export const SEED_EXERCISES: SeedExercise[] = [
  { name: 'Incline DB press', primary: ['chest'], secondary: ['shoulders', 'triceps'], heavyCompound: true },
  { name: 'Flat DB press', primary: ['chest'], secondary: ['shoulders', 'triceps'], heavyCompound: true },
  { name: 'Incline DB curl', primary: ['biceps'], secondary: ['forearms'] },
  { name: 'Rope pushdown', primary: ['triceps'], secondary: [] },
  { name: 'Upright row', primary: ['traps'], secondary: ['shoulders'] },
  { name: 'Face pull', primary: ['rear delts'], secondary: ['shoulders', 'traps'] },
  { name: 'Cable crunch', primary: ['abs'], secondary: [] },
  { name: 'Hanging leg raise', primary: ['abs'], secondary: ['forearms'], bodyweight: true },
  { name: 'Bulgarian split squat', primary: ['quads', 'glutes'], secondary: ['hamstrings'], heavyCompound: true },
  { name: 'Romanian deadlift', primary: ['hamstrings', 'glutes'], secondary: ['back', 'forearms'], heavyCompound: true },
  { name: 'Leg extension', primary: ['quads'], secondary: [] },
  { name: 'Calf raise', primary: ['calves'], secondary: [] },
  { name: 'Ab wheel', primary: ['abs'], secondary: [], bodyweight: true },
  { name: 'Shoulder press', primary: ['shoulders'], secondary: ['triceps'], heavyCompound: true },
  { name: 'Lat pulldown', primary: ['back'], secondary: ['biceps'], heavyCompound: true },
  { name: 'Dips', primary: ['chest', 'triceps'], secondary: ['shoulders'], heavyCompound: true },
  { name: 'Seated cable row', primary: ['back'], secondary: ['biceps', 'rear delts'] },
  { name: 'Lateral raise', primary: ['shoulders'], secondary: [] },
  { name: 'Side-to-side knee raises', primary: ['abs'], secondary: [], bodyweight: true },
  { name: 'Incline walk', primary: ['cardio'], secondary: [], bodyweight: true },
  { name: 'Plank', primary: ['abs'], secondary: [], bodyweight: true },
  { name: 'Ab machine', primary: ['abs'], secondary: [] },
  { name: 'Cable curl', primary: ['biceps'], secondary: [] }
]

const r = (...pairs: [number, number][]): RepRange[] => pairs.map(([min, max]) => ({ min, max }))
const sets = (n: number, min: number, max: number): RepRange[] => Array.from({ length: n }, () => ({ min, max }))
const restPause = (): RepRange[] => [{ min: 12, max: 15 }, ...sets(4, 3, 5)]

export interface SeedRoutine {
  name: string
  focus: string
  muscles: string[]
  region: RoutineRegion
  rotationOrder: number | null
  notes: string
  exercises: { name: string; scheme: SetScheme; ranges: RepRange[]; increment?: number; notes?: string }[]
}

const KINOBODY_NOTES =
  'RPT: heaviest set first, 3 min rest, then −10% and more reps; +5 lb when every set hits the top of its range. Warm-up sets before the first 2 lifts. 5 min jump rope before, 10–15 min yoga after.'

export const SEED_ROUTINES: SeedRoutine[] = [
  {
    name: 'Heavy A',
    focus: 'Chest + arms',
    muscles: ['chest', 'biceps', 'triceps'],
    region: 'upper',
    rotationOrder: 1,
    notes: KINOBODY_NOTES,
    exercises: [
      { name: 'Incline DB press', scheme: 'rpt', ranges: r([4, 6], [6, 8]) },
      { name: 'Flat DB press', scheme: 'rpt', ranges: r([4, 6], [6, 8]) },
      { name: 'Incline DB curl', scheme: 'rpt', ranges: r([4, 6], [6, 8], [8, 10]) },
      { name: 'Rope pushdown', scheme: 'rpt', ranges: r([6, 8], [8, 10], [10, 12]) },
      { name: 'Upright row', scheme: 'pyramid', ranges: r([12, 12], [10, 10], [8, 8], [6, 6]) },
      { name: 'Face pull', scheme: 'rest_pause', ranges: restPause(), notes: 'Goal 15/5/5/5/5, 15–20 s rests' },
      { name: 'Cable crunch', scheme: 'straight', ranges: sets(3, 12, 15) },
      { name: 'Hanging leg raise', scheme: 'straight', ranges: sets(3, 10, 15) }
    ]
  },
  {
    name: 'Heavy B',
    focus: 'Legs',
    muscles: ['quads', 'hamstrings', 'glutes', 'calves'],
    region: 'lower',
    rotationOrder: 2,
    notes: KINOBODY_NOTES,
    exercises: [
      { name: 'Bulgarian split squat', scheme: 'rpt', ranges: r([6, 8], [8, 10], [10, 12]) },
      { name: 'Romanian deadlift', scheme: 'rpt', ranges: r([6, 8], [8, 10], [10, 12]) },
      { name: 'Leg extension', scheme: 'rpt', ranges: r([8, 10], [10, 12], [12, 15]) },
      { name: 'Calf raise', scheme: 'straight', ranges: sets(3, 10, 15) },
      { name: 'Hanging leg raise', scheme: 'straight', ranges: sets(3, 10, 15) },
      { name: 'Ab wheel', scheme: 'straight', ranges: sets(3, 10, 15) }
    ]
  },
  {
    name: 'Heavy C',
    focus: 'Shoulders + back',
    muscles: ['shoulders', 'back'],
    region: 'upper',
    rotationOrder: 3,
    notes: KINOBODY_NOTES,
    exercises: [
      { name: 'Shoulder press', scheme: 'rpt', ranges: r([4, 6], [6, 8], [8, 10]) },
      { name: 'Lat pulldown', scheme: 'rpt', ranges: r([4, 6], [6, 8], [8, 10]) },
      { name: 'Dips', scheme: 'rpt', ranges: r([6, 8], [8, 10]) },
      { name: 'Seated cable row', scheme: 'rpt', ranges: r([6, 8], [8, 10]) },
      { name: 'Lateral raise', scheme: 'rest_pause', ranges: restPause(), notes: 'Goal 15/5/5/5/5, 15–20 s rests' },
      { name: 'Cable crunch', scheme: 'straight', ranges: sets(3, 12, 15) },
      { name: 'Side-to-side knee raises', scheme: 'straight', ranges: sets(3, 10, 15) }
    ]
  },
  // Light sessions: kept for reference, not in the rotation (Matt chose 3 heavy days, no light days).
  {
    name: 'Light A',
    focus: 'Core + cardio',
    muscles: ['abs'],
    region: 'core',
    rotationOrder: null,
    notes: '10–15 min incline walk first.',
    exercises: [
      { name: 'Incline walk', scheme: 'timed', ranges: sets(1, 600, 900) },
      { name: 'Cable crunch', scheme: 'straight', ranges: sets(3, 12, 15) },
      { name: 'Hanging leg raise', scheme: 'straight', ranges: sets(3, 10, 15) },
      { name: 'Plank', scheme: 'timed', ranges: sets(3, 30, 45) }
    ]
  },
  {
    name: 'Light B',
    focus: 'Obliques + pump',
    muscles: ['abs'],
    region: 'core',
    rotationOrder: null,
    notes: '',
    exercises: [
      { name: 'Ab machine', scheme: 'straight', ranges: sets(3, 12, 15) },
      { name: 'Side-to-side knee raises', scheme: 'straight', ranges: sets(3, 10, 15) },
      { name: 'Lateral raise', scheme: 'straight', ranges: sets(3, 12, 15) },
      { name: 'Cable curl', scheme: 'straight', ranges: sets(3, 12, 15) },
      { name: 'Rope pushdown', scheme: 'straight', ranges: sets(3, 12, 15) }
    ]
  }
]

/** Matt's plan values, applied once on first run (he can change them all in Health settings). */
export const SEED_SETTINGS = {
  age: 32,
  sex: 'male' as const,
  heightIn: 66,
  startWeightLb: 135,
  startDate: '2026-11-20',
  goalWeightLb: 165,
  calorieTarget: 2800,
  proteinTarget: 140,
  allergens: ['sweet potato'],
  supplements: [
    { name: 'Vitamin B12', nutrients: { b12: 250 } },
    { name: 'Vitamin D 1,000 IU', nutrients: { vitD: 25 } }
  ],
  strengthTargets: [
    { exercise: 'Incline DB press', ratio: 1.45, reps: '5', note: 'incline bench target (1.45 × bodyweight × 5)' },
    { exercise: 'Flat DB press', ratio: 1.75, reps: '5', note: 'flat bench target' },
    { exercise: 'Dips', ratio: 1, reps: '5', note: 'bodyweight × 5' },
    { exercise: 'Shoulder press', ratio: 0.55, reps: '6–8', note: 'DB shoulder press' },
    { exercise: 'Lat pulldown', ratio: 0.65, reps: '6', note: 'weighted pull-up target' },
    { exercise: 'Incline DB curl', ratio: 0.35, reps: '6', note: 'per arm' }
  ],
  measurementTargets: { waist: 30, chest: 42, shoulders: 48.5, arms: 15.5 }
}
