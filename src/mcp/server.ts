#!/usr/bin/env node
// Forge Desk MCP server (Phase 1.5).
// Exposes the task board to Claude over stdio. Every tool is a thin wrapper around
// TaskRepository — business rules live in src/shared/db, never here.
//
// Run:   node src/mcp/server.ts          (Node >= 22.18: native TypeScript + node:sqlite)
// DB:    %APPDATA%\ForgeDesk\forge-desk.db, or FORGE_DESK_DB to override.
//
// stdout is the MCP channel — log only to stderr.
import { dirname } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  TaskError,
  ASSET_KINDS,
  ASSIGNEES,
  AssetRepository,
  CountdownRepository,
  IDEA_STATUSES,
  IdeaRepository,
  LEVELS,
  MAX_DAILY_MINIMUM,
  PRIORITIES,
  RECURRENCES,
  STATUSES,
  TaskRepository,
  TIME_GROUPS,
  TimeRepository,
  DayJobRepository,
  hoursText,
  type TimeGroupBy,
  VideoRepository,
  describeCorrelation,
  UpNextRepository,
  NowRepository,
  nowSummaryText,
  WatchRepository,
  HotTopicRepository,
  AiNewsRepository,
  WATCH_CHANNEL_MODES,
  WATCH_BACKFILL_MAX_HOURS,
  WindowsCredentialStore,
  DEFAULT_CREDENTIAL_TARGET,
  type FetchLike,
  type YtDlpRunner,
  formatDuration,
  formatHours,
  lifetimeMark,
  type LifetimeNode,
  addDays,
  defaultDbPath,
  HealthRepository,
  AISLES,
  MEAL_SLOTS,
  RECIPE_SLOTS,
  SET_SCHEMES,
  recapToMarkdown,
  openDatabase,
  toLocalDateString
} from '../shared/db/index.ts'
import { WebsiteTaskboardService } from '../shared/website/index.ts'
import { CALENDAR_MAX_RANGE_DAYS, CALENDAR_REFRESH_MS, CalendarService } from '../shared/calendar/index.ts'
import { DpapiCredentialStore, EMAIL_CATEGORIES, EmailService } from '../shared/email/index.ts'
import { MoneyService, getMoneyAiAccess, moneySummaryForAi } from '../shared/money/index.ts'
import { BriefService, briefToText } from '../shared/brief/index.ts'
import { AutoMergeStore } from '../shared/review/index.ts'
import { SYNC_REFRESH_TOKEN_TARGET, SyncService, getSyncState, listConflicts } from '../shared/sync/index.ts'

// Who this server speaks for: authors notes when add_note gets no explicit author.
// Set FORGE_DESK_AGENT=claude-code in Claude Code's config; Claude Desktop uses the default.
const agentEnv = process.env.FORGE_DESK_AGENT
const AGENT = (ASSIGNEES as readonly string[]).includes(agentEnv ?? '') ? (agentEnv as (typeof ASSIGNEES)[number]) : 'claude'

const dbPath = defaultDbPath()
const db = openDatabase(dbPath)
const repo = new TaskRepository(db)
const assets = new AssetRepository(db)
const website = new WebsiteTaskboardService()
const watch = new WatchRepository(db)
// Hot topics (Forge #200): read-only here; the app detects and researches them.
const hotTopics = new HotTopicRepository(db, watch)
// AI News (Forge #326): read-only here; the app fetches the feeds and writes the cards.
const aiNews = new AiNewsRepository(db, watch)
// Watch List channels added from chat are resolved the same way the app does (resolveChannel in
// watch-feed.ts, global fetch). FORGE_DESK_YOUTUBE_ORIGIN (tests only) sends those requests to a
// local fake YouTube instead.
const youtubeOrigin = process.env.FORGE_DESK_YOUTUBE_ORIGIN?.replace(/\/+$/, '')
const youtubeFetch: FetchLike | undefined = youtubeOrigin
  ? (url, init) => globalThis.fetch(url.replace(/^https:\/\/www\.youtube\.com/, youtubeOrigin), init)
  : undefined
// Tests never run yt-dlp (it would reach the real YouTube); otherwise it's used when installed.
const youtubeYtDlp: YtDlpRunner | null | undefined = youtubeOrigin ? null : undefined
// Only "is the Anthropic API key there?" is ever asked: the key itself never reaches this process.
// FORGE_DESK_CRED_PREFIX (tests) points at a throwaway credential name instead of the app's.
const credPrefix = process.env.FORGE_DESK_CRED_PREFIX
const anthropicKeyStore = new WindowsCredentialStore(credPrefix ? `${credPrefix}/AnthropicApiKey` : DEFAULT_CREDENTIAL_TARGET)
async function hasAnthropicKey(): Promise<boolean | null> {
  try {
    return await anthropicKeyStore.has()
  } catch {
    return null // couldn't check (e.g. not on Windows)
  }
}
const calendars = new CalendarService()
const email = new EmailService(db, { credentials: new DpapiCredentialStore() })
const countdowns = new CountdownRepository(db, repo)
const ideas = new IdeaRepository(db)
const time = new TimeRepository(db)
const videos = new VideoRepository(db)
const upNext = new UpNextRepository(db)
const nowPage = new NowRepository(db)
// Day job timer (Forge #198): the auto-start / 11 PM cutoff rules run before every tool call, so a
// day-job timer that should have started at 6:00 starts (backdated) the first time Claude uses Forge Desk.
const dayJob = new DayJobRepository(db, time, { calendar: calendars })
function dayJobTick(): void {
  try {
    dayJob.tick()
  } catch (err) {
    console.error('[forge-desk-mcp] day-job check failed:', err instanceof Error ? err.message : err)
  }
}
dayJobTick()
const health = new HealthRepository(db)
/** Auto-merge mode (Forge #207): merge policy per project + the pause switch */
const autoMerge = new AutoMergeStore(db, repo)
// get_brief shows the same cards as the app, except Money: only when Matt turned on "Let Claude read
// money summaries" (checked on every call, like get_money_summary).
let briefMoney: MoneyService | null = null
const brief = new BriefService(db, {
  tasks: repo,
  watch,
  website,
  calendar: calendars,
  email,
  money: {
    check: async () => {
      if (!getMoneyAiAccess(db)) return null
      briefMoney ??= new MoneyService({ readOnly: true })
      return briefMoney.check()
    }
  },
  countdowns,
  time,
  ideas,
  dayJob,
  hotTopics: { listHot: (now: Date) => hotTopics.listHot(now) },
  aiNews,
  health,
  autoMerges: { onDay: (day: string) => autoMerge.onDay(day) }
})

const server = new McpServer({ name: 'forge-desk', version: '0.1.0' })

// Phone sync (Forge #304, docs/SYNC_PLAN.md section 8): when Settings › Sync is set up and the app
// isn't syncing (last pull older than 2 min, nobody holds the lease), pull once before a tool runs,
// at most 4 s (offline / slow = answer from local data). Not set up = one file check, nothing else.
const SYNC_STALE_MS = 2 * 60_000
const SYNC_WAIT_MS = 4_000
const sync = new SyncService({
  db,
  dir: dirname(dbPath),
  store: new WindowsCredentialStore(credPrefix ? `${credPrefix}/Sync refresh token` : SYNC_REFRESH_TOKEN_TARGET, 'Forge Desk sync sign-in (Supabase refresh token)'),
  holder: `mcp:${process.pid}`
})
async function syncTick(): Promise<void> {
  if (dbPath === ':memory:') return
  try {
    const r = await sync.syncIfStale({ maxAgeMs: SYNC_STALE_MS, timeoutMs: SYNC_WAIT_MS })
    if (r && r.status !== 'ok' && r.status !== 'skipped') console.error(`[forge-desk-mcp] sync ${r.status}: ${r.reason ?? ''}`)
  } catch (err) {
    console.error('[forge-desk-mcp] sync failed:', err instanceof Error ? err.message : err)
  }
}

type SyncMark = { uid: string | null; syncState: 'synced' | 'pending' | 'conflict' }
/**
 * `uid` + `syncState` per item for list_tasks / get_task (Forge #304): pending = a local change still
 * waiting to be pushed, conflict = an open sync conflict, else synced. Only while sync is on (off =
 * the answers stay exactly as before).
 */
function syncMarks(): ((id: number) => SyncMark) | null {
  if (!getSyncState(db).enabled) return null
  const uids = new Map((db.prepare('SELECT id, uid FROM tasks').all() as { id: number; uid: string | null }[]).map((r) => [r.id, r.uid]))
  const pending = new Set((db.prepare("SELECT uid FROM sync_outbox WHERE table_name = 'tasks'").all() as { uid: string }[]).map((r) => r.uid))
  const conflicts = new Set(listConflicts(db).filter((c) => c.table === 'tasks' && !c.resolvedAt).map((c) => c.uid))
  return (id) => {
    const uid = uids.get(id) ?? null
    return { uid, syncState: uid && conflicts.has(uid) ? 'conflict' : uid && pending.has(uid) ? 'pending' : 'synced' }
  }
}
/** Add the marks to an item and (recursively) its children / ancestors. */
function marked<T>(value: T, mark: (id: number) => SyncMark): T {
  if (Array.isArray(value)) return value.map((v) => marked(v, mark)) as T
  if (!value || typeof value !== 'object') return value
  const o = value as Record<string, unknown>
  const out: Record<string, unknown> = { ...o }
  if (typeof o.id === 'number' && typeof o.level === 'string') Object.assign(out, mark(o.id))
  for (const k of ['children', 'ancestors', 'task']) if (k in o) out[k] = marked(o[k], mark)
  return out as T
}
function withSync<T>(value: T): T {
  const mark = syncMarks()
  return mark ? marked(value, mark) : value
}

/** Run a repository call and return its result as JSON (or a tool error). */
async function run(fn: () => unknown): Promise<CallToolResult> {
  dayJobTick()
  await syncTick()
  try {
    const result = await fn()
    return { content: [{ type: 'text', text: JSON.stringify(result ?? { ok: true }, null, 2) }] }
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] }
  }
}

// ---- shared schemas ----
const id = z.number().int().positive()
const level = z.enum(LEVELS)
const status = z.enum(STATUSES)
const priority = z.enum(PRIORITIES)
const assignee = z
  .enum(ASSIGNEES)
  .describe("Who does the work: 'me' (the user), 'claude-code' (Claude Code in the repo) or 'claude' (Claude chat)")
const repoPath = z
  .string()
  .nullable()
  .describe(
    "Projects only: absolute path of the project's local git repo (e.g. E:\\Coding\\My_Repo). /next-task " +
      "uses it to find the project for the repo it runs in. null or '' clears it; two projects can't share one."
  )
const recurrence = z
  .enum(RECURRENCES)
  .nullable()
  .describe(
    'Repeat rule for tasks/micro-tasks: daily, weekdays (Mon-Fri) or weekly (same weekday). null = not recurring. ' +
      'Completing a recurring task logs the occurrence to the Completed archive and moves its deadline to the ' +
      'next occurrence; it never stays done. Without a deadline the first occurrence is due today.'
  )
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
const dailyMinimum = z
  .number()
  .int()
  .min(1)
  .max(MAX_DAILY_MINIMUM)
  .nullable()
  .describe(
    "Milestones/tasks only: daily-minimum goal, N items a day (\"Today's N\" on the Today screen: the next N " +
      'open leaf items under it, in tree order). Extra items done today earn no credit for tomorrow and ' +
      'missed days never pile up. null clears the goal.'
  )
