// Types for the read-only view of the togetherforge.net website taskboard (Supabase).
// Renderer-safe: types and constants only, no Node imports.

/** Where to read the site's public taskboard. Stored in %APPDATA%\ForgeDesk\website-config.json. */
export interface WebsiteConfig {
  /** The site's public Supabase project URL, e.g. https://abcd.supabase.co */
  url: string
  /** The site's public anon / publishable key (the same one every visitor's browser has). */
  anonKey: string
}

/** Status values of `public.tasks.status` on the site. */
export const SITE_TASK_STATUSES = ['ToDo', 'InProgress', 'InReview', 'Completed'] as const
export type SiteTaskStatus = (typeof SITE_TASK_STATUSES)[number]

/** Never auto-fetch more often than this (the app, the MCP server and the timer share one cache file). */
export const WEBSITE_REFRESH_MS = 5 * 60_000
/** A manual "Refresh now" may bypass the 5-minute cache, but at most once a minute. */
export const WEBSITE_MANUAL_REFRESH_MS = 60_000

export interface StatusCounts {
  /** ToDo: free to claim */
  open: number
  /** InProgress: claimed by a volunteer */
  inProgress: number
  /** InReview: submitted, waiting for staff review */
  inReview: number
  /** Completed */
  done: number
  total: number
}

export interface GroupProgress extends StatusCounts {
  /** Project title or category name */
  name: string
  /** done / total (0..1) */
  progress: number
}

export type ActivityKind = 'claimed' | 'submitted' | 'completed' | 'returned'

export interface ActivityItem {
  id: string
  kind: ActivityKind
  /** The site's raw action text, e.g. "auto-returned" */
  action: string
  taskId: string | null
  taskTitle: string
  project: string | null
  /** Public username of the volunteer, when the site exposes it */
  user: string | null
  /** ISO timestamp */
  at: string
}

export interface OpenTask {
  id: string
  title: string
  project: string
  category: string
  difficulty: string | null
  effort: string | null
  staffOnly: boolean
  /** Parent titles, root first (Epic › Mid) */
  path: string[]
  createdAt: string | null
}

export interface TaskboardData {
  /** Counts over work items (leaf tasks: Epics/Mids with sub-tasks are rolled up, not counted) */
  summary: StatusCounts
  projects: GroupProgress[]
  categories: GroupProgress[]
  /** Newest first */
  recent: ActivityItem[]
  /** Leaf tasks with status ToDo, oldest first */
  openTasks: OpenTask[]
}

export interface WebsiteTaskboard {
  /** unconfigured: no URL/key yet. ok: fresh or cached data. error: fetch failed and nothing is cached. */
  state: 'unconfigured' | 'ok' | 'error'
  /** When `data` was fetched from the site (ISO), null if never */
  fetchedAt: string | null
  /** True when the last fetch attempt failed and `data` is the cached copy */
  offline: boolean
  /** The last fetch error, if any */
  error: string | null
  /** True when this result came from the cache without contacting the site */
  fromCache: boolean
  /** Earliest time a manual refresh will contact the site again (ISO) */
  nextRefreshAt: string | null
  data: TaskboardData | null
}
