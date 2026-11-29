// Guard rails for running the Supabase CLI against Forge Desk's own project (Forge #351).
// Matt's Supabase account also holds the togetherforge.net staging and production projects, and a CLI
// login can reach them. Everything here exists so `npm run supabase:*` can only ever touch the
// Forge Desk project (Forge_Desk_Mobile_App):
//   - the expected project ref comes from the Project URL in the git-ignored Mobile_Supabase_Keys.txt
//     (or VITE_SUPABASE_URL in the git-ignored .env.local), never from an argument;
//   - a ref that is the togetherforge.net website's project (%APPDATA%\ForgeDesk\website-config.json)
//     or in FORGE_DESK_SUPABASE_FORBIDDEN_REFS is refused;
//   - `supabase/.temp/project-ref` (what `supabase link` wrote) must be absent or that same ref;
//   - the CLI runs with every SUPABASE_* variable removed except the access token (so no
//     SUPABASE_PROJECT_ID / SUPABASE_DB_URL can redirect it), with an explicit --workdir.
// Only the project ref is ever printed: never the keys file's other contents, the password or a token.
// Pure helpers + small fs readers; the runner is scripts/supabase-cli.ts, the test
// scripts/supabase-guard-smoke.ts (part of `npm run test:supabase`).
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { defaultDbPath } from '../src/shared/db/connection.ts'

/** A Supabase project ref: 20 lowercase letters / digits (the `abcd…` in https://abcd….supabase.co). */
export const PROJECT_REF_RE = /^[a-z0-9]{20}$/
const URL_RE = /https:\/\/([a-z0-9]{20})\.supabase\.co\b/gi

export class SupabaseGuardError extends Error {}

/** The project ref of a Project URL (`https://<ref>.supabase.co`), else null. */
export function refFromUrl(url: string): string | null {
  const m = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/i.exec(url.trim())
  return m ? m[1].toLowerCase() : null
}

/** The one project ref named by the Project URL(s) in a text; null if none; an error if two differ. */
export function findProjectRef(text: string): string | null {
  const refs = new Set([...text.matchAll(URL_RE)].map((m) => m[1].toLowerCase()))
  if (refs.size > 1) throw new SupabaseGuardError(`More than one Supabase Project URL found (${[...refs].join(', ')}); keep only Forge Desk's.`)
  return refs.size ? [...refs][0] : null
}

export interface GuardPaths {
  /** The Forge Desk repo (the Supabase CLI workdir: supabase/config.toml, supabase/migrations). */
  repo: string
  /** Git-ignored file with the Forge Desk Project URL (Mobile_Supabase_Keys.txt). */
  keysFile: string
  /** Git-ignored Vite env file (VITE_SUPABASE_URL), the fallback. */
  envLocal: string
  /** The togetherforge.net website's config file(s); their project is always refused. */
  websiteConfigs: string[]
}

export function defaultGuardPaths(repo: string, env: NodeJS.ProcessEnv = process.env): GuardPaths {
  return {
    repo,
    keysFile: env.FORGE_DESK_SUPABASE_KEYS || join(repo, 'Mobile_Supabase_Keys.txt'),
    envLocal: join(repo, '.env.local'),
    // Next to the DB (FORGE_DESK_DB moves it), and the default %APPDATA%\ForgeDesk one as well.
    websiteConfigs: env.FORGE_DESK_WEBSITE_CONFIG
      ? [env.FORGE_DESK_WEBSITE_CONFIG]
      : [
          ...new Set([
            join(dirname(defaultDbPath()), 'website-config.json'),
            join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'ForgeDesk', 'website-config.json')
          ])
        ]
  }
}

const readText = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '')

