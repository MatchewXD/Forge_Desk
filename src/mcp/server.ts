#!/usr/bin/env node
// Forge Desk MCP server (Phase 1.5).
// Exposes the task board to Claude over stdio. Every tool is a thin wrapper around
// TaskRepository — business rules live in src/shared/db, never here.
//
// Run:   node src/mcp/server.ts          (Node >= 22.18: native TypeScript + node:sqlite)
// DB:    %APPDATA%\ForgeDesk\forge-desk.db, or FORGE_DESK_DB to override.
//
// stdout is the MCP channel — log only to stderr.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  ASSET_KINDS,
  ASSIGNEES,
  AssetRepository,
  IDEA_STATUSES,
  IdeaRepository,
  LEVELS,
  MAX_DAILY_MINIMUM,
  PRIORITIES,
  RECURRENCES,
  STATUSES,
  TaskRepository,
  WatchRepository,
  defaultDbPath,
  openDatabase
} from '../shared/db/index.ts'
import { WebsiteTaskboardService } from '../shared/website/index.ts'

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
const ideas = new IdeaRepository(db)

const server = new McpServer({ name: 'forge-desk', version: '0.1.0' })

/** Run a repository call and return its result as JSON (or a tool error). */
async function run(fn: () => unknown): Promise<CallToolResult> {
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
      a.tree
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
          })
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
  (a) => run(() => repo.getTaskDetail(a.id))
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
      finish_by: finishBy.optional()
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
        finishBy: a.finish_by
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
      finish_by: finishBy.optional()
    }
  },
  ({ id, repo_path, daily_minimum, finish_by, ...patch }) =>
    run(() =>
      repo.updateTask(id, { ...patch, repoPath: repo_path, dailyMinimum: daily_minimum, finishBy: finish_by })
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
      'blockedStreak counts tasks in a row that ended blocked (it stops at 3).',
    inputSchema: {},
    annotations: { readOnlyHint: true }
  },
  () => run(() => repo.getQueueStatus())
)

server.registerTool(
  'set_queue_paused',
  {
    title: 'Pause or resume the work queue',
    description:
      'Pause (paused=true) or resume (paused=false) the /work-queue runner. A pause takes effect between ' +
      'tasks: a task already running finishes first, then the runner waits until resumed. It cannot ' +
      'start a stopped runner (that needs /work-queue in Claude Code).',
    inputSchema: { paused: z.boolean() },
    annotations: { idempotentHint: true }
  },
  (a) => run(() => repo.setQueuePaused(a.paused))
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
      'is set, behind + requiredPace (items/day needed). Items under a goal appear only in its goal entry.',
    inputSchema: {
      today: date.optional(),
      days: z.number().int().min(1).max(90).optional()
    },
    annotations: { readOnlyHint: true }
  },
  (a) => run(() => repo.getToday(a.today, a.days))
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
      'checks the feeds while it is open, so the list can be a little behind if the app is closed.',
    inputSchema: {
      include_descriptions: z
        .boolean()
        .optional()
        .describe('Include full video descriptions (default true; false keeps the answer short)')
    },
    annotations: { readOnlyHint: true }
  },
  (a) =>
    run(() => {
      const list = watch.getWatchList()
      if (a.include_descriptions !== false) return list
      const strip = (v: (typeof list.unwatched)[number]): Omit<typeof v, 'description'> => {
        const { description: _d, ...rest } = v
        return rest
      }
      return { ...list, unwatched: list.unwatched.map(strip), recentlyWatched: list.recentlyWatched.map(strip) }
    })
)

server.registerTool(
  'mark_watched',
  {
    title: 'Mark videos watched',
    description:
      'Mark one or more Watch List videos as watched (by YouTube video id, the videoId from get_watch_list). ' +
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
