// Types and constants for the task hierarchy.
// Pure module: safe to import from the renderer, main process, and MCP server.

export const LEVELS = ['vision', 'project', 'milestone', 'task', 'microtask'] as const
export type Level = (typeof LEVELS)[number]

export const LEVEL_LABELS: Record<Level, string> = {
  vision: 'Vision',
  project: 'Project',
  milestone: 'Milestone',
  task: 'Task',
  microtask: 'Micro-task'
}

export const STATUSES = ['todo', 'in_progress', 'blocked', 'review', 'done'] as const
export type Status = (typeof STATUSES)[number]

export const STATUS_LABELS: Record<Status, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  blocked: 'Blocked',
  review: 'Review',
  done: 'Done'
}

export const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const
export type Priority = (typeof PRIORITIES)[number]

export const PRIORITY_LABELS: Record<Priority, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  urgent: 'Urgent'
}

/** Who an item is assigned to (also used as the author of notes). */
export const ASSIGNEES = ['me', 'claude-code', 'claude'] as const
export type Assignee = (typeof ASSIGNEES)[number]

export const ASSIGNEE_LABELS: Record<Assignee, string> = {
  me: 'Me',
  'claude-code': 'Claude Code',
  claude: 'Claude'
}

export const RECURRENCES = ['daily', 'weekdays', 'weekly'] as const
export type Recurrence = (typeof RECURRENCES)[number]

export const RECURRENCE_LABELS: Record<Recurrence, string> = {
  daily: 'Daily',
  weekdays: 'Weekdays',
  weekly: 'Weekly'
}

/** Only these levels may repeat. */
export const RECURRING_LEVELS: readonly Level[] = ['task', 'microtask']

/** Only these levels may carry a daily-minimum goal. */
export const GOAL_LEVELS: readonly Level[] = ['milestone', 'task']

/** Largest daily minimum a goal may ask for. */
export const MAX_DAILY_MINIMUM = 100

/** Which items a tree contains. Pruned-away ancestors are kept as `isContext` nodes. */
export type TreeView = 'all' | 'active' | 'completed'

export interface TreeOptions {
  /** Only the subtree under this item */
  rootId?: number
  view?: TreeView
  /** Only items with this assignee; their ancestors are kept as context */
  assignee?: Assignee
}

