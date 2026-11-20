# Forge Desk

A personal Windows desktop app for managing all of my projects in one place: long-term visions broken down into projects, milestones, tasks and micro-tasks, with a daily "Today" view of what is due. Later phases add board/timeline views, an AI asset library, and an MCP server so Claude can manage the task board directly.

## Tech stack

- **Electron** (main + preload + renderer, `contextIsolation` on, no `nodeIntegration` in the renderer)
- **React 19 + TypeScript** in the renderer, plain CSS with CSS variables (dark theme)
- **electron-vite** for dev server / bundling (`electron.vite.config.ts`)
- **SQLite via the built-in `node:sqlite` module** (`DatabaseSync`). No native npm modules: the same DB code runs in Electron's main process *and* in a plain Node (>= 22.13) process such as the MCP server, with no ABI rebuilds.

## Commands

- `npm run dev` — start the app with hot reload
- `npm run build` — production bundle into `out/`
- `npm run typecheck` — type-check main/preload/shared and renderer
- `npm run test:db` — smoke-test the shared DB layer in plain Node against a temp database
- `npm run test:assets` — AI asset library test (scanner, the "Explicit" hard block, prompt import, search, metadata, read-only check) in plain Node against a temp database and a temp folder tree
- `npm run test:brief` — Brief: every card's rules (incl. calendar / email / money / countdown / time / ideas from fake sources), last-visit bookkeeping, the source timeouts and error isolation, against a temp database (no network)
- `npm run test:countdown` — countdowns: migration 11 + Go Public seed, `CountdownRepository` rules, readiness / per-milestone breakdown / next items / days left, and the celebration rule, against temp databases
- `npm run test:ideas` — Idea Vault: `IdeaRepository` (create/search/filters, Inbox sorting + undo, images, turn into task) and the Markdown parser, against a temp database
- `npm run test:time` — time tracking: timer rules, manual entries, roll-up, reports/CSV, Clockify CSV/XLSX parsing and import, against a temp database
- `npm run test:watch` — Watch List: feed/URL parsing, Patreon RSS parsing and YouTube/Patreon matching, and `WatchRepository` rules against a temp database and a fake fetch (no network); then `scripts/watch-summary-smoke.ts`: Summarize channels (captions, chunking, costs, the queue, retries, the monthly cap, catch-up backfill) with a fake YouTube and a mocked Anthropic API (fake `SummaryClient`, and a fake `fetch` under the real SDK client), plus a real Windows Credential Manager round trip under a throwaway name (Windows only)
- `npm run test:mcp` — end-to-end test of the MCP server over stdio (spawns it, calls every tool) against a temp database
- `npm run test:website` — tests the read-only website taskboard module (config validation, summary, GET-only requests, cache/offline) with a fake fetch; never contacts the real site
- `npm run test:calendar` — tests the calendar module (iCal parsing, recurrence, time zones, feed cache/offline, secret handling) in plain Node; no network
- `npm run test:email` — Email page: read-only IMAP client (command guard, parser), MIME decoding, HTML sanitizer, `EmailService` sync/cache/offline against a mock Gmail IMAP server (`scripts/imap-mock.ts`), and the DPAPI credential store; never contacts Gmail
- `npm run test:money` — Money: encryption round-trip, SimpleFIN client against a mock server on 127.0.0.1 (claim + fetch, Relay skipped, throttling), rules/Sort mode, CSV fixtures + dedupe, loans, and the MCP server (no money tools when disabled; the read-only summary when enabled, via a throwaway Credential Manager prefix that is deleted afterwards). Never contacts SimpleFIN or touches the real money data
- `npm run mcp` — run the MCP server on stdio (normally launched by Claude, not by hand)
- `npm run dist` — build the Windows installer: `dist/Forge-Desk-Setup-<version>.exe` (unpacked app in `dist/win-unpacked/`)
- `npm run test:queue` — end-to-end test of the `/work-queue` runner script against throwaway git repos and a temp database
- `npm run test:review` — Review & Merge module: report/CLAUDE.md parsing, branch status, merge plan, refusals, clean merge, conflict, failing checks + undo, send back, never pushing — against throwaway git repos (with a bare origin) and a temp database
- `npm run test:update` — versions + "newer Forge Desk is ready": semver compare/bump, package.json/lock rewriting, and `UpdateService` (base-branch version, refusals, a rebuild with a fake `dist` script that streams output and finds the installer) against a throwaway checkout
- `npm run install:commands` — install/refresh the user-level Claude Code commands (`/next-task`, `/work-queue`) from `tools/claude-code/` into `~/.claude/commands/` (`install:next-task` is an alias)
- `npm run install:shortcuts [-- -Hours N]` — create/refresh the **Forge Workday** / **Forge Weekend** desktop shortcuts (see Phase 1.9). Windows PowerShell 5.1, no build step
- `npm run queue -- <start|wait|done|stop|status>` — the `/work-queue` runner (`scripts/queue.ts`); `npm run queue:wait` = `queue wait`. Normally called by the `/work-queue` session, not by hand

