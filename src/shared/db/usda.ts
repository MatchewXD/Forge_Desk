// USDA FoodData Central reader (Forge #202): nutrition per food for the Health page. Read-only GET
// requests to https://api.nal.usda.gov/fdc/v1 with the user's free data.gov API key as the
// `api_key` query parameter. The key comes from Windows Credential Manager (main process) and never
// appears in an error message: every message is built here. Results are cached by HealthRepository.
import { cleanNutrients, type NutrientKey, type Nutrients } from './health.ts'

export const USDA_API_BASE = 'https://api.nal.usda.gov/fdc/v1'
/** Generic credential name of the FoodData Central key in Windows Credential Manager. */
export const USDA_CREDENTIAL_TARGET = 'ForgeDesk/UsdaApiKey'

export type UsdaFetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export class UsdaApiError extends Error {
  readonly kind: 'auth' | 'rate' | 'network' | 'not_found' | 'other'
  constructor(kind: UsdaApiError['kind'], message: string) {
    super(message)
    this.name = 'UsdaApiError'
    this.kind = kind
  }
}

/** FoodData Central nutrient numbers → our keys (amounts per 100 g). */
export const USDA_NUTRIENT_NUMBERS: Record<string, NutrientKey> = {
  '208': 'kcal',
  '203': 'protein',
  '204': 'fat',
  '205': 'carbs',
  '291': 'fiber',
  '303': 'iron',
  '301': 'calcium',
  '328': 'vitD',
  '418': 'b12',
  '304': 'magnesium',
  '309': 'zinc',
  '306': 'potassium',
  '401': 'vitC',
  '435': 'folate',
  '320': 'vitA',
  '307': 'sodium'
}

export interface UsdaSearchHit {
  fdcId: number
  description: string
  dataType: string
}

export interface UsdaFood {
  fdcId: number
  description: string
  dataType: string
  /** Per 100 g */
  per100g: Nutrients
}

export function checkUsdaKey(raw: string): string {
  const key = (raw ?? '').trim()
  if (!key) throw new UsdaApiError('auth', 'Paste your FoodData Central API key first')
  if (key !== 'DEMO_KEY' && !/^[A-Za-z0-9]{20,64}$/.test(key)) {
    throw new UsdaApiError('auth', "That doesn't look like a data.gov API key (40 letters and digits)")
  }
  return key
}

async function get(url: string, fetchFn: UsdaFetch): Promise<unknown> {
  let res: Awaited<ReturnType<UsdaFetch>>
  try {
    res = await fetchFn(url)
  } catch {
    throw new UsdaApiError('network', "Couldn't reach USDA FoodData Central (offline?)")
  }
  if (res.status === 401 || res.status === 403) throw new UsdaApiError('auth', 'FoodData Central refused the API key')
  if (res.status === 429) throw new UsdaApiError('rate', 'FoodData Central rate limit reached; try again in an hour')
  if (res.status === 404) throw new UsdaApiError('not_found', 'That food is not in FoodData Central')
  if (!res.ok) throw new UsdaApiError('other', `FoodData Central error (HTTP ${res.status})`)
  try {
    return await res.json()
  } catch {
    throw new UsdaApiError('other', 'FoodData Central sent an unreadable reply')
  }
}

/** Parse nutrients from either a search hit (nutrientNumber/value) or a food detail (nutrient.number/amount). */
export function parseUsdaNutrients(foodNutrients: unknown): Nutrients {
  const out: Record<string, number> = {}
  if (!Array.isArray(foodNutrients)) return out
  for (const fn of foodNutrients as Record<string, unknown>[]) {
    const nested = fn.nutrient as Record<string, unknown> | undefined
    const number = String(fn.nutrientNumber ?? nested?.number ?? '')
    const key = USDA_NUTRIENT_NUMBERS[number]
    const value = typeof fn.value === 'number' ? fn.value : typeof fn.amount === 'number' ? fn.amount : null
    if (key && value != null) out[key] = value
  }
  // Folate DFE (435) may be missing: fall back to total folate (417).
  if (out.folate == null) {
    for (const fn of foodNutrients as Record<string, unknown>[]) {
      const nested = fn.nutrient as Record<string, unknown> | undefined
      const number = String(fn.nutrientNumber ?? nested?.number ?? '')
      const value = typeof fn.value === 'number' ? fn.value : typeof fn.amount === 'number' ? fn.amount : null
      if (number === '417' && value != null) out.folate = value
    }
  }
  return cleanNutrients(out)
}

export async function searchUsdaFoods(key: string, query: string, fetchFn: UsdaFetch, pageSize = 5): Promise<UsdaSearchHit[]> {
  const q = new URLSearchParams({ query, pageSize: String(pageSize), dataType: 'Foundation,SR Legacy', api_key: key })
  const data = (await get(`${USDA_API_BASE}/foods/search?${q}`, fetchFn)) as { foods?: Record<string, unknown>[] }
  return (data.foods ?? []).map((f) => ({ fdcId: Number(f.fdcId), description: String(f.description ?? ''), dataType: String(f.dataType ?? '') }))
}

export async function getUsdaFood(key: string, fdcId: number, fetchFn: UsdaFetch): Promise<UsdaFood & { raw: unknown }> {
  const q = new URLSearchParams({ api_key: key })
  const raw = (await get(`${USDA_API_BASE}/food/${fdcId}?${q}`, fetchFn)) as Record<string, unknown>
  return {
    fdcId: Number(raw.fdcId ?? fdcId),
    description: String(raw.description ?? ''),
    dataType: String(raw.dataType ?? ''),
    per100g: parseUsdaNutrients(raw.foodNutrients),
    raw
  }
}

/** Per-100 g values → one serving of `grams`. */
export function perServing(per100g: Nutrients, grams: number): Nutrients {
  const out: Nutrients = {}
  for (const [k, v] of Object.entries(per100g) as [NutrientKey, number][]) out[k] = Math.round(((v * grams) / 100) * 100) / 100
  return out
}

/** Quick key check: one tiny search. */
export async function verifyUsdaKey(key: string, fetchFn: UsdaFetch): Promise<void> {
  await searchUsdaFoods(key, 'banana', fetchFn, 1)
}