export interface Task {
  id: number
  parentId: number | null
  level: Level
  title: string
  description: string
  status: Status
  /** Local calendar date, YYYY-MM-DD */
  deadline: string | null
  priority: Priority
  /** Set on recurring tasks: completing one logs a Completion and rolls the deadline forward. */
  recurrence: Recurrence | null
  assignee: Assignee
  /** Project level only: absolute path of the project's local git repo (used by /next-task). */
  repoPath: string | null
  /** Milestone/task only: daily-minimum goal, N open leaf items under it per day. */
  dailyMinimum: number | null
  /** Optional target date (YYYY-MM-DD) for finishing a daily-minimum goal. */
  finishBy: string | null
  /**
   * Kind of work (time tracking). null = inherit from the parent (a project's is the default for
   * everything under it). Not on visions.
   */
  workTypeId: number | null
  sortOrder: number
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

/** An append-only note on an item. */
export interface Note {
  id: number
  taskId: number
  createdAt: string
  author: Assignee
  text: string
}

/** One logged occurrence of a recurring task. */
export interface Completion {
  id: number
  taskId: number
  /** The deadline of the occurrence that was completed (YYYY-MM-DD), if it had one */
  occurrenceDate: string | null
  completedAt: string
}

export interface TaskNode extends Task {
  children: TaskNode[]
  /** 0..1, rolled up from children (leaf: 1 if done else 0). Always computed on the full tree. */
  progress: number
  /** Count of leaf descendants (or 1 for a leaf) and how many are done */
  leafCount: number
  leafDone: number
  /**
   * In a filtered view: true when this node doesn't itself belong to the view and is only
   * shown so its descendants keep their place in the hierarchy (render greyed out).
   */
  isContext?: boolean
  /** Completed view only: logged occurrences of a recurring task, newest first. */
  completions?: Completion[]
  /** Seconds of time tracked on this item and everything under it (a running timer counts up to now). */
  trackedSeconds: number
  /** Seconds of time logged directly on this item (not its sub-items). */
  ownTrackedSeconds: number
}

/** A task with its ancestor titles, root first — used for breadcrumbs in flat lists. */
export interface TaskWithPath extends Task {
  path: string[]
}

/** A leaf item in a goal's "Today's N", with the titles between the goal and the item. */
export interface GoalItem extends Task {
  /** Titles from the goal (exclusive) down to the item's parent */
  path: string[]
}

/** Today's state of one daily-minimum goal (milestone or task with dailyMinimum set). */
export interface GoalStatus {
  goal: TaskWithPath
  dailyMinimum: number
  finishBy: string | null
  /**
   * "Today's N": the items finished today (local date) under the goal, then the next open leaf
   * items in tree order, topped up to N. Never more than N open items, whatever happened before.
   */
  todayItems: GoalItem[]
  /** Leaf items under the goal completed today (may exceed dailyMinimum) */
  doneToday: number
  /** doneToday >= dailyMinimum */
  metToday: boolean
  /**
   * Days in a row the minimum was met, ending today (if met) or yesterday (today isn't over yet,
   * so not having met it so far doesn't break the streak).
   */
  streak: number
  /** Open leaf items left under the goal */
  remaining: number
  /** All leaf items under the goal */
  total: number
  /** Day the last item gets done at dailyMinimum per day (today's unfilled slots count); null when nothing remains */
  projectedFinish: string | null
  /** finishBy is set and projectedFinish is after it */
  behind: boolean
  /** When behind: items per day needed from today to make finishBy (null if finishBy has passed) */
  requiredPace: number | null
}

export interface TodayView {
  today: string
  /** Daily-minimum goals, in tree order. Items under a goal are left out of the lists below. */
  goals: GoalStatus[]
  overdue: TaskWithPath[]
  dueToday: TaskWithPath[]
  upcoming: TaskWithPath[]
}

export interface CreateTaskInput {
  parentId?: number | null
  /** Optional; inferred from the parent when omitted (root => vision). */
  level?: Level
  title: string
  description?: string
  status?: Status
  deadline?: string | null
  priority?: Priority
  /** task/microtask only. Without a deadline, the first occurrence is due today. */
  recurrence?: Recurrence | null
  /** Default 'me' */
  assignee?: Assignee
  /** Project level only */
  repoPath?: string | null
  /** Milestone/task only: daily-minimum goal (null = none) */
  dailyMinimum?: number | null
  /** Milestone/task only: target finish date for the goal */
  finishBy?: string | null
  /** Work type (not on visions); null/omitted = inherit from the parent */
  workTypeId?: number | null
}

export interface UpdateTaskInput {
  title?: string
  description?: string
  status?: Status
  deadline?: string | null
  priority?: Priority
  recurrence?: Recurrence | null
  assignee?: Assignee
  /** Project level only; null or '' clears it */
  repoPath?: string | null
  /** Milestone/task only; null clears the goal */
  dailyMinimum?: number | null
  /** Milestone/task only; null clears it */
  finishBy?: string | null
  /** Work type (not on visions); null = inherit from the parent */
  workTypeId?: number | null
}

/** /work-queue runner state. 'running' = working on a task, 'idle' = waiting for one. */
export const QUEUE_STATUSES = ['running', 'idle', 'paused', 'stopped'] as const
export type QueueStatusValue = (typeof QUEUE_STATUSES)[number]

/** Longest /work-queue session, in hours. */
export const QUEUE_MAX_HOURS = 16

export interface QueueStatus {
  status: QueueStatusValue
  /** Pause requested (via set_queue_paused). Takes effect between tasks. */
  paused: boolean
  currentTaskId: number | null
  currentTaskTitle: string | null
  startedAt: string | null
  /** When the session stops taking new tasks */
  endsAt: string | null
  heartbeatAt: string | null
  heartbeatAgeSeconds: number | null
  /**
   * False when stopped, or when the runner has gone quiet for too long (no heartbeat for
   * QUEUE_STALE_SECONDS while waiting, or QUEUE_STALE_RUNNING_SECONDS while on a task) —
   * e.g. the Claude Code session was closed.
   */
  alive: boolean
  stoppedReason: string | null
  /** Tasks in a row that ended blocked; the runner stops at 3 */
  blockedStreak: number
  /**
   * "Shut down the PC when done": when the session reaches its time limit (and no task is running)
   * the runner schedules a Windows shutdown with a 5-minute warning. Off by default.
   */
  shutdownWhenDone: boolean
  /** When the scheduled shutdown happens (ISO), or null if none was scheduled this session */
  shutdownAt: string | null
  /** The last task this session handled (gets the "shutting down" note) */
  lastTaskId: number | null
  /**
   * Lanes (Forge #310): null = the main lane (takes tasks from every project no running lane owns);
   * else the project this lane works on, with its title and repo path.
   */
  projectId: number | null
  projectTitle: string | null
  repoPath: string | null
  /** Random id of the session that started this lane (null before the first start) */
  runnerId: string | null
  /**
   * Every lane: the main lane first, then project lanes that are running or stopped within the last
   * day (each without its own `lanes`). Only on getQueueStatus() results.
   */
  lanes?: QueueStatus[]
}

/** Warning before a scheduled shutdown (`shutdown /s /t 300`); Matt can cancel it with `shutdown /a`. */
export const QUEUE_SHUTDOWN_DELAY_SECONDS = 300

/** Time of day for "Shutting down at 11:58 PM" (local time, used by the app and the runner). */
export function formatQueueTime(iso: string, locale?: string): string {
  return new Date(iso).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
}

/** A queue pick: the task plus the project (and repo) it belongs to. */
export interface QueuePick {
  task: Task
  project: Task
  repoPath: string
}

export interface ListTasksFilter {
  parentId?: number | null
  level?: Level
  status?: Status | Status[]
  dueOnOrBefore?: string
  includeDone?: boolean
  assignee?: Assignee
  /** Only descendants of this item (any depth) */
  underId?: number
  /** Only the project whose repo_path matches this path (normalized: slashes, case, trailing slash) */
  repoPath?: string
}

export function levelIndex(level: Level): number {
  return LEVELS.indexOf(level)
}

/** The level a child of `level` must have, or null if `level` is a leaf level. */
export function childLevel(level: Level): Level | null {
  const i = levelIndex(level)
  return i < LEVELS.length - 1 ? LEVELS[i + 1] : null
}

/** The level a parent of `level` must have, or null for root-level items. */
export function parentLevel(level: Level): Level | null {
  const i = levelIndex(level)
  return i > 0 ? LEVELS[i - 1] : null
}

// ---- AI asset library (Phase 3) ----

export const ASSET_KINDS = ['image', 'video', 'audio'] as const
export type AssetKind = (typeof ASSET_KINDS)[number]

export const ASSET_KIND_LABELS: Record<AssetKind, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio'
}

/** File extensions (lower case, no dot) indexed by the asset library, by kind. */
export const ASSET_EXTENSIONS: Record<AssetKind, readonly string[]> = {
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'],
  video: ['mp4', 'webm', 'mov', 'mkv', 'm4v'],
  audio: ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus']
}

