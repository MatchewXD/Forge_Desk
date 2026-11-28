// Which Supabase project the phone talks to (Forge #305). The deployed app gets it at build time
// (VITE_SUPABASE_URL + VITE_SUPABASE_PUBLISHABLE_KEY, set in Vercel; docs/SYNC_PLAN.md section 14);
// without them (npm run dev:mobile) the sign-in screen asks once and keeps it in this browser. Both
// paths go through validateSyncConfig(): https only, a publishable key only, never a secret key.
import { validateSyncConfig, type SyncConfig } from '../../shared/sync/model.ts'

export const CONFIG_STORAGE_KEY = 'forge:mobile:connection'

export interface ConfigSource {
  env: { url?: string; key?: string }
  stored: string | null
}

export interface ResolvedConfig {
  config: SyncConfig | null
  /** Built into the app (can't be changed on the phone) */
  fromBuild: boolean
  /** Why a configured value was refused */
  error: string | null
}

export function resolveConfig(src: ConfigSource): ResolvedConfig {
  if (src.env.url || src.env.key) {
    try {
      return { config: validateSyncConfig({ url: src.env.url, publishableKey: src.env.key }), fromBuild: true, error: null }
    } catch (err) {
      return { config: null, fromBuild: true, error: `The app was built with a bad Supabase setting: ${(err as Error).message}` }
    }
  }
  if (!src.stored) return { config: null, fromBuild: false, error: null }
  try {
    const parsed = JSON.parse(src.stored) as Partial<SyncConfig>
    return { config: validateSyncConfig(parsed), fromBuild: false, error: null }
  } catch {
    return { config: null, fromBuild: false, error: null }
  }
}
