// Pure logic for the read-only website taskboard: config validation, the PostgREST GET requests
// we make, and turning the raw rows into the summary the app and the MCP server show.
// No Node or Electron imports, so it is easy to test.
//
// Site schema (TFWebsite_2, supabase/sql/*): projects (id, slug, title), tasks (id, project_id,
// parent_task_id, title, category, difficulty, status ToDo|InProgress|InReview|Completed,
// estimated_effort, staff_only, board_scope public|staging, archived_at, created_at, completed_at),
// activity_log (id, project_id, user_id -> profiles, action, target_id, target_title, created_at).
// RLS lets anon read public-board tasks, all projects and all activity_log rows.
import type {
  ActivityItem,
  ActivityKind,
  GroupProgress,
  OpenTask,
  StatusCounts,
  TaskboardData,
  WebsiteConfig
} from './model.ts'

export class WebsiteConfigError extends Error {}

// ---------------------------------------------------------------- config

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const json = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
    const payload = JSON.parse(json) as unknown
    return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Check and normalise a config. Only the site's PUBLIC key is accepted: a legacy anon JWT
 * (role "anon") or a new `sb_publishable_` key. Service-role / secret keys are refused, so
 * Forge Desk can never act with more rights than an anonymous visitor.
 */
export function validateWebsiteConfig(input: Partial<WebsiteConfig> | null | undefined): WebsiteConfig {
  const rawUrl = String(input?.url ?? '').trim()
  const anonKey = String(input?.anonKey ?? '').trim()
  if (!rawUrl) throw new WebsiteConfigError('Enter the Supabase URL.')
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new WebsiteConfigError('The Supabase URL is not a valid URL.')
  }
  if (url.protocol !== 'https:') throw new WebsiteConfigError('The Supabase URL must start with https://')
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new WebsiteConfigError('Use just the project URL, e.g. https://abcd.supabase.co')
  }
  if (!anonKey) throw new WebsiteConfigError('Enter the anon (public) key.')
  if (/\s/.test(anonKey)) throw new WebsiteConfigError('The key must not contain spaces.')
  if (/^sb_secret_/i.test(anonKey)) {
    throw new WebsiteConfigError('That is a secret key. Use the public anon / publishable key only.')
  }
  if (!/^sb_publishable_/i.test(anonKey)) {
    const payload = decodeJwtPayload(anonKey)
    if (!payload) throw new WebsiteConfigError('That does not look like a Supabase anon or publishable key.')
    if (payload.role !== 'anon') {
      throw new WebsiteConfigError(
        `That key has role "${String(payload.role)}". Use the public anon key only (never the service-role key).`
      )
    }
  }
  return { url: url.origin, anonKey }
}

// ---------------------------------------------------------------- requests

/** Rows per request; PostgREST's default max is 1000. */
export const PAGE_SIZE = 1000
/** Stop paging after this many task rows. */
export const MAX_TASK_ROWS = 5000
export const RECENT_ACTIVITY_LIMIT = 60

/** activity_log actions we show, mapped to a kind. Everything else (progress, staging moves, …) is ignored. */
export const ACTIVITY_KINDS: Record<string, ActivityKind> = {
  claimed: 'claimed',
  'submitted for review': 'submitted',
  submitted_for_review: 'submitted',
  completed: 'completed',
  returned: 'returned',
  'auto-returned': 'returned',
  auto_released: 'returned'
}

export const PROJECTS_PATH = '/rest/v1/projects?select=id,slug,title&order=title.asc'

export function tasksPath(offset: number): string {
  return (
    '/rest/v1/tasks?select=id,project_id,parent_task_id,title,category,difficulty,status,estimated_effort,' +
    'staff_only,created_at,completed_at' +
    '&board_scope=eq.public&archived_at=is.null' +
    `&order=id.asc&limit=${PAGE_SIZE}&offset=${offset}`
  )
}

export function activityPath(): string {
  const actions = Object.keys(ACTIVITY_KINDS)
    .map((a) => (/[^a-z_-]/i.test(a) ? `"${a}"` : a))
    .join(',')
  return (
    '/rest/v1/activity_log?select=id,project_id,action,target_id,target_title,created_at,profiles(username)' +
    `&action=in.(${encodeURIComponent(actions)})&order=created_at.desc&limit=${RECENT_ACTIVITY_LIMIT}`
  )
}

// ---------------------------------------------------------------- raw rows

export interface SiteProject {
  id: string
  slug?: string | null
  title?: string | null
}

export interface SiteTask {
  id: string
  project_id: string | null
  parent_task_id?: string | null
  title: string | null
  category?: string | null
  difficulty?: string | null
  status: string | null
  estimated_effort?: string | null
  staff_only?: boolean | null
  created_at?: string | null
  completed_at?: string | null
}

export interface SiteActivity {
  id: string
  project_id: string | null
  action: string | null
  target_id: string | null
  target_title: string | null
  created_at: string
  profiles?: { username?: string | null } | { username?: string | null }[] | null
}