/** Where an asset's prompt/tool came from: typed in Forge Desk, or imported from a sidecar/log. */
export type AssetMetaSource = 'manual' | 'import'

/** One media file in the library. Metadata lives in Forge Desk's DB, never in the file. */
export interface Asset {
  id: number
  /** Absolute path */
  path: string
  /** The scan root it was found under */
  root: string
  /** Absolute directory containing the file */
  dir: string
  name: string
  ext: string
  kind: AssetKind
  size: number
  /** File modification time (ISO) */
  modifiedAt: string
  width: number | null
  height: number | null
  /** Seconds (video/audio), when known */
  duration: number | null
  tags: string[]
  prompt: string
  tool: string
  projectId: number | null
  /** Title of the linked project (null if none) */
  projectTitle: string | null
  notes: string
  /** Where the prompt came from (null = no prompt yet) */
  promptSource: AssetMetaSource | null
  /** The sidecar/log file a prompt was imported from */
  importedFrom: string | null
  createdAt: string
  updatedAt: string
}

export interface AssetRoot {
  path: string
  /** Indexed (non-missing) assets under it */
  count: number
  /** False if the folder doesn't exist right now */
  exists: boolean
}

export type AssetSort = 'newest' | 'oldest' | 'name'

export interface AssetSearch {
  /** Words matched against name, prompt, tags, notes and tool (all words must match) */
  text?: string
  kind?: AssetKind
  /** Only assets in this directory or below it (absolute path) */
  folder?: string
  tag?: string
  /** Linked project id; null = only assets with no project */
  projectId?: number | null
  /** Modified on/after this date (YYYY-MM-DD, local) */
  from?: string
  /** Modified on/before this date (YYYY-MM-DD, local) */
  to?: string
  sort?: AssetSort
  limit?: number
  offset?: number
}

export interface AssetSearchResult {
  total: number
  assets: Asset[]
}

export interface UpdateAssetInput {
  /** Replaces all tags */
  tags?: string[]
  addTags?: string[]
  removeTags?: string[]
  prompt?: string
  tool?: string
  /** A project-level item id, or null to unlink */
  projectId?: number | null
  notes?: string
}

export interface AssetFolder {
  dir: string
  root: string
  count: number
}

export interface AssetScanResult {
  roots: number
  files: number
  added: number
  updated: number
  removed: number
  imported: number
  ms: number
}

export function assetKindOf(ext: string): AssetKind | null {
  const e = ext.toLowerCase().replace(/^\./, '')
  for (const k of ASSET_KINDS) if (ASSET_EXTENSIONS[k].includes(e)) return k
  return null
}

/**
 * The hard block: any path with a folder (or file) segment named "Explicit" (any case) is never
 * scanned, listed, thumbnailed or indexed. Pure, so the renderer can use it too.
 */
export function isBlockedAssetPath(p: string): boolean {
  return p.split(/[\\/]+/).some((seg) => seg.toLowerCase() === 'explicit')
}

// ---------- Watch List (new videos from followed YouTube channels) ----------

/** How many watched videos the "Recently watched" list keeps (for Undo). */
export const WATCH_RECENT_LIMIT = 20
/** How often the app re-checks the feeds while it's open. */
export const WATCH_CHECK_INTERVAL_MINUTES = 45
/**
 * Adding a channel also lists its videos from the last this-many hours (Forge #210; a setting,
 * 0 = start empty). "Pull recent videos" uses it as its default too.
 */
export const DEFAULT_WATCH_BACKFILL_HOURS = 48
/** Upper bound for the backfill window (two weeks). */
export const WATCH_BACKFILL_MAX_HOURS = 336

/** A followed YouTube channel. */
export interface WatchChannel {
  id: number
  /** YouTube channel id (UC...) */
  channelId: string
  title: string
  /** What the user added it as (channel or @handle URL) */
  url: string
  hideShorts: boolean
  addedAt: string
  lastCheckedAt: string | null
  /** Error from the last check (e.g. offline), cleared by the next successful one */
  lastError: string | null
  /** Unwatched videos from this channel (Shorts excluded when hideShorts) */
  unwatchedCount: number
  /** A Patreon feed is linked (the private RSS link itself never leaves the main process) */
  hasPatreon: boolean
  /** When the Patreon feed was first linked ("starts empty" for Patreon episodes) */
  patreonAddedAt: string | null
  patreonLastCheckedAt: string | null
  patreonLastError: string | null
  /** 'summarize': new videos are summarized with Claude and go on the Read list */
  mode: WatchChannelMode
}

/** Where an episode comes from. YouTube is preferred; Patreon is for Patreon-only shows. */
export const WATCH_SOURCES = ['youtube', 'patreon'] as const
export type WatchSource = (typeof WATCH_SOURCES)[number]

/**
 * The same episode, possibly, on the other source. Only set when the match is unsure (when it's
 * sure, the Patreon copy is hidden) and the other copy is on the list too.
 */
export interface WatchTwin {
  videoId: string
  source: WatchSource
  title: string
  url: string
}

/** 'seen' = already out when the channel was added (never listed). */
export const WATCH_VIDEO_STATUSES = ['seen', 'unwatched', 'watched'] as const
export type WatchVideoStatus = (typeof WATCH_VIDEO_STATUSES)[number]

export interface WatchVideo {
  /** YouTube video id, or `patreon:<guid>` for a Patreon episode */
  videoId: string
  source: WatchSource
  /** Patreon: what the feed item carries ('video' / 'audio'), null if no media or YouTube */
  media: string | null
  /** Unsure match on the other source (both are listed); see WatchTwin */
  twin: WatchTwin | null
  channelId: string
  channelTitle: string
  title: string
  description: string
  url: string
  thumbnailUrl: string | null
  publishedAt: string
  isShort: boolean
  status: WatchVideoStatus
  firstSeenAt: string
  watchedAt: string | null
  /** Summary (Summarize channels), or null if the video was never queued for one */
  summary: WatchSummary | null
}