const finishBy = date
  .nullable()
  .describe('Milestones/tasks only: target date for finishing a daily-minimum goal (null clears it)')
const workTypeId = z
  .number()
  .int()
  .positive()
  .nullable()
  .describe(
    "Kind of work for time reports (id from list_work_types). Not on visions. A project's work type is the " +
      'default for everything under it; milestones/tasks can override. null = inherit from the parent'
  )

const HIERARCHY =
  'Hierarchy (strict, one level per step): vision > project > milestone > task > microtask. ' +
  'Visions are top-level; every other item must have a parent exactly one level up.'

server.registerTool(
  'list_tasks',
  {
    title: 'List tasks',
    description:
      'List items on the Forge Desk task board. With tree=true returns the nested hierarchy with ' +
      'rolled-up progress (0..1) and leaf counts, optionally limited to the subtree under root_id; ' +
      'view=active hides done items (like the Tasks page in the app), view=completed shows the archive with ' +
      'recurring-task completion logs; items only present to show hierarchy have isContext=true. ' +
      'Otherwise returns a flat list filtered by the given fields. ' +
      HIERARCHY,
    inputSchema: {
      tree: z.boolean().optional().describe('Return the nested tree with progress instead of a flat list'),
      root_id: id.optional().describe('With tree=true: only the subtree under this item'),
      view: z.enum(['all', 'active', 'completed']).optional().describe('With tree=true (default all)'),
      assignee: assignee.optional().describe('Only items assigned to this; with tree=true ancestors are kept as context'),
      parent_id: id.nullable().optional().describe('Direct children of this item (null = top-level visions)'),
      level: level.optional(),
      status: z.union([status, z.array(status)]).optional(),
      due_before: date.optional().describe('Only items with a deadline on or before this date'),
      include_done: z.boolean().optional().describe('Include done items (default true)'),
      under_id: id.optional().describe('Only descendants of this item, at any depth (e.g. everything in a project)'),
      repo_path: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Only the project whose repo_path is this local repo (slashes, case and a trailing slash are ' +
            'ignored, so `git rev-parse --show-toplevel` output matches)'
        )
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() =>
      withSync(a.tree
        ? repo.getTree({ rootId: a.root_id, view: a.view, assignee: a.assignee })
        : repo.listTasks({
            parentId: a.parent_id,
            level: a.level,
            status: a.status,
            dueOnOrBefore: a.due_before,
            includeDone: a.include_done,
            assignee: a.assignee,
            underId: a.under_id,
            repoPath: a.repo_path
          }))
    )
)

server.registerTool(
  'get_task',
  {
    title: 'Get task',
    description:
      'Get one item with its rolled-up progress, its ancestors (root first), its full subtree of children, ' +
      'its notes (oldest first) and, for recurring tasks, its log of completed occurrences. ' +
      'dailyMinimum / finishBy show a daily-minimum goal (its progress today is in get_today.goals). ' +
      'The description plus notes are the spec for the work.',
    inputSchema: { id },
    annotations: { readOnlyHint: true }
  },
  (a) => run(() => withSync(repo.getTaskDetail(a.id)))
)

server.registerTool(
  'create_task',
  {
    title: 'Create task',
    description:
      'Create an item. Omit parent_id to create a vision. level is optional and inferred from the ' +
      'parent. ' +
      HIERARCHY,
    inputSchema: {
      title: z.string().min(1),
      parent_id: id.nullable().optional(),
      level: level.optional(),
      description: z.string().optional(),
      status: status.optional().describe('Default todo'),
      deadline: date.nullable().optional(),
      priority: priority.optional().describe('Default medium'),
      recurrence: recurrence.optional(),
      assignee: assignee.optional().describe("Default 'me'"),
      repo_path: repoPath.optional(),
      daily_minimum: dailyMinimum.optional(),
      finish_by: finishBy.optional(),
      work_type_id: workTypeId.optional()
    }
  },
  (a) =>
    run(() =>
      repo.createTask({
        title: a.title,
        parentId: a.parent_id,
        level: a.level,
        description: a.description,
        status: a.status,
        deadline: a.deadline,
        priority: a.priority,
        recurrence: a.recurrence,
        assignee: a.assignee,
        repoPath: a.repo_path,
        dailyMinimum: a.daily_minimum,
        finishBy: a.finish_by,
        workTypeId: a.work_type_id
      })
    )
)

server.registerTool(
  'update_task',
  {
    title: 'Update task',
    description:
      'Update fields of an item. Only the fields you pass change. Pass deadline=null to clear it, ' +
      'recurrence=null to stop repeating. Setting status=done on a recurring task completes the current ' +
      'occurrence. Setting a done item back to todo/in_progress also reopens its done ancestors. ' +
      "status=review means the work is finished but waiting for the user to check it. " +
      'To change the parent or position use move_task.',
    inputSchema: {
      id,
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      status: status.optional(),
      deadline: date.nullable().optional(),
      priority: priority.optional(),
      recurrence: recurrence.optional(),
      assignee: assignee.optional(),
      repo_path: repoPath.optional(),
      daily_minimum: dailyMinimum.optional(),
      finish_by: finishBy.optional(),
      work_type_id: workTypeId.optional()
    }
  },
  ({ id, repo_path, daily_minimum, finish_by, work_type_id, ...patch }) =>
    run(() =>
      repo.updateTask(id, {
        ...patch,
        repoPath: repo_path,
        dailyMinimum: daily_minimum,
        finishBy: finish_by,
        workTypeId: work_type_id
      })
    )
)

server.registerTool(
  'move_task',
  {
    title: 'Move task',
    description:
      'Move an item under a new parent (which must be exactly one level up) and/or to a position among ' +
      'its siblings (0 = first; omit for last). To reorder within the same parent, pass its current parent_id.',
    inputSchema: {
      id,
      new_parent_id: id.nullable().describe('null only for visions'),
      index: z.number().int().min(0).optional()
    }
  },
  (a) => run(() => repo.moveTask(a.id, a.new_parent_id, a.index))
)

server.registerTool(
  'complete_task',
  {
    title: 'Complete task',
    description:
      'Mark an item done (it moves to the Completed archive). With cascade=true also marks all of its open ' +
      'descendants done (otherwise a parent stays below 100% progress until its children are done). ' +
      'For a recurring task this logs the occurrence, resets it and its sub-items to todo, and returns it ' +
      'with the next deadline — call once per occurrence.',
    inputSchema: { id, cascade: z.boolean().optional() }
  },
  (a) => run(() => repo.completeTask(a.id, { cascade: a.cascade }))
)

server.registerTool(
  'add_note',
  {
    title: 'Add note',
    description:
      'Append a note to an item (an append-only log: notes cannot be edited or deleted). Use it for progress ' +
      'reports, questions and handoff details. Markdown is fine.',
    inputSchema: {
      id,
      text: z.string().min(1),
      author: z.enum(ASSIGNEES).optional().describe(`Default '${AGENT}' (this server's agent)`)
    }
  },
  (a) => run(() => repo.addNote(a.id, a.text, a.author ?? AGENT))
)

server.registerTool(
  'list_notes',
  {
    title: 'List notes',
    description: "An item's notes, oldest first, each with timestamp, author and text.",
    inputSchema: { id },
    annotations: { readOnlyHint: true }
  },
  (a) => run(() => repo.listNotes(a.id))
)

server.registerTool(
  'get_queue_status',
  {
    title: 'Get work-queue status',
    description:
      'Status of the /work-queue runner (a Claude Code session that picks up todo items assigned to ' +
      'claude-code in every project with a repo_path). status: running (on a task, see currentTaskId) / ' +
      'idle (waiting for work) / paused / stopped (see stoppedReason). alive=false means stopped, or no ' +
      'heartbeat for too long (the session was probably closed). endsAt is when it stops taking tasks; ' +
      'blockedStreak counts tasks in a row that ended blocked (it stops at 3). Lanes (Forge #310): the top-level ' +
      'fields are the main lane (takes tasks from every project no running lane owns); `lanes` lists every lane ' +
      '(the main lane first, projectId null; then one runner per project: projectId, projectTitle, repoPath, ' +
      'current task, heartbeat, endsAt, blockedStreak). Pass `lane` (a project id, title or repo path) for that lane at the top.',
    inputSchema: { lane: z.union([id, z.string().min(1)]).optional() },
    annotations: { readOnlyHint: true }
  },
  (a) => run(() => repo.getQueueStatus(new Date(), queueLane(a.lane)))
)

/** A work-queue lane argument (Forge #310): a project id, title or repo path; "main" or none = the main lane. */
function queueLane(lane: number | string | undefined): number | null {
  if (lane === undefined || lane === 'main') return null
  if (typeof lane === 'number') return lane
  return repo.resolveQueueLane(lane).id
}

server.registerTool(
  'set_queue_paused',
  {
    title: 'Pause or resume the work queue',
    description:
      'Pause (paused=true) or resume (paused=false) the /work-queue runner. A pause takes effect between ' +
      'tasks: a task already running finishes first, then the runner waits until resumed. It cannot ' +
      'start a stopped runner (that needs /work-queue in Claude Code). Lanes (Forge #310): without `lane` every ' +
      'lane is paused / resumed; with `lane` (a project id, title or repo path; "main" = the main lane) only that one.',
    inputSchema: { paused: z.boolean(), lane: z.union([id, z.string().min(1)]).optional() },
    annotations: { idempotentHint: true }
  },
  (a) => run(() => repo.setQueuePaused(a.paused, new Date(), a.lane === undefined ? 'all' : queueLane(a.lane)))
)

server.registerTool(
  'get_merge_policy',
  {
    title: 'Get merge policies (auto-merge mode)',
    description:
      'Merge policy of every project with a repo_path (or just one: project_id or repo_path). policy "auto" = ' +
      'after a task is handed back, the work queue runs an independent reviewer session and every check, and ' +
      'merges it into main itself (never pushes) unless a stop condition applies (reviewer CONCERN, failing ' +
      'check, conflict, money/credentials/deleting data/PC control in the diff, [manual] tag or note); ' +
      '"manual" = the reviewer writes a "safe to merge?" note and Matt merges from the Review page. isDefault = ' +
      'nothing saved (Forge Desk, Art Projects and Hive Mind Domination default to auto, everything else to ' +
      'manual). Also returns the switches (enabled, paused, running) and the recent auto-merge runs.',
    inputSchema: { project_id: id.optional(), repo_path: z.string().min(1).optional() },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() => {
      let policies = autoMerge.listPolicies()
      if (a.project_id != null) policies = [autoMerge.getPolicy(a.project_id)]
      else if (a.repo_path) {
        const p = repo.listTasks({ level: 'project', repoPath: a.repo_path })[0]
        if (!p) throw new TaskError(`No project has the repo path ${a.repo_path}`)
        policies = [autoMerge.getPolicy(p.id)]
      }
      return { policies, settings: autoMerge.settings(), recent: autoMerge.log().slice(0, 10) }
    })
)

server.registerTool(
  'set_merge_policy',
  {
    title: 'Set a project\'s merge policy',
    description:
      'Set a project\'s merge policy: "auto" (the work queue may merge finished tasks itself after the reviewer ' +
      'and all checks pass; never pushes) or "manual" (Matt merges). policy null = back to the default. Only ' +
      'projects with a repo_path. Never set "auto" for TFWebsite_2 (togetherforge.net): merging its main ' +
      'deploys to production with real users, payments and auth.',
    inputSchema: { project_id: id, policy: z.enum(['auto', 'manual']).nullable() },
    annotations: { idempotentHint: true }
  },
  (a) => run(() => autoMerge.setPolicy(a.project_id, a.policy))
)

server.registerTool(
  'set_auto_merge_paused',
  {
    title: 'Pause or resume auto-merge',
    description:
      'The big "Pause auto-merge" switch. paused=true: finished tasks still get the reviewer note, but nothing ' +
      'is merged automatically; they wait in Review for Matt. paused=false resumes auto-merge in "auto" repos.',
    inputSchema: { paused: z.boolean() },
    annotations: { idempotentHint: true }
  },
  (a) => run(() => autoMerge.setPaused(a.paused))
)

server.registerTool(
  'set_queue_shutdown_when_done',
  {
    title: 'Shut down the PC when the work queue is done',
    description:
      'Switch "shut down the PC when done" on (on=true) or off for the current /work-queue run. When the ' +
      'run reaches its time limit and no task is running, the runner schedules a Windows shutdown with a ' +
      '5-minute warning (Matt can cancel it with `shutdown /a`); it never shuts down mid-task, and never ' +
      'when the run stops for another reason (stopped by Matt, 3 blocked in a row). get_queue_status shows ' +
      'shutdownWhenDone and, once scheduled, shutdownAt. Fails if the queue is stopped (start it with ' +
      '"/work-queue <hours> shutdown" in Claude Code). `lane` (a project id, title or repo path) = that lane\'s run; ' +
      'default the main lane.',
    inputSchema: { on: z.boolean(), lane: z.union([id, z.string().min(1)]).optional() },
    annotations: { idempotentHint: true }
  },
  (a) => run(() => repo.setQueueShutdownWhenDone(a.on, new Date(), queueLane(a.lane)))
)

server.registerTool(
  'get_today',
  {
    title: "Get today's agenda",
    description:
      'The Today screen: open items that are overdue, due today, and due in the next N days (default 7), ' +
      'each with its ancestor path. Uses the local date unless `today` is given. `goals` lists the ' +
      "daily-minimum goals: todayItems (\"Today's N\": done today + next open items), doneToday, metToday, " +
      'streak (days in a row the minimum was met), remaining, total, projectedFinish, and when finishBy ' +
      'is set, behind + requiredPace (items/day needed). Items under a goal appear only in its goal entry. ' +
      '`weekTime` = time tracked this week (Monday to today): total, today, per project.',
    inputSchema: {
      today: date.optional(),
      days: z.number().int().min(1).max(90).optional()
    },
    annotations: { readOnlyHint: true }
  },
  (a) => run(() => ({ ...repo.getToday(a.today, a.days), weekTime: time.getWeekTime(a.today) }))
)

server.registerTool(
  'get_weekly_recap',
  {
    title: 'Get weekly recap',
    description:
      'Everything completed in one week (Monday to Sunday, local dates): the week containing `date` ' +
      '(default: this week; pass any day of an earlier week to look back). Returns total, byLevel, ' +
      'recurring (logged occurrences of recurring tasks, included in total), days (count per day), ' +
      'projects (tree order) > milestones > items (tasks/micro-tasks, oldest first, with path below the ' +
      'milestone), finished flags, highlights (visions/projects/milestones finished that week), streaks ' +
      '(daily-minimum goals: per-day done/met, daysMet, doneThisWeek, streak as of the week end or today), ' +
      'time (time tracked that week: totalSeconds, entryCount, projects > milestones with seconds, most first; ' +
      'milestoneId null = time on the project itself) and `markdown`: the same recap as Markdown (what the app\'s "Copy as text" button copies), ' +
      'handy for a devlog.',
    inputSchema: {
      date: date.optional().describe('Any day in the wanted week (YYYY-MM-DD); default today')
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() => {
      const recap = repo.getWeeklyRecap(a.date)
      return { ...recap, markdown: recapToMarkdown(recap) }
    })
)

server.registerTool(
  'search_assets',
  {
    title: 'Search AI assets',
    description:
      "Search Forge Desk's AI asset library: the images, videos and audio files under the scan folders " +
      '(by default E:\Coding\Art_Projects\generated and E:\Coding\Art_Projects\Together_Forge). ' +
      'Each result has id, path, kind, size, dimensions/duration, tags, prompt, tool, linked project and ' +
      'notes. text matches the file name, folder, prompt, tags, notes and tool (every word must match). ' +
      'Results are newest first unless sort says otherwise; total is the number of matches. The app keeps the ' +
      'index current; pass rescan=true to refresh it from disk first. Folders named "Explicit" are never indexed.',
    inputSchema: {
      text: z.string().optional(),
      kind: z.enum(ASSET_KINDS).optional(),
      folder: z.string().optional().describe('Absolute folder path: only assets in it or below it'),
      tag: z.string().optional(),
      project_id: id.nullable().optional().describe('Linked project id; null = assets with no project'),
      from: date.optional().describe('Modified on or after this date'),
      to: date.optional().describe('Modified on or before this date'),
      sort: z.enum(['newest', 'oldest', 'name']).optional(),
      limit: z.number().int().min(1).max(500).optional().describe('Default 50'),
      offset: z.number().int().min(0).optional(),
      rescan: z.boolean().optional().describe('Re-read the scan folders before searching (read-only)')
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(async () => {
      if (a.rescan) await assets.rescan()
      return assets.search({
        text: a.text,
        kind: a.kind,
        folder: a.folder,
        tag: a.tag,
        projectId: a.project_id,
        from: a.from,
        to: a.to,
        sort: a.sort,
        limit: a.limit ?? 50,
        offset: a.offset
      })
    })
)

server.registerTool(
  'update_asset',
  {
    title: 'Update AI asset',
    description:
      "Organize an asset from search_assets. Metadata is stored in Forge Desk's database only; the file " +
      'itself is never changed, moved or renamed. Only the fields you pass change. tags replaces all tags; ' +
      'add_tags / remove_tags edit them (tags are lower-cased). project_id must be a project-level item ' +
      '(null unlinks). Setting prompt marks it as entered by hand, so auto-import never overwrites it.',
    inputSchema: {
      id,
      tags: z.array(z.string()).optional(),
      add_tags: z.array(z.string()).optional(),
      remove_tags: z.array(z.string()).optional(),
      prompt: z.string().optional(),
      tool: z.string().optional().describe('The AI tool that made it, e.g. RFAB.ai'),
      project_id: id.nullable().optional(),
      notes: z.string().optional()
    }
  },
  (a) =>
    run(() =>
      assets.updateAsset(a.id, {
        tags: a.tags,
        addTags: a.add_tags,
        removeTags: a.remove_tags,
        prompt: a.prompt,
        tool: a.tool,
        projectId: a.project_id,
        notes: a.notes
      })
    )
)

server.registerTool(
  'get_website_taskboard',
  {
    title: 'Get website taskboard',
    description:
      "Read-only report on the togetherforge.net public volunteer taskboard (Supabase, read with the site's " +
      'public anon key; nothing is ever written to the site). Returns summary counts over work items ' +
      '(open = ToDo, inProgress = claimed, inReview = submitted, done), progress per project and per ' +
      'category, recent activity (claimed / submitted / completed / returned, newest first, with the ' +
      "volunteer's public username) and the open tasks. Cached: the site is contacted at most every 5 minutes " +
      '(refresh=true: every minute). offline=true means the site could not be reached and the data is the ' +
      'cached copy from fetchedAt. state=unconfigured means the URL and key still need to be set on the ' +
      'Website page in the Forge Desk app.',
    inputSchema: {
      refresh: z.boolean().optional().describe('Bypass the 5-minute cache (still at most once a minute)'),
      recent_limit: z.number().int().min(0).max(60).optional().describe('Recent activity items (default 20)'),
      open_task_limit: z.number().int().min(0).max(1000).optional().describe('Open tasks to list (default 50)')
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  (a) =>
    run(async () => {
      const board = await website.getTaskboard({ refresh: a.refresh })
      const { data, ...meta } = board
      if (!data) return meta
      const openLimit = a.open_task_limit ?? 50
      return {
        ...meta,
        summary: data.summary,
        projects: data.projects,
        categories: data.categories,
        recent: data.recent.slice(0, a.recent_limit ?? 20),
        openTaskCount: data.openTasks.length,
        openTasks: data.openTasks.slice(0, openLimit)
      }
    })
)

server.registerTool(
  'get_watch_list',
  {
    title: 'Get watch list',
    description:
      "The user's Watch List: new videos from the YouTube channels he follows, that he hasn't marked watched " +
      '(newest first; title, channel, publish date, URL, description). Videos only appear if published after ' +
      'the channel was added, and stay until marked watched. Also returns the last few watched videos ' +
      '(recentlyWatched) and the followed channels with their last check time / error. The Forge Desk app ' +
      'checks the feeds while it is open, so the list can be a little behind if the app is closed. ' +
      'Channels may also have a Patreon feed (hasPatreon): Patreon-only episodes are listed with ' +
      "source 'patreon' and open the Patreon post; an episode that is also on YouTube is listed once, as " +
      'the YouTube video (preferred, to support the channel). When unsure, both are listed and point at ' +
      'each other via twin. ' +
      "Channels in mode 'summarize' get a Claude summary of each new video instead: those videos are in " +
      'toRead (the Read list), each with summary { status: done | pending | failed, tldr, keyPoints, ' +
      'moments (timestamped links, only with include_descriptions), durationSeconds }. Relay the tldr and key ' +
      "points when the user asks what's new. A video with no captions stays in unwatched with summary.status " +
      "'no_transcript'. mark_watched marks Read list items read. summaries = model, monthly cap and spending, " +
      'plus hasApiKey (is the Anthropic API key saved in Windows Credential Manager: true / false, null = ' +
      "couldn't check) and canRun (key saved and the monthly cap not reached). When hasApiKey is false, " +
      'Summarize channels wait: tell the user to add the key in the app (Watch List > Summaries). ' +
      'hotTopics = events several followed channels covered (title, gist, kind, channels, briefing); ' +
      'get_hot_topics has the full briefings and sources.',
    inputSchema: {
      include_descriptions: z
        .boolean()
        .optional()
        .describe('Include full video descriptions (default true; false keeps the answer short)')
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(async () => {
      const list = watch.getWatchList()
      const hasApiKey = await hasAnthropicKey()
      const full = a.include_descriptions !== false
      type Video = (typeof list.unwatched)[number]
      // Short form of a summary: what Claude needs to relay it, not the queue's internals.
      const shortSummary = (s: Video['summary']) =>
        s && {
          status: s.status,
          tldr: s.tldr,
          keyPoints: s.keyPoints,
          ...(full ? { moments: s.moments } : {}),
          durationSeconds: s.durationSeconds,
          ...(s.status === 'failed' || s.status === 'pending' ? { lastError: s.lastError } : {})
        }
      const shape = (v: Video) => {
        const { description, summary, ...rest } = v
        return { ...rest, ...(full ? { description } : {}), summary: shortSummary(summary) }
      }
      return {
        ...list,
        summaries: { ...list.summaries, hasApiKey, canRun: hasApiKey === true && !list.summaries.capReached },
        unwatched: list.unwatched.map(shape),
        toRead: list.toRead.map(shape),
        recentlyWatched: list.recentlyWatched.map(shape),
        recentlyRead: list.recentlyRead.map(shape),
        // Forge #328: saved with Watch later (off the Watch List until watched or removed), in Matt's order
        watchLater: list.watchLater.map((i) => ({ ...i, video: shape(i.video) })),
        hotTopics: hotTopics.listHot().map((t) => ({
          id: t.id,
          title: t.title,
          gist: t.gist,
          kind: t.kind,
          channels: [...new Set(t.videos.map((v) => v.channelTitle))],
          briefing: t.research.briefing
        }))
      }
    })
)

server.registerTool(
  'get_hot_topics',
  {
    title: 'Get hot topics',
    description:
      "\"What's everyone talking about?\" Hot topics from the user's Watch List: events or stories that several of " +
      'the YouTube channels he follows covered within 72 hours (World/News topics at 2+ channels, Fun/Community at ' +
      '3+, by default), the same topics as the Hot topics card on the Brief. World/News first. Each has title, gist, ' +
      "kind ('world' = real-world news, 'fun' = memes / drama / game moments, null = unclassified), the videos " +
      "(channel, title, URL, watched or not) and research: for World/News topics a neutral 150-250 word briefing " +
      '(Markdown) with source links, made by the app with Claude + web search; status pending = not researched yet ' +
      '(note says why: no API key, the monthly cap, the daily limit). Relay the briefing and say which channels ' +
      'covered it; keep rumors marked as rumors. Topics the user dismissed ("Got it") or muted are left out unless ' +
      'include_hidden. The app finds topics while it is open, so this can be a little behind.',
    inputSchema: {
      include_hidden: z.boolean().optional().describe('Also list dismissed and muted hot topics (with their status)')
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() => {
      const topics = hotTopics.listHot(new Date(), { includeHidden: a.include_hidden === true })
      return { topics, stats: hotTopics.getStats() }
    })
)

server.registerTool(
  'get_ai_news',
  {
    title: "What's new in AI",
    description:
      "\"What's new in AI?\" The AI News page's story cards (Forge #326): the app reads AI news feeds (The Verge, " +
      'TechCrunch, Ars Technica, MIT Technology Review, OpenAI, Google DeepMind, Hugging Face, …) each morning, groups ' +
      'articles about the same story into one card and writes it with Claude: title, a 3-5 sentence neutral summary in its ' +
      'own words, why it matters (angles for a small game studio / AI coding agents / generation tools), tags, date and the ' +
      'source links. summary null = headlines only (no API key, or the monthly cap was reached: see paused). New cards ' +
      'first; `include_saved` adds the Saved list, `include_archived` the ones Matt marked "Got it" or muted. Read-only.',
    inputSchema: {
      limit: z.number().int().min(1).max(60).optional().describe('Most new cards to return (default 20)'),
      include_saved: z.boolean().optional(),
      include_archived: z.boolean().optional()
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() => {
      const o = aiNews.overview()
      const slim = (c: (typeof o.cards)[number]) => ({
        id: c.id,
        title: c.title,
        summary: c.summary,
        whyItMatters: c.whyItMatters,
        tags: c.tags,
        date: c.date,
        status: c.status,
        saved: c.saved,
        sources: c.sources.map((s) => ({ outlet: s.outlet, title: s.title, url: s.url, publishedAt: s.publishedAt }))
      })
      const archived = a.include_archived
        ? (db.prepare("SELECT id FROM ai_news_topics WHERE status != 'active' ORDER BY last_item_at DESC LIMIT 30").all() as { id: number }[]).map((r) => slim(aiNews.getCard(r.id)))
        : undefined
      return {
        cards: o.cards.slice(0, a.limit ?? 20).map(slim),
        saved: a.include_saved ? o.saved.map(slim) : undefined,
        archived,
        lastRunAt: o.lastRunAt,
        paused: o.paused,
        feeds: o.feeds.map((f) => ({ title: f.title, url: f.url, lastCheckedAt: f.lastCheckedAt, lastError: f.lastError }))
      }
    })
)

server.registerTool(
  'mark_watched',
  {
    title: 'Mark videos watched',
    description:
      'Mark one or more Watch List videos as watched (by videoId from get_watch_list: a YouTube id, or ' +
      "'patreon:…' for a Patreon episode). " +
      'They leave the list and show under "Recently watched" in the app, where the user can undo it. ' +
      'unwatched=true puts them back on the list instead.',
    inputSchema: {
      video_ids: z.array(z.string().min(1)).min(1),
      unwatched: z.boolean().optional().describe('Undo: put the videos back on the list')
    },
    annotations: { idempotentHint: true }
  },
  (a) =>
    run(() => (a.unwatched ? a.video_ids.map((v) => watch.markUnwatched(v)) : watch.markWatched(a.video_ids)))
)

const watchMode = z
  .enum(WATCH_CHANNEL_MODES)
  .describe("'watch' = new videos go on the Watch List; 'summarize' = each new video gets a Claude summary on the Read list")
const channelId = z.string().min(1).describe('The channel id (UC…) from get_watch_list channels[].channelId')
/** A channel as Claude needs it to confirm the change to the user. */
const channelOut = (c: ReturnType<WatchRepository['listChannels']>[number]) => ({
  channelId: c.channelId,
  title: c.title,
  url: c.url,
  mode: c.mode,
  hideShorts: c.hideShorts,
  addedAt: c.addedAt
})

server.registerTool(
  'add_watch_channel',
  {
    title: 'Follow a YouTube channel on the Watch List',
    description:
      'Follow a YouTube channel, like Add channel on the Watch List page. Accepts a channel URL, an @handle or a ' +
      'channel id (UC…); handles and URLs are looked up on YouTube the same way the app does. Returns the ' +
      "channel's title: tell the user and check it's the channel he meant (e.g. the main channel, not a clips " +
      "channel). The channel's videos from the last 48 hours (the app's \"Recent videos on add\" setting, or " +
      'backfill_hours) come along: they go on the Watch List (Shorts hidden if set), or for a summarize channel ' +
      'on the Read list with summaries (within the monthly cap); older ones are skipped and newer ones appear as ' +
      'they come out. Returns how many recent videos were added. Following a channel that is already on the ' +
      'list is refused and nothing changes (use update_watch_channel, or backfill_watch_channel for older ' +
      'videos). The app checks new channels on its next feed check (every 45 min while open).',
    inputSchema: {
      url_or_handle: z.string().min(1).describe('Channel URL, @handle or channel id (UC…)'),
      mode: watchMode.optional().describe("Default 'watch'. 'summarize' = Claude summaries on the Read list (needs the API key)"),
      hide_shorts: z.boolean().optional().describe('Hide Shorts from this channel (default true)'),
      backfill_hours: z
        .number()
        .int()
        .min(0)
        .max(WATCH_BACKFILL_MAX_HOURS)
        .optional()
        .describe("Also list videos published in the last N hours (default: the app's setting, 48; 0 = start empty)")
    }
  },
  (a) =>
    run(async () => {
      const c = await watch.addChannelFromInput(a.url_or_handle, {
        hideShorts: a.hide_shorts ?? true,
        mode: a.mode,
        backfillHours: a.backfill_hours,
        fetch: youtubeFetch,
        ytdlp: youtubeYtDlp
      })
      // A new channel's listed videos are exactly the recent ones it brought along.
      return { added: true, channel: channelOut(c), recentVideos: c.unwatchedCount }
    })
)

server.registerTool(
  'backfill_watch_channel',
  {
    title: "Pull a Watch List channel's recent videos",
    description:
      'Like "Pull recent videos" on the Watch List page: put a followed channel' + "'s videos from the last `hours` " +
      "(default: the app's setting, 48) on the list, e.g. ones that came out just before the user followed it. " +
      'Videos already listed or marked watched are skipped (never duplicated), Shorts stay hidden if the ' +
      "channel hides them, and a summarize channel's videos go on the Read list and get summaries (the app " +
      'works through them while open, within the monthly cap). Fetches the channel from YouTube. Returns how ' +
      'many videos were added.',
    inputSchema: {
      channel_id: channelId,
      hours: z
        .number()
        .positive()
        .max(WATCH_BACKFILL_MAX_HOURS)
        .optional()
        .describe(`How far back, in hours (default the app's setting, 48; at most ${WATCH_BACKFILL_MAX_HOURS})`)
    },
    annotations: { idempotentHint: true }
  },
  (a) =>
    run(() => watch.pullRecentVideos(a.channel_id, { hours: a.hours, fetch: youtubeFetch, ytdlp: youtubeYtDlp }))
)

server.registerTool(
  'update_watch_channel',
  {
    title: 'Change a Watch List channel',
    description:
      "Change a followed channel's mode (watch / summarize) and/or Hide Shorts. Switching to summarize queues " +
      "summaries for the channel's unwatched videos (the app works through them while open, needs the " +
      'Anthropic API key; see get_watch_list summaries.hasApiKey); switching back to watch puts them on the ' +
      'Watch List again.',
    inputSchema: {
      channel_id: channelId,
      mode: watchMode.optional(),
      hide_shorts: z.boolean().optional()
    },
    annotations: { idempotentHint: true }
  },
  (a) =>
    run(() => {
      if (a.mode === undefined && a.hide_shorts === undefined) throw new Error('Nothing to change: pass mode and/or hide_shorts')
      let c = watch.getChannel(a.channel_id)
      if (!c) throw new Error(`Not following channel ${a.channel_id}`)
      if (a.hide_shorts !== undefined) c = watch.setHideShorts(a.channel_id, a.hide_shorts)
      if (a.mode !== undefined) c = watch.setChannelMode(a.channel_id, a.mode)
      return channelOut(c)
    })
)

server.registerTool(
  'remove_watch_channel',
  {
    title: 'Stop following a Watch List channel',
    description:
      'Stop following a channel. Its unwatched videos and pending summaries leave the lists; videos already ' +
      'watched or read stay in the history (recentlyWatched / recentlyRead). Adding it again later starts ' +
      'empty from then.',
    inputSchema: { channel_id: channelId },
    annotations: { destructiveHint: true }
  },
  (a) =>
    run(() => {
      const c = watch.getChannel(a.channel_id)
      if (!c) throw new Error(`Not following channel ${a.channel_id}`)
      watch.removeChannel(a.channel_id)
      return { removed: true, channelId: c.channelId, title: c.title }
    })
)

server.registerTool(
  'get_calendar_events',
  {
    title: "Get Matt's calendar events",
    description:
      "Matt's personal calendar (appointments, important events) from the Google Calendar feeds configured " +
      'in Forge Desk Settings. Read-only. Returns every occurrence overlapping from..to (inclusive dates; ' +
      'default: today and the next 6 days), with recurring events expanded. Dates and HH:MM times are in ' +
      'America/Los_Angeles; all-day events have allDay=true and no times. If the cached copy is older than ' +
      `${CALENDAR_REFRESH_MS / 60_000} minutes it is re-downloaded first; when offline the last good copy is ` +
      'used and `calendars[].lastError` says why.',
    inputSchema: {
      from: date.optional().describe('First day (YYYY-MM-DD), default today'),
      to: date.optional().describe(`Last day, inclusive (default from + 6 days; at most ${CALENDAR_MAX_RANGE_DAYS} days after from)`)
    },
    annotations: { readOnlyHint: true }
  },
  async (a) => {
    if (calendars.isStale()) await calendars.refresh()
    return run(() => {
      const from = a.from ?? toLocalDateString()
      const to = a.to ?? addDays(from, 6)
      const sources = calendars.listSources()
      return {
        timeZone: calendars.timeZone,
        from,
        to,
        // urlHint is left out on purpose: the feed address is a secret.
        calendars: sources.map((s) => ({ name: s.name, lastFetchedAt: s.lastFetchedAt, lastError: s.lastError })),
        events: calendars.getEvents(from, to).map(({ id: _id, calendarId: _cid, ...e }) => ({
          ...e,
          description: e.description && e.description.length > 500 ? `${e.description.slice(0, 500)}…` : e.description
        })),
        ...(sources.length === 0 ? { note: 'No calendars are configured (Forge Desk > Settings > Calendars).' } : {})
      }
    })
  }
)

server.registerTool(
  'list_emails',
  {
    title: 'List emails',
    description:
      "The user's Gmail, read-only, sorted like Gmail's tabs: category primary (default) / promotions / social / " +
      'updates / forums (inbox mail), or starred / important. Newest first: id, sender, subject, short preview, ' +
      'date, unread, starred, important, hasAttachments, categories. Also returns the unread and total count ' +
      'per tab. Comes from the local cache of the newest 50 messages per tab; it is refreshed from Gmail first ' +
      'when older than 5 minutes (or with refresh=true). offline=true means Gmail could not be reached and the ' +
      'list is the cached copy from lastSyncAt. configured=false means the Gmail app password still needs to be ' +
      'entered on the Email page in the Forge Desk app. Nothing is ever sent, deleted, moved or marked read.',
    inputSchema: {
      category: z.enum(EMAIL_CATEGORIES).optional().describe('Tab (default primary)'),
      unread_only: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).optional().describe('Max messages (default 20)'),
      refresh: z.boolean().optional().describe('Sync with Gmail first even if the cache is fresh')
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  (a) =>
    run(() => email.listEmails({ category: a.category, unreadOnly: a.unread_only, limit: a.limit, refresh: a.refresh }))
)

server.registerTool(
  'get_email',
  {
    title: 'Get email',
    description:
      'One email by id (from list_emails) with its full plain-text body (HTML mail is converted to text), to/cc, ' +
      'attachment names and an "Open in Gmail" link. Read-only: fetched with BODY.PEEK, so it stays unread in ' +
      'Gmail. If Gmail cannot be reached, text is the cached preview and bodyError says why.',
    inputSchema: {
      id: z.string().regex(/^\d+$/).describe('Email id from list_emails'),
      max_chars: z.number().int().min(100).max(200000).optional().describe('Truncate the body (default 20000)')
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  (a) =>
    run(async () => {
      const { html: _html, ...msg } = await email.getMessage(a.id)
      const max = a.max_chars ?? 20000
      return msg.text.length > max ? { ...msg, text: `${msg.text.slice(0, max)}…`, truncated: true } : msg
    })
)
// ---- Money: NO tools unless Matt turned on "Let Claude read money summaries" in the app ----
// (off by default). Even then it is one read-only summary: no transactions, no account numbers.
// The switch is checked at start (tool registration) and again on every call, so turning it off
// takes effect immediately; turning it on needs the MCP server to restart.
if (getMoneyAiAccess(db)) {
  const money = new MoneyService({ readOnly: true })
  server.registerTool(
    'get_money_summary',
    {
      title: 'Get money summary',
      description:
        "Read-only summary of the user's personal finances from Forge Desk: account balances, cash total, " +
        'spending this week, this month by category (with budgets), loans (owed, next payment, deferred) and ' +
        'the number of uncategorized transactions, plus subscriptions & recurring payments (per month / per year, ' +
        'share of income, each one with amount, frequency, next charge and category, and alerts). ' +
        'No individual transactions. Nothing can be changed.',
      inputSchema: {},
      annotations: { readOnlyHint: true }
    },
    () =>
      run(async () => {
        if (!getMoneyAiAccess(db)) throw new Error('Money access for Claude is turned off in Forge Desk (Money › Settings).')
        return moneySummaryForAi(await money.open())
      })
  )
}

server.registerTool(
  'get_brief',
  {
    title: 'Get the Brief',
    description:
      "The Brief: the same \"Since you were last here\" summary as the Forge Desk app's landing page. " +
      'Compares against the last time the user viewed the Brief in the app (lastSeenAt; null = first visit, ' +
      'then the last 24 hours). Each card appears only if it has something: Claude Code (items it finished / ' +
      "handed back for review / got blocked on since then), Today's goals (daily minimums, overdue, due today), " +
      'Calendar (today and tomorrow), Email (unread in Primary), Watch List (new videos and summaries), Website (new ' +
      'volunteer claims/submissions/completions), Money (only if Claude has money access), Countdowns (readiness, ' +
      'days left), Time this week, Idea Vault (new ideas, Inbox count). `text` is a ready-made ' +
      'plain-text version. Read-only unless mark_seen=true, which records a visit now (like "Mark all seen").',
    inputSchema: {
      since: z.string().datetime({ offset: true }).optional().describe('ISO time to compare against instead of the last visit'),
      mark_seen: z.boolean().optional().describe('After building it, record a visit now (default false)')
    },
    annotations: { readOnlyHint: false, idempotentHint: false }
  },
  (a) =>
    run(async () => {
      const b = await brief.getBrief(a.since ? { lastSeenAt: a.since } : {})
      const markedSeenAt = a.mark_seen ? brief.markSeen() : undefined
      return { ...b, text: briefToText(b), ...(markedSeenAt ? { markedSeenAt } : {}) }
    })
)

server.registerTool(
  'get_countdowns',
  {
    title: 'Get countdowns',
    description:
      'Launch countdowns (e.g. "Go Public"): each tracks one item of the task tree. Returns its readiness ' +
      '(percent = rolled-up progress, same as the Tasks tree), a breakdown per direct child (for a project: ' +
      'its milestones, with progress and done), the next few open items, the optional target date and ' +
      'daysLeft (null = no date set yet).',
    inputSchema: {},
    annotations: { readOnlyHint: true }
  },
  () => run(() => countdowns.getStatuses())
)

server.registerTool(
  'set_countdown',
  {
    title: 'Create or update a countdown',
    description:
      'With id: update that countdown (title, target_date, root_id; target_date null clears it -> "No date yet"). ' +
      'Without id: create a countdown tracking root_id (a vision, project, milestone or task; title defaults ' +
      'to its title). delete=true with id removes the countdown (the tracked item is not touched). ' +
      'Returns the countdown with its current status.',
    inputSchema: {
      id: id.optional().describe('Countdown id (from get_countdowns) to update; omit to create'),
      root_id: id.optional().describe('The item to track (required when creating)'),
      title: z.string().min(1).optional(),
      target_date: date.nullable().optional().describe('Target launch date YYYY-MM-DD, or null to clear'),
      delete: z.boolean().optional().describe('With id: remove this countdown')
    },
    annotations: { idempotentHint: true }
  },
  (a) =>
    run(() => {
      if (a.delete) {
        if (a.id === undefined) throw new Error('delete needs the countdown id')
        countdowns.delete(a.id)
        return { ok: true, deleted: a.id }
      }
      const c =
        a.id !== undefined
          ? countdowns.update(a.id, { title: a.title, rootId: a.root_id, targetDate: a.target_date })
          : a.root_id !== undefined
            ? countdowns.create({ rootId: a.root_id, title: a.title, targetDate: a.target_date })
            : (() => {
                throw new Error('Pass id to update a countdown, or root_id to create one')
              })()
      return countdowns.getStatus(c.id)
    })
)

// ---- Up Next (Forge #176) ----
const upNextItem = (t: ReturnType<typeof upNext.get>['items'][number]) => ({
  id: t.id,
  title: t.title,
  level: t.level,
  status: t.status,
  priority: t.priority,
  deadline: t.deadline,
  path: t.path,
  description: t.description
})
/** The Now page's session (Forge #181), or null in plan mode, plus the last summary while it is shown. */
const nowSessionView = (): object => {
  const s = nowPage.state()
  return {
    session: s.session
      ? {
          startedAt: s.session.startedAt,
          paused: s.session.paused,
          activeSeconds: s.session.activeSeconds,
          active: formatDuration(s.session.activeSeconds),
          doneCount: s.session.done.length,
          done: s.session.done.map((d) => d.title)
        }
      : null,
    lastSessionSummary: s.summary ? { ...s.summary, text: nowSummaryText(s.summary) } : null,
    autoTimer: s.autoTimer
  }
}
const upNextView = (): object => {
  const { items } = upNext.get()
  return {
    now: items[0] ? upNextItem(items[0]) : null,
    next: items[1] ? upNextItem(items[1]) : null,
    remaining: items.length,
    ...nowSessionView(),
    items: items.map((t) => ({
      position: t.position,
      id: t.id,
      title: t.title,
      level: t.level,
      status: t.status,
      priority: t.priority,
      deadline: t.deadline,
      assignee: t.assignee,
      path: t.path,
      addedAt: t.addedAt
    }))
  }
}

server.registerTool(
  'get_up_next',
  {
    title: 'Get Up Next',
    description:
      "Matt's Up Next list: a short, ordered list of items he picked to work on next. `now` (= items[0]) is the " +
      'current task shown on the Now page, `next` the one after it, and `session` the running work session ' +
      '(null when none: Matt is planning). When Matt says he is done with the current task, use complete_current. ' +
      'Completing an item removes it, so the next one becomes Now. With include_suggestions: true, also returns ' +
      'planning candidates (in progress, overdue, due today, today’s daily-minimum items, due soon, Claude Code ' +
      'items waiting in review) that are not in the list yet, each with its reasons. Suggestions are only ' +
      'suggestions: agree on the list with Matt before setting it.',
    inputSchema: {
      include_suggestions: z.boolean().optional().describe('Also return planning candidates (default false)')
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() => ({
      ...upNextView(),
      ...(a.include_suggestions
        ? {
            suggestions: upNext.suggestions().map((s) => ({
              id: s.task.id,
              title: s.task.title,
              level: s.task.level,
              status: s.task.status,
              deadline: s.task.deadline,
              path: s.task.path,
              reasons: s.reasons
            }))
          }
        : {})
    }))
)

server.registerTool(
  'set_up_next',
  {
    title: 'Set Up Next',
    description:
      'Replace the whole Up Next list with these item ids, in order (the first is Now). Any level; done items ' +
      'and duplicates are refused. An empty list clears it. Returns the new list.',
    inputSchema: { ids: z.array(id).describe('Item ids in order, Now first') },
    annotations: { idempotentHint: true }
  },
  (a) =>
    run(() => {
      upNext.set(a.ids)
      return upNextView()
    })
)

server.registerTool(
  'add_to_up_next',
  {
    title: 'Add to Up Next',
    description:
      'Add an item to Up Next at a position (0 = Now; default: the end). If it is already in the list it moves ' +
      'there. Done items are refused. Returns the new list.',
    inputSchema: {
      id: id.describe('Item id'),
      position: z.number().int().min(0).optional().describe('0-based position, 0 = Now (default: the end)')
    },
    annotations: { idempotentHint: true }
  },
  (a) =>
    run(() => {
      upNext.add(a.id, a.position)
      return upNextView()
    })
)

server.registerTool(
  'remove_from_up_next',
  {
    title: 'Remove from Up Next',
    description: 'Take an item off the Up Next list (the item itself is not changed). Returns the new list.',
    inputSchema: { id: id.describe('Item id') },
    annotations: { idempotentHint: true }
  },
  (a) =>
    run(() => {
      upNext.remove(a.id)
      return upNextView()
    })
)

server.registerTool(
  'complete_current',
  {
    title: 'Complete current (Done → Next)',
    description:
      "Matt finished the current task (Now, the first item of Up Next): mark it done, stop its timer, and return " +
      "the new Now. Same as the big Done → Next button on the Now page: in a running session the next item's " +
      'timer starts (if auto-timer is on) and the session ends with a summary when the list runs out. Use this ' +
      "to answer \"I'm done, what's next?\" in one step. Refused when Up Next is empty. cascade: also complete " +
      'its open sub-items.',
    inputSchema: {
      cascade: z.boolean().optional().describe('Also mark its open sub-items done (default false)')
    }
  },
  (a) =>
    run(() => {
      nowPage.sync()
      const { completed } = nowPage.completeCurrent({ cascade: a.cascade })
      return { completed: { id: completed.id, title: completed.title, status: completed.status, deadline: completed.deadline }, ...upNextView() }
    })
)

// ---- Idea Vault ----
const ideaStatus = z
  .enum(IDEA_STATUSES)
  .describe('raw (just captured), exploring (being thought through), approved (going ahead), parked (not now)')
const IDEA_ABOUT =
  'The Idea Vault in Forge Desk holds ideas that are not tasks yet (game ideas, community suggestions, video ' +
  'ideas, Forge Desk features, ...). Each idea has a title, a Markdown body, tags (lower-cased), an optional ' +
  'linked project (a project-level item from list_tasks), a status and an Inbox flag: new ideas wait in the ' +
  "Inbox until the user sorts them in the app. 'Turn into task' (in the app) links an idea to a task (taskId)."

server.registerTool(
  'add_idea',
  {
    title: 'Save an idea',
    description:
      IDEA_ABOUT +
      ' Use this to save an idea whenever the user mentions one in passing. It lands in the Inbox for him to ' +
      'sort (project / tags) unless inbox=false. Put details in body as Markdown.',
    inputSchema: {
      title: z.string().min(1),
      body: z.string().optional().describe('Markdown'),
      tags: z.array(z.string()).optional(),
      project_id: id.nullable().optional().describe('A project-level item to link it to'),
      status: ideaStatus.optional().describe('Default raw'),
      inbox: z.boolean().optional().describe('Default true (wait in the Inbox to be sorted)')
    }
  },
  (a) =>
    run(() =>
      ideas.createIdea({
        title: a.title,
        body: a.body,
        tags: a.tags,
        projectId: a.project_id,
        status: a.status,
        inbox: a.inbox,
        addedBy: AGENT
      })
    )
)

server.registerTool(
  'list_ideas',
  {
    title: 'List ideas',
    description:
      IDEA_ABOUT +
      ' Search and filter ideas, newest first. text matches title, body and tags. Returns total and the ideas ' +
      '(imageCount says how many images are attached; the images themselves are only shown in the app).',
    inputSchema: {
      text: z.string().optional(),
      tag: z.string().optional(),
      project_id: id.nullable().optional().describe('Only ideas linked to this project (null = no project)'),
      status: z.union([ideaStatus, z.array(ideaStatus)]).optional(),
      inbox: z.boolean().optional().describe('true = only unsorted Inbox ideas, false = only sorted ones'),
      limit: z.number().int().min(1).max(500).optional().describe('Default 50'),
      offset: z.number().int().min(0).optional()
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() =>
      ideas.search({
        text: a.text,
        tag: a.tag,
        projectId: a.project_id,
        status: a.status,
        inbox: a.inbox,
        limit: a.limit ?? 50,
        offset: a.offset
      })
    )
)

server.registerTool(
  'update_idea',
  {
    title: 'Update an idea',
    description:
      IDEA_ABOUT +
      ' Only the fields you pass change. tags replaces all tags; add_tags / remove_tags edit them. ' +
      'project_id must be a project-level item (null unlinks). inbox=false files it out of the Inbox.',
    inputSchema: {
      id,
      title: z.string().min(1).optional(),
      body: z.string().optional().describe('Markdown (replaces the whole body)'),
      tags: z.array(z.string()).optional(),
      add_tags: z.array(z.string()).optional(),
      remove_tags: z.array(z.string()).optional(),
      project_id: id.nullable().optional(),
      status: ideaStatus.optional(),
      inbox: z.boolean().optional()
    }
  },
  (a) =>
    run(() =>
      ideas.updateIdea(a.id, {
        title: a.title,
        body: a.body,
        tags: a.tags,
        addTags: a.add_tags,
        removeTags: a.remove_tags,
        projectId: a.project_id,
        status: a.status,
        inbox: a.inbox
      })
    )
)

// ---- Time tracking ----
server.registerTool(
  'start_timer',
  {
    title: 'Start timer',
    description:
      "Start the user's time-tracking timer, like Clockify: a free-text description (note) plus an item " +
      '(task_id: project, milestone, task or micro-task; not a vision), a time category (category_id, see ' +
      'list_time_categories), or a Clockify-style client + project by name (found or created; e.g. client ' +
      '"Together Forge", project "Reviews"). Give at least one of task_id / category_id / project. Only one ' +
      'timer runs at a time: a running timer is stopped first (its time is kept). Starting the same item and ' +
      'category again changes nothing unless a different note is given (that starts a new entry). The timer ' +
      'shows in the Forge Desk sidebar.',
    inputSchema: {
      task_id: id.optional().describe('The item to track time on'),
      category_id: id.optional().describe('A time category (client › project) from list_time_categories'),
      client: z.string().optional().describe('With project: the Clockify-style client (umbrella), e.g. "Big Picture"'),
      project: z.string().optional().describe('A Clockify-style project name; the category is created if new'),
      note: z.string().optional().describe('Description of the work ("Reviewing new Forge Desk features")'),
      work_type_id: id.optional().describe("Work type for this entry only (default: the item's, see list_work_types)"),
      started_at: z
        .string()
        .optional()
        .describe('When the work really started: HH:MM today or an ISO date-time (default now). E.g. "06:00"'),
      stop_day_job: z
        .boolean()
        .optional()
        .describe(
          'The day-job timer only stops by hand: while it runs, starting another timer is refused. Ask Matt ' +
            '"Stop the day-job timer now?" and pass true only if he says yes.'
        )
    }
  },
  (a) =>
    run(() => {
      const started = time.start({
        taskId: a.task_id,
        categoryId: a.category_id,
        client: a.client,
        project: a.project,
        note: a.note,
        workTypeId: a.work_type_id,
        stopDayJob: a.stop_day_job
      })
      if (a.started_at) return { ...started, entry: time.setStart(started.entry.id, a.started_at) }
      return started
    })
)

server.registerTool(
  'set_timer_start',
  {
    title: 'Fix a timer start time',
    description:
      'Change when a time entry started, e.g. when Matt says "I actually left at 6" about the running ' +
      "(day-job) timer. `started_at` is HH:MM on the entry's own day (today for the running timer) or an ISO " +
      'date-time; entry_id defaults to the running timer. The start must be before the end (or now) and not in ' +
      'the future. Returns the updated entry.',
    inputSchema: {
      started_at: z.string().describe('New start: "06:00" or an ISO date-time'),
      entry_id: id.optional().describe('A time entry id (default: the running timer)')
    }
  },
  (a) =>
    run(() => {
      const entry = time.setStart(a.entry_id ?? null, a.started_at)
      return { entry, duration: formatDuration(entry.seconds) }
    })
)

server.registerTool(
  'stop_timer',
  {
    title: 'Stop timer',
    description:
      'Stop the running time-tracking timer. Returns the finished entry (item, start, end, seconds), or ' +
      '{ running: false } if no timer was running. Also reports what is running when called with peek=true. ' +
      'This is also how the day-job timer is stopped when Matt says he is back at his desk (`dayJob: true` on ' +
      'the running timer).',
    inputSchema: {
      peek: z.boolean().optional().describe("Don't stop anything: just return the running timer (or null)")
    },
    annotations: { idempotentHint: true }
  },
  (a) =>
    run(() => {
      if (a.peek) return { running: time.getRunning() }
      const entry = time.stopTimer()
      return entry ? { stopped: entry, duration: formatDuration(entry.seconds) } : { running: false }
    })
)

server.registerTool(
  'get_time_report',
  {
    title: 'Get time report',
    description:
      'Time tracked in a date range (local dates, inclusive; an entry counts on the day it started): total, ' +
      'per day/week/month buckets, and per project › milestone › task rows (seconds include sub-items; ' +
      'ownSeconds is time logged on the item itself). Imported Clockify time that was kept as imported shows as ' +
      '"Clockify: <project>" rows. Defaults: this week (Monday to today), grouped by day. Also returns the ' +
      'running timer and, with include_entries, the individual entries. `byWorkType` = time per work type ' +
      "(Video editing, Website development, …: an entry's own work type, else its item's, else the nearest " +
      "ancestor's; \"No work type\" when none). group_by=work_type returns the per-work-type totals as `groups`, " +
      'each split per project, instead of day buckets. work_type_id filters to one work type (null = none). ' +
      '`dayJob` = the range split into day-job time (the Life › Day job item), business time (under the ' +
      'Together Forge vision) and other time, plus the share of waking hours the day job took; `dayJobStatus` ' +
      "= today's day-job timer state (work day?, running since, entries the 11 PM cutoff stopped).",
    inputSchema: {
      from: date.optional().describe('First day (YYYY-MM-DD); default Monday of this week'),
      to: date.optional().describe('Last day (YYYY-MM-DD); default today'),
      project_id: id.optional().describe('Only this project'),
      work_type_id: id.nullable().optional().describe('Only this work type (null = time with no work type)'),
      group_by: z.enum([...TIME_GROUPS, 'work_type']).optional(),
      include_entries: z.boolean().optional().describe('Also list the entries (newest first, max 200)')
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() => {
      const today = toLocalDateString()
      const dow = new Date().getDay()
      const from = a.from ?? addDays(today, -((dow + 6) % 7))
      const to = a.to ?? today
      const byType = a.group_by === 'work_type'
      const query = {
        from,
        to,
        projectId: a.project_id ?? null,
        workTypeId: a.work_type_id,
        groupBy: byType ? undefined : (a.group_by as TimeGroupBy | undefined)
      }
      const report = time.getReport(query)
      const list = time.listEntries({ from, to, underId: a.project_id, workTypeId: a.work_type_id })
      const entries = a.include_entries
        ? list.slice(0, 200).map(({ importClient: _c, importTask: _t, ...e }) => e)
        : undefined
      const byWorkType = report.byWorkType.map((t) => ({ ...t, duration: formatDuration(t.seconds) }))
      const groups = byType
        ? byWorkType.map((t) => {
            const perProject = new Map<string, { projectId: number | null; title: string; seconds: number }>()
            for (const e of list) {
              if ((e.workType?.id ?? null) !== t.workTypeId) continue
              const title = e.projectId !== null ? e.path[0] ?? e.title : e.title
              const key = e.projectId !== null ? `p${e.projectId}` : title
              const p = perProject.get(key) ?? { projectId: e.projectId, title, seconds: 0 }
              p.seconds += e.seconds
              perProject.set(key, p)
            }
            const projects = [...perProject.values()]
              .sort((x, y) => y.seconds - x.seconds)
              .map((p) => ({ ...p, duration: formatDuration(p.seconds) }))
            return { ...t, projects }
          })
        : undefined
      return {
        ...report,
        groupBy: byType ? 'work_type' : report.groupBy,
        buckets: byType ? undefined : report.buckets,
        groups,
        total: formatDuration(report.totalSeconds),
        rows: report.rows.map((r) => ({ ...r, duration: formatDuration(r.seconds) })),
        byWorkType,
        running: time.getRunning(),
        dayJob: (() => {
          const split = dayJob.getSplit(from, to)
          return {
            ...split,
            dayJob: hoursText(split.dayJobSeconds),
            businessHours: hoursText(split.businessSeconds),
            other: hoursText(split.otherSeconds),
            sharePercent: Math.round(split.share * 100)
          }
        })(),
        dayJobStatus: (() => {
          const st = dayJob.getStatus()
          return { enabled: st.enabled, item: st.item, today: st.today, running: st.running, runningSince: st.runningSince, todayNote: st.todayNote, flags: st.flags }
        })(),
        entries
      }
    })
)

server.registerTool(
  'list_work_types',
  {
    title: 'List work types',
    description:
      'The editable list of work types (kinds of work, like Clockify tags: Video editing, Website development, ' +
      "Game development, …) with their ids. Set one on an item with update_task work_type_id (a project's work " +
      'type is the default for everything under it; milestones/tasks can override), or per timer with ' +
      'start_timer work_type_id. The list itself is edited in the app (Time › Work types).',
    inputSchema: {},
    annotations: { readOnlyHint: true }
  },
  () => run(() => ({ workTypes: time.listWorkTypes() }))
)

server.registerTool(
  'list_time_categories',
  {
    title: 'List time categories',
    description:
      'Time categories: Clockify client › project pairs from the Clockify import (source "clockify") and ones ' +
      'typed into a free-text timer ("manual"), with their entry count, total seconds, first/last entry and the ' +
      'Forge Desk item each is linked to (taskId; null = unlinked, its time shows under its own label). A linked ' +
      "category's time rolls up to that item and its parents. suggestedTaskId = an item with the same title.",
    inputSchema: {
      unlinked_only: z.boolean().optional().describe('Only categories not linked to an item')
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() => {
      const list = time.listCategories().filter((c) => !a.unlinked_only || c.taskId === null)
      return { categories: list.map((c) => ({ ...c, duration: formatDuration(c.seconds) })) }
    })
)

server.registerTool(
  'update_time_category',
  {
    title: 'Update time category',
    description:
      'Link a time category (Clockify client › project) to a Forge Desk item so its time rolls up there ' +
      '(task_id: project, milestone, task or micro-task; null unlinks), or rename its client / project. ' +
      'No board tasks are created.',
    inputSchema: {
      id,
      task_id: id.nullable().optional().describe('Item to link to (null = unlink)'),
      client: z.string().optional(),
      name: z.string().optional().describe('Project name')
    }
  },
  (a) => run(() => time.updateCategory(a.id, { taskId: a.task_id, client: a.client, name: a.name }))
)

server.registerTool(
  'get_lifetime_time',
  {
    title: 'Get lifetime time totals',
    description:
      'All time ever tracked (including the imported Clockify history): per vision › project › milestone ' +
      '(time on an item or on a category linked to it), per Clockify client › project, time on no item, and ' +
      'per work type. Each total has a "duration" and "hours" text, and visions/projects carry their last ' +
      'reached hour mark (1, 5, 10, 25, 50, 100, 250, 500, 1000 … h) and the next one.',
    inputSchema: {},
    annotations: { readOnlyHint: true }
  },
  () =>
    run(() => {
      const life = time.getLifetime()
      const node = (n: LifetimeNode): unknown => ({
        ...n,
        hours: formatHours(n.seconds),
        mark: lifetimeMark(n.seconds),
        children: n.children.map(node)
      })
      return {
        ...life,
        total: formatHours(life.totalSeconds),
        visions: life.visions.map(node),
        clients: life.clients.map((c) => ({
          ...c,
          hours: formatHours(c.seconds),
          projects: c.projects.map((p) => ({ ...p, hours: formatHours(p.seconds) }))
        }))
      }
    })
)

server.registerTool(
  'get_video_stats',
  {
    title: 'Get video stats (time spent vs views)',
    description:
      "Matt's YouTube videos with the time spent on each (from the linked time category / item, incl. the " +
      'imported Clockify history) and their public stats (views, likes, comments, duration, publish date; ' +
      'refreshed daily by the app from the YouTube Data API): hours, views per hour, likes per 1k views, days ' +
      'since publish, notes (concept, thumbnail idea), its channel (and whether that channel is followed: ' +
      'all its uploads are tracked, Shorts marked with isShort), and a summary with the log-scale correlation ' +
      'of hours vs views. `channels` = the followed channels with their group and video counts. Read-only; ' +
      'reads what the app last stored. Use it to analyse whether time, concept or both drive views.',
    inputSchema: {
      group: z.string().optional().describe('Only this channel / client (e.g. "MatchewXD Game Guides", "Together Forge")'),
      video_id: z.number().int().positive().optional().describe('One video (Forge Desk id) with its daily history'),
      include_history: z.boolean().optional().describe("Add each video's daily view/like/comment snapshots (default false)")
    },
    annotations: { readOnlyHint: true }
  },
  ({ group, video_id, include_history }) =>
    run(() => {
      const shape = (v: ReturnType<typeof videos.list>['videos'][number]): Record<string, unknown> => ({
        ...v,
        channel: v.channelId || v.channelTitle ? { id: v.channelId, title: v.channelTitle, followed: v.followedChannelId !== null } : null,
        hours: Math.round((v.trackedSeconds / 3600) * 100) / 100,
        hoursText: formatHours(v.trackedSeconds),
        viewsPerHour: v.viewsPerHour === null ? null : Math.round(v.viewsPerHour * 10) / 10,
        likesPer1k: v.likesPer1k === null ? null : Math.round(v.likesPer1k * 10) / 10,
        ...(include_history || video_id ? { history: videos.history(v.id) } : {})
      })
      if (video_id) {
        const v = videos.get(video_id)
        if (!v) throw new Error(`Video ${video_id} not found`)
        return shape(v)
      }
      const list = videos.list({ group })
      return {
        groups: list.groups,
        channels: list.channels.map((c) => ({
          id: c.id,
          channelId: c.channelId,
          title: c.title,
          group: c.group,
          url: c.url,
          hideShorts: c.hideShorts,
          videoCount: c.videoCount,
          shortsCount: c.shortsCount,
          lastSyncedAt: c.lastSyncedAt,
          lastError: c.lastError
        })),
        hiddenShorts: list.hiddenShorts,
        lastRefreshAt: list.lastRefreshAt,
        lastRefreshError: list.lastRefreshError,
        summary: {
          ...list.summary,
          totalHours: Math.round((list.summary.totalSeconds / 3600) * 10) / 10,
          correlation: describeCorrelation(list.summary.logCorrelation)
        },
        videos: list.videos.map(shape)
      }
    })
)

// ---- Health autopilot (Forge #202): thin wrappers over HealthRepository ----
const nutrientsSchema = z
  .record(z.string(), z.number())
  .describe('Nutrients: kcal, protein, fat, carbs, fiber (g), iron, calcium, magnesium, zinc, potassium, vitC, sodium (mg), vitD, b12, folate, vitA (µg)')
const loggedSet = z.object({ reps: z.number().min(0), weight: z.number().min(0).nullable().optional() })

server.registerTool(
  'get_health_today',
  {
    title: "Get today's health plan",
    description:
      "Matt's Health autopilot for today: the workout card (rest day, or the session with each exercise's " +
      'sets, reps and suggested weight from progressive overload, and the next session), every planned meal with its ' +
      'time and prep container, "eat now" / next meal, planned vs target calories and protein, reminders (thaw the ' +
      'freezer containers, weigh-in due, …), the weight trend, and `text` (the same as plain text). Matt never ' +
      'plans: use this to tell him what to do right now. General info, not medical advice.',
    inputSchema: {
      date: z.string().optional().describe('YYYY-MM-DD (default today); the time of day stays "now"')
    },
    annotations: { readOnlyHint: true }
  },
  ({ date }) =>
    run(() => {
      const now = new Date()
      if (date) {
        const [y, m, d] = date.split('-').map(Number)
        now.setFullYear(y, m - 1, d)
      }
      return health.getToday(now)
    })
)

server.registerTool(
  'log_workout',
  {
    title: 'Log a workout',
    description:
      'Log a gym session: status "done" (by default the whole planned session as planned: every set at the top of ' +
      'its range at the suggested weight; or only the given exercises, with the actual sets when he says what he ' +
      'did, e.g. missed reps or a different weight) or "skipped" (the plan just recomputes; the session moves to ' +
      'the next gym day; never guilt-trip). clear: true undoes the day. Returns the updated workout card.',
    inputSchema: {
      day: z.string().optional().describe('YYYY-MM-DD (default today)'),
      status: z.enum(['done', 'skipped']).optional(),
      routine: z.string().optional().describe('Routine name, when he did a different one than planned'),
      exercises: z
        .array(
          z.object({
            exercise: z.union([z.string(), z.number().int()]).describe('Exercise name or id'),
            sets: z.array(loggedSet).optional().describe('Actual sets; omit = done as planned')
          })
        )
        .optional(),
      note: z.string().optional(),
      clear: z.boolean().optional().describe('Remove the log for that day')
    }
  },
  (a) =>
    run(() => {
      if (a.clear) return health.clearWorkout(a.day ?? toLocalDateString())
      if (!a.status) throw new Error('Pass status (done / skipped) or clear: true')
      let routineId: number | undefined
      if (a.routine) {
        const r = health.listRoutines().find((x) => x.name.toLowerCase() === a.routine!.trim().toLowerCase())
        if (!r) throw new Error(`No routine "${a.routine}"`)
        routineId = r.id
      }
      return health.logWorkout({
        day: a.day,
        status: a.status,
        routineId,
        note: a.note,
        exercises: a.exercises?.map((e) => ({ exercise: e.exercise, sets: e.sets?.map((s) => ({ reps: s.reps, weight: s.weight ?? null })) }))
      })
    })
)

server.registerTool(
  'log_meal_exception',
  {
    title: 'Log a meal exception',
    description:
      'Planned meals count as eaten. Use this only when Matt ate something else ("ate fast food for lunch"): it ' +
      "replaces that slot's planned meal (slot omitted = an extra on top). Give a rough estimate if you can " +
      '(kcal, protein, …); without numbers a generic estimate is used. Never ask him for detail.',
    inputSchema: {
      day: z.string().optional().describe('YYYY-MM-DD (default today)'),
      slot: z.enum(MEAL_SLOTS).optional().describe('breakfast, snack1 (first break), lunch, snack2, dinner; omit for an extra'),
      description: z.string().min(1),
      nutrients: nutrientsSchema.optional(),
      remove_id: z.number().int().positive().optional().describe('Remove a logged exception instead')
    }
  },
  (a) =>
    run(() => {
      if (a.remove_id) {
        health.removeMealException(a.remove_id)
        return { removed: a.remove_id }
      }
      return health.logMealException({ day: a.day, slot: a.slot ?? null, description: a.description, nutrients: a.nutrients })
    })
)

server.registerTool(
  'log_weigh_in',
  {
    title: 'Log a weigh-in',
    description:
      'Log Matt\'s weight in lb ("weighed 137"). One per day. Runs the pace review: after two weeks of weigh-ins off ' +
      'the target pace, the calorie target moves by 150 kcal (at most every 14 days). Returns the trend, pace, ' +
      'projected date for the goal and any calorie change.',
    inputSchema: { lb: z.number().positive(), day: z.string().optional().describe('YYYY-MM-DD (default today)') }
  },
  (a) => run(() => health.logWeighIn(a.lb, a.day ?? toLocalDateString(), AGENT))
)

server.registerTool(
  'add_exercise',
  {
    title: 'Add an exercise',
    description:
      'Add an exercise to the Health library (or update the one with that name): primary and secondary muscle groups ' +
      '(lower case, e.g. chest, back, shoulders, biceps, triceps, quads, hamstrings, glutes, calves, abs), whether ' +
      'it is a heavy compound / CNS-heavy lift, and whether it is bodyweight.',
    inputSchema: {
      name: z.string().min(1),
      primary: z.array(z.string()).min(1),
      secondary: z.array(z.string()).optional(),
      heavy_compound: z.boolean().optional(),
      bodyweight: z.boolean().optional(),
      notes: z.string().optional()
    }
  },
  (a) =>
    run(() =>
      health.addExercise({ name: a.name, primary: a.primary, secondary: a.secondary, heavyCompound: a.heavy_compound, bodyweight: a.bodyweight, notes: a.notes })
    )
)

server.registerTool(
  'add_routine',
  {
    title: 'Add a routine',
    description:
      "Add a workout routine from Matt's dictation (exercises must exist; add_exercise first). Each exercise: a set " +
      'scheme (rpt = reverse pyramid, heaviest first, −10% per set; rest_pause; straight; pyramid = climbing to the ' +
      'top set; timed = seconds) and its sets as text ("4-6, 6-8", "3x10-15", "12/10/8/6"). muscles = what the ' +
      'session targets (the rest rule); region upper / lower / full / core; rotation_order = its place in the ' +
      'rotation (null = reference only; default the end). replace: true overwrites a routine with the same name.',
    inputSchema: {
      name: z.string().min(1),
      focus: z.string().optional().describe('e.g. "Back + biceps"'),
      muscles: z.array(z.string()).optional(),
      region: z.enum(['upper', 'lower', 'full', 'core']).optional(),
      rotation_order: z.number().int().positive().nullable().optional(),
      notes: z.string().optional(),
      exercises: z
        .array(
          z.object({
            exercise: z.string(),
            scheme: z.enum(SET_SCHEMES).optional(),
            sets: z.string().describe('e.g. "4-6, 6-8" or "3x10-15"'),
            increment: z.number().positive().optional().describe('lb added when every set hits the top (default 5)'),
            notes: z.string().optional()
          })
        )
        .min(1),
      replace: z.boolean().optional()
    }
  },
  (a) =>
    run(() =>
      health.addRoutine({
        name: a.name,
        focus: a.focus,
        muscles: a.muscles,
        region: a.region,
        rotationOrder: a.rotation_order,
        notes: a.notes,
        replace: a.replace,
        exercises: a.exercises.map((e) => ({ exercise: e.exercise, scheme: e.scheme, ranges: e.sets, increment: e.increment, notes: e.notes }))
      })
    )
)

server.registerTool(
  'add_food',
  {
    title: 'Add a food',
    description:
      'Add a food (or update the one with that name) with nutrients per serving (serving = unit_qty × unit), where ' +
      'it is in the store (aisle), what you buy (purchase_unit) and how many servings that holds. Foods containing ' +
      "one of Matt's allergens (Health settings) never reach a meal, suggestion or grocery list.",
    inputSchema: {
      name: z.string().min(1),
      nutrients: nutrientsSchema,
      unit_qty: z.number().positive().optional(),
      unit: z.string().optional().describe('e.g. "cup cooked", "Tbsp", "oz"'),
      grams: z.number().positive().optional(),
      aisle: z.enum(AISLES).optional(),
      purchase_unit: z.string().optional().describe('e.g. "can (15 oz)"'),
      servings_per_purchase: z.number().positive().optional(),
      pantry: z.boolean().optional().describe('Kept at home (spices, oils): listed as "check you have"'),
      allergens: z.array(z.string()).optional()
    }
  },
  (a) =>
    run(() =>
      health.addFood({
        name: a.name,
        nutrients: a.nutrients,
        unitQty: a.unit_qty,
        unit: a.unit,
        grams: a.grams,
        aisle: a.aisle,
        purchaseUnit: a.purchase_unit,
        servingsPerPurchase: a.servings_per_purchase,
        pantry: a.pantry,
        allergens: a.allergens
      })
    )
)

server.registerTool(
  'add_recipe',
  {
    title: 'Add a recipe',
    description:
      'Add a meal to "My meals" from Matt\'s dictation (or status "suggested" for an idea he hasn\'t approved): ' +
      'ingredients are food names (add_food first for new ones) with servings per portion. slot breakfast / lunch ' +
      '/ dinner / snack; prep "batch" (cooked on prep day, portioned into containers) or "fresh"; packable = OK ' +
      'for work; fridge_days (food-safety window) and freezer_ok decide fridge vs freezer containers. Refused if ' +
      'it contains an allergen. replace: true overwrites the recipe with that name.',
    inputSchema: {
      name: z.string().min(1),
      slot: z.enum(RECIPE_SLOTS),
      prep: z.enum(['batch', 'fresh']).optional(),
      ingredients: z.array(z.object({ food: z.string(), servings: z.number().positive() })).min(1),
      status: z.enum(['mine', 'suggested', 'rejected']).optional(),
      tested: z.boolean().optional(),
      packable: z.boolean().optional(),
      active_minutes: z.number().int().min(0).optional(),
      total_minutes: z.number().int().min(0).optional(),
      fridge_days: z.number().int().positive().optional(),
      freezer_ok: z.boolean().optional(),
      tips: z.string().optional(),
      replace: z.boolean().optional()
    }
  },
  (a) =>
    run(() =>
      health.addRecipe({
        name: a.name,
        slot: a.slot,
        prep: a.prep,
        ingredients: a.ingredients,
        status: a.status,
        tested: a.tested,
        packable: a.packable,
        activeMinutes: a.active_minutes,
        totalMinutes: a.total_minutes,
        fridgeDays: a.fridge_days,
        freezerOk: a.freezer_ok,
        tips: a.tips,
        replace: a.replace
      })
    )
)

server.registerTool(
  'get_health_week',
  {
    title: 'Get the health week',
    description:
      "The weekly view: the last 7 days' nutrients vs targets (DRI + his calorie/protein goal; low = consistently " +
      "under), concrete fixes for next week (swap a meal or a simple add), next week's menu and why, the grocery " +
      'list (summed, by store aisle, allergy warnings) and the prep plan (batches, numbered containers, fridge vs ' +
      'freezer, the thaw reminder), plus new-meal suggestions that fill gaps. General info, not medical advice.',
    inputSchema: {
      week_start: z.string().optional().describe('Prep day (YYYY-MM-DD) of the week to shop/cook for (default the coming one)')
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() => {
      const check = health.weeklyCheck()
      const ws = a.week_start ?? health.defaultWeekStart()
      return {
        nutrients: { from: check.from, to: check.to, rows: check.rows, low: check.low, suggestions: check.suggestions, text: check.text },
        nextWeek: check.nextWeek,
        calories: check.calories,
        grocery: health.getGroceryList(ws),
        prep: health.getPrepPlan(ws),
        mealSuggestions: health
          .mealSuggestions()
          .slice(0, 5)
          .map((x) => ({ id: x.recipe.id, name: x.recipe.name, slot: x.recipe.slot, activeMinutes: x.recipe.activeMinutes, why: x.why })),
        disclaimer: check.disclaimer
      }
    })
)

server.registerTool(
  'attach_grocery_list',
  {
    title: 'Attach the grocery list',
    description:
      'Put the coming week\'s grocery list under the weekly "Grocery shopping" task as a checklist (micro-tasks; ' +
      "last week's generated items are replaced, hand-added ones kept, plus a note with the full list) and the prep " +
      'instructions as a note on the "Meal prep" task.',
    inputSchema: { week_start: z.string().optional().describe('Prep day (YYYY-MM-DD); default the coming one') }
  },
  (a) => run(() => health.attachWeekTasks(repo, a.week_start ?? health.defaultWeekStart(), AGENT))
)

server.registerTool(
  'update_health_settings',
  {
    title: 'Update health settings',
    description:
      'Change Health settings Matt tells you about, e.g. age, sex, heightIn, startWeightLb, goalWeightLb, ' +
      'calorieTarget (null = formula), proteinTarget, surplusKcal, activityFactor, gymDays / workDays (0 = Sunday), ' +
      'gymTime, restPrimaryDays, restSecondaryDays, heavyMinGapDays, allergens, maxActiveCookMinutes, mealTimes ' +
      '({ workday: { breakfast: "06:00", … }, dayoff: {…} }), eatReminders. Unknown or invalid values are ignored. ' +
      'Returns the settings in effect.',
    inputSchema: { patch: z.record(z.string(), z.unknown()) }
  },
  (a) => run(() => health.updateSettings(a.patch as never))
)

const shutdown = (): void => {
  try {
    db.close()
  } catch {
    /* already closed */
  }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.stdin.on('close', shutdown)

await server.connect(new StdioServerTransport())
console.error(`[forge-desk-mcp] ready — agent: ${AGENT}, database: ${dbPath}`)