/** The Forge Desk project ref and where it came from. Throws if it can't be found. */
export function expectedProjectRef(paths: GuardPaths): { ref: string; source: string } {
  const fromKeys = findProjectRef(readText(paths.keysFile))
  if (fromKeys) return { ref: fromKeys, source: paths.keysFile }
  const envLine = /^\s*VITE_SUPABASE_URL\s*=\s*["']?([^"'\s]+)/m.exec(readText(paths.envLocal))
  const fromEnv = envLine ? refFromUrl(envLine[1]) : null
  if (fromEnv) return { ref: fromEnv, source: paths.envLocal }
  const why = !existsSync(paths.keysFile) ? 'is missing' : readText(paths.keysFile).trim() === '' ? 'is empty (not saved?)' : 'has no https://<ref>.supabase.co Project URL'
  throw new SupabaseGuardError(
    `Can't tell which Supabase project is Forge Desk's: ${paths.keysFile} ${why}, and .env.local has no VITE_SUPABASE_URL. ` +
      'Put the Forge_Desk_Mobile_App Project URL (Project Settings › Data API) in that file.'
  )
}

/** Project refs that must never be touched: the togetherforge.net website's, plus FORGE_DESK_SUPABASE_FORBIDDEN_REFS. */
export function forbiddenRefs(paths: GuardPaths, env: NodeJS.ProcessEnv = process.env): Set<string> {
  const out = new Set<string>()
  for (const r of (env.FORGE_DESK_SUPABASE_FORBIDDEN_REFS ?? '').split(/[\s,;]+/)) if (PROJECT_REF_RE.test(r)) out.add(r)
  for (const file of paths.websiteConfigs) {
    try {
      const cfg = JSON.parse(readText(file) || '{}') as { url?: unknown }
      const r = typeof cfg.url === 'string' ? refFromUrl(cfg.url) : null
      if (r) out.add(r)
    } catch {
      // An unreadable website config just adds nothing; the expected-ref check still applies.
    }
  }
  return out
}

/** The ref `supabase link` recorded in supabase/.temp/project-ref, or null when not linked. */
export function linkedRef(repo: string): string | null {
  const t = readText(join(repo, 'supabase', '.temp', 'project-ref')).trim()
  return t === '' ? null : t
}

/** The ref to link to. Refuses a forbidden ref and a repo already linked to another project. */
export function assertSafeToLink(paths: GuardPaths, env: NodeJS.ProcessEnv = process.env): string {
  const { ref } = expectedProjectRef(paths)
  if (forbiddenRefs(paths, env).has(ref))
    throw new SupabaseGuardError(`Refusing: ${ref} is a togetherforge.net project (or listed as forbidden), not Forge Desk's.`)
  const linked = linkedRef(paths.repo)
  if (linked && linked !== ref)
    throw new SupabaseGuardError(
      `Refusing: this repo is linked to project ${linked}, not Forge Desk's ${ref}. Run \`npx supabase unlink\` in the repo (it only forgets the link), then \`npm run supabase:link\`.`
    )
  return ref
}

/** The ref every --linked command will hit. Refuses anything but Forge Desk's project. */
export function assertLinkedToForgeDesk(paths: GuardPaths, env: NodeJS.ProcessEnv = process.env): string {
  const ref = assertSafeToLink(paths, env)
  if (linkedRef(paths.repo) !== ref) throw new SupabaseGuardError('Not linked yet. Run `npm run supabase:link` first.')
  return ref
}

/** The environment for the CLI: SUPABASE_* removed except the access token, plus the DB password if given. */
export function cliEnv(env: NodeJS.ProcessEnv, dbPassword: string | null): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) if (!/^SUPABASE_/i.test(k) || k === 'SUPABASE_ACCESS_TOKEN') out[k] = v
  if (dbPassword) out.SUPABASE_DB_PASSWORD = dbPassword
  return out
}

/** Whether the CLI looks logged in: SUPABASE_ACCESS_TOKEN, ~/.supabase/access-token, or a "Supabase CLI" credential. */
export function looksLoggedIn(env: NodeJS.ProcessEnv, credentialList: string): boolean {
  if (env.SUPABASE_ACCESS_TOKEN) return true
  if (existsSync(join(env.USERPROFILE || homedir(), '.supabase', 'access-token'))) return true
  return /Supabase CLI/i.test(credentialList)
}

/** supabase/migrations/*.sql, in the order the CLI applies them. */
export function localMigrations(repo: string): string[] {
  const dir = join(repo, 'supabase', 'migrations')
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.sql')).sort() : []
}

/** Tables and functions the migrations create in `public` (what the post-push check looks for). */
export function expectedObjects(repo: string): { tables: string[]; functions: string[] } {
  const tables = new Set<string>()
  const functions = new Set<string>()
  for (const f of localMigrations(repo)) {
    const sql = readFileSync(join(repo, 'supabase', 'migrations', f), 'utf8')
    for (const m of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?public\.(\w+)/gi)) tables.add(m[1].toLowerCase())
    for (const m of sql.matchAll(/create\s+(?:or\s+replace\s+)?function\s+public\.(\w+)/gi)) functions.add(m[1].toLowerCase())
  }
  return { tables: [...tables].sort(), functions: [...functions].sort() }
}

/** Read-only query: every table in `public` with its RLS flag, and every function in `public`. */
export const CHECK_SQL =
  "select 'table' as kind, c.relname::text as name, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' " +
  "union all select 'function', p.proname::text, null from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' order by 1, 2"

export interface CheckRow {
  kind: string
  name: string
  rls: boolean | null
}

/** The rows of `supabase db query -o json` output (an array, or an object holding one). */
export function parseQueryRows(stdout: string): CheckRow[] {
  const start = stdout.search(/[[{]/)
  if (start < 0) throw new SupabaseGuardError('The check query returned no JSON.')
  let data: unknown = JSON.parse(stdout.slice(start))
  if (!Array.isArray(data) && data && typeof data === 'object') {
    data = Object.values(data as Record<string, unknown>).find((v) => Array.isArray(v)) ?? []
  }
  if (!Array.isArray(data)) throw new SupabaseGuardError('The check query returned an unexpected shape.')
  return (data as Record<string, unknown>[]).map((r) => ({
    kind: String(r.kind),
    name: String(r.name),
    rls: r.rls === true || r.rls === 't' || r.rls === 'true' ? true : r.rls === false || r.rls === 'f' || r.rls === 'false' ? false : null
  }))
}

/** What's missing on the server: tables, functions, and tables without row level security. */
export function evaluateCheck(expected: { tables: string[]; functions: string[] }, rows: CheckRow[]): string[] {
  const tables = new Map(rows.filter((r) => r.kind === 'table').map((r) => [r.name, r.rls]))
  const functions = new Set(rows.filter((r) => r.kind === 'function').map((r) => r.name))
  const problems: string[] = []
  for (const t of expected.tables) {
    if (!tables.has(t)) problems.push(`table public.${t} missing`)
    else if (tables.get(t) !== true) problems.push(`table public.${t} has row level security off`)
  }
  for (const f of expected.functions) if (!functions.has(f)) problems.push(`function public.${f}() missing`)
  return problems
}