/** Watch later (Forge #328): did the video also go onto Matt's YouTube playlist? */
export type WatchLaterYoutubeStatus = 'none' | 'added' | 'failed'

/**
 * Drag-and-drop order (Forge #337): dropping `from` on `to` puts it in `to`'s place: below it when
 * dragging down, above it when dragging up, so an item can move down one place or to the very end.
 */
export function dropReorder(ids: readonly string[], from: string, to: string): string[] {
  if (from === to || !ids.includes(from) || !ids.includes(to)) return [...ids]
  const down = ids.indexOf(from) < ids.indexOf(to)
  const next = ids.filter((id) => id !== from)
  next.splice(next.indexOf(to) + (down ? 1 : 0), 0, from)
  return next
}

/** A video saved with Watch later (it leaves the Watch List until watched or removed). */
export interface WatchLaterItem {
  video: WatchVideo
  savedAt: string
  /** YouTube playlist sync (YouTube videos only; 'none' = not tried: not connected, or Patreon) */
  youtube: WatchLaterYoutubeStatus
  /** Why it wasn't added (shown as "Not added to YouTube: <reason>" with Retry) */
  youtubeError: string | null
}

export interface WatchList {
  /** Unwatched videos, newest first (not the Read list's; Watch later items are left out) */
  unwatched: WatchVideo[]
  /** Watch later (Forge #328), in Matt's order */
  watchLater: WatchLaterItem[]
  /**
   * Read list: unread videos of Summarize channels that are summarized, waiting for a summary, or
   * whose summary failed. Newest first. (No transcript = a normal card in `unwatched`.)
   */
  toRead: WatchVideo[]
  /** Last WATCH_RECENT_LIMIT watched videos, most recently watched first */
  recentlyWatched: WatchVideo[]
  /** Last WATCH_RECENT_LIMIT read items of the Read list (for Undo) */
  recentlyRead: WatchVideo[]
  channels: WatchChannel[]
  summaries: WatchSummaryStats
  /** Hours of recent videos a newly added channel brings along (setting; DEFAULT_WATCH_BACKFILL_HOURS) */
  backfillHours: number
}

/** Result of pulling a channel's recent videos ("Pull recent videos" / backfill_watch_channel). */
export interface WatchBackfillResult {
  channelId: string
  title: string
  /** Videos published after this went on the list (ISO) */
  since: string
  /** Videos that went on the list (Watch List or, for a Summarize channel, the Read list) */
  added: number
}

export interface AddWatchChannelInput {
  channelId: string
  title: string
  url: string
  hideShorts?: boolean
  /** Default 'watch' */
  mode?: WatchChannelMode
}

/** Result of checking every channel's feed. */
export interface WatchCheckResult {
  checkedAt: string
  /** Videos that became unwatched in this check */
  newVideos: number
  /** Per-channel failures (e.g. offline); other channels still update */
  errors: { channelId: string; title: string; error: string }[]
}

// ---- Calendar (read-only Google Calendar / iCal feeds; see src/shared/calendar) ----

/** Time zone calendar events are shown in (Matt's): dates and HH:MM times are in this zone. */
export const CALENDAR_TIME_ZONE = 'America/Los_Angeles'

/**
 * A configured iCal feed as the UI and MCP see it. The feed's address is a secret and never
 * leaves the main process / MCP server: only `urlHint` (host and file name) is exposed.
 */
export interface CalendarSource {
  id: string
  name: string
  /** e.g. "calendar.google.com/…/basic.ics" — the secret part is hidden */
  urlHint: string
  /** Last successful download (ISO), or null if it never worked */
  lastFetchedAt: string | null
  /** Last download attempt (ISO) */
  lastAttemptAt: string | null
  /** Why the last attempt failed (events then come from the last good copy), or null */
  lastError: string | null
}

/** One occurrence of a calendar event (recurring events are expanded into occurrences). */
export interface CalendarEvent {
  /** Unique per occurrence */
  id: string
  calendarId: string
  calendarName: string
  title: string
  location: string | null
  description: string | null
  allDay: boolean
  /** First day the event covers (YYYY-MM-DD, CALENDAR_TIME_ZONE) */
  startDate: string
  /** Last day the event covers, inclusive */
  endDate: string
  /** HH:MM in CALENDAR_TIME_ZONE; null for all-day events */
  startTime: string | null
  endTime: string | null
  /** ISO instants for timed events; YYYY-MM-DD for all-day ones (end is exclusive, iCal style) */
  start: string
  end: string
  recurring: boolean
}

// ---------- Idea Vault (ideas that aren't tasks yet) ----------

export const IDEA_STATUSES = ['raw', 'exploring', 'approved', 'parked'] as const
export type IdeaStatus = (typeof IDEA_STATUSES)[number]

export const IDEA_STATUS_LABELS: Record<IdeaStatus, string> = {
  raw: 'Raw',
  exploring: 'Exploring',
  approved: 'Approved',
  parked: 'Parked'
}

/** Image types an idea can hold (stored in the database, shown as data: URLs). */
export const IDEA_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
/** Largest image an idea accepts, in bytes. */
export const IDEA_IMAGE_MAX_BYTES = 10 * 1024 * 1024
/** Most images one idea can hold. */
export const IDEA_IMAGE_MAX_COUNT = 20

