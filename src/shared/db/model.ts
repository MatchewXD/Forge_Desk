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

export interface WatchList {
  /** Unwatched videos, newest first (not the Read list's) */
  unwatched: WatchVideo[]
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
}

export interface AddWatchChannelInput {
  channelId: string
  title: string
  url: string
  hideShorts?: boolean
}

/** Result of checking every channel's feed. */
export interface WatchCheckResult {
  checkedAt: string
  /** Videos that became unwatched in this check */
  newVideos: number
  /** Per-channel failures (e.g. offline); other channels still update */
  errors: { channelId: string; title: string; error: string }[]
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
