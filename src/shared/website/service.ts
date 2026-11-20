// Node-only: reads the website taskboard from Supabase (GET requests only, public anon key),
// with a file cache shared by the app and the MCP server so the site is contacted at most
// once per WEBSITE_REFRESH_MS (or WEBSITE_MANUAL_REFRESH_MS for a manual refresh).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import {
  WEBSITE_MANUAL_REFRESH_MS,
  WEBSITE_REFRESH_MS,
  type TaskboardData,
  type WebsiteConfig,
  type WebsiteTaskboard
} from './model.ts'
import {
  MAX_TASK_ROWS,
  PAGE_SIZE,
  PROJECTS_PATH,
  activityPath,
  buildTaskboard,
  tasksPath,
  validateWebsiteConfig,
  type SiteActivity,
  type SiteProject,
  type SiteTask,
  type TaskboardRaw
} from './taskboard.ts'

export type FetchLike = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  statusText?: string
  json(): Promise<unknown>
  text(): Promise<string>
}>

/** Folder for the website config + cache: next to the database (%APPDATA%\ForgeDesk by default). */
export function defaultWebsiteDir(): string {
  const db = process.env.FORGE_DESK_DB
  if (db && db !== ':memory:') return dirname(db)
  return join(process.env.APPDATA ?? join(homedir(), '.config'), 'ForgeDesk')
}

const REQUEST_TIMEOUT_MS = 15_000

/**
 * One read-only GET against the site's PostgREST API. Only `/rest/v1/` paths, only GET, and only
 * the `apikey` header (no Bearer token), so every request runs as the anonymous role under RLS.
 */
async function getJson<T>(config: WebsiteConfig, path: string, fetchImpl: FetchLike): Promise<T> {
  if (!path.startsWith('/rest/v1/')) throw new Error(`Refusing non-REST path: ${path}`)
  const res = await fetchImpl(config.url + path, {
    method: 'GET',
    headers: { apikey: config.anonKey, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!res.ok) {
    let detail = ''
    try {
      detail = (await res.text()).slice(0, 300)
    } catch {
      /* ignore */
    }
    throw new Error(`Supabase ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${detail ? `: ${detail}` : ''}`)
  }
  return (await res.json()) as T
}

/** Fetch the raw rows: projects, public-board tasks (paged), recent claim/complete activity. */
export async function fetchTaskboardRaw(config: WebsiteConfig, fetchImpl: FetchLike): Promise<TaskboardRaw> {
  const [projects, activity] = await Promise.all([
    getJson<SiteProject[]>(config, PROJECTS_PATH, fetchImpl),
    getJson<SiteActivity[]>(config, activityPath(), fetchImpl)
  ])
  const tasks: SiteTask[] = []
  for (let offset = 0; offset < MAX_TASK_ROWS; offset += PAGE_SIZE) {
    const page = await getJson<SiteTask[]>(config, tasksPath(offset), fetchImpl)
    tasks.push(...page)
    if (page.length < PAGE_SIZE) break
  }
  return { projects, tasks, activity }
}

interface CacheFile {
  /** The site URL the cache belongs to (a different URL ignores it) */
  url: string
  fetchedAt: string | null
  /** Last time we contacted the site (success or failure) */
  attemptedAt: string
  error: string | null
  data: TaskboardData | null
}

export interface WebsiteServiceOptions {
  dir?: string
  fetchImpl?: FetchLike
  now?: () => number
}

export class WebsiteTaskboardService {
  readonly configPath: string
  readonly cachePath: string
  private fetchImpl: FetchLike
  private now: () => number
  private inFlight: Promise<WebsiteTaskboard> | null = null

  constructor(opts: WebsiteServiceOptions = {}) {
    const dir = opts.dir ?? defaultWebsiteDir()
    this.configPath = join(dir, 'website-config.json')
    this.cachePath = join(dir, 'website-cache.json')
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
    this.now = opts.now ?? Date.now
  }

  getConfig(): WebsiteConfig | null {
    const raw = readJson<Partial<WebsiteConfig>>(this.configPath)
    if (!raw) return null
    try {
      return validateWebsiteConfig(raw)
    } catch {
      return null
    }
  }

  /** Validate and save the URL + public key (throws WebsiteConfigError with a readable message). */
  saveConfig(input: Partial<WebsiteConfig>): WebsiteConfig {
    const config = validateWebsiteConfig(input)
    writeJson(this.configPath, config)
    return config
  }

  /**
   * The taskboard. Contacts the site only if the last attempt is older than 5 minutes
   * (1 minute when `refresh` is true); otherwise returns the cached copy. If the site can't be
   * reached, returns the last good data with `offline: true`.
   */
  getTaskboard(opts: { refresh?: boolean } = {}): Promise<WebsiteTaskboard> {
    if (this.inFlight) return this.inFlight
    const p = this.load(Boolean(opts.refresh)).finally(() => {
      this.inFlight = null
    })
    this.inFlight = p
    return p
  }

  private async load(refresh: boolean): Promise<WebsiteTaskboard> {
    const config = this.getConfig()
    if (!config) {
      return { state: 'unconfigured', fetchedAt: null, offline: false, error: null, fromCache: false, nextRefreshAt: null, data: null }
    }
    let cache = readJson<CacheFile>(this.cachePath)
    if (cache && cache.url !== config.url) cache = null

    const now = this.now()
    const minGap = refresh ? WEBSITE_MANUAL_REFRESH_MS : WEBSITE_REFRESH_MS
    const last = cache ? Date.parse(cache.attemptedAt) : NaN
    if (cache && Number.isFinite(last) && now - last < minGap) return toResult(cache, true)

    const attemptedAt = new Date(now).toISOString()
    try {
      const data = buildTaskboard(await fetchTaskboardRaw(config, this.fetchImpl))
      cache = { url: config.url, fetchedAt: attemptedAt, attemptedAt, error: null, data }
    } catch (err) {
      const message = err instanceof Error ? (err.name === 'TimeoutError' ? 'Request timed out' : err.message) : String(err)
      cache = {
        url: config.url,
        fetchedAt: cache?.fetchedAt ?? null,
        attemptedAt,
        error: message,
        data: cache?.data ?? null
      }
    }
    writeJson(this.cachePath, cache)
    return toResult(cache, false)
  }
}

function toResult(cache: CacheFile, fromCache: boolean): WebsiteTaskboard {
  const next = Date.parse(cache.attemptedAt) + WEBSITE_MANUAL_REFRESH_MS
  return {
    state: cache.data ? 'ok' : 'error',
    fetchedAt: cache.fetchedAt,
    offline: Boolean(cache.error),
    error: cache.error,
    fromCache,
    nextRefreshAt: Number.isFinite(next) ? new Date(next).toISOString() : null,
    data: cache.data
  }
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return null
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, path)
}