export interface Idea {
  id: number
  title: string
  /** Markdown */
  body: string
  status: IdeaStatus
  /** Linked project (a project-level item), or null */
  projectId: number | null
  projectTitle: string | null
  /** Unsorted: waiting in the Inbox to get a project / tags */
  inbox: boolean
  /** The task made from it with "Turn into task" (null if none, or that task was deleted) */
  taskId: number | null
  taskTitle: string | null
  taskStatus: Status | null
  /** Who saved it: 'me' in the app, 'claude' / 'claude-code' over MCP */
  addedBy: Assignee
  /** Lower-cased, sorted */
  tags: string[]
  imageCount: number
  createdAt: string
  updatedAt: string
}

export interface IdeaImage {
  id: number
  ideaId: number
  name: string
  mime: string
  size: number
  createdAt: string
  /** data:<mime>;base64,... */
  dataUrl: string
}

export interface IdeaQuery {
  /** Matches title, body and tags (case-insensitive) */
  text?: string
  tag?: string
  /** A project id, or null for ideas without a project */
  projectId?: number | null
  status?: IdeaStatus | IdeaStatus[]
  /** true = only the Inbox, false = only sorted ideas */
  inbox?: boolean
  limit?: number
  offset?: number
}

export interface IdeaSearchResult {
  total: number
  /** Newest first */
  ideas: Idea[]
}

export interface CreateIdeaInput {
  title: string
  body?: string
  tags?: string[]
  projectId?: number | null
  status?: IdeaStatus
  /** Default true: new ideas wait in the Inbox to be sorted */
  inbox?: boolean
  addedBy?: Assignee
}

export interface UpdateIdeaInput {
  title?: string
  body?: string
  /** Replaces all tags */
  tags?: string[]
  addTags?: string[]
  removeTags?: string[]
  projectId?: number | null
  status?: IdeaStatus
  inbox?: boolean
}

/** What an idea looked like before it was sorted out of the Inbox (for Undo). */
export interface IdeaSortUndo {
  ideaId: number
  projectId: number | null
  status: IdeaStatus
  tags: string[]
  inbox: boolean
}

export interface IdeaToTaskInput {
  /** The milestone the new task goes under */
  milestoneId: number
  /** Default: the idea's title */
  title?: string
  priority?: Priority
  assignee?: Assignee
}

// ---- Time tracking ----

/** Where a time entry came from: the Start/Stop timer, typed in by hand, or a Clockify import. */
export const TIME_SOURCES = ['timer', 'manual', 'clockify'] as const
export type TimeSource = (typeof TIME_SOURCES)[number]

/** Levels a timer can run on (everything but a vision). */
export const TIMER_LEVELS: readonly Level[] = ['project', 'milestone', 'task', 'microtask']

/** Default focus-session length in minutes (a starting trick, not a deadline; 0 = no limit). */
export const FOCUS_DEFAULT_MINUTES = 25

export interface TimeEntry {
  id: number
  /** The item the time was spent on; null for imported time kept as imported (or a deleted item). */
  taskId: number | null
  /** ISO timestamps. endedAt null = the running timer. */
  startedAt: string
  endedAt: string | null
  /** Duration; for the running timer, up to now. */
  seconds: number
  note: string
  source: TimeSource
  /** Clockify labels of an imported entry */
  importProject: string | null
  importClient: string | null
  importTask: string | null
  /** Work type set on this entry itself (overrides the item's); null = use the item's */
  workTypeId: number | null
  /** Time category (a Clockify client › project, or one typed into a free-text timer); null = none */
  categoryId: number | null
  /** Clockify tags, comma-separated ('' = none) */
  tags: string
  /** Clockify's billable flag (null = unknown / not from Clockify) */
  billable: boolean | null
}

/** A time entry with its item's title and the titles above it (project first, below the vision). */
export interface TimeEntryWithPath extends TimeEntry {
  /** Item title, or a label like "Clockify: <project>" / "(deleted item)" */
  title: string
  path: string[]
  /** The item's project (null for imported time kept as imported, or a deleted item) */
  projectId: number | null
  /** Effective work type: the entry's own, else the item's, else the nearest ancestor's; null = none */
  workType: WorkTypeRef | null
  /**
   * The item the time counts for: the entry's own item, else the item its category is linked to
   * (null = neither: unlinked category time, or a deleted item).
   */
  itemId: number | null
  /** The entry's category, if any */
  category: TimeCategoryRef | null
}

export interface RunningTimer {
  entry: TimeEntryWithPath
  /** The item (null if it was deleted while the timer ran) */
  task: Task | null
  /** Day-job time (Forge #198): only stops by hand, never replaced by another timer without asking */
  dayJob?: boolean
}

export interface TimeEntryInput {
  /** The item; may be left out when a category is given */
  taskId?: number | null
  /** A time category (client › project); an entry needs an item, a category, or both */
  categoryId?: number | null
  startedAt: string
  endedAt: string
  note?: string
  /** Override the item's work type for this entry */
  workTypeId?: number | null
}

export interface UpdateTimeEntryInput {
  /** null = no item (only when the entry has a category) */
  taskId?: number | null
  /** null = no category (only when the entry has an item) */
  categoryId?: number | null
  startedAt?: string
  /** Can't be set to null (that would start a second running timer) */
  endedAt?: string
  note?: string
  /** null = use the item's work type again */
  workTypeId?: number | null
}

export interface TimeEntryFilter {
  /** Entries on this item and everything under it */
  underId?: number
  /** Only entries on exactly this item (or on a category linked to it) */
  taskId?: number
  /** Only entries of this time category */
  categoryId?: number
  /** Local dates (YYYY-MM-DD), inclusive, by start time */
  from?: string
  to?: string
  /** Only entries whose effective work type is this one (null = entries with no work type) */
  workTypeId?: number | null
  limit?: number
}