**Verification commands:** `npm run typecheck`, `npm run test:db`, `npm run test:assets`, `npm run test:watch`, `npm run test:brief`, `npm run test:countdown`, `npm run test:ideas`, `npm run test:time`, `npm run test:mcp`, `npm run test:queue`, `npm run test:website`, `npm run test:calendar`, `npm run test:email`, `npm run test:money`, `npm run test:review`, `npm run test:update`, `npm run build` (the Review page runs exactly this line's commands after a merge; keep it on one line)

## Layout

```
src/
  shared/db/        Shared database module — NO Electron or React imports allowed
    model.ts        Types + constants (levels, statuses, priorities). Renderer-safe.
    dates.ts        Local-date helpers (YYYY-MM-DD). Renderer-safe.
    board.ts        Kanban board model: columns, card grouping/sorting over an active tree. Renderer-safe.
    timeline.ts     Timeline model: dated items + calendar events grouped by week, plus "no deadline". Renderer-safe.
    nav.ts          Sidebar model: pinned pages vs the "More" menu, saved pin order. Renderer-safe.
    recap.ts        Weekly recap model: completions in a week by project › milestone, streaks, tracked time, Markdown. Renderer-safe.
    countdown.ts    Countdown types, status from a subtree (readiness, parts, next items, days left), celebration rule. Renderer-safe.
    countdown-repository.ts  CountdownRepository: countdowns table reads/writes and rules, statuses from the full tree
    up-next.ts      Up Next types, planning-helper suggestions, Tasks-page Focus/collapse helpers. Renderer-safe.
    up-next-repository.ts  UpNextRepository: the ordered `up_next` list (get/set/add/remove) + suggestions
    now.ts          Now page types (state, session, summary, undo), app_settings keys, summary text. Renderer-safe.
    now-repository.ts  NowRepository: Done → Next, Skip, Back, work sessions, the timer following Now
    schema.ts       Migrations, keyed off PRAGMA user_version
    connection.ts   openDatabase(), defaultDbPath() (WAL + busy_timeout for multi-process use)
    repository.ts   TaskRepository: all reads/writes and business rules
    assets.ts       AssetRepository: AI asset library roots, index, search, metadata (Phase 3)
    asset-scan.ts   Read-only folder walker + image header reader; enforces the "Explicit" block
    asset-import.ts Prompt auto-import from sidecars/logs (shots_log.jsonl, *_job.json, <stem>.txt)
    watch-feed.ts   Watch List: parse channel URL/@handle, resolve channel id, fetch + parse YouTube RSS
    watch-patreon.ts     Watch List: Patreon RSS 2.0 feed (link validation, parse, fetch; errors never echo the link)
    watch-match.ts       Watch List: pure Patreon <-> YouTube episode matching (normalized title + date)
    watch-secrets.ts     Watch List: private links (Patreon RSS) in watch-secrets.json next to the DB
    ideas.ts        IdeaRepository: Idea Vault reads/writes, Inbox sorting, images, turn into task
    markdown.ts     Safe Markdown -> block/inline tree (no HTML) for idea bodies. Renderer-safe.
    time.ts         TimeRepository: timer, time entries, reports, CSV, Clockify import; trackedSecondsByTask()
    clockify.ts     Clockify Detailed-report reader: CSV parser, minimal .xlsx reader, rows -> entries
    watch-repository.ts  WatchRepository: Watch List reads/writes and rules (+ async feed checks, catch-up
                         backfill, summary queue rows, summary settings and spending)
    watch-youtube.ts     Watch List: captions -> transcript (yt-dlp if installed, else the watch page's caption
                         track), video details and channel uploads list (for backfill)
    watch-summary.ts     Watch List: pure summarizer (transcript text, chunking, prompts, JSON schema, cost
                         estimate) over a SummaryClient interface
    watch-summarizer.ts  Watch List: WatchSummarizer, the background summary queue (cap, retries, progress)
    watch-anthropic.ts   Watch List: the real SummaryClient (@anthropic-ai/sdk). NOT exported from index.ts
    watch-keystore.ts    Watch List: Anthropic API key in Windows Credential Manager (PowerShell + advapi32)
    index.ts        Public entry point (Node-only: pulls in node:sqlite)
  shared/website/   Read-only togetherforge.net taskboard (Supabase) — NO Electron or React imports
    model.ts        Types + refresh constants. Renderer-safe.
    taskboard.ts    Pure: config validation (public key only), PostgREST GET paths, buildTaskboard()
    service.ts      WebsiteTaskboardService: config + cache files, GET-only fetch, rate limit, offline
    index.ts        Public entry point (Node-only: node:fs)
  shared/calendar/  Read-only Google Calendar / iCal feeds (Node-only; see "Calendar" below)
    ical.ts         Pure iCal parser + occurrence expansion (RRULE, EXDATE, RECURRENCE-ID, TZID, all-day)
    service.ts      CalendarService: feed config, download + cache, getEvents(from, to)
  shared/email/     Read-only Gmail over IMAP (Email page) — NO Electron or React imports
    model.ts        Types, tabs (Gmail categories + X-GM-RAW queries), gmailUrl(), filterEmails(). Renderer-safe.
    sanitize.ts     sanitizeEmailHtml(), emailSrcDoc() (CSP for the sandboxed iframe). Renderer-safe.
    imap.ts         Minimal IMAP client (node:tls) with a read-only command guard (assertReadOnly)
    mime.ts         Encoded words, QP/base64, charsets, ENVELOPE / BODYSTRUCTURE, HTML -> text
    credentials.ts  DpapiCredentialStore (Windows DPAPI via PowerShell) / MemoryCredentialStore (tests)
    service.ts      EmailService: account test/save/remove, sync into the SQLite cache, getMessage (live)
    index.ts        Public entry point (Node-only)
  shared/money/     Money (personal finances) — NO Electron or React imports; Node-only except model.ts
    model.ts        Types, constants, pure helpers (normalizeSource, formatCents, weekStart). Renderer-safe.
    store.ts        Encrypted money file: AES-256-GCM over gzipped JSON, atomic write; defaultMoneyPath()
    secrets.ts      SecretStore: Windows Credential Manager via PowerShell P/Invoke (+ MemorySecretStore for tests)
    simplefin.ts    SimpleFIN Bridge client: setup token claim, GET /accounts, parsing, Relay filter, scrub()
    csv.ts          Bank CSV parsing: Wells Fargo, BECU, generic header-based
    repository.ts   MoneyRepository: in-memory SQLite + all money rules (accounts, rules, Sort, summaries)
    service.ts      MoneyService: open/decrypt, connect, refresh throttling, CSV import, reset
    ai-access.ts    The off-by-default "Claude may read money summaries" switch + the summary itself
    index.ts        Public entry point (Node-only)
  shared/review/    Review & Merge page (Forge #160) — NO Electron or React imports
    model.ts        Types. Renderer-safe.
    report.ts       Pure: parse the /next-task hand-back report note; CLAUDE.md verification commands
    git.ts          `git -C <repo> …` helpers (argument lists, no shell) + runCommand() for checks
    service.ts      ReviewService: list items in Review, branch status, merge plan, merge, undo, follow-ups
    index.ts        Public entry point (Node-only)
  shared/update/    Versions + "A newer Forge Desk is ready" (Forge #175) — NO Electron or React imports
    model.ts        Types (UpdateStatus, VersionBump, …), installerFileName(). Renderer-safe.
    version.ts      Pure semver: parseSemver, compareVersions, isNewer, bumpMinor. Renderer-safe.
    package-version.ts  Read/rewrite package.json + package-lock.json versions (format kept); bumpRepoVersion()
    service.ts      UpdateService: checkout's base-branch version vs the running app; rebuild (`npm run dist`)
    index.ts        Public entry point (Node-only)
  shared/brief/     The Brief ("Since you were last here") — NO Electron or React imports
    model.ts        Types, timeAgo(), briefToText(). Renderer-safe.
    cards.ts        One BriefCardProvider per card + BRIEF_CARDS (page order). Add new cards here.
    service.ts      BriefService: builds the cards, last visit in app_settings (`brief.lastSeenAt`)
    index.ts        Public entry point (Node-only)
  mcp/server.ts     MCP server (stdio). Thin wrappers over TaskRepository / AssetRepository / WatchRepository /
                    CountdownRepository / UpNextRepository / NowRepository / IdeaRepository / TimeRepository / WebsiteTaskboardService /
                    CalendarService / EmailService / MoneyService / BriefService (tool list below;
                    get_money_summary only if enabled)
  main/             Electron main process: window, IPC handlers -> repositories, external-change watcher,
                    Watch List feed timer, email sync timer, Money IPC + auto-refresh timer; assets.ts =
                    forge-asset:// protocol, thumbnail cache, asset file watcher, asset IPC
  preload/          contextBridge exposing a typed `window.forge` API
  renderer/         React UI (sidebar with pinned pages + More, Now, Brief (landing page), Up Next, Tasks tree, Today screen, Board, Timeline, Completed archive, AI Assets,
                    Website page, Watch List, Email, Money, Review page, Recap, Countdown, Idea Vault, Time page, focus mode, Settings (calendars), detail panel)
scripts/            Node scripts run directly with Node's type stripping: tests (*-smoke.ts), queue.ts
                    (the /work-queue runner), install-commands.ts, make-icon.py
tools/claude-code/  Source of the user-level /next-task and /work-queue commands (installed to
                    ~/.claude/commands by `npm run install:commands`, which also fills in {{FORGE_DESK}}
                    with this repo's path; there are deliberately no project-level copies)
tools/shortcuts/    Workday/Weekend desktop shortcuts: launch.ps1 (the launcher), install-shortcuts.ps1,
                    workday.ico / weekend.ico (made by scripts/make-shortcut-icons.py from build/icon.png)
build/              App icon: icon-source.png (original art), icon.png (1024, transparent corners),
                    icon.ico (16/24/32/48/64/128/256). Also electron-builder's buildResources dir.
electron-builder.yml  Windows installer config (NSIS, per-user) — `npm run dist`
```

**App icon:** the main process imports `build/icon.ico?asset` (electron-vite copies it into `out/main/chunks`) and passes it as the `BrowserWindow` icon, which Windows also uses for the taskbar. The sidebar logo imports `build/icon.png`, and the installer, uninstaller and installed `.exe` use `build/icon.ico`, so there is one logo everywhere. To change the art, replace `build/icon-source.png` and run `python scripts/make-icon.py build/icon-source.png build` (needs Pillow). The script flood-fills the black background from the corners to make it transparent, softens the edge, and writes `icon.png` and the multi-size `icon.ico`.

## Conventions

- **Runtime npm dependencies of the main process must be bundled** (the installer ships no `node_modules`): `@anthropic-ai/sdk` is listed in `electron.vite.config.ts` › `main.build.externalizeDeps.exclude`. Add any new one there too.
- **All business rules live in `TaskRepository`** (assets: `AssetRepository`; Watch List: `WatchRepository`; countdowns: `CountdownRepository`; Up Next: `UpNextRepository`; Now page: `NowRepository`; Idea Vault: `IdeaRepository`; time tracking: `TimeRepository`), never in IPC handlers or UI. The app and the MCP server must behave identically, so anything both need goes in `src/shared/db`.
- `src/shared/db` uses only erasable TypeScript (no enums, no parameter properties, no namespaces) and `.ts` extensions on relative imports, so it runs directly under `node` with type stripping as well as through Vite.
- The renderer may import **only** `db/model.ts`, `db/dates.ts`, `db/board.ts`, `db/timeline.ts`, `db/nav.ts`, `db/recap.ts`, `db/countdown.ts`, `db/up-next.ts`, `db/now.ts`, `db/markdown.ts`, `website/model.ts`, `email/model.ts`, `email/sanitize.ts`, `money/model.ts`, `review/model.ts`, `update/model.ts`, `update/version.ts` and `brief/model.ts` from shared (types/pure helpers; each must also be listed in `tsconfig.web.json`). Never import an `index.ts`, `repository.ts`, `assets.ts` or `service.ts`, or anything in `shared/calendar`, into renderer code.
- Calendar rules live in `CalendarService` (`src/shared/calendar`), the calendar counterpart of `TaskRepository`; the main process and the MCP server only wrap it.
- `src/shared/website` and `src/shared/brief` follow the same erasable-TypeScript / `.ts`-import rules. The website module is **strictly read-only** towards the site: GET requests to `/rest/v1/` only, `apikey` header only (no Bearer), and only a public anon / `sb_publishable_` key is accepted.
- `src/shared/email` follows the same rules and is **strictly read-only** towards Gmail: `ImapClient.command()` runs `assertReadOnly()` on every command (only CAPABILITY / LOGIN / LIST / EXAMINE / UID SEARCH / UID FETCH with `BODY.PEEK` / NOOP / LOGOUT; never SELECT, STORE, COPY, MOVE, EXPUNGE, APPEND, CREATE, DELETE, RENAME, CLOSE, non-PEEK `BODY[]` or `RFC822`). The address + app password live only in the DPAPI file, never in the DB, logs, errors or (after saving) the renderer.
- `src/shared/money` follows the same rules, plus the Money security rules in Phase 1.13 (read-only towards the bank, secrets only in Credential Manager, money data only in the encrypted file, no MCP access unless switched on). Money business rules live in `MoneyRepository`.
- Deadlines are local calendar dates stored as `YYYY-MM-DD` text. Timestamps (`created_at`, etc.) are ISO strings.
- Schema changes: append a new migration to `schema.ts`; never edit a shipped one.
- **Versions (Forge #175):** don't change `version` in package.json on a task branch. Merging from the Review page bumps the semver-minor version (package.json + package-lock.json, amended into the merge commit), which is what tells the installed app a newer build is ready. **In every /next-task hand-back report for this repo**, add this point under "Needs your attention": "Merge from the Review page so the version gets its minor bump (if merging by hand, bump the minor version in package.json and package-lock.json in the merge commit), then rebuild and install from the banner in the installed app." Write it without backticks: backticked npm commands there become follow-up buttons on the Review page.

## Data model

Single `tasks` table, self-referencing via `parent_id` (cascade delete).

| Level | Index | Parent must be |
|---|---|---|
| vision | 0 | none (root) |
| project | 1 | vision |
| milestone | 2 | project |
| task | 3 | milestone |
| microtask | 4 | task (leaf; cannot have children) |

Every item has: `title`, `description`, `status` (`todo` / `in_progress` / `blocked` / `review` / `done`; `review` = work finished, waiting for the user to check it, still counts as open), `deadline` (nullable date), `priority` (`low` / `medium` / `high` / `urgent`), `recurrence` (nullable: `daily` / `weekdays` / `weekly`), `assignee` (`me` default / `claude-code` / `claude`), `repo_path` (projects only, nullable: the project's local git repo, used by `/next-task`; matched with `normalizeRepoPath()` — slashes, case, trailing slash and Git Bash `/e/...` form are ignored — and unique across projects), `daily_minimum` (milestones/tasks only, nullable integer 1–100) and `finish_by` (milestones/tasks only, nullable date) for daily-minimum goals (see below), plus `sort_order`, `created_at`, `updated_at`, `completed_at`.

`task_completions` (task_id → tasks, cascade delete; `occurrence_date`, `completed_at`) logs each completed occurrence of a recurring task.

`task_notes` (task_id → tasks, cascade delete; `created_at`, `author` (same values as assignee), `text`) is an **append-only** log per item: `addNote` / `listNotes` only, and triggers reject UPDATE and DELETE except the cascade when the item itself is deleted.

**Migrations:** `migrate()` turns foreign keys off while migrations run (so a migration can rebuild a table — SQLite can't alter a CHECK), runs `foreign_key_check` before each commit, and re-reads `user_version` under the write lock because the app and the MCP server may start at the same time. Migration 3 rebuilds `tasks` this way; migration 4 adds `repo_path`; migration 5 adds `queue_state`; migration 6 adds `daily_minimum` and `finish_by`; migration 7 adds the asset library tables (`app_settings`, `asset_roots`, `assets`, `asset_tags`); migration 8 adds `watch_channels` / `watch_videos` (and seeds the Based Camp channel); 9 = email cache (`email_messages`, `email_category_messages`, `email_categories`, `email_sync`); 10 = Watch List Patreon columns; 11 = `countdowns` (seeds "Go Public"); 12 = Idea Vault (`ideas`, `idea_tags`, `idea_images`); 13 = `time_entries`; 14 = Watch List summaries (`watch_channels.mode`, `watch_summaries`, `watch_api_usage`); 15 = `up_next` (Forge #176; has a `present` check).

Migrations 6–14 were written on parallel review branches and renumbered when they were combined: 6–8 were each "migration 6" (#142, #63, #144; integration branch Forge #148), 9–14 were each "migration 9" (#147 email, #151 Patreon, #163 countdowns, #164 Idea Vault, #165 time) or "9 + 10" (#166 = Patreon + summaries) (second integration branch, Forge #170). A DB opened with one of those branches has that branch's `user_version` (6, 9 or 10) but only its own schema, so migrations 6–14 carry a `present(db)` check (their tables/columns exist) and `nextMigration()` runs one whenever its schema is missing, **even below `user_version`**, and skips one (just moving `user_version` past it) when its schema is already there. Migrations 1–5 trust `user_version`. `test:db` upgrades every branch's DB shape (v5, the three v6 variants, v7, v8, the five v9 variants and #166's v10) and checks data and seeds survive. A new migration that is written while other branches are open should get a `present` check too.

`queue_state` is a single row (id 1) for the `/work-queue` runner: `status` (`running` = on a task, `idle` = waiting, `paused`, `stopped`), `paused` (pause requested; takes effect between tasks), `current_task_id`, `started_at`, `ends_at`, `heartbeat_at`, `stopped_reason`, `blocked_streak`. `getQueueStatus()` derives `alive`: not stopped and a heartbeat within `QUEUE_STALE_SECONDS` (150s) while waiting/paused, or `QUEUE_STALE_RUNNING_SECONDS` (4h) while on a task (a subagent is working and can't heartbeat).

**Progress roll-up:** a leaf is 100% if `done`, else 0%. A parent's progress is the average of its children's progress (recursively). Computed in `repository.ts` (`getTree`) on the **full** tree, so filtered views show the same numbers.

**Views (`getTree({ rootId, view, assignee })`):** `assignee` keeps only that person's items, ancestors as context. `view`:
- `active` (Tasks page) — never shows done items. A done item appears only as greyed context (`isContext`) if it still has open descendants.
- `completed` (Completed page) — done items plus recurring tasks that have logged completions (with `completions[]`), in their original hierarchy; open ancestors are included as greyed context.
- `all` — everything (default; MCP `list_tasks`).

**Completing and reopening:**
- Completing a normal item sets `done` + `completed_at` (optionally cascading to descendants); it moves from the Tasks tree to the Completed archive.
- Reopening (`reopenTask`, or any status change from `done` to something else) also reopens its **done ancestors**, so the item reappears in the active tree under its original parents. Descendants stay as they are.

**Recurring tasks:**
- Only `task` and `microtask` levels may repeat. Setting a recurrence without a deadline makes the first occurrence due today (next weekday for `weekdays`).
- Completing one (`completeTask`, or `updateTask` with `status: 'done'`) inserts a `task_completions` row, resets the task and its sub-items to `todo`, and moves the deadline to `nextOccurrence()` in `dates.ts`. That steps forward by the rule until the date is after today, so a missed streak isn't immediately overdue again, and weekly keeps the same weekday. A recurring task never stays `done`. To end it, set `recurrence: null` and then complete it.
- It shows on Today by its current deadline like any other item.

**Daily-minimum goals ("Today's N"):** a milestone or task with `daily_minimum` = N is a goal; open goals appear in `TodayView.goals` (Today screen section "Daily minimums", MCP `get_today`), computed in `TaskRepository.goalStatuses()` from the tree — there is no extra table:
- The goal's items are its **leaf** descendants in tree order (sort_order). Recurring items and their checklists are skipped (they never stay done) and stay on the normal Today lists.
- **Today's N** = leaves completed today + the next open leaves, topped up to N. Doing more today earns no credit for tomorrow, and missed days never pile up: every day asks for N again. Days are local dates (`completed_at` converted to the local calendar day), so reopening an item drops it from its day's count.
- `streak` = consecutive days with ≥ N leaves completed, ending today if met, else yesterday (today isn't over, so it doesn't break yet). `remaining`/`total` count open/all leaves.
- `projectedFinish`: today's unfilled slots (N − done today) count first, then N per day — i.e. today + ceil(remaining / N), less a day when today's minimum isn't met yet. If `finish_by` is set and the projection is later, `behind` is true and `requiredPace` = ceil((remaining + done today) / days left including today), or null once the date has passed.
- Items under a goal (any depth, except recurring ones) are left out of overdue / due today / upcoming, so nothing shows twice.

`watch_channels` (`channel_id` = YouTube `UC…` id, unique; `title`, `url`, `hide_shorts` (default 1), `added_at`, `last_checked_at` (last *successful* check), `last_error`) and `watch_videos` (`video_id` = YouTube id, primary key; `channel_id` → watch_channels.channel_id, cascade delete; `title`, `description`, `url`, `thumbnail_url`, `published_at` (ISO, normalized with `toISOString`), `is_short` (feed link is `/shorts/`), `status` `seen` / `unwatched` / `watched`, `first_seen_at`, `watched_at`). Migration 10 adds `watch_channels.patreon_added_at` (non-null = a Patreon feed is linked; "starts empty" for Patreon), `patreon_last_checked_at`, `patreon_last_error`, and `watch_videos.source` (`youtube` / `patreon`; Patreon ids are `patreon:<guid>`), `media` (Patreon enclosure kind: `audio` / `video`), `match_video_id` + `match_sure` (a Patreon episode's YouTube twin). The Patreon RSS link itself is **never** in the DB. See Phase 1.11.

`up_next` (`task_id` → tasks, primary key, cascade delete; `position` 0 = Now, always 0..n-1 after a write; `added_at`). See **Up Next** below.

`countdowns` (`title`, `root_id` → tasks, cascade delete: the tracked item, any level but micro-task; `target_date` nullable date; `sort_order`, `created_at`, `updated_at`). See **Countdowns** below.

`ideas` (`title` (non-empty), `body` (Markdown), `status` `raw` / `exploring` / `approved` / `parked`, `project_id` → tasks (a project; `ON DELETE SET NULL`), `inbox` (1 = unsorted, default), `task_id` → tasks (the task made with Turn into task; `ON DELETE SET NULL`), `added_by` (same values as assignee), `created_at`, `updated_at`), `idea_tags` (lower-cased, cascade) and `idea_images` (`name`, `mime`, `data` BLOB, cascade). See Idea Vault below.

`time_entries` (`task_id` → tasks, **`ON DELETE SET NULL`** so a deleted item's hours stay in reports as "(deleted item)"; `started_at` / `ended_at` ISO instants, `ended_at` NULL = the running timer, at most one (partial unique index `idx_time_running`); `note`; `source` `timer` / `manual` / `clockify`; `import_project` / `import_client` / `import_task` = Clockify labels; `import_key` unique, for re-import dedupe). See Phase 1.15.

Migration 14 (Forge #166, see Phase 1.16): `watch_channels.mode` (`watch` default / `summarize`); `watch_summaries` (`video_id` → watch_videos, cascade delete; `status` `pending` / `done` / `no_transcript` / `failed`, `attempts`, `next_attempt_at`, `last_error`, `tldr`, `key_points` + `moments` (JSON arrays; moments are `{ seconds, label }`), `duration_seconds`, `transcript_source`, `model`, `cost_usd` (all of this video's API calls), `queued_at`, `summarized_at`); `watch_api_usage` (one row per Anthropic API call: `at`, `video_id` (no FK, so spending survives removing a channel), `model`, tokens, `cost_usd`), which the monthly cap sums. Summary settings are `app_settings` keys `watch.summaryModel`, `watch.monthlyCapUsd`, `watch.capHitMonth`. The Anthropic API key is **never** in the DB.

**Database location:** `%APPDATA%\ForgeDesk\forge-desk.db` by default; override with the `FORGE_DESK_DB` environment variable (use this for tests and for pointing the MCP server at the same file).

## Roadmap

### Phase 1 — Task hierarchy + Today screen (done)
- Dark-themed app shell with sidebar navigation
- Nested Vision → Project → Milestone → Task → Micro-task hierarchy with title, description, status, deadline, priority
- Collapsible tree view with progress bars rolled up from children; create / edit / move / delete / complete
- Today screen: overdue, due today, and next 7 days (excluding done items)

### Daily minimums (done)
- Goal on a milestone or task: Daily minimum (N/day) and optional Finish by, in the detail panel; MCP `create_task` / `update_task` (`daily_minimum`, `finish_by`), shown by `get_task`
- Today screen "Daily minimums" section at the top: per goal, "Today's N" with checkboxes, "x of N done today", streak, items left, projected finish, and a gentle pace hint when behind `finish_by`. Rules in **Data model › Daily-minimum goals**

### Phase 1.5 — MCP server (done)
A stdio MCP server (`src/mcp/server.ts`, `@modelcontextprotocol/sdk` + `zod`) so Claude can manage the task board. It imports `src/shared/db` and opens the **same SQLite file** as the app (`%APPDATA%\ForgeDesk\forge-desk.db`, or `FORGE_DESK_DB`).

Tools (thin wrappers over `TaskRepository` — no logic of their own; tool args are snake_case):
- `list_tasks` — flat list filtered by parent_id / level / status / due_before / include_done / assignee / under_id (descendants at any depth) / repo_path (the project linked to a repo), or `tree: true` (optionally `root_id`, `view: all|active|completed`) for the nested tree with progress
- `get_task` — one item with progress, its ancestors, its subtree, its notes and its completion log (`repo.getTaskDetail`)
- `create_task` — title, parent_id, level, description, status, deadline, priority, recurrence, assignee, repo_path (projects), daily_minimum / finish_by (milestones/tasks)
- `update_task` — patch title / description / status / deadline / priority / recurrence (null stops repeating) / assignee / repo_path (projects; null clears) / daily_minimum / finish_by (null clears)
- `add_note` — append a note (author defaults to the server's agent, `FORGE_DESK_AGENT`, else `claude`)
- `list_notes` — an item's notes, oldest first
- `move_task` — new_parent_id and/or index (validated against level rules)
- `complete_task` — mark done, optionally `cascade` to descendants; on a recurring task, logs the occurrence and returns it with the next deadline
- `get_today` — overdue / due today / next N days (same query as the Today screen), `weekTime` (time tracked this week), plus `goals`: each daily-minimum goal's today items, done count, streak, remaining, projected finish, behind / required pace
- `get_weekly_recap` — everything completed in the week (Mon–Sun) containing `date` (default this week): totals by level and day, projects › milestones › items, highlights (finished milestones/projects), daily-minimum streaks, `time` (tracked that week: total, per project › milestone), plus `markdown` (same text as the app's Copy as text)
- `get_watch_list` — Watch List: unwatched videos (newest first), the Read list (`toRead`: Summarize channels' videos with a short summary: status, tldr, keyPoints, durationSeconds, plus moments unless `include_descriptions: false`), recently watched / read, followed channels (with `mode`), `summaries` (model, cap, spending); `include_descriptions: false` for a short answer
- `mark_watched` — `video_ids` → watched (`unwatched: true` puts them back)
- `get_calendar_events` — Matt's calendar occurrences between `from` and `to` (default today + 6 days), see "Calendar" below
- `get_up_next` — the Up Next list in order with paths: `now` (= items[0], the Now page's card), `next`, `remaining`, `session` (the Now page's work session, null in plan mode), `lastSessionSummary`, `autoTimer`; `include_suggestions: true` adds planning candidates with their reasons
- `complete_current` — Done → Next in one step ("I'm done, what's next?"): completes Now (optional `cascade`), stops its timer, returns `completed` plus the same fields as `get_up_next` (the new Now); in a running session the next item's timer starts. Refused when Up Next is empty
- `set_up_next` — replace the list with ordered `ids` (empty clears it); `add_to_up_next` — `id`, optional `position` (0 = Now, default the end; moves it if already there); `remove_from_up_next` — `id`
- `get_countdowns` — every countdown with readiness %, per-part breakdown, next items, target date and `daysLeft`
- `set_countdown` — with `id`: update title / target_date (null clears) / root_id, or `delete: true`; without `id`: create one tracking `root_id`
- `add_idea` — save an idea (title, Markdown body, tags, project_id, status, inbox (default true)); `added_by` = the server's agent
- `list_ideas` — search/filter ideas (text / tag / project_id (null = none) / status / inbox / limit (default 50) / offset), newest first, with `total`
- `update_idea` — patch title / body / tags (or add_tags / remove_tags) / project_id / status / inbox
- `get_queue_status` — the `/work-queue` runner: status, current task, heartbeat age, `alive`, end time, stop reason
- `list_emails` — read-only Gmail from the cache: `category` (primary default / promotions / social / updates / forums / starred / important), `unread_only`, `limit` (20), `refresh`; syncs first when the cache is older than 5 min; also per-tab unread/total counts, `configured`, `offline`
- `get_email` — one message by id (from `list_emails`): plain-text body (`max_chars`, default 20000), to/cc, attachments, Gmail link; fetched with BODY.PEEK so it stays unread
- `get_website_taskboard` — read-only togetherforge.net taskboard: summary, per-project/category progress, recent activity, open tasks (`refresh`, `recent_limit`, `open_task_limit`); see Phase 1.10
- `get_brief` — the Brief (same cards as the app's landing page) since the last visit, or `since`; `text` is a plain-text version; read-only unless `mark_seen: true` (records a visit, like "Mark all seen")
- `start_timer` — start the time-tracking timer on an item (`task_id`, optional `note`); stops any other running timer
- `stop_timer` — stop it (returns the finished entry); `peek: true` just returns the running timer
- `get_time_report` — time in a range (default this week, by day): total, buckets (`group_by` day/week/month), project › milestone › task rows, imported Clockify groups, running timer; `project_id`, `include_entries`
- `set_queue_paused` — pause/resume the runner (takes effect between tasks; can't start a stopped one)
- `search_assets` — search the AI asset library (text / kind / folder / tag / project_id / from / to / sort / limit / offset; `rescan: true` refreshes the index from disk first)
- `update_asset` — set tags (or add_tags / remove_tags), prompt, tool, project_id (a project-level item; null unlinks), notes
- `get_money_summary` — **only registered when Money › Settings › "Let Claude read money summaries" is on (off by default)**; read-only balances, totals, spending by category, loans, uncategorized count. No transactions. See Phase 1.13

How it fits together:
- Runs as TypeScript directly (`node src/mcp/server.ts`, Node >= 22.18 type stripping) — no build step. `src/mcp/package.json` marks it ESM.
- stdout is the MCP channel: the server must only log to **stderr**.
- DB is in WAL mode with `busy_timeout`, so the app and the server can write concurrently. The app polls `PRAGMA data_version` and refreshes when the server writes, so Claude's edits show up live.
- New tool? Put the logic in `TaskRepository` first, then add a wrapper here, and cover it in `scripts/mcp-smoke.ts`.

Registration:
- Claude Code: **user scope**, so it's available in every repo (`claude mcp add --scope user forge-desk -e FORGE_DESK_AGENT=claude-code -- node E:/Coding/Forge_Desk/src/mcp/server.ts`; stored in `~/.claude.json`). There is deliberately **no `.mcp.json`** in this repo: a same-named project entry would shadow the user one here and give two configs to keep in sync. `FORGE_DESK_AGENT` makes Claude Code's notes show as "Claude Code". The server runs from this checkout, so it uses whatever branch is checked out here.
- Claude Desktop: add to `%APPDATA%\Claude\claude_desktop_config.json`:
  ```json
  { "mcpServers": { "forge-desk": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["E:\\Coding\\Forge_Desk\\src\\mcp\\server.ts"] } } }
  ```

### Phase 1.6 — Completed archive + recurring tasks (done)
- Tasks tree and Today never show done items; sidebar **Completed** page shows them in their original hierarchy with greyed open ancestors, completion dates, and Reopen
- Recurring tasks (daily / weekdays / weekly) on task and micro-task levels: completing logs the occurrence to the archive and rolls the deadline forward; exposed via MCP `create_task` / `update_task`
- Schema migration 2: `tasks.recurrence`, `task_completions`

### Phase 1.7 — Claude Code handoff (done)
Queue work for Claude Code from the app, have it built on a branch, review the result.
1. In Forge Desk, create an item, set **Assignee: Claude Code**, write the spec in the description (and notes).
2. In Claude Code, in the project's repo (see Phase 1.8), run **`/next-task`** (or `/next-task <id>`). It needs the `forge-desk` MCP server enabled and a clean working tree. It picks the highest-priority `todo` item assigned to `claude-code` (then earliest deadline, then lowest id), sets it `in_progress`, implements it on `claude/task-<id>-<slug>` from `main`, runs the repo's verification commands from its CLAUDE.md (here: the **Verification commands** line under Commands), commits (no push or merge), adds a report note (what was built, branch and commit, how to test, what needs the user), and sets the status to `review`. If the spec is unclear or the checks keep failing, it adds a note and sets the status to `blocked` instead. If nothing is queued, it says so and stops.
3. Review the branch on the **Review** page (Phase 1.14): merge it, send it back with a note, or mark it done.

Data/UI: `assignee` field and filter (Tasks page), `review` status, append-only notes in the detail panel; MCP `add_note` / `list_notes` and `assignee` on create/update/list.

### Installer (done)
`npm run dist` builds `dist/Forge-Desk-Setup-<version>.exe` with electron-builder (`electron-builder.yml`):
- Assisted NSIS installer, **per-user** (no admin): installs to `%LOCALAPPDATA%\Programs\Forge Desk`, with a desktop shortcut and a Start menu entry. The app, installer and uninstaller all use `build/icon.ico`. Apps & features lists it for uninstalling.
- The installed app uses the same database as dev and the MCP server (`%APPDATA%\ForgeDesk\forge-desk.db`, via `defaultDbPath()`). Install and uninstall never touch it.
- Only `out/**` and `package.json` ship (`!node_modules/**`): the main and preload bundles need only Electron and Node built-ins, and React is compiled into the renderer bundle. The main process's one runtime npm dependency, `@anthropic-ai/sdk` (Watch List summaries), is bundled into `out/main` (`externalizeDeps.exclude` in `electron.vite.config.ts`), so the exclusion still holds; bundle any new one the same way, or remove the exclusion.
- `electronDist` reuses `node_modules/electron/dist`, so builds don't re-download Electron.
- **Updating:** merging from the Review page bumps the minor version; the installed app then shows "A newer Forge Desk is ready" and its button runs `npm run dist` in the checkout and starts the new Setup exe (see **Versions + rebuild notice** below). By hand: bump `version`, run `npm run dist`, run the new Setup exe over the old install. The same `appId` makes it an in-place upgrade. There is no download/auto-update.
- Unsigned: Windows SmartScreen shows "Windows protected your PC" on first run; click *More info › Run anyway*.

### Phase 1.8 — /next-task in every repo (done)
- `/next-task` is a **user-level** command (`~/.claude/commands/next-task.md`, source `tools/claude-code/next-task.md`, install with `npm run install:next-task`), and the `forge-desk` MCP server is registered at user scope, so it works in any repo.
- It's **repo-aware**: it resolves `git rev-parse --show-toplevel` to the project whose **Repo path** matches (`list_tasks { repo_path }`), and only picks `todo` claude-code items under that project (`list_tasks { under_id }`). If no project is linked, it says so and stops. It branches from the repo's base branch (`origin/HEAD`, else `main`, else `master`).
- It's **generic**: build/test commands come from the repo's CLAUDE.md. If a repo has no CLAUDE.md, or the file names no verification commands, it notes that on the item and sets it `blocked` without creating a branch.
- **`[setup]` exception:** an item whose title starts with `[setup]` runs even in a repo with no CLAUDE.md, because its job is to create one. It must not guess build/test commands: it discovers them from `package.json`, README, `AGENTS.md` etc., runs only read-only checks (no installs, builds or tests), and commits just the new CLAUDE.md on its task branch. The rule is in `tools/claude-code/next-task.md` (so `/work-queue` subagents get it via `queue.ts brief`) and repeated in the `/work-queue` subagent prompt; `test:queue` checks both and that the runner hands out a `[setup]` task in a repo without CLAUDE.md.
- Link a project: select it in Forge Desk and fill in **Repo path** (detail panel, projects only), or `update_task { id, repo_path }`. The Forge Desk project is linked to `E:\Coding\Forge_Desk`.
- Test commands from other repos aren't pre-approved in the command, so Claude Code asks permission the first time it runs them in a repo.

### Phase 1.9 — Work queue mode (done)
Matt talks only to Claude in chat; Claude queues tasks (assignee `claude-code`, under a project with a Repo path); a Claude Code session running **`/work-queue [hours]`** (default 4, max 16) picks them up.
- Start it from a folder that contains every linked repo (`E:\Coding`), e.g. `claude --remote-control "Work queue"` there, then `/work-queue`.
- **Runner script** `scripts/queue.ts` does the cheap, deterministic part. `start` refuses if another runner is alive. `wait` polls every 30s, heartbeats and respects pause and the time limit. It returns as soon as a task is ready, after ~9 min (Claude Code's 10-min Bash limit) with `keep-waiting`, or with `stopped`. `done <id>` updates the blocked streak and says whether to stop. If the task was left `todo`/`in_progress` (the subagent crashed or was denied a tool), it blocks the task with a note first, so it isn't handed out again in a loop. `brief` prints `tools/claude-code/next-task.md` for the task subagents. They get the procedure through the already-approved runner command and never need to read `~/.claude`, which is outside the session folder. Pick order = `repo.nextQueueTask()`: highest-priority `todo` claude-code item under any open project with a repo_path (then earliest deadline, then id).
- **Context budget for long runs:** idle time costs the dispatcher one `Q wait` call per ~9 min, each returning one short JSON line (`keep-waiting`) with no commentary, so a fully idle 16-hour run is ~107 wait calls (16 × 60 / 9), roughly 20–30k tokens of context. Each task adds a few short lines plus the subagent's one-paragraph result; the subagent's own work stays in its own context. So 16 hours is safe; if the session ever does compact, the loop state lives in `queue_state`, not in the conversation.
- Before handing out a task, `wait` checks its repo: it must exist, be the git root, sit inside the session's folder, and be clean. Otherwise it blocks the task with a note ("Blocked by /work-queue: …") and moves on.
- **The session is only a dispatcher.** Each task runs in a fresh `general-purpose` subagent that follows the installed `/next-task` procedure for that task id and repo (`git -C`, `cd <repo> && …`), so the session's context stays small. One task at a time; never push or merge.
- **Permissions:** a headless/unattended session can't answer prompts, so the session needs these approved: the `forge-desk` MCP tools, `node <Forge_Desk>/scripts/queue.ts …`, the Agent tool, `git` commands in the repos, each repo's test/build commands, and file edits (`--permission-mode acceptEdits`). A task subagent that is denied a tool reports it; the session then stops with `permission denied: …` rather than failing every task.
- **Desktop shortcuts** (`tools/shortcuts/`, install with `npm run install:shortcuts`): *Forge Workday* and *Forge Weekend* run `launch.ps1 -Mode Workday|Weekend` through `powershell.exe -WindowStyle Hidden`. Both open the Claude desktop app and Forge Desk via their Start-menu AppIDs (`Get-StartApps` by name, `shell:AppsFolder\<id>`), skipping one that's running (the Claude desktop app is told apart from the Claude Code CLI, also `claude.exe`, by its `WindowsApps`/`AnthropicClaude` path). Workday then opens a Windows Terminal tab (`wt -w 0 new-tab -d <WorkDir>`) running `claude --remote-control "Work queue" --permission-mode acceptEdits "/work-queue <Hours>"`, unless `queue.ts status` reports a live runner. Params: `-Hours` (default 16, 1–16), `-WorkDir` (default `E:\Coding`), `-PermissionMode`, `-SessionName`, `-DryRun` (print, launch nothing). Errors go to a message box. Icons: `python scripts/make-shortcut-icons.py build/icon.png tools/shortcuts`.
- Stops at the time limit, after 3 tasks in a row end blocked, or when Matt says stop. Status is in `queue_state`: shown as the sidebar **queue badge** in the app (waiting / working on #id / paused / stopped / not responding), and readable/controllable from chat with `get_queue_status` / `set_queue_paused`.

### Phase 1.10 — Website taskboard (done)
A view-only **Website** sidebar page (and MCP `get_website_taskboard`) showing the togetherforge.net volunteer taskboard, read from the site's Supabase with its **public** URL and anon key, so RLS gives us exactly what any visitor sees. Nothing writes to Supabase. The TFWebsite_2 repo is not touched.
- **Config:** `%APPDATA%\ForgeDesk\website-config.json` (`{ url, anonKey }`, next to the DB, so `FORGE_DESK_DB` moves it too), edited in the page's Settings form. `validateWebsiteConfig` refuses non-https URLs, service-role JWTs (any role other than `anon`) and `sb_secret_` keys. Not in git (and `.gitignore`d just in case).
- **What we read** (`taskboard.ts`): `projects` (id, slug, title); `tasks` (id, project_id, parent_task_id, title, category, difficulty, status, estimated_effort, staff_only, created_at, completed_at) with `board_scope=eq.public&archived_at=is.null`, paged 1000 at a time; `activity_log` (id, project_id, action, target_id, target_title, created_at, `profiles(username)`) for the claim/submit/complete/return actions, newest 60. Never `metadata`, descriptions, claim notes or evidence.
- **Site statuses:** tasks `ToDo` (open) / `InProgress` (claimed) / `InReview` (submitted) / `Completed`. Counts and progress use **work items only**: a task with sub-tasks on the public board (Epic/Mid) is a container and isn't counted. Recent activity is limited to tasks currently on the public board (the site's `activity_log` is world-readable, including Staging rows).
- **Gentle on the site:** `WebsiteTaskboardService` keeps `website-cache.json` (shared by the app and the MCP server). It contacts the site only if the last attempt (success or failure) is ≥ 5 min old; "Refresh now" / `refresh: true` lowers that to 1 min. On failure it returns the last good data with `offline: true` and the error; the page shows an "Offline" banner and "Last updated". The page re-asks every 5 min while open.

### Calendar — Google Calendar via the secret iCal address (done, view-only)
Personal events (appointments etc.) from one or more Google Calendars, read-only.
- **Settings › Calendars** (sidebar *Settings*): paste a calendar's *Secret address in iCal format* (Google Calendar › gear › Settings › the calendar under "Settings for my calendars" › *Integrate calendar*). `https://` and `webcal://` are accepted (`http://` only for localhost, for tests). Rename / remove / *Refresh now*.
- **The address is a secret.** It is stored only in `calendars.json` next to the database (`%APPDATA%\ForgeDesk`; override the folder with `FORGE_DESK_CALENDAR_DIR`), never in the repo or the DB. It never leaves `CalendarService`: the renderer, IPC results, MCP results and stored error messages only get `urlHint` (`calendar.google.com/…/basic.ics`); download errors are built by us and scrubbed of the address. The input is a password field.
- **Cache / offline:** each feed's last good download is kept in `calendar-cache/<id>.json` (raw .ics + `fetchedAt`, `attemptedAt`, `error`). A failed download keeps the old copy and records the error (shown in Settings and in the MCP result). Events are always computed from the cache, so the app and the MCP server (separate processes) see the same data.
- **Refresh:** the main process downloads all feeds on start and every `CALENDAR_REFRESH_MS` (20 min), then sends `calendar:changed` to the renderer. The MCP tool re-downloads first if the cache is older than 20 min.
- **Expansion** (`ical.ts`, pure, only `Intl`): RRULE (DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, COUNT, UNTIL, BYDAY incl. ordinals like `-1FR`, BYMONTHDAY, BYMONTH, BYSETPOS, WKST), EXDATE, RDATE, RECURRENCE-ID overrides (moved or `STATUS:CANCELLED`), cancelled events, all-day and multi-day events, TZID (IANA, Windows names, mozilla-style prefixes), UTC and floating times (X-WR-TIMEZONE). Recurrence is expanded in the event's own wall-clock time and converted per occurrence, so DST is right. Output (`CalendarEvent` in `model.ts`) is in `CALENDAR_TIME_ZONE` = `America/Los_Angeles`: `startDate`/`endDate` (inclusive days), `startTime`/`endTime` (HH:MM, null for all-day), ISO `start`/`end`. Not supported: BYWEEKNO/BYYEARDAY/BYHOUR-style rules, RDATE periods.
- **Today screen:** a *Calendar* section (today and tomorrow, with times) above the task sections, styled as dashed blue rows with no checkbox so events don't look like tasks. With no calendar configured it shows a "Connect Google Calendar" link to Settings.
- **Timeline:** events are listed next to the deadlines (see Phase 2 › Timeline), styled like the Today event rows.
- **MCP `get_calendar_events`** `{ from?, to? }` (≤ 366 days): `{ timeZone, from, to, calendars: [{ name, lastFetchedAt, lastError }], events }`, descriptions trimmed to 500 chars, no feed addresses.

### Phase 1.11 — Watch List (done)
Sidebar **Watch List** page: new videos from followed YouTube channels, kept until marked watched.
- **Source:** the public channel feed `https://www.youtube.com/feeds/videos.xml?channel_id=UC…` (no API key, no sign-in), fetched with global `fetch` in the main process (`watch-feed.ts`; a fake fetch is passed in tests). A channel is added by URL, `@handle`, `/c/` or `/user/` URL, or `UC…` id; handles are resolved by reading the channel page's canonical link / `externalId` (sent with a `CONSENT` cookie so EU consent pages don't get in the way).
- **Starts empty:** a video is `unwatched` only if `published_at > channel.added_at`; older ones are stored as `seen` and never listed. Migration 8 seeds **Based Camp with Simone & Malcolm Collins** (`UCKl1rNF6tE8waTadKDiYKmg`, `@SimoneandMalcolm`, Shorts hidden) with `added_at` = migration time.
- **Rules (`WatchRepository`):** unwatched videos stay until marked watched, even after they drop out of the feed (it only holds the latest 15). Known videos keep their status; their title/description/thumbnail refresh. Shorts of a `hide_shorts` channel are stored but never listed or counted. "Recently watched" = last `WATCH_RECENT_LIMIT` (20) watched, with Undo (`markUnwatched`). Removing a channel deletes its videos.
- **Checking:** the renderer asks for a check when it loads (app start) and on the browser `online` event; the main process re-checks every `WATCH_CHECK_INTERVAL_MINUTES` (45) and on **Check now**. One check at a time (`checkWatchFeeds()` in `src/main/index.ts`). A failing channel (offline, 404) records `last_error` and keeps its list; the page shows a warning until a check succeeds. The main process sends `db:changed` after each check (its own writes don't bump `data_version`).
- **UI (`views/WatchView.tsx`):** cards with thumbnail, title, date, description clamped to 3 lines (Show more), **Mark watched** (toast with Undo); collapsible Recently watched with Undo; **Channels** panel to add (URL/handle + Hide Shorts) / remove channels and toggle Hide Shorts. Links open in the default browser through the window-open handler. Sidebar badge = unwatched count. CSP allows `img-src https://*.ytimg.com` for thumbnails.
- **MCP:** `get_watch_list`, `mark_watched`. The MCP server doesn't fetch feeds or summarize; it reads what the app last stored (summaries included, see Phase 1.16).
- **Patreon (second source, YouTube preferred; Forge #151):** a channel can have the member's private Patreon RSS link (Patreon › Membership › "Get RSS link", podcast-style RSS 2.0), pasted in **Channels › Add Patreon RSS link** (masked field). Based Camp posts weekday shows on YouTube and weekend shows on Patreon.
  - **The link is a password.** It's validated (https, `*.patreon.com`), fetched once to prove it works, then stored only in `watch-secrets.json` next to the DB (`%APPDATA%\ForgeDesk`, or the folder of `FORGE_DESK_DB`; `.gitignore`d) by `FileWatchSecrets`. It never goes into the DB, IPC responses, MCP output, logs or error messages (`fetchPatreonFeed` builds its own messages: "Couldn't reach Patreon (CODE)", "Patreon answered 401: the RSS link may have expired…"). Only the main process passes a secret store to `WatchRepository`; without one (MCP server) Patreon feeds are neither linked nor fetched. Unlinking or removing the channel deletes the link and the channel's Patreon episodes.
  - **Starts empty** from `patreon_added_at` (first link; replacing the link keeps it; unlink + relink starts over).
  - **Matching** (`watch-match.ts`, re-run for the channel after every YouTube or Patreon ingest): titles normalized (accents, punctuation, "Patreon / early access / ad-free / episode…" noise words dropped), Dice similarity on word sets, plus date distance. **Sure** = same normalized title within 7 days, or similarity ≥ 0.8 within 2 days → the Patreon copy is hidden (not listed or counted) and shares the YouTube video's watched state (marking either watched/unwatched does both; a Patreon episode watched before the YouTube upload appears marks that upload watched). **Unsure** = similarity ≥ 0.5 within 14 days, or ≥ 0.9 within 45 days → both listed with `twin` pointing at each other; the YouTube card says "Watch here (supports YouTube)". Each video/episode matches at most one other.
  - **Patreon-only** episodes get a red **Patreon** badge (plus "· audio" when the item is an audio enclosure) and open the Patreon post in the default browser. Patreon thumbnails come from `*.patreonusercontent.com` (allowed in the CSP).
  - Patreon's RSS is a podcast feed: it carries posts with an **audio** attachment (and the post link). Video-only posts may not be in it; then the fallback is the post link (opens the post, where the video plays) or watching on YouTube. No Patreon page behind login is ever scraped.

### Phase 1.12 — Email (done)
Sidebar **Email** page: Matt's Gmail, **read-only**, sorted into Gmail's own tabs.
- **Connection:** IMAP to `imap.gmail.com:993` (TLS) with a Google **app password** (needs 2-Step Verification; https://myaccount.google.com/apppasswords). Settings form on the page: *Test & save* (logs in and opens All Mail before saving), *Test only*, *Remove* (forgets the credentials and clears the cache). App passwords are accepted with or without Google's spaces.
- **Credentials:** `DpapiCredentialStore` encrypts `{ address, appPassword }` with Windows DPAPI (CurrentUser) through PowerShell `[ProtectedData]` (secrets go over stdin as base64, never on a command line) into `gmail-credentials.dpapi` next to the DB (`.gitignore`d). The app and the MCP server can both decrypt it (same Windows user); each caches it in memory until the file's mtime changes. The renderer only ever gets the address.
- **Read-only:** All Mail (found by its `\All` special-use flag, so the account's language doesn't matter) is opened with `EXAMINE`; bodies use `BODY.PEEK`, so opening a message in Forge Desk leaves it unread in Gmail. The mock server in tests records any non-read-only command as a violation and sets `\Seen` on non-PEEK fetches, and the tests assert neither happens.
- **Tabs** (`EMAIL_CATEGORY_INFO`): Primary / Promotions / Social / Updates / Forums = `X-GM-RAW "in:inbox category:<name>"`, Starred = `is:starred`, Important = `is:important` (those two include archived mail, like Gmail). Unread/total per tab come from Gmail's own search counts (`… is:unread`), not just the cached messages. Sidebar badge = Primary unread.
- **Cache** (migration 9): `email_messages` (keyed by `X-GM-MSGID`; `uid`, `thread_id` (`X-GM-THRID`), from, subject, ~200-char preview, `date` = INTERNALDATE, unread/starred/important, `has_attachments`), `email_category_messages` (tab membership), `email_categories` (counts), `email_sync` (single row: account hash, mailbox, UIDVALIDITY, last sync/attempt/error). Newest `EMAIL_PER_CATEGORY` (50) per tab; messages under no tab are dropped. A sync re-reads flags for all of them but fetches ENVELOPE/BODYSTRUCTURE and a short `BODY.PEEK[part]<0.n>` preview only for new ones. A new UIDVALIDITY or a different account rebuilds the cache. No bodies are cached.
- **Syncing:** the renderer asks for a sync at app start and on `online`; the main process syncs every `EMAIL_REFRESH_MINUTES` (5) and on *Refresh*; one sync at a time; `db:changed` after each. Offline: the last cache stays, `offline: true` + error (banner on the page); opening a message offline shows its preview with a note.
- **Reading:** `getMessage` fetches BODYSTRUCTURE, then only the text/plain and text/html parts (up to 2 MB each, never attachments). HTML is shown with `emailSrcDoc()` in an `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">` (no scripts, no same-origin) whose own CSP is `default-src 'none'` and `img-src data:`, so remote images (tracking pixels) are blocked until *Load images*. The app CSP allows `img-src https: http:` only so that button can work (a srcdoc frame is also bound by its parent's CSP). `sanitizeEmailHtml()` also strips scripts, frames, forms, meta/base/link, `on*` handlers and `javascript:`/non-image `data:` URLs. Links open in the default browser (the window-open handler now only opens http(s)/mailto). Also *Show as text*, attachment names/sizes, and *Open in Gmail* (`gmailUrl()`: `#all/<thread id in hex>` with `authuser=<address>`).
- **Search** (`filterEmails`): every word must match sender name/address, subject or preview, across all loaded mail (all tabs); results show their tabs.
- **MCP:** `list_emails`, `get_email` (read-only; the MCP server syncs itself when its cache is stale, using the same DPAPI file). Tests point `FORGE_DESK_IMAP_HOST` / `_PORT` / `_INSECURE=1` at the mock server; plain TCP is refused for anything but loopback.

### Phase 1.13 — Money (done)
Sidebar **Money** page: Matt's **personal** accounts (Wells Fargo checking, BECU car loan) via SimpleFIN Bridge, a manual student loan, CSV import, rules-based categorization, and a "Money check" on Today. Relay (business) is never included; every account has `ledger = 'personal'` so a business ledger could be added later as its own ledger/file without mixing.

**Security (critical):**
- **Read-only.** `simplefin.ts` makes exactly two kinds of request: one `POST` to the claim URL decoded from the setup token (when connecting), and `GET <access URL>/accounts?start-date=…`. https only (a `http://localhost` mock is allowed only with the test-only `allowInsecureLocalhost`). Nothing in Forge Desk can move money.
- **Secrets only in Windows Credential Manager** (`secrets.ts`): generic credentials `ForgeDesk/SimpleFIN access URL` and `ForgeDesk/Money data key` (prefix overridable with `FORGE_DESK_CRED_PREFIX`, which tests use). PowerShell + P/Invoke `CredReadW/CredWriteW/CredDeleteW`, run with `-EncodedCommand`; secret values go over stdin/stdout (base64), never on a command line. Errors are passed through `scrub()` so the access URL never lands in a message, log or the stored `lastError`.
- **Separate encrypted file**: `money.fdm` next to the task board DB (`%APPDATA%\ForgeDesk\money.fdm`; `FORGE_DESK_MONEY_DB` overrides). Format `FDMONEY1 | IV | GCM tag | AES-256-GCM(gzip(JSON of every table))`, key = 32 random bytes kept only in Credential Manager. The working copy is an **in-memory** SQLite DB (`MoneyRepository`); every change re-encrypts the whole snapshot and writes it atomically (temp + rename). Nothing money-related is in `forge-desk.db` except the AI-access switch. If the key is missing the page shows "locked" with **Reset money data** (never silently re-creates).
- **No MCP/AI access by default.** `app_settings.money_ai_access` (`'1'` = on; no migration needed, the table is from migration 7). Off → the MCP server registers **no** money tools. On → one read-only tool, `get_money_summary` (`moneySummaryForAi()`: formatted balances/totals/spending/loans, no transactions or descriptions); the MCP server opens the money file with `MoneyService({ readOnly: true })`, which can't write or create a key. The switch is re-checked on every call (turning it off is immediate; turning it on needs an MCP restart).
- Data never leaves the machine except the SimpleFIN fetch. The renderer CSP is unchanged (no new hosts).

**Data (inside the encrypted file):** `accounts` (`source` simplefin/csv/manual, `ledger`, `external_id` (SimpleFIN id), `org`, `name`, `kind` checking/savings/credit/loan/other (inferred from the name on first sight, editable), `balance_cents`, `available_cents`, `balance_date`, `payment_cents` (manual monthly payment), `deferred` + `deferred_note`, `hidden`), `categories` (`name`, `kind` expense/income/transfer, optional monthly `budget_cents`; 14 defaults seeded), `transactions` (`id` = `sfin:<acct>:<id>` or `csv:<acct>:<date>|<cents>|<DESC>#n` — the dedupe key; `posted_date` local date; `amount_cents`; `description`/`payee`/`memo`; `source_key` = `normalizeSource()`; `category_id`; `categorized_by` rule/manual/null), `rules` (`pattern`, `match` source/contains, `category_id`, `learned`), `meta` (lastRefreshAt, lastAttemptAt, lastError, skippedAccounts). Amounts are integer cents; loans/credit are negative as the bank reports them.

**Rules (`MoneyRepository`):**
- **Never guess.** A transaction gets a category only from a saved rule (exact `source` rule first; else the longest `contains` rule; equally long rules with different categories = ambiguous = uncategorized), or by hand. Everything else is **Uncategorized**. `recategorize()` re-applies rules after every import/refresh/rule change but never touches `manual` ones.
- `normalizeSource()` upper-cases, strips bank prefixes ("PURCHASE AUTHORIZED ON 11/02", "SQ *", …), `CARD 1234` and any token containing digits: "HAGGEN #1234 BELLINGHAM WA" → "HAGGEN BELLINGHAM WA".
- Recategorizing a transaction by hand saves a learned `source` rule (unless "Remember for this source" is off), which also sorts other uncategorized ones from that source.
- **Sort mode** (`sortGroups()`/`sortGroup()`/`undoSort()`): uncategorized transactions grouped by source, most transactions first then largest total; one card at a time (bank description, count, total, date range, expandable list), category quick buttons (keys 1–9) + "New category…"; picking sorts the group, saves the rule, shows the next; Skip (S, moves it to the end), Undo last (U / Ctrl+Z, restores the previous rule), "Group i of N", "All sorted!".
- **Spending** = outflows on visible non-loan accounts that are uncategorized or in an `expense` category (net of refunds within a category). Transfer/Income categories and loan accounts never count. Monthly spending by category with optional budgets; "Money check" on Today = spent Monday–today + uncategorized count (also the sidebar badge).
- **Loans:** payments = positive transactions on the loan account; next payment estimated monthly from the history (amount = last payment or `payment_cents`), rolled forward past today, marked "estimated". Deferred loans show their note ("Deferred until income ≥ $60k/yr"), are excluded from "Loan payments / month", and the page shows year-to-date Income-category income vs $60k with a straight-line projection.
- **CSV import** (`csv.ts`): Wells Fargo (no header: date, amount, *, check#, description), BECU (`Date, No., Description, Debit, Credit`; debits become negative), or any header with Date + Description/Payee + Amount or Debit/Credit. Identical lines in one file get `#1`, `#2`…, so re-importing (or overlapping files) adds nothing.
- **Refresh:** automatic when the last success is ≥ 6 h old (`AUTO_REFRESH_HOURS`; checked 15 s after start and every 30 min, only once money data exists; after a failure it waits an hour); manual **Refresh** allowed once the last attempt is ≥ 15 min old. First fetch asks for 90 days, later ones from 14 days before the last success. Pending transactions are skipped. Relay accounts (org/domain/name matches `relay`/`relayfi`) are dropped before storing and listed as skipped.
- **UI** (`views/MoneyView.tsx`, helpers in `money.tsx`): tabs Overview (stats, accounts with type/hide/balance edit for manual+CSV, loans with payment history and deferral settings, income vs $60k, spending by category with click-to-set budgets, add manual account / "Add student loan"), Transactions (search, account/category/date filters, per-row category picker), Sort, Rules & categories (view/edit/delete rules; add/rename/retype/delete categories), Settings (connect/disconnect SimpleFIN, CSV import, Claude access switch, privacy + delete data). **Hide amounts** (remembered per machine) blurs every amount until clicked, on the Money page and the Today card.

### Sidebar: pinned pages + "More" (done)
The sidebar shows only **pinned** pages; the rest sit in a collapsible **More** section below them (`components/Sidebar.tsx`, model in `src/shared/db/nav.ts`, covered in `test:db`).
- **Adding a page:** add it to `NAV` in `Sidebar.tsx`. It goes under More unless it has `pinned: true` (or `pinned: { unlessPage: 'x' }` = pinned until page `x` exists). Defaults: Now, Brief, Up Next, Tasks, Review, Board (Today is pinned only when there is no Brief page); everything else is under More. A default-pinned page with `top: true` (Now) that saved prefs have never seen is put at the **top** of the pinned list instead of the end.
- **Pin / unpin:** hover pin icon on any row, or right-click › Pin / Unpin (pinned rows also get Move up / Move down). **Reorder:** drag pinned rows; dragging a More row into the pinned list pins it there, dragging a pinned row onto More unpins it.
- **Saved** in localStorage as `forge:nav` = `{ pinned: [ids in order], known: [every page id at save time] }` (only written once the user changes something; until then defaults apply). `resolveNav()` keeps the saved order, drops ids of removed pages, and gives pages not in `known` their default (default-pinned ones are appended). More's open/closed state is `forge:navMoreOpen`.
- **Badges** are passed from `App.tsx` as `badges: { [view]: NavBadge[] }` (`count`, `title`, `tone`, `alert`) and show on rows in either section. The More button shows a dot while collapsed if any page under More has a badge with `alert` and a count > 0 (`moreHasAlert()`); the Completed count is not an alert. If the open page is under More and More is collapsed, the More button is highlighted.

### Phase 1.14 — Review & Merge page (done)
Sidebar **Review** page (`views/ReviewView.tsx`, rules in `src/shared/review/service.ts`) so items in Review can be reviewed and merged without typing git commands. Sidebar badge = items in Review.
- **List:** every item with status `review`, grouped by repo (project), newest first (latest report note or last update). Within a repo, an item is moved after the review items whose branches it was built on. Each card: title (opens it in Tasks), path, branch, report commit (and the tip if it moved), ahead/behind and file count, the **Needs your attention** points highlighted, and the latest hand-back report (a note with `**Branch:**` or `## Done:`) as collapsible rendered Markdown (`components/ReportMarkdown.tsx`, no innerHTML; the Idea Vault has its own `components/Markdown.tsx` over `db/markdown.ts`). Branch = the report's, else the "Started … on branch `…`" note; repo = the project's Repo path, else the report's.
- **Status** (`ReviewService.status`): base branch like /next-task (origin/HEAD, else main, else master), already merged?, ahead/behind, changed files (`base...branch`), uncommitted changes, queue busy, verification commands, and **unmerged dependencies**: local branches whose tip is in this branch but not in the base (`git branch --merged <branch> --no-merged <base>`), keeping only the closest ones. Shown as a warning ("Built on unmerged branch … (#id). Merge that first.").
- **View changes:** file list + full diff (`git diff -M base...branch`), read-only, cut at 400k characters.
- **Merge** (only on a click, after a dialog listing the exact commands from `planMerge`): refused if the repo has uncommitted changes (incl. untracked), the work queue is alive and **running a task in that repo**, a merge is in progress, the branch is already merged / has nothing new, or its tip moved since the dialog opened. Then `git switch <base>` (if needed), `git merge --no-ff --no-edit -m "Merge <branch> (Forge #id: title)" <branch>`, then the repo's verification commands from its CLAUDE.md (a line containing "Verification commands" with backticked commands; otherwise test/typecheck/lint/build bullets of its Commands section), one by one, stopping at the first failure; output is shown.
  - **Conflict:** `git merge --abort`, switch back to the branch that was checked out, note on the item; the dialog offers **Ask Claude Code to resolve**, which creates a claude-code item next to it (same parent and level, high priority) telling it to merge the base into the *existing* branch, resolve, verify and commit there (no merging into base, no push).
  - **Checks fail:** the merge stays (local only), the item stays in Review with a note and the failing output; **Undo merge** does `git reset --keep HEAD^1`, only while the base is checked out, HEAD is still that merge commit and the tree is clean.
  - **Success:** note "Merged `<branch>` into `<base>` as `<hash>`", item marked done, checkout left on the base branch. Follow-up commands from the report's "Needs your attention" (backticked `npm …`/`node …`/`npx …` etc., never git) are offered as buttons; each runs only after a confirm, and only commands parsed from that report can be run.
- **Version bump** (Forge #175): when the base branch's package.json has a semver `version`, the merge bumps the minor version (`0.1.0` → `0.2.0`) in package.json and package-lock.json (root + `packages[""]`; indentation/line endings kept) and amends it into the merge commit (`git add` + `git commit --amend --no-edit`), so there is still one merge commit and **Undo merge** takes the bump out too. Shown in the dialog's steps (`MergePlan.versionBump`) and in the result/note ("Version bumped to …"; `MergeResult.version`). Repos without a package.json version are merged as before.
- **Send back:** your note + status `todo`. **Mark done without merging:** note + complete.
- **Never pushes.** There is no push button; pushing stays manual. `test:review` checks a bare origin is untouched.
- One merge/follow-up at a time per repo (in-process lock). Git runs with argument lists (`spawnSync('git', ['-C', repo, …])`), `GIT_TERMINAL_PROMPT=0`; checks and follow-ups run through the shell in the repo folder (20-min timeout, output capped).

### Versions + rebuild notice (Forge #175)
Merging used to leave the installed app on its old build. Now:
- **Sidebar footer** shows the real version and build date: `v<version> · built <date>` (hover: full time). Both are baked into the renderer bundle at build time (`__APP_VERSION__` / `__BUILD_DATE__`, `define` in `electron.vite.config.ts`, declared in `src/renderer/src/env.d.ts`).
- **Version bumps** happen on merge from the Review page (see Phase 1.14 and Conventions › Versions).
- **"A newer Forge Desk is ready. Rebuild and install?"** (`components/UpdateBanner.tsx`, floating card top-right): the main process's `UpdateService` compares `app.getVersion()` with the package.json version committed on the **checkout's base branch** (`git show main:package.json`, whatever is checked out) — at start (after 5 s), every `UPDATE_CHECK_MINUTES` (30) and after a Review-page merge. Checkout = `FORGE_DESK_CHECKOUT`, else `E:\Coding\Forge_Desk`. Only the installed app checks (`app.isPackaged`; `FORGE_DESK_UPDATE_CHECK=1` turns it on in dev for testing).
- **Rebuild and install** runs `npm run dist` in the checkout with live output in the banner, then starts `dist/Forge-Desk-Setup-<version>.exe` (detached) and quits Forge Desk after 2 s so the installer can replace it. Refused (button disabled, reasons listed, "Check again") while the checkout isn't on its base branch, has uncommitted changes, or has no `node_modules`. It never pulls, pushes, switches branches or edits files in the checkout (`dist/` and `out/` are build output). One build at a time.
- **Not now** (or ×) hides the banner for that version (localStorage `forge:updateDismissed`); a later version shows it again.

### Brief — "Since you were last here" (done)
Sidebar **Brief** page, the landing page (the app always opens on it): a one-screen summary of what changed since Matt last looked, whatever the time of day. MCP `get_brief` gives Claude in chat the same summary.
- **Last visit:** `app_settings` key `brief.lastSeenAt` (shared by the app and the MCP server). Opening the page records a visit, but the page keeps comparing against the visit before it (it passes that value to `getBrief`) so cards don't empty out while it's on screen; **Mark all seen** records "now" and the page re-counts from it. No visit yet → the last `BRIEF_FIRST_VISIT_HOURS` (24) hours. Header: "Since you were last here" + `timeAgo()`.
- **Cards** (`src/shared/brief/cards.ts`, each shown only when it has something; header link opens its page, lines open the item (`taskId`) or the URL; at most `BRIEF_MAX_LINES` (6) lines, then "…and N more"):
  - **Claude Code** — claude-code items finished (`completed_at` after the visit), waiting in review or blocked (`updated_at` after the visit), blocked first.
  - **Today's goals** — daily minimums ("Today's 5: Goal: 2 of 5 done", streak, behind pace) plus overdue and due-today items from `getToday()` (not tied to the visit).
  - **Calendar** — today's and tomorrow's events (`CalendarService`, cached feeds).
  - **Email** — unread in Primary and the newest unread Primary messages (`EmailService.getList()`, the local cache).
  - **Watch List** — unwatched videos and Read-list summaries whose `first_seen_at` is after the visit.
  - **Website** — taskboard activity (claimed / submitted / completed / returned) after the visit, from `WebsiteTaskboardService`'s cache rules; the Brief waits at most 4 s for it, else skips the card.
  - **Money** — spent this week and transactions to sort (`MoneyService.check()`); `sensitive`, so the page blurs it while Money's **Hide amounts** is on (click to show). Over MCP `get_brief` it appears only while "Let Claude read money summaries" is on.
  - **Countdown** — each countdown's readiness and days left.
  - **Time this week** — `TimeRepository.getWeekTime()`: total, today, per project.
  - **Idea Vault** — ideas created after the visit, and the Inbox count.
  - Every source is optional in `BriefService` (structural `*SourceLike` interfaces); async ones (website, email, money) are given at most 4 s, and a source that fails just leaves its card out.
- **Adding a card:** write a `BriefCardProvider` (`id`, `title`, `build(ctx)` → card or null; read only), add any new data source to `BriefContext` / `BriefService.getBrief()`, list it in `BRIEF_CARDS`, test it in `scripts/brief-smoke.ts`. The page renders every card generically; `page` must be a sidebar view id (`VIEWS` in `Sidebar.tsx`). A provider that throws shows as an error card instead of breaking the Brief. Cards with amounts the user may want hidden set `sensitive` (for the Money card's blur setting).
- **UI** (`views/BriefView.tsx`): responsive card grid, each card collapsible (remembered in localStorage `forge:briefCollapsed`); reloads on every data change.

### Up Next — a short, ordered focus list (Forge #176)
Pick a handful of items once, then just follow the list instead of re-reading the whole tree.
- **List** (`up_next`, rules in `UpNextRepository`): any level, each item at most once, ordered; position 0 is **Now**. Done items can't be added. Adding an item that is already there moves it. Deleting an item drops it (cascade).
- **Auto-advance:** completing an item (`completeTask`, cascade included, or `updateTask` to `done`) deletes its row inside the same transaction (`TaskRepository.pruneUpNext()`), so the next one becomes Now. A recurring task leaves the list when an occurrence is logged (it stays open and rolls forward). Reopening never puts an item back.
- **Adding:** the ☆ toggle (`components/UpNext.tsx` `UpNextToggle`) on tree rows, Board cards, Timeline rows, Today rows (incl. Today's N), Brief lines about open items, and the detail panel (large button). Shortcut **U** toggles the selected item on Tasks, Board and Timeline. Removing shows a toast with Undo (puts it back at its old position).
- **Shown first:** `UpNextCard` at the top of the Brief and Today: Now (big, ✓ done, one-click timer) and the next items up to `UP_NEXT_VISIBLE` (5) in total, then "Show N more". The **Up Next** page (sidebar, pinned by default; badge = count) lists them with drag to reorder (`setUpNext(ids)`, shown optimistically), "↑ Now", × remove, ✓ and ▶ timer.
- **Plan** (page button): `UpNextRepository.suggestions()` / `buildUpNextSuggestions()` — in progress (milestones/tasks/micro-tasks, not Claude Code's), overdue, due today, today's daily-minimum items, due within `UP_NEXT_DUE_SOON_DAYS` (3) days, Claude Code items in review; each once with all its reasons, most pressing first, minus done items and what's already listed. Matt ticks what he wants; "Add N to Up Next" appends them. Nothing is added automatically.
- **Tasks page calm mode:** expanded/collapsed branches are remembered between sessions (`forge:expanded`); **Collapse to milestones** (`expandedToMilestones()`: opens visions + projects only); **Focus** toggle (`forge:tasksFocus`) shows only branches containing Up Next items (`upNextBranchIds()` + `filterTree()`: the items, their ancestors and their subtrees) and opens the paths to them.
- **MCP:** `get_up_next` (+ `include_suggestions`), `set_up_next`, `add_to_up_next`, `remove_from_up_next`. Covered in `test:db` (rules, auto-advance, suggestions, tree helpers) and `test:mcp`.

### Now page — one current-task card with Done → Next (Forge #181)
Sidebar **Now** page (`views/NowView.tsx`, pinned at the very top): only Up Next's first item, as one big calm card (level, path, title, deadline, live timer), so the order is decided once and then Matt just works. Rules in `NowRepository` (`src/shared/db/now-repository.ts`), types in `now.ts`; state lives in `app_settings` (`now.session`, `now.autoTimer`, `now.undo`, `now.lastSummary`), so the app and the MCP server share it.
- **Plan mode** (no session): the list in order with ↑ / ↓ / ×, "Add from suggestions" (the Up Next page's `PlanPanel`), "Edit in Up Next", and a big **Get started**. Empty list: "Nothing planned. Plan with Claude or pick from suggestions."
- **Work mode** (`start()`): **Done → Next** (big button, card click, Enter/Space) = `completeCurrent()`: completes Now (a parent with open sub-items asks, then cascades), stops its timer, records it in the session and shows the next one. Small: **Skip for now** (S; moves Now to the end of the list), **Back** (B; undoes the last Done — reopens it — or Skip, making it Now again; a recurring item's logged occurrence stays logged), Open in Tasks, and a one-line peek ("Then: …" / "This is the last one."). Header: **Pause / Resume** (P; pause stops the timer and keeps the place, paused time doesn't count) and **Stop session**.
- **Timer follows Now** (setting `now.autoTimer`, on by default; toggle in the header): in a running, unpaused session the item that becomes Now gets the timer (not visions); Done stops it. Without a session nothing starts a timer, and Skip leaves a hand-started timer alone.
- **Session end:** when the list runs out (`finished`) or on Stop (`stopped`), the summary ("You finished 7 tasks in 3h 12m", `nowSummaryText()`, plus the items) shows until dismissed. Unfinished items stay at the top of Up Next. Back right after the last Done reopens it and resumes the session (the gap counts as a pause).
- **Changes made elsewhere** (tree checkbox, MCP `complete_task`, reordering): `sync()` catches a running session up — counts the old Now as done if it was completed, moves the timer to the new Now only if it was on the old one or nothing runs, ends the session if the list is empty. The renderer's refresh calls it first (`now:get`); MCP `complete_current` calls it before completing.
- **MCP:** `complete_current`; `get_up_next` returns `now` / `next` / `remaining` / `session`. Covered in `test:db` (plan mode, sessions, timer, pause, skip/back, sync, summary, recurring, visions) and `test:mcp`.

### Countdowns (done)
A launch tracker, built for Together Forge going public and reusable for other countdowns (e.g. a Tether demo).
- **Model:** a countdown tracks one item (`root_id`: vision, project, milestone or task) and has an optional `target_date`. Status is computed in `buildCountdownStatus()` (`countdown.ts`) from the item's subtree in the **full** tree (`CountdownRepository.getStatuses()`), so the numbers match the Tasks tree: `progress` = rolled-up progress; `percent` = floor, and 100 only when complete (`root` done or progress 1); `parts` = the item's direct children (for a project, its milestones), a part counts as done when its status is done or all its items are; `nextItems` = up to 5 open leaves, in progress first, then priority, then deadline (none last), then tree order; `daysLeft` = days from today to the target date (negative once passed, null = "No date yet").
- **UI:** `components/CountdownCard.tsx` is the card: title, x of y items / milestones done, days left (or "No date yet"), big %, progress bar, milestone rows with mini bars, "Next up". Today shows a compact card per countdown at the top (3 next items, "Open countdown ›"). Sidebar **Countdown** page (`views/CountdownView.tsx`): full cards with launch date (set / clear), name, Remove, and **New countdown** (pick an item from the active tree). The card is self-contained, so it can be dropped on the Brief page (Forge #161) as `<CountdownCard status today onOpenTask onOpenPage nextLimit={3} />`; the Brief currently shows a compact text card instead (`countdownCard` in `brief/cards.ts`).
- **Celebrations** (`celebrationsFor()`): the card remembers, per countdown and per machine (localStorage `forge:countdownSeen:<id>`), which parts were done and whether it was complete. When a part becomes done it glows for a few seconds with a "Milestone done" line; reaching 100% sets off a CSS confetti burst and "<title> is 100% ready!". The first time a countdown is shown nothing is celebrated. Animations are off with `prefers-reduced-motion`.
- **MCP:** `get_countdowns`, `set_countdown` (so the launch date can be set from chat).

### Idea Vault (done)
Sidebar **Idea Vault** page (`views/IdeasView.tsx`): ideas that aren't tasks yet. Rules in `IdeaRepository` (`src/shared/db/ideas.ts`).
- **Idea:** title, Markdown body (rendered by `components/Markdown.tsx` from the safe parser in `db/markdown.ts`: headings, lists, quotes, code, bold/italic, http(s) links only, never raw HTML), tags (normalized like asset tags), linked project, status (Raw / Exploring / Approved / Parked), created date, who added it, images.
- **Inbox:** new ideas land in the Inbox (`inbox = 1`) unless created with `inbox: false` (the All ideas tab's "New idea" does that; quick capture and MCP `add_idea` don't). The Inbox tab shows one idea at a time, oldest first, like the Money page's sort mode: pick a project (chips; 1–9 keys, 0 = none), tags (chips + suggestions) and status, **File it, next** (Enter) → `fileIdea()` sets them and clears `inbox`; **Skip** (S / →) moves it to the end of this session's queue; **Undo last** (U / Ctrl+Z) → `undoSort()` restores project/status/tags/inbox. Sidebar badge = Inbox count.
- **All ideas:** search (title, body, tags; every word must match) and filters (tag, project or "No project", status, Inbox/sorted), newest first; filters remembered (`forge:ideasFilters`). Click a card for the detail panel: edit title, status, project, tags, body (Edit/Preview), images, Back to Inbox / Mark sorted, Delete.
- **Images:** PNG/JPEG/GIF/WebP, ≤ 10 MB each, ≤ 20 per idea (`IDEA_IMAGE_*` in model.ts), stored as BLOBs in the DB and shown as `data:` URLs (CSP already allows `img-src data:`). Add with the file picker or paste into the detail panel. MCP sees only `imageCount`.
- **Turn into task:** pick a milestone (the idea's project's milestones first; "show every project" toggle) and a priority → `turnIntoTask()` creates the task (title, body as description), adds a note on the task ("Created from Idea Vault idea #N …"), sets the idea's `task_id`, status Approved and takes it out of the Inbox, all in one transaction. One live task per idea; if the task is deleted the link clears and it can be turned into a task again. "Open task" jumps to it in the Tasks tree.
- **MCP:** `add_idea`, `list_ideas`, `update_idea` so Claude in chat can save ideas as they come up (they wait in the Inbox).

### Phase 1.15 — Time tracking + focus timer (done; replaces Clockify)
- **Timer** (`TimeRepository`, `time_entries`): ▶ / ■ button (`components/Timer.tsx` `TimerButton`) on tree rows, Board cards, Timeline rows, Today rows (incl. Today's N) and the detail panel. Runs on projects, milestones, tasks and micro-tasks (`TIMER_LEVELS`), not visions. **One at a time**: starting another stops the current one at the same instant; starting the running item is a no-op. The running timer lives in the DB, so it survives restarts and MCP starts show up live. Sidebar `TimerBadge`: item, live elapsed time, **Focus**, **Stop**.
- **Focus mode** (`views/FocusView.tsx`): full-window overlay with the item's path, title, a large clock, its description and notes. Optional session length (15/25/45/60 min or no limit; default `FOCUS_DEFAULT_MINUTES` = 25, remembered as `forge:focusMinutes`). When a session is up it only asks "Keep going or stop here?" (keep going for another session, keep going without a limit, or stop). The timer never stops by itself. Esc / Back leaves focus; the session (`forge:focusSession`) and the open state (`forge:focus`) survive restarts.
- **Manual entries** (detail panel `components/TimePanel.tsx`): "+ Add time" (date, start, end, note; an end before the start means past midnight), edit and delete per entry. Lists entries on the item and everything under it. Rules: end after start, not in the future; the running entry can't be given an end through an edit (stop it instead).
- **Tracked time on items:** `TaskNode.trackedSeconds` = own + descendants (running timer counted up to the query time), computed in `getTree` on the full tree; shown in the tree, on Board cards and in the detail panel.
- **Time page** (sidebar **Time**, under More): range presets (this/last week, this/last month, last 30 days, this year, custom), project filter, group by day/week/month; bar chart of every bucket in the range (empty ones included); breakdown project › milestone › task … (rows include sub-items; click opens the item), then Clockify groups kept as imported; **Export CSV** (one line per entry: date, start, end, duration, hours, project, path, item, level, note, source; UTF-8 with BOM for Excel). Entries count on the local day they started; weeks start Monday.
- **Today screen:** "Tracked this week" stat (hover: per project). MCP `get_today` returns `weekTime`. The Brief has a **Time this week** card; the Recap page has a **Time tracked** section (see Weekly recap).
- **Clockify import** (Time page › Import from Clockify): Clockify › Reports › Detailed › Export as CSV or Excel (.xlsx). `clockify.ts` reads either (CSV with `,`/`;`/tab; xlsx via a small built-in unzip + XML reader; MM/DD/YYYY, DD/MM/YYYY (detected), DD.MM.YYYY, ISO dates; 12/24-hour times; Excel serial dates; duration-only rows). Then a one-at-a-time mapping screen per Clockify project: a Forge Desk project (pre-selected when the titles match) or **Keep as imported** ("Clockify: <name>" in reports). Mapped entries go on the item under that project whose title matches the Clockify task name, else on the project. `import_key` makes re-importing the same export skip existing entries. The Clockify **API** is not implemented (the file export covers the one-time move without storing an API key).

### Phase 1.16 — Watch List: "Summarize" channels (Forge #166)
Read summaries instead of watching everything. Runs only while the app is open (no cloud job), but the summarizer has no Electron dependency (`WatchSummarizer` gets the repository, a `SummaryClient` and `fetch` passed in).
- **Per-channel mode** (Channels panel select, `setChannelMode`): `watch` (default; Based Camp stays Watch) or `summarize`. Switching to Summarize queues the channel's unwatched YouTube videos; switching back puts them on the Watch List again (with their summary's TL;DR on the card). Patreon episodes and hidden Shorts are never queued.
- **Queue:** `ingest()` queues a `pending` summary for each new unwatched video of a Summarize channel. The main process runs `WatchSummarizer.run()` after every feed check (app start, every 45 min, Check now), every 10 min (for retries), and after a key / mode / settings change: one run at a time, one video at a time, newest first, never awaited by the UI. Progress ("Summarizing 3 of 7") is pushed to the renderer on `watch:summarizerChanged`.
- **Transcripts** (`watch-youtube.ts`): yt-dlp (`YTDLP_PATH` or on PATH) `-J` for the caption tracks when installed, else the `captionTracks` on the public watch page; the json3 track is fetched with `fetch`. Track choice: English uploaded > English auto (`en-orig`, `en`) > any uploaded > original-language auto. No captions: if the video is under 48 h old it's retried in 3 h (auto-captions come later), else `no_transcript`, a normal Watch List card marked "No transcript available". Network/YouTube errors are failures (retried).
- **Summarizing** (`watch-summary.ts`): cues merged into ~30 s paragraphs with `[m:ss]` markers (compact, and timestamps for the moment links). Up to 200K characters (~50K tokens) = one call; longer = one notes call per chunk, then one small combining call. Structured output (`output_config.format` JSON schema: `tldr`, `key_points`, `moments[{ seconds, label }]`), `effort: 'low'`, max 8K output tokens. Results are tidied (≤ 8 points, ≤ 6 moments inside the video, sorted). Moment links are `watch?v=ID&t=<s>s`.
- **API** (`watch-anthropic.ts`, official `@anthropic-ai/sdk`, bundled into the main process): SDK errors become `SummaryApiError` kinds: `auth` (401/403: the run stops, nothing counted against the video), `rate` (429, 5xx/529, offline: retried in 15 min without counting an attempt; the run stops), `refusal` / `other` (counted). A billed call that still fails (refusal, cut off, not JSON) is still logged as spending. No server-side refusal fallbacks (Haiku has none, and they would make the cost estimate unreliable).
- **Retries:** a counted failure waits 10 min, 30 min, 1.5 h, 4.5 h, … (max a day; `summaryRetryDelayMs`); after `WATCH_SUMMARY_MAX_ATTEMPTS` (6) it's `failed`, shown with **Try again** (`retrySummary`).
- **Models and cost** (`SUMMARY_MODELS` / `summaryCost()` in `model.ts`): Claude Haiku 5.5 (default; $0.10 / $0.50 per M tokens, $0.50 / $2.50 above 100K input), Sonnet 5.5 ($2 / $10), Opus 5.5 ($4 / $20). A one-hour video costs well under a cent on Haiku.
- **Monthly cap** (default $5, `setSummarySettings`, 0–1000 USD): spending = sum of `watch_api_usage` since the start of the local month. Before each video the queue estimates its cost (`estimateSummaryCost`); if spent + estimate > cap it stops, sets `watch.capHitMonth`, and the page shows a notice until next month or until the cap/model is changed. The Summaries panel shows this month's spend, number of summaries, average cost per summary and the month's projected total.
- **API key:** Windows Credential Manager only (generic credential `ForgeDesk/AnthropicApiKey`), via `WindowsCredentialStore`: PowerShell 5.1 + `Add-Type` P/Invoke of `CredWriteW` / `CredReadW` / `CredDeleteW`; the script goes in `-EncodedCommand` and the key only over stdin/stdout. Saving checks the format (`sk-ant-…`) and verifies it with a free `models.retrieve` call first. The main process keeps it in memory; the renderer only learns `hasApiKey`. Never in the DB, files, logs, IPC replies or MCP output.
- **Read list** (Watch List page, **Watch / Read** tabs, shown once a channel summarizes): cards with title, channel, date, length, TL;DR, key points, notable moments (timestamp links), "Watch anyway", **Mark read** (toast with Undo) and a Recently read list with Undo (same `watched` status as the Watch List). Pending cards say "Summary pending" / "Summarizing…" / the last error and next try. Sidebar badge = unwatched + to read.
- **Catch-up (complete since the last successful check):** if all 15 videos in a channel's feed are new and even the oldest is newer than `last_checked_at`, `checkFeeds` walks the channel's uploads (yt-dlp `--flat-playlist` up to 100, else the ~30 ids on the public Videos tab), newest first, past the feed's videos until a known one or one published before the last check (max 50), fetching each missing video's details from its watch page. If that fails the whole channel check fails, so `last_checked_at` stays put and it's retried. Live streams and Shorts aren't on the Videos tab.

### Phase 2 — Kanban + timeline views
**Board (done)** — sidebar **Board** page (`src/renderer/src/views/BoardView.tsx`, model in `src/shared/db/board.ts`):
- Columns To Do / In Progress / Review / Blocked, plus a **Done** drop zone at the end. Done items never show (they're in Completed). Dropping a card on Done calls the normal `complete` (Undo notice; recurring tasks log the occurrence and roll forward; an item with open sub-items asks before cascading, like the tree's checkbox).
- Cards are milestones, tasks and micro-tasks (`BOARD_LEVELS`) that aren't `isContext`: level badge, path below the vision (Project › Milestone), priority dot, deadline chip (red when overdue), assignee, repeat tag, and a progress bar when the item has sub-items (`hasSubItems()`, which works on pruned trees via leafCount/leafDone).
- Sort within a column: priority (urgent first), then deadline (none last), then sort order/id (`compareBoardCards`).
- Drag between columns = `updateTask({ status })`; click opens the shared detail panel ("Add sub-item" there jumps to the Tasks tree).
- Filters: project dropdown and assignee filter (shared with Timeline: `components/ViewFilters.tsx`, state in the store as `projectFilter` / `assigneeFilter`), plus level toggles. Remembered in localStorage (`forge:projectFilter` (older `forge:boardProject` is read as a fallback), `forge:assigneeFilter`, `forge:boardLevels`).
- Built from the store's active tree, so it updates live like the other pages. Grouping/sorting is covered in `test:db`.

**Timeline (done)** — sidebar **Timeline** page, a simple list rather than a chart (`src/renderer/src/views/TimelineView.tsx`, model in `src/shared/db/timeline.ts`):
- Every open, non-context item with a deadline (any level), grouped **Overdue**, **This week**, **Next week**, then **Week of <Monday>** (weeks run Monday–Sunday, `startOfWeek()`); empty weeks are skipped. Within a group: date, then priority (urgent first), then sort order/id (`compareTimelineItems`).
- Row: date, title (+ repeat tag), path below the vision, level badge, status, priority, assignee. Click opens the shared detail panel; the checkbox calls the normal `complete` (Undo notice; recurring rolls forward; open sub-items ask before cascading).
- A recurring task is one row at its current (next) deadline.
- **No deadline** section at the bottom: count of open items without a deadline (visions left out, since they're open-ended), with Show/Hide to list them in tree order (remembered as `forge:timelineShowNoDeadline`).
- Same project dropdown and assignee filter as the Board (shared component and store state). Built from the store's active tree, so it updates live. Covered in `test:db`.
- **Calendar events** (Forge #171): `buildTimeline(tree, today, { events })` lists Google Calendar occurrences alongside the deadlines, as read-only dashed blue `.event-row`s (no checkbox, like Today's Calendar section). Each event is listed once, on its first day (an event that started earlier and is still on shows on today); events that ended before today are left out (nothing is "overdue"). In a group, `entries` interleaves both by date, a day's events (all-day first, then by time) before that day's items; `items` / `events` hold each kind alone. A week with only events is a group too. Events belong to no project, so they show only for **All projects** (the assignee filter doesn't hide them). The view fetches `getCalendarEvents(timelineEventRange(tree, today))` = today → the Sunday of the latest open deadline's week, at least `TIMELINE_EVENT_MIN_WEEKS` (4) weeks after this one, at most 365 days; it re-fetches when the feeds are re-read (the store's `events` change).

### Weekly recap (done)
Sidebar **Recap** page (`src/renderer/src/views/RecapView.tsx`, model in `src/shared/db/recap.ts`, via `TaskRepository.getWeeklyRecap(date?, today?)` and IPC `tasks:weeklyRecap`; MCP `get_weekly_recap`). (Under the sidebar's **More** menu.)
- Week = Monday–Sunday containing the chosen date (default this week). Picker: Prev / Next (not past this week), This week, and a date field that jumps to that date's week. Re-fetches on every data change (`version`).
- **What counts:** every done item whose `completed_at` falls on a local day in the week (any level), plus each logged occurrence of a recurring task (`task_completions`, flagged `recurring`). Reopening an item drops it. Tasks/micro-tasks are listed under **project › milestone** (tree order; items oldest first; a micro-task shows its task as path). Milestones, projects and visions finished in the week are **highlights**, and their group is marked "finished".
- Summary: total, per level, recurring count, and a Mon–Sun bar strip of completions per day.
- **Daily minimums:** each goal (milestone/task with `daily_minimum`) open during the week or with work done in it: per-day done count (same leaf rules as Today: leaves only, recurring skipped), days met, done this week, and the streak as of the week's last day (for this week: today, where an unmet today doesn't break it yet). Days after today are left out.
- **Time tracked** (Forge #171; `WeeklyRecap.time`): `getWeeklyRecap` passes the week's `time_entries` (`TimeRepository.listEntries`, a running timer counted up to now) to `buildWeeklyRecap`. Total, entry count, and per project › milestone (most time first); time on a task or micro-task counts for its milestone, time logged on the project itself is a `milestoneId: null` "(project itself)" row, and Clockify time kept as imported / time on deleted items is a project-less group ("Clockify: <name>" / "(deleted item)"). Entries count on the local day they started, as on the Time page. Shown as a stat plus a "Time tracked" section with bars; in the Markdown as `## Time tracked` (also when nothing was completed).
- **Copy as text** copies `recapToMarkdown()` (locale-independent dates), meant to seed a devlog. Covered in `test:db` and `test:mcp`.

### Phase 3 — AI asset library (done)
Sidebar **AI Assets** page: browse, search and organize the AI-generated images, video and audio under the scan folders.
- **Scan roots** (`asset_roots`): default `E:\Coding\Art_Projects\generated` and `E:\Coding\Art_Projects\Together_Forge`, seeded once (flag in `app_settings`); edit them with **Scan folders** on the page. `FORGE_DESK_ASSET_ROOTS` (`;`-separated) overrides the defaults before seeding (tests use it). Types: `ASSET_EXTENSIONS` in `model.ts`.
- **Hard block:** any path with a segment named `Explicit` (any case) is never scanned, listed, thumbnailed or indexed (`isBlockedAssetPath()` in `model.ts`). Enforced in layers: `addRoot` rejects it; `scanAssetRoots` skips blocked roots (also by realpath) and never descends into, stats or returns a blocked entry, and never follows links; `applyScan` purges any blocked row; `getAsset`/`search`/`listFolders` filter them; the main process re-checks before serving a file, thumbnail or "Show in Explorer", and the watcher ignores events under them. Prompt imports only fill rows already in the index. `test:assets` covers all of this. Never open `E:\Coding\Art_Projects\Explicit` when building or testing.
- **Read-only on asset files:** nothing writes to the scan folders. Metadata (tags, prompt, tool, project, notes) is only in the DB. "Show in Explorer" only selects the file.
- **Index** (`assets`): one row per file (`path_key` = lower-cased forward-slash path for identity), size/mtime, `modified_date` (local date, for filtering), width/height (from the image header at scan time; video/audio dims and duration are filled in by the player via `setMediaInfo`), `prompt` + `prompt_source` (`manual`/`import`) + `imported_from`, `tool`, `project_id` (→ tasks, `ON DELETE SET NULL`, must be a project), `notes`, `missing`. Tags in `asset_tags` (lower-cased). Files that disappear (or whose root is removed) are kept with `missing = 1` so their metadata comes back if the file does; a file under nested roots belongs to the deepest root.
- **Scanning** is async `readdir`/`stat` plus one transaction; only new/changed images get a header read. ~1,700 files: ~0.4 s first scan, ~40 ms rescan. Hidden folders, `node_modules` and `__pycache__` are skipped. The app scans at start and whenever the Assets page opens, and `fs.watch` (recursive, per root) triggers a debounced rescan; the renderer reloads on `assets:changed` and on external DB changes (MCP edits).
- **Prompt auto-import** (`asset-import.ts`): the RFAB scripts in Art_Projects log every generation to `Together_Forge/tools/shots_log.jsonl` (`file` relative to Together_Forge, `prompt`, `model`); job files like `drafts/F01/F01_kling_v1_job.json` hold one; `<stem>.txt` next to `<stem>.png` counts too. `scripts/generate_image.py` saves no prompt. Imports fill `prompt` (tool `RFAB.ai (<model>)`) and never overwrite a prompt edited in Forge Desk (`prompt_source = 'manual'`). Sidecars are cached by size+mtime.
- **Files and thumbnails** go through the privileged `forge-asset://` scheme (`src/main/assets.ts`): `forge-asset://file/<id>` (with HTTP Range, for seeking) and `forge-asset://thumb/<id>`. Thumbnails are cached in `%APPDATA%\ForgeDesk\thumbs` (next to the DB file), keyed by path+size+mtime: ffmpeg (`FFMPEG_PATH` or on PATH) for images and video frames, else Electron's `nativeImage` for images, else the original image; video without ffmpeg (and audio) shows a placeholder. The renderer CSP allows `img-src`/`media-src forge-asset:`.