export interface TaskboardRaw {
  projects: SiteProject[]
  tasks: SiteTask[]
  activity: SiteActivity[]
}

// ---------------------------------------------------------------- summary

const KNOWN_CATEGORIES = ['Code', 'Art', 'Design', 'Writing', 'Level Design', 'Audio', 'QA', 'Community', 'Other']
const CATEGORY_ALIASES: Record<string, string> = { coding: 'Code', leveldesign: 'Level Design' }

/** Same normalisation as the site's taskCategories: case-insensitive, a few aliases, empty -> Other. */
export function normalizeCategory(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim()
  if (!s) return 'Other'
  const key = s.toLowerCase()
  if (CATEGORY_ALIASES[key.replace(/\s+/g, '')]) return CATEGORY_ALIASES[key.replace(/\s+/g, '')]
  return KNOWN_CATEGORIES.find((c) => c.toLowerCase() === key) ?? s
}

function emptyCounts(): StatusCounts {
  return { open: 0, inProgress: 0, inReview: 0, done: 0, total: 0 }
}

function addStatus(c: StatusCounts, status: string | null): void {
  c.total++
  if (status === 'Completed') c.done++
  else if (status === 'InProgress') c.inProgress++
  else if (status === 'InReview') c.inReview++
  else c.open++ // ToDo (and anything unexpected) counts as open
}

function groupList(map: Map<string, StatusCounts>): GroupProgress[] {
  return [...map.entries()]
    .map(([name, c]) => ({ name, ...c, progress: c.total ? c.done / c.total : 0 }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
}

function username(p: SiteActivity['profiles']): string | null {
  const one = Array.isArray(p) ? p[0] : p
  return one?.username ?? null
}

/**
 * Build the summary. Counts use work items only: a task that has sub-tasks on the public board
 * (an Epic or Mid) is a container, so it isn't counted on top of its children.
 */
export function buildTaskboard(raw: TaskboardRaw): TaskboardData {
  const projectTitle = new Map(raw.projects.map((p) => [p.id, p.title || p.slug || 'Untitled project']))
  const byId = new Map(raw.tasks.map((t) => [t.id, t]))
  const hasChildren = new Set<string>()
  for (const t of raw.tasks) if (t.parent_task_id && byId.has(t.parent_task_id)) hasChildren.add(t.parent_task_id)
  const leaves = raw.tasks.filter((t) => !hasChildren.has(t.id))

  const summary = emptyCounts()
  const projects = new Map<string, StatusCounts>()
  const categories = new Map<string, StatusCounts>()
  for (const t of leaves) {
    addStatus(summary, t.status)
    const pName = projectTitle.get(t.project_id ?? '') ?? 'Unknown project'
    const cName = normalizeCategory(t.category)
    if (!projects.has(pName)) projects.set(pName, emptyCounts())
    if (!categories.has(cName)) categories.set(cName, emptyCounts())
    addStatus(projects.get(pName)!, t.status)
    addStatus(categories.get(cName)!, t.status)
  }

  const pathOf = (t: SiteTask): string[] => {
    const path: string[] = []
    let cur = t.parent_task_id ? byId.get(t.parent_task_id) : undefined
    for (let guard = 0; cur && guard < 10; guard++) {
      path.unshift(cur.title ?? '')
      cur = cur.parent_task_id ? byId.get(cur.parent_task_id) : undefined
    }
    return path
  }

  const openTasks: OpenTask[] = leaves
    .filter((t) => (t.status ?? 'ToDo') === 'ToDo')
    .map((t) => ({
      id: t.id,
      title: t.title ?? '(untitled)',
      project: projectTitle.get(t.project_id ?? '') ?? 'Unknown project',
      category: normalizeCategory(t.category),
      difficulty: t.difficulty ?? null,
      effort: t.estimated_effort ?? null,
      staffOnly: Boolean(t.staff_only),
      path: pathOf(t),
      createdAt: t.created_at ?? null
    }))
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.title.localeCompare(b.title))

  // activity_log is world-readable on the site, including rows about Staging (staff-only) tasks.
  // Only show activity for tasks that are on the public board right now.
  const recent: ActivityItem[] = []
  for (const a of raw.activity) {
    const kind = ACTIVITY_KINDS[String(a.action ?? '').trim()]
    if (!kind || !a.target_id || !byId.has(a.target_id)) continue
    recent.push({
      id: a.id,
      kind,
      action: String(a.action),
      taskId: a.target_id,
      taskTitle: byId.get(a.target_id)?.title ?? a.target_title ?? '(untitled)',
      project: a.project_id ? (projectTitle.get(a.project_id) ?? null) : null,
      user: username(a.profiles),
      at: a.created_at
    })
  }
  recent.sort((a, b) => b.at.localeCompare(a.at))

  return {
    summary,
    projects: groupList(projects),
    categories: groupList(categories),
    recent,
    openTasks
  }
}