export const TIME_GROUPS = ['day', 'week', 'month'] as const
export type TimeGroupBy = (typeof TIME_GROUPS)[number]

export interface TimeReportQuery {
  /** Local dates (YYYY-MM-DD), inclusive. An entry counts on the day it started. */
  from: string
  to: string
  /** Only this project (and its items); imported entries kept as imported are left out */
  projectId?: number | null
  /** Only entries whose effective work type is this one (null = no work type; omit for all) */
  workTypeId?: number | null
  groupBy?: TimeGroupBy
}

export interface TimeBucket {
  /** First day of the bucket: the date, the Monday of the week, or the 1st of the month */
  start: string
  seconds: number
}

export interface TimeReportRow {
  /** 'task:<id>' or 'import:<clockify project>' */
  key: string
  taskId: number | null
  title: string
  /** null for imported (unmapped) time */
  level: Level | null
  /** 0 = project (or imported group) */
  depth: number
  /** This row and everything under it */
  seconds: number
  /** Time logged directly on this row's item */
  ownSeconds: number
}

export interface TimeReport {
  from: string
  to: string
  groupBy: TimeGroupBy
  projectId: number | null
  totalSeconds: number
  entryCount: number
  /** Every bucket in the range, empty ones included, oldest first */
  buckets: TimeBucket[]
  /** project › milestone › task … in tree order, then imported groups */
  rows: TimeReportRow[]
  /** Per effective work type, most first ("No work type" = workTypeId null) */
  byWorkType: WorkTypeTotal[]
}

/** Time tracked this week (Monday to today) — for the Today screen and Claude. */
export interface WeekTime {
  weekStart: string
  today: string
  totalSeconds: number
  todaySeconds: number
  /** Per project (or Clockify project when kept as imported), most first */
  byProject: { projectId: number | null; title: string; seconds: number }[]
  /** Per effective work type, most first */
  byWorkType: WorkTypeTotal[]
}

// ---- Work types (Clockify-style tags for the kind of work) ----

/** Seeded by migration 15; the list is editable afterwards. */
export const DEFAULT_WORK_TYPES: readonly { name: string; color: string }[] = [
  { name: 'Video editing', color: '#e5484d' },
  { name: 'Website development', color: '#3e8ef7' },
  { name: 'Game development', color: '#46a758' },
  { name: 'Writing', color: '#f5a524' },
  { name: 'Art/AI generation', color: '#a35bd6' },
  { name: 'Admin', color: '#8b8d98' },
  { name: 'Planning', color: '#12a594' }
]

/** Label for time with no work type anywhere up its tree. */
export const NO_WORK_TYPE = 'No work type'

export interface WorkType {
  id: number
  name: string
  /** CSS colour (#rrggbb) for charts */
  color: string
  sortOrder: number
}

export interface WorkTypeRef {
  id: number
  name: string
  color: string
}

export interface WorkTypeInput {
  name?: string
  color?: string
}

export interface WorkTypeTotal {
  /** null = no work type */
  workTypeId: number | null
  name: string
  color: string
  seconds: number
}

/** Weekly timesheet: days (Monday–Sunday) × projects. */
export interface Timesheet {
  weekStart: string
  /** Seven local dates, Monday first */
  days: string[]
  /** Most time first; imported/deleted time grouped like the reports ("Clockify: …", "(deleted item)") */
  rows: { projectId: number | null; title: string; seconds: number[]; totalSeconds: number }[]
  dayTotals: number[]
  totalSeconds: number
}

/** One Clockify project found in an export, for the mapping screen. */
export interface ClockifyProjectSummary {
  /** Mapping key: categoryKey(client, name) */
  key: string
  name: string
  client: string
  entryCount: number
  seconds: number
  /** The item its time category is already linked to, else a Forge Desk project with the same title */
  suggestedProjectId: number | null
  /** The existing time category for this client › project (null = created by the import) */
  categoryId: number | null
}

export interface ClockifyPreview {
  fileName: string
  entryCount: number
  totalSeconds: number
  /** Local dates of the first and last entry */
  from: string | null
  to: string | null
  projects: ClockifyProjectSummary[]
  /** Rows that couldn't be read, etc. */
  warnings: string[]
  /** Entries already imported earlier (same start, end, project and description) */
  alreadyImported: number
}

/**
 * categoryKey(client, project) → the Forge Desk item to link that Clockify project's category to
 * (any timer level), or null to keep it unlinked. Keys left out keep the category's current link.
 */
export type ClockifyMapping = Record<string, number | null>

/** Mapping / identity key of a client › project category (case-insensitive). */
export function categoryKey(client: string, name: string): string {
  return `${client.trim().toLowerCase()} › ${name.trim().toLowerCase()}`
}

export interface ClockifyImportResult {
  imported: number
  /** Already imported earlier */
  skipped: number
  /** Matched to a milestone/task under the mapped project by the Clockify task name */
  matchedItems: number
  keptAsImported: number
}

// ---- Time categories (Clockify client › project) and lifetime totals (Forge #182) ----

export const TIME_CATEGORY_SOURCES = ['clockify', 'manual'] as const
export type TimeCategorySource = (typeof TIME_CATEGORY_SOURCES)[number]

/** Longest client / category name. */
export const TIME_CATEGORY_NAME_MAX = 120

export interface TimeCategoryRef {
  id: number
  /** Clockify client (the umbrella: Big Picture, Together Forge, …); '' = none */
  client: string
  /** Clockify project (a piece of work, e.g. a video) */
  name: string
  /** Forge Desk item this category is linked to (its time rolls up there); null = unlinked */
  taskId: number | null
  source: TimeCategorySource
  /** How reports show it when unlinked: "Clockify: <name>" for imported ones, else "client › name" */
  label: string
}

