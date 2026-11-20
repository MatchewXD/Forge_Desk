// Reading the full Clockify history over the Clockify REST API (Forge #182). Read-only: GET requests
// to api.clockify.me only, authenticated with the user's personal API key (X-Api-Key header). The
// key is passed in by the caller (the Electron main process reads it from Windows Credential
// Manager) and is never put in a URL, an error message or a log. No database access:
// TimeRepository.importClockify() stores the entries, deduplicated with the same key as file imports.
import { CLOCKIFY_NO_PROJECT, type ClockifyEntry } from './clockify.ts'

export const CLOCKIFY_API_BASE = 'https://api.clockify.me/api/v1'
/** Generic credential name of the Clockify API key in Windows Credential Manager. */
export const CLOCKIFY_CREDENTIAL_TARGET = 'ForgeDesk/ClockifyApiKey'
const PAGE_SIZE = 1000
/** Safety stop: 200 pages × 1000 entries per workspace. */
const MAX_PAGES = 200

export class ClockifyApiError extends Error {
  /** 'auth' = the key was refused; 'network' = couldn't reach Clockify; 'other' = anything else */
  readonly kind: 'auth' | 'network' | 'other'
  constructor(kind: 'auth' | 'network' | 'other', message: string) {
    super(message)
    this.name = 'ClockifyApiError'
    this.kind = kind
  }
}

export interface ClockifyApiResult {
  entries: ClockifyEntry[]
  warnings: string[]
  /** "Matt (2 workspaces)" for the preview's title */
  source: string
}

interface ApiUser {
  id: string
  name?: string
  email?: string
}
interface ApiWorkspace {
  id: string
  name?: string
}
interface ApiTimeEntry {
  id: string
  description?: string | null
  billable?: boolean | null
  projectId?: string | null
  taskId?: string | null
  tagIds?: string[] | null
  timeInterval?: { start?: string | null; end?: string | null } | null
  project?: { name?: string | null; clientName?: string | null } | null
  task?: { name?: string | null } | null
  tags?: { name?: string | null }[] | null
}
interface ApiProject {
  id: string
  name?: string
  clientName?: string | null
}
interface ApiNamed {
  id: string
  name?: string
}

/** A plausible Clockify API key (they're opaque strings; this only catches pasting the wrong thing). */
export function checkClockifyKey(key: string): string {
  const k = key.trim()
  if (!/^[A-Za-z0-9_\-+/=]{16,128}$/.test(k)) {
    throw new ClockifyApiError('auth', "That doesn't look like a Clockify API key (Clockify › Profile settings › API › Generate)")
  }
  return k
}

/** A GET helper for the Clockify API with the key in the X-Api-Key header (never in a URL or message). */
function clockifyGetter(apiKey: string, fetchImpl?: typeof fetch): <T>(path: string) => Promise<T> {
  const key = checkClockifyKey(apiKey)
  const doFetch = fetchImpl ?? fetch
  return async <T>(path: string): Promise<T> => {
    let res: Response
    try {
      res = await doFetch(`${CLOCKIFY_API_BASE}${path}`, {
        method: 'GET',
        headers: { 'X-Api-Key': key, Accept: 'application/json' }
      })
    } catch (err) {
      const code = (err as { cause?: { code?: string } }).cause?.code
      throw new ClockifyApiError('network', `Couldn't reach Clockify${code ? ` (${code})` : ''}. Check the connection and try again.`)
    }
    if (res.status === 401 || res.status === 403) {
      throw new ClockifyApiError('auth', `Clockify refused the API key (${res.status}). Generate a new one in Clockify › Profile settings › API.`)
    }
    if (!res.ok) throw new ClockifyApiError('other', `Clockify answered ${res.status} for ${path.split('?')[0].replace(/[a-f0-9]{24}/g, '…')}`)
    return (await res.json()) as T
  }
}