export interface TimeCategory extends TimeCategoryRef {
  entryCount: number
  seconds: number
  /** First / last entry start (ISO), null when it has no entries */
  firstAt: string | null
  lastAt: string | null
  /** The linked item's title and path (project first, below the vision) */
  linkedTitle: string | null
  linkedPath: string[]
  /** For unlinked categories: an item whose title matches the name (projects first), if any */
  suggestedTaskId: number | null
  createdAt: string
}

export interface TimeCategoryInput {
  client?: string
  name?: string
  /** null = unlink */
  taskId?: number | null
}

/** Start a timer like Clockify: a description plus an item, a category, or a client › project by name. */
export interface TimerStartInput {
  taskId?: number | null
  categoryId?: number | null
  /** With `project`: find or create that client › project category */
  client?: string
  project?: string
  /** The description ("Reviewing new Forge Desk features") */
  note?: string
  workTypeId?: number | null
  /** Replace a running day-job timer (Forge #198); without it starting another timer is refused */
  stopDayJob?: boolean
}

/** One item in the lifetime tree (vision › project › milestone). */
export interface LifetimeNode {
  taskId: number
  title: string
  level: Level
  /** All time on this item and everything under it, ever */
  seconds: number
  entryCount: number
  firstAt: string | null
  /** Children with time, most first (visions: projects; projects: milestones; milestones: none) */
  children: LifetimeNode[]
  /** Per effective work type, most first */
  byWorkType: WorkTypeTotal[]
}

export interface LifetimeClient {
  /** '' = no client */
  client: string
  seconds: number
  entryCount: number
  projects: { categoryId: number; name: string; taskId: number | null; seconds: number; entryCount: number }[]
}

/** Lifetime totals: every vision › project › milestone and every Clockify client › project. */
export interface LifetimeTime {
  totalSeconds: number
  entryCount: number
  firstAt: string | null
  visions: LifetimeNode[]
  clients: LifetimeClient[]
  /** Time on no item: unlinked categories and deleted items, by label */
  unlinked: { title: string; seconds: number }[]
  byWorkType: WorkTypeTotal[]
}

/** Hour marks that make a lifetime card "level up". */
export const LIFETIME_MARKS_HOURS: readonly number[] = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]

/** The last hour mark reached, the next one, and progress towards it (0..1). */
export function lifetimeMark(seconds: number): { reached: number | null; next: number | null; progress: number } {
  const hours = Math.max(0, seconds) / 3600
  let reached: number | null = null
  let next: number | null = null
  for (const m of LIFETIME_MARKS_HOURS) {
    if (hours >= m) reached = m
    else {
      next = m
      break
    }
  }
  if (next === null) return { reached, next, progress: 1 }
  const base = reached ?? 0
  return { reached, next, progress: Math.min(1, (hours - base) / (next - base)) }
}

/** "132h" for big totals (lifetime cards), "12.5h" from 10h, else formatDuration. */
export function formatHours(seconds: number): string {
  const h = Math.max(0, seconds) / 3600
  if (h >= 100) return `${Math.round(h)}h`
  if (h >= 10) return `${Math.round(h * 10) / 10}h`
  return formatDuration(seconds)
}

/** "1h 05m", "25m", "40s" */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`
}

/** "1:05:09" (timer display) */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(sec).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`
}

// ---------- Watch List: "Summarize" channels (Forge #166) ----------

/** 'watch' = videos go on the Watch List; 'summarize' = they are summarized and go on the Read list. */
export const WATCH_CHANNEL_MODES = ['watch', 'summarize'] as const
export type WatchChannelMode = (typeof WATCH_CHANNEL_MODES)[number]

/**
 * pending = waiting (or retrying later); done = summarized; no_transcript = the video has no
 * captions (it stays a normal Watch List card); failed = gave up after WATCH_SUMMARY_MAX_ATTEMPTS.
 */
export const WATCH_SUMMARY_STATUSES = ['pending', 'done', 'no_transcript', 'failed'] as const
export type WatchSummaryStatus = (typeof WATCH_SUMMARY_STATUSES)[number]

/** Claude models offered for summaries, with list prices (USD per million tokens). */
export interface SummaryModel {
  id: string
  label: string
  inputPerMTok: number
  outputPerMTok: number
  /** Prompts above this many input tokens are billed at the long-context prices below */
  longContextThreshold?: number
  longInputPerMTok?: number
  longOutputPerMTok?: number
}

export const SUMMARY_MODELS: readonly SummaryModel[] = [
  {
    id: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5 (fast, lowest cost)',
    inputPerMTok: 0.1,
    outputPerMTok: 0.5,
    longContextThreshold: 100_000,
    longInputPerMTok: 0.5,
    longOutputPerMTok: 2.5
  },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (better, ~20x the cost)', inputPerMTok: 2, outputPerMTok: 10 },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (best, ~40x the cost)', inputPerMTok: 4, outputPerMTok: 20 }
]
export const DEFAULT_SUMMARY_MODEL = 'claude-haiku-5-5'
/** Default monthly spending cap for summaries, in USD. */
export const DEFAULT_SUMMARY_CAP_USD = 5
/** A summary is tried this many times (with growing waits) before it's marked failed. */
export const WATCH_SUMMARY_MAX_ATTEMPTS = 6
/**
 * After this many tries where YouTube wouldn't give the transcript (empty, blocked, unreadable), the
 * video is marked no_transcript so it moves back to the Watch List instead of waiting on the Read
 * list forever (Forge #213). Below WATCH_SUMMARY_MAX_ATTEMPTS, so a transcript problem never ends as "failed".
 */
export const WATCH_TRANSCRIPT_MAX_ATTEMPTS = 5

/** USD cost of one API call, from the model's list prices. Unknown models are priced like Opus. */
export function summaryCost(modelId: string, inputTokens: number, outputTokens: number): number {
  const m = SUMMARY_MODELS.find((x) => x.id === modelId) ?? SUMMARY_MODELS[SUMMARY_MODELS.length - 1]
  const long = m.longContextThreshold !== undefined && inputTokens > m.longContextThreshold
  const inP = long ? (m.longInputPerMTok ?? m.inputPerMTok) : m.inputPerMTok
  const outP = long ? (m.longOutputPerMTok ?? m.outputPerMTok) : m.outputPerMTok
  return (inputTokens * inP + outputTokens * outP) / 1_000_000
}

/** A notable moment in a summarized video; `url` opens the video at that point. */
export interface WatchMoment {
  seconds: number
  label: string
  url: string
}

export interface WatchSummary {
  status: WatchSummaryStatus
  /** 2–3 sentence TL;DR (done only) */
  tldr: string | null
  keyPoints: string[]
  moments: WatchMoment[]
  /** Video length in seconds, when known */
  durationSeconds: number | null
  /** Where the transcript came from: 'yt-dlp' or 'youtube' (the watch page's caption track) */
  transcriptSource: string | null
  model: string | null
  /** What this summary cost (all its API calls, incl. failed attempts) */
  costUsd: number
  attempts: number
  /** Why the last attempt failed (pending = will retry; failed = gave up) */
  lastError: string | null
  nextAttemptAt: string | null
  queuedAt: string
  summarizedAt: string | null
}

/** Summary settings + this month's spending (stored in the DB; the API key never is). */
export interface WatchSummaryStats {
  model: string
  monthlyCapUsd: number
  /** Local calendar month, YYYY-MM */
  month: string
  monthSpentUsd: number
  monthSummaries: number
  /** Average cost of a finished summary (this month, else all time), null if none yet */
  avgCostPerSummaryUsd: number | null
  /** The cap stopped summarizing this month (cleared by raising the cap or a new month) */
  capReached: boolean
  /** Videos waiting to be summarized (incl. ones retrying later) */
  pending: number
}

// ---------- Watch List: "Hot topics" (Forge #200) ----------

/** world = real-world news (politics, economy, tech industry, disasters, laws); fun = memes, drama, game moments. */
export const WATCH_TOPIC_KINDS = ['world', 'fun'] as const
export type WatchTopicKind = (typeof WATCH_TOPIC_KINDS)[number]
/** active = shown when hot; dismissed = "Got it"; muted = never shown again (new videos still join it). */
export const WATCH_TOPIC_STATUSES = ['active', 'dismissed', 'muted'] as const
export type WatchTopicStatus = (typeof WATCH_TOPIC_STATUSES)[number]
export type WatchTopicResearchStatus = 'none' | 'pending' | 'done' | 'failed'

/** Videos published in the last this-many hours are grouped into topics, and count toward "hot". */
export const WATCH_TOPIC_WINDOW_HOURS = 72
/** A hot topic stays on the Brief while its newest video is at most this many days old. */
export const HOT_TOPIC_SHOW_DAYS = 7
export const DEFAULT_HOT_WORLD_MIN_CHANNELS = 2
export const DEFAULT_HOT_FUN_MIN_CHANNELS = 3
export const DEFAULT_HOT_MAX_RESEARCH_PER_DAY = 3
/** The grouping call always uses the cheapest model. */
export const HOT_TOPIC_DETECT_MODEL = 'claude-haiku-5-5'
/** Anthropic web search: $10 per 1,000 searches. */
export const WEB_SEARCH_COST_USD = 0.01
/** At most this many web searches per research call. */
export const HOT_TOPIC_MAX_SEARCHES = 5

export interface HotTopicVideo {
  videoId: string
  channelId: string
  channelTitle: string
  title: string
  url: string
  publishedAt: string
  status: WatchVideoStatus
  /** A Summarize channel's video (on the Read list): "Got it" marks it read, not watched */
  summarized: boolean
}

export interface HotTopicSource {
  title: string
  url: string
}

export interface HotTopic {
  id: number
  title: string
  /** One or two sentences */
  gist: string
  /** null = not classified (grouped without the model: no API key or cap reached) */
  kind: WatchTopicKind | null
  status: WatchTopicStatus
  /** When it became hot (null = not hot) */
  hotAt: string | null
  /** Different channels that covered it within WATCH_TOPIC_WINDOW_HOURS */
  channelCount: number
  /** Its videos, newest first */
  videos: HotTopicVideo[]
  research: {
    status: WatchTopicResearchStatus
    /** 150–250 words of Markdown (done only) */
    briefing: string | null
    sources: HotTopicSource[]
    costUsd: number
    researchedAt: string | null
    /** Why it isn't researched (yet): failure, no API key, cap reached, daily limit */
    note: string | null
  }
  createdAt: string
  updatedAt: string
}

export interface HotTopicSettings {
  /** Turn detection (and research) off entirely */
  enabled: boolean
  /** World/News topics are hot at this many channels (default 2) */
  worldMinChannels: number
  /** Fun/Community (and unclassified) topics are hot at this many channels (default 3) */
  funMinChannels: number
  /** At most this many topics are researched per local day (default 3) */
  maxResearchPerDay: number
}

export interface HotTopicStats {
  settings: HotTopicSettings
  /** Topics researched this month and what that cost (incl. the grouping calls) */
  monthResearched: number
  monthSpentUsd: number
  /** Average research cost per topic (this month, else all time), null if none yet */
  avgCostPerTopicUsd: number | null
  researchedToday: number
  lastRunAt: string | null
}