/** Check a key with one cheap request; returns the user's name (or e-mail). */
export async function verifyClockifyKey(apiKey: string, opts: { fetch?: typeof fetch } = {}): Promise<string> {
  const user = await clockifyGetter(apiKey, opts.fetch)<ApiUser>('/user')
  return user.name || user.email || 'Clockify user'
}

/**
 * Every finished time entry of the key's user, in every workspace they belong to (oldest history
 * included). Running timers (no end yet) are skipped. `fetchImpl` is injectable for tests.
 */
export async function fetchClockifyHistory(
  apiKey: string,
  opts: { fetch?: typeof fetch; since?: Date } = {}
): Promise<ClockifyApiResult> {
  const get = clockifyGetter(apiKey, opts.fetch)
  const user = await get<ApiUser>('/user')
  const workspaces = await get<ApiWorkspace[]>('/workspaces')
  const entries: ClockifyEntry[] = []
  const warnings: string[] = []
  let running = 0
  for (const ws of workspaces) {
    // Names for non-hydrated answers (and archived projects): looked up once per workspace.
    const projects = new Map<string, ApiProject>()
    for (let page = 1; page <= MAX_PAGES; page++) {
      const list = await get<ApiProject[]>(`/workspaces/${ws.id}/projects?page=${page}&page-size=${PAGE_SIZE}`)
      for (const p of list) projects.set(p.id, p)
      if (list.length < PAGE_SIZE) break
    }
    const tags = new Map<string, string>()
    for (let page = 1; page <= MAX_PAGES; page++) {
      const list = await get<ApiNamed[]>(`/workspaces/${ws.id}/tags?page=${page}&page-size=${PAGE_SIZE}`)
      for (const t of list) tags.set(t.id, t.name ?? '')
      if (list.length < PAGE_SIZE) break
    }
    const since = opts.since ? `&start=${encodeURIComponent(opts.since.toISOString())}` : ''
    let page = 1
    for (; page <= MAX_PAGES; page++) {
      const list = await get<ApiTimeEntry[]>(
        `/workspaces/${ws.id}/user/${user.id}/time-entries?hydrated=true&page=${page}&page-size=${PAGE_SIZE}${since}`
      )
      for (const e of list) {
        const start = e.timeInterval?.start ? new Date(e.timeInterval.start) : null
        const end = e.timeInterval?.end ? new Date(e.timeInterval.end) : null
        if (!start || Number.isNaN(start.getTime())) {
          warnings.push(`Entry ${e.id}: no start time`)
          continue
        }
        if (!end) {
          running++
          continue
        }
        if (Number.isNaN(end.getTime()) || end < start) {
          warnings.push(`Entry ${e.id}: ends before it starts`)
          continue
        }
        const known = e.projectId ? projects.get(e.projectId) : undefined
        const project = {
          name: e.project?.name ?? known?.name ?? null,
          clientName: e.project?.clientName ?? known?.clientName ?? null
        }
        const tagNames = e.tags?.length
          ? e.tags.map((t) => t.name ?? '').filter(Boolean)
          : (e.tagIds ?? []).map((id) => tags.get(id) ?? '').filter(Boolean)
        entries.push({
          project: project.name?.trim() || CLOCKIFY_NO_PROJECT,
          client: project.clientName?.trim() ?? '',
          task: e.task?.name?.trim() ?? '',
          description: (e.description ?? '').trim(),
          tags: tagNames.join(', '),
          billable: typeof e.billable === 'boolean' ? e.billable : null,
          start,
          end
        })
      }
      if (list.length < PAGE_SIZE) break
    }
    if (page > MAX_PAGES) warnings.push(`Stopped after ${MAX_PAGES * PAGE_SIZE} entries in workspace "${ws.name ?? ws.id}"`)
  }
  if (running) warnings.push(`${running} running timer${running === 1 ? '' : 's'} skipped (stop ${running === 1 ? 'it' : 'them'} in Clockify first)`)
  const who = user.name || user.email || 'Clockify'
  return { entries, warnings, source: `${who} (Clockify API, ${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'})` }
}
