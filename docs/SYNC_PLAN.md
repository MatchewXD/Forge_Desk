# Forge Desk sync plan: Supabase + Android phone

Forge #104 · plan only (no code, no Supabase project, nothing deployed) · written against
`claude/integration-2026-11-20` (#188, migrations up to **19**).

Goal: use the Forge Desk board from Matt's Android phone anywhere, even with the PC off, while the
PC app, the MCP server and the `/work-queue` runner keep working with no internet.

---

## 1. Summary (the short version)

- **Local-first on every device, Supabase as the hub.** The PC keeps its SQLite file as its own
  source of truth (nothing about the app, the MCP server or the queue changes when offline). The
  phone keeps its own local copy too. Supabase Postgres is the meeting point both sync with, and the
  arbiter when they disagree. Neither device ever waits on the network to read or write.
- **Same rules on both devices.** The phone app runs the *same* `src/shared/db` repository code and
  migrations as the PC, on SQLite compiled to WebAssembly (`@sqlite.org/sqlite-wasm`, stored in the
  browser's private file system, OPFS). So completing a recurring task, reopening ancestors, "one
  timer at a time" etc. behave identically, and only the resulting row changes are synced.
- **Sync = row changes with per-field "last edit wins".** Triggers record every local change in an
  outbox; the device pushes the outbox through one Postgres function (`sync_push`) and then pulls
  everything newer than its last pull. Edits to *different* fields of the same item both survive;
  the same field edited on both sides keeps the later edit; delete beats edit; notes and completion
  logs are append-only, so they simply merge.
- **Only the board syncs.** Tasks, notes, completion log, time entries (+ work types, time
  categories), Up Next, countdowns, ideas (+ tags). Everything else stays on the PC: money, email
  cache, Watch List, AI asset index (so nothing from `Explicit/` can ever leave), video stats, app
  settings, queue state, repo paths, every secret. Section 4 has the exact list.
- **Sign-in:** Supabase Auth, email + password (+ TOTP 2FA), **sign-ups switched off**, Matt's user
  created by hand. Every synced row carries a `workspace_id`; Row Level Security only shows a row to
  members of its workspace. Matt has one personal workspace; team sync (#73) later = add members.
- **MCP server keeps reading local SQLite** (#106). The sync engine is Node code with no Electron
  dependency, so the MCP server and `queue.ts` can run a pull themselves when the app isn't open.
- **Hosting/cost:** PWA on Vercel Hobby (free), Supabase Free plan ($0). Two catches: Supabase allows
  only **2 free projects** per account and **pauses a free project after ~7 days with no activity**
  (see section 11).
- **Build:** 11 queue-sized tasks (section 13); Matt's own setup steps in section 14.

---

## 2. Architecture: which side is the source of truth?

| | A. Local SQLite stays the source on PC (recommended) | B. Supabase is the source, PC is a cache |
|---|---|---|
| PC with no internet | Works exactly as today | Read-only cache or a queued-writes layer = same work as A, plus everything must go through it |
| MCP server / queue / Review page | Unchanged (they use `TaskRepository` on SQLite) | All repositories rewritten against Postgres, or a cache with the same conflict problem |
| Business rules | One place (`src/shared/db`), reused on the phone via sqlite-wasm | Duplicated in SQL/RPCs or Edge Functions, or the phone must be online to do anything rule-based |
| Speed | Local, instant | Network round trip per action |
| Risk | A sync engine to build and test | A rewrite of most of `src/shared/db` |

**Recommendation: A, "local-first with a hub".** Each device has a full local copy of the synced
tables and is the source of truth *for its own reads and writes*. Supabase holds the merged state
and decides conflicts (it sees every change in one order). If Supabase disappears, the PC still has
everything; if the PC dies, Supabase still has the board (plus the local backups in section 10).

```
 PC (Electron app, MCP server, queue.ts)          Android phone (PWA)
 ┌───────────────────────────────┐                ┌───────────────────────────────┐
 │ forge-desk.db (SQLite)        │                │ OPFS SQLite (sqlite-wasm)     │
 │  same repos + migrations      │                │  same repos + migrations      │
 │  triggers → sync_outbox       │                │  triggers → sync_outbox       │
 │  SyncEngine (Node)            │                │  SyncEngine (browser)         │
 └──────────────┬────────────────┘                └──────────────┬────────────────┘
                │ push: rpc sync_push(changes)                    │
                │ pull: rpc sync_pull(since_seq)                  │
                └──────────────► Supabase Postgres ◄──────────────┘
                                 (RLS, field clocks, server_seq, tombstones)
```

### Why the phone runs SQLite too

The alternative is a separate phone data layer (IndexedDB + hand-written rules). That means writing
every rule twice (recurrence roll-over, reopening done ancestors, cascade complete, daily-minimum
goals, Today's buckets, one-timer rule) and keeping them identical forever. With sqlite-wasm the
phone runs the real `TaskRepository` / `TimeRepository` / `IdeaRepository` / `CountdownRepository`
code and the real `schema.ts` migrations. The cost is one refactor: the repositories take a small
`DbLike` interface (`prepare().run/get/all`, `exec`, `function`) instead of `node:sqlite`'s
`DatabaseSync` directly. sqlite-wasm's OO1 API is synchronous inside a Web Worker, so the shape fits.

Use sqlite-wasm's **`opfs-sahpool` VFS**: it needs no `SharedArrayBuffer`, so no COOP/COEP headers,
and works on Android Chrome. Call `navigator.storage.persist()` at install so Android doesn't evict
the data; if it ever does, the phone simply re-downloads from Supabase.

### IDs: local integer ids stay, a `uid` is added

Every repository, every MCP tool, every branch name and note uses integer ids (`Forge #104`), and
SQLite assigns them with AUTOINCREMENT. The phone can't safely invent the next integer offline. So:

- Each synced table gets a **`uid`** column (UUID, generated on the device that creates the row).
  `uid` is the identity across devices and the primary key in Supabase. References in Supabase are by
  uid (`parent_uid`, `task_uid`, …); the sync engine maps uid ↔ local id on each device.
- Local integer ids stay per device and nothing that uses them changes.
- **The PC is the "number authority" for tasks.** Supabase `tasks.number` holds the PC's local id.
  When the PC pulls an item created on the phone, it inserts it (getting the next local id) and
  pushes that id back as `number`. The phone shows `#number` when known and "new" until the PC has
  seen the item. Invariant: on the PC, `tasks.id = number`, so `#104` means the same item
  everywhere (phone, chat, branch names). With one PC this always holds; team sync would need a
  server-side sequence instead (noted under #73).

---

## 3. Sync method

### On each device (SQLite)

New local tables (one migration; built as **migration 24** in Forge #299):

- `sync_outbox` (`id`, `table_name`, `uid`, `op` insert/update/delete, `columns` JSON array of
  changed columns, `hlc`) — written by triggers, emptied after a successful push.
- `sync_state` (single row: `last_pull_seq`, `device_id`, `hlc_last`, `lease_holder`, `lease_until`,
  `last_push_at`, `last_pull_at`, `last_error`, `server_schema_version`).
- `sync_conflicts` (`at`, `table_name`, `uid`, `kind`, `lost` JSON = the change that lost, `note`) —
  shown in Settings › Sync so nothing disappears silently.
- `uid TEXT UNIQUE` on each synced table, backfilled with random UUIDs.

**Triggers** (AFTER INSERT / UPDATE / DELETE on each synced table) append to `sync_outbox`, listing
only the columns that actually changed (`OLD.x IS NOT NEW.x`). They are generated from the column
map in `src/shared/sync/tables.ts` and (re)installed by `openDatabase()` when the map's version
changes, rather than written into a migration, so a new synced column doesn't need a trigger
migration. Foreign-key cascades fire the triggers too (deleting an item records its children, notes
and completions), which is what we want. Covered by tests.

**Every writer is covered:** the app, the MCP server and `queue.ts` all write the same file through
`openDatabase()`, so their changes land in the outbox without any of them knowing about sync.

**Applying pulled changes must not echo them back.** *As built (Forge #299):* the triggers are plain
SQL and read `sync_state.enabled` / `sync_state.applying` themselves instead of calling per-connection
SQL functions. The engine sets `applying = 1` only inside its own write transaction and back to 0
before it commits, so no other connection ever sees it (SQLite allows one writer at a time). This
way a connection without any sync code (an older installed Forge Desk, an MCP server started before
the update, the sqlite3 shell) can still write and is recorded, instead of failing with "no such
function". Recording is off until sync is switched on, so nothing piles up before Settings › Sync.

**Clock:** each change is stamped with a hybrid logical clock (wall time + counter + device id),
never behind the last server time the device has seen. *As built:* the trigger writes the wall-clock
part (`<ms>.0000.<device id>`, `sync/hlc.ts` text format); the engine makes it a proper HLC at push
time (ties broken by outbox order, raised past `hlc_last`). That keeps "later edit wins" sane even if the
phone's clock is a few minutes off.

### In Supabase (Postgres)

One table per synced table, same columns as SQLite (uids instead of integer foreign keys), plus:
`workspace_id`, `field_clocks jsonb` (the HLC of the last accepted write per column), `server_seq
bigint` (from one global sequence, set by trigger on every change), `deleted_at` (tombstone),
`updated_by uuid` (auth user).

- **`sync_push(changes jsonb)`** — the only write path (clients have SELECT and EXECUTE, no direct
  INSERT/UPDATE/DELETE). In one transaction, in dependency order (parents before children), for each
  change: insert if new; otherwise for each column, keep the incoming value only if its HLC is newer
  than `field_clocks[column]`. Validates the few invariants that can break across devices (below).
  Returns per change: accepted / partly accepted / rejected + why. *As built (Forge #300):* it runs as
  `security definer` and checks `is_member()` itself for the workspace and every row it touches,
  because clients have no INSERT/UPDATE grants (so an invoker function couldn't write); `sync_pull`
  is `security invoker`, so RLS applies to reads. The caller's workspace comes from
  `ensure_workspace()` (an RPC, instead of a trigger on `auth.users`, so it can be tested on PGlite).
- **`sync_pull(since_seq, limit)`** — rows (including tombstones) with `server_seq > since_seq`, in
  order, paged. The device applies them, then stores the new `last_pull_seq`.

### The loop

1. **Push** the outbox (batched, ≤ 500 changes per call). Rejected changes go to `sync_conflicts`.
2. **Pull** since `last_pull_seq` and apply. A pulled field is applied unless the outbox has a newer
   pending change to that same field (made between steps 1 and 2); that one wins or loses on the
   next push, at the server, so both devices end up the same.
3. **Repair** (deterministic, run on every device after a pull): the same functions on every device,
   so they reach the same result, and their writes sync like any other change. Example: two running
   timers after a pull → the one that started earlier is stopped at the later one's start time.

**When:** at start, every 60 s while online (5 min on the phone in the background is not possible;
the PWA syncs when opened / brought to front), right after a local write (debounced 3 s), on the
browser `online` event, and on "Sync now". Supabase Realtime (a websocket that says "something
changed") can trigger an early pull later; it's an optimisation, not needed for v1.

**One syncer per PC.** The app, the MCP server and `queue.ts` can all run the engine, so it takes a
lease in `sync_state` (`lease_holder` = pid, `lease_until` = now + 2 min, renewed while syncing).
Whoever holds the lease syncs; the others skip.

---

## 4. What syncs and what stays local (exact list)

Deny by default: the sync engine only ever reads tables and columns listed in
`src/shared/sync/tables.ts`. A test fails if any column of a synced table is in neither the synced
list nor the local-only list, so a future migration can't add a column that silently syncs (or
silently doesn't).

### Synced

| Table | Synced columns | Local-only columns / notes |
|---|---|---|
| `tasks` | `uid`, `parent_id`→`parent_uid`, `level`, `title`, `description`, `status`, `deadline`, `priority`, `recurrence`, `assignee`, `daily_minimum`, `finish_by`, `work_type_id`→`work_type_uid`, `sort_order`, `created_at`, `updated_at`, `completed_at`; `number` (= PC id) | **`repo_path`** (a path on this PC; meaningless on the phone, and per person once teams exist) |
| `task_completions` | all (`task_uid`, `occurrence_date`, `completed_at`) | Insert-only. Unique on (`task_uid`, `occurrence_date`) so completing the same occurrence on both devices logs it once |
| `task_notes` | all (`task_uid`, `created_at`, `author`, `text`) | Append-only on both sides; the Postgres table gets the same no-update/no-delete rule |
| `time_entries` | `task_uid`, `started_at`, `ended_at`, `note`, `source`, `work_type_uid`, `category_uid`, `tags`, `billable`, `import_project`, `import_client`, `import_task`, `import_key`, `created_at`, `updated_at` | — (Clockify labels are names, not secrets; the Clockify API key stays in Credential Manager) |
| `work_types` | all | — |
| `time_categories` | all (`task_id`→`task_uid`) | — |
| `up_next` | `task_uid`, `position`, `added_at` | — |
| `countdowns` | all (`root_id`→`root_uid`) | — |
| `ideas` | all (`project_id`/`task_id` → uids) | — |
| `idea_tags` | all | — |

### Never synced (stay on the PC)

| What | Why |
|---|---|
| Money: `money.fdm` and every money table | Never leaves the PC (rule from Phase 1.13). It isn't in `forge-desk.db` anyway |
| `app_settings` (all keys) | Holds `money_ai_access`, Watch summary model/cap, `brief.lastSeenAt` — per device |
| `queue_state` | The PC runner's state; a phone can't run the queue |
| `assets`, `asset_roots`, `asset_tags` | File paths on this PC; and this guarantees nothing from `Art_Projects/Explicit/` can be synced (it is never indexed in the first place) |
| `email_messages`, `email_category_messages`, `email_categories`, `email_sync` | Personal mail headers/previews — privacy |
| `watch_channels`, `watch_videos`, `watch_summaries`, `watch_api_usage` | Not in phone scope v1; Patreon episodes come from a private feed |
| `video_stats`, `video_stats_history` | Not in phone scope v1 |
| `idea_images` | BLOBs up to 10 MB × 20 per idea. Later via a Supabase Storage bucket (task 13.L1); the phone shows "N images (on PC)" |
| Files next to the DB: `calendars.json` (iCal secret addresses), `watch-secrets.json` (Patreon RSS), `gmail-credentials.dpapi`, `website-config.json`, all `*-cache*` files, `thumbs/` | Secrets or caches |
| Windows Credential Manager: Anthropic, Clockify, YouTube API keys, SimpleFIN access URL, money key, and the new sync refresh token | Secrets never leave Credential Manager |

**One thing to be aware of:** task descriptions, notes and idea bodies *do* sync. If a secret or
password was ever pasted into one, it goes to Supabase. Supabase encrypts at rest, and only Matt's
account can read it through RLS, but it's worth a search before the first upload (the first-sync
screen will say so).

---

## 5. Conflict rules (same item edited on phone and PC)

| Situation | Result |
|---|---|
| Different fields of one item (phone: title, PC: status) | Both kept (per-field clocks) |
| Same field on both | The later edit (HLC) wins; the losing value goes to `sync_conflicts` |
| Deleted on one side, edited on the other | **Delete wins.** The edit is rejected and saved in `sync_conflicts` (with the full row) so it can be recreated |
| New child added under an item deleted elsewhere | Rejected (parent is a tombstone); the child is kept in `sync_conflicts` and listed in Settings › Sync with "Recreate under…" |
| Moved on both sides | `parent_uid` + `sort_order` are one field group: last move wins. The server refuses a move that breaks the level rules or makes a cycle; the device then gets the server's version on pull |
| Two items given the same `sort_order` | Tie broken by uid; harmless |
| Same recurring occurrence completed on both | One `task_completions` row (unique on task + occurrence date); both devices computed the same next deadline |
| Completed on one side, reopened on the other | Last edit wins on `status`/`completed_at` (one field group); ancestors re-open by the normal rule on the device that reopened, and those writes sync too |
| Notes | No conflicts: append-only, both sides' notes appear, ordered by `created_at` |
| Timer started on phone while one runs on the PC | Server and repair step keep "one running timer": the earlier one is stopped at the later one's start, same as starting a timer locally |
| Claude Code updates a task while Matt edits it on the phone | Same per-field rule; Claude Code mostly writes `status` and notes, Matt mostly title/description, so they rarely collide |

---

## 6. Sign-in and Row Level Security

- **Supabase Auth, email + password**, with **TOTP 2FA** turned on once it works. (Magic links are
  awkward on Android: the link opens in Chrome, not in the installed app.)
- **Sign-ups off** (Auth › "Allow new users to sign up" = off). Matt's user is created in the
  dashboard. Nobody else can create an account, even with the public key.
- **Keys:** only the public *publishable* key (`sb_publishable_…`) is ever in the app or the PWA.
  The secret/service-role key is never put in any Forge Desk file, env var or repo. The PC app
  refuses a secret key the same way the Website page does today.
- **Tokens:** PC: the refresh token in Windows Credential Manager (`ForgeDesk/Sync refresh token`),
  access token in memory only; signing out deletes it. Phone: supabase-js keeps its session in the
  PWA's storage; "Sign out" also wipes the local database.
- **Team-ready schema, team features off:**
  - `workspaces (id uuid, name, created_at)` and `workspace_members (workspace_id, user_id, role
    owner/member)`. A Postgres trigger creates Matt's personal workspace on first sign-in.
  - Every synced table has `workspace_id`. RLS on every table:
    `using (is_member(workspace_id))` where `is_member()` is a `security definer` function that
    checks `workspace_members` for `auth.uid()`. Same check inside `sync_push`.
  - `anon` gets nothing (all grants revoked); `authenticated` gets SELECT on the tables and EXECUTE on
    the two RPCs, nothing else.
  - Turning team sync on later = invite flow + a shared workspace + per-workspace `number` sequence
    + `assignee` that can name people. None of that is built now; there is no UI to add members.

---

## 7. Keeping migrations in step

- **SQLite (both devices):** `src/shared/db/schema.ts` as today; the phone runs the same file, so the
  PC and the phone always have the same local schema for the same app version.
- **Postgres:** `supabase/migrations/*.sql` in this repo (Supabase CLI format), its own numbering.
  Applied by Claude Code with the guarded `npm run supabase:push` (Forge #351; section 14). Postgres changes are **additive only** (new
  nullable/defaulted columns, new tables), so an older client keeps syncing.
- **`SYNC_SCHEMA_VERSION`** constant in `src/shared/sync/tables.ts`, and a `sync_meta` row on the
  server with the version it is at. Each sync compares them:
  - server newer than the app → the app keeps syncing the columns it knows and says "update Forge
    Desk"; server-only columns are left alone (they're per-field, so nothing is overwritten);
  - app newer than the server → the app syncs nothing and says "run `supabase db push`" (Settings ›
    Sync), and keeps working locally.
- **New rule for CLAUDE.md › Conventions:** a migration that adds a column or table must classify it
  in `tables.ts` as synced or local-only (the test enforces it); if synced, the same change goes in a
  new `supabase/migrations` file and `SYNC_SCHEMA_VERSION` goes up. Parallel review branches renumber
  Supabase migrations at integration the same way SQLite ones are renumbered today.
- The PWA updates itself (service worker: new version on next open). The PC app updates through the
  existing "A newer Forge Desk is ready" banner. The version check covers the gap between them.

---

## 8. MCP server (#106)

- **Keeps reading the local SQLite file.** No tool changes; everything Claude does goes through the
  outbox like any other write, so it reaches the phone on the next push.
- **Pulls on its own when the app isn't syncing:** before a read tool runs, if the last pull is
  older than 2 min and no other process holds the sync lease, the MCP server runs one sync (with a
  4 s time limit; offline or slow = answer from local data, as the Website/Email tools already do).
  It reads the refresh token from Credential Manager like the app does.
- `get_task` / `list_tasks` add `uid` and a `syncState` (`synced` / `pending` / `conflict`) per item
  so Claude can tell whether the phone has the latest.
- **Not covered:** Claude in chat on the phone uses the local MCP server through the PC, so with the
  PC off chat can't see the board. A remote MCP endpoint reading Supabase (e.g. a Supabase Edge
  Function) would fix that; listed as a later option (13.L3), not part of this milestone.

---

## 9. Work queue and Claude Code

- `queue.ts wait` runs a sync (same lease) about every 5 minutes, so an item Matt queues for
  claude-code from the phone gets picked up even if the Forge Desk window isn't open.
  `nextQueueTask()` is unchanged; it only sees items once pulled.
- Items created on the phone under a project only get picked once the PC has given them a number
  (it does that on pull), so branch names stay `claude/task-<number>-…`.
- Claude Code's status changes and hand-back notes push back, so the phone shows "in review" and the
  report soon after.
- `repo_path` stays local, so linking repos is still done on the PC. `queue_state` stays local; the
  phone shows the queue badge only if a later task adds a tiny synced "queue status" row.
- The Review page, merges and rebuilds stay PC-only. Pushing the repo is still manual.

---

## 10. Backups

1. **Local snapshot (new):** once a day the app runs `VACUUM INTO
   %APPDATA%\ForgeDesk\backups\forge-desk-YYYY-MM-DD.db` and keeps the last 14. Covers *all* local
   tables, including the local-only ones. (Money keeps its own encrypted file; it can be copied the
   same way, still encrypted.)
2. **Supabase as an off-site copy of the board:** after every sync the synced tables are on Supabase.
   Losing the PC = install, sign in, pull: the board, notes, time and ideas come back (local-only
   tables come from the snapshot on the old disk, if any).
3. **Losing Supabase** (deleted, paused too long, bad migration): the PC still has everything;
   "Re-upload everything" in Settings › Sync clears `last_pull_seq` and pushes all rows to a fresh
   project.
4. **Optional weekly server dump:** `supabase db dump --data-only` to a dated file (a button or a
   scheduled task). The Free plan has no downloadable automatic backups, so this is the only
   point-in-time copy of the server side.
5. **Phone:** a cache; "Sign out" or a lost phone loses nothing that was synced.

---

## 11. Hosting and cost

| Piece | Where | Cost |
|---|---|---|
| Database + auth | Supabase **Free** plan, own project ("forge-desk"), region nearest Matt (US West) | $0. Limits far above our size (500 MB DB; the board is a few MB) |
| Phone app (static PWA) | **Vercel Hobby** (free; personal, non-commercial use, which this is) from this repo, or Cloudflare Pages / GitHub Pages as free alternatives | $0 |
| Total | | **$0/month** |

**Flags on these defaults:**

- **Free project limit.** Supabase allows 2 active free projects per account. If the togetherforge.net
  projects already use both, the options are: a separate Supabase account for Forge Desk (simplest,
  also keeps it fully apart from the website), pausing an unused project, or Pro ($25/month).
  Check before task 13.2.
- **Free projects pause after ~1 week with no activity.** Daily syncing counts as activity, so this
  only bites after a long break (holiday with the PC off and no phone use). A paused project is
  un-paused from the dashboard; nothing is lost, and the PC keeps working meanwhile.
- **Vercel Hobby** is for non-commercial use. Forge Desk is a personal tool, so that's fine; if it
  ever becomes a studio tool for the team, Cloudflare Pages (free, no such clause) is the drop-in.

---

## 12. Phone app (PWA) scope v1

- **Screens:** Today (same sections as the PC: daily minimums, overdue, due today, next 7 days,
  countdown cards), task tree (collapsible, progress bars), item detail (fields, notes, add note),
  quick add (title + parent picker, defaults to the last parent used), complete/reopen with Undo,
  timer start/stop on items with a running-timer bar, Settings (account, sync status, conflicts,
  sign out + wipe).
- **Offline:** everything works offline; a small "Offline · 3 changes waiting" chip; syncs when back.
- **Code:** `src/mobile/` (Vite + React 19, same TypeScript rules), sqlite-wasm in a Web Worker,
  `@supabase/supabase-js` for auth and RPCs, a service worker for offline loading, a web manifest
  with the Forge Desk icon. Reuses `src/shared/db` (repositories through `DbLike`) and the shared
  sync engine. New views, not the desktop ones (they aren't built for a phone screen).
- **Not in v1:** Board, Timeline, Map, Watch List, Email, Money, Assets, Review, idea images, push
  notifications.

---

## 13. Build breakdown (one queue task each, in order)

Each task: own branch, tests in the repo's style, no network in tests, verification line kept green.

1. **Sync groundwork in SQLite.** Migration 24 (`uid` columns + backfill, `sync_outbox`,
   `sync_state`, `sync_conflicts`), `src/shared/sync/tables.ts` (column map, local-only list,
   `SYNC_SCHEMA_VERSION`), trigger installer + `sync_applying()` registered in `openDatabase()`, HLC.
   New `npm run test:sync`: outbox contents for app/MCP-style writes, cascades, no echo while
   applying, the "every column classified" check, branch-DB upgrades still pass `test:db`.
2. **Supabase schema as code.** `supabase/config.toml` + migrations: workspaces/members, mirror
   tables, RLS, `is_member()`, `server_seq`, tombstones, notes append-only rule, `sync_push` /
   `sync_pull`. Tested with **PGlite** (Postgres in WASM, dev dependency, needs Matt's OK) with a stub
   `auth.uid()`: RLS isolation between two users, field-level merge, delete-wins, level/cycle checks,
   one-running-timer, append-only notes. No real Supabase.
3. **Sync engine (Node).** `SyncEngine` over a `SyncTransport` interface (real one = supabase-js
   RPCs; test one = PGlite). Push/pull/apply/repair, lease, number authority, conflicts log, schema
   version gate. Two-device scenarios in tests (PC + "phone" = two SQLite files against one PGlite).
4. **PC app: Settings › Sync.** Project URL + publishable key (validated like the Website page:
   https only, refuses secret keys), sign in (refresh token in Credential Manager), first-upload
   screen (with the "descriptions sync" warning), status/last sync/pending count, conflicts list,
   Sync now, Re-upload everything, sign out. Sync timer in the main process; sidebar sync badge.
   Bundles `@supabase/supabase-js` per the "bundle runtime deps" convention.
5. **MCP server + queue.ts sync (#106).** Sync-before-read with lease and 4 s limit, `uid` /
   `syncState` on task tools, `queue.ts wait` periodic sync; extend `test:mcp` / `test:queue` with a
   fake transport.
6. **`DbLike` refactor.** Repositories accept the small interface instead of `DatabaseSync`; no
   behaviour change; all existing tests green. (Can run in parallel with 2–5.)
7. **Mobile shell.** `src/mobile/` Vite app, sqlite-wasm (`opfs-sahpool`) worker running the shared
   migrations, auth screen, sync engine wired to supabase-js, service worker + manifest + icons,
   `npm run dev:mobile` / `build:mobile` / `test:mobile` (adapter + engine under sqlite-wasm in Node).
   *As built (Forge #305):* no `vite-plugin-pwa`: a small build step generates `sw.js` from the built
   files (`src/mobile/pwa.ts`). The engine runs in the worker, but supabase-js and the session stay on
   the page: the worker asks the page to run each RPC (`src/mobile/db/protocol.ts`), so no token enters
   the worker. Sign-in asks for the TOTP code when the account has one. Signing in with a different
   account wipes the phone's copy first.
8. **Mobile: Today, tree, quick add, complete/reopen.**
   *As built (Forge #306):* `DbHost` methods `today` / `tree` / `quickAdd` / `complete` / `reopen` over
   the shared `TaskRepository` in the worker (made phone-safe: no Node imports on its path); screens in
   `src/mobile/app/Board.tsx` (bottom tabs Today / Tasks / Phone, a + button for quick add, Undo after
   completing). Quick add sets title, parent and due date only; everything else waits for 9/11.
9. **Mobile: item detail, notes, timer.**
10. **Deploy config.** `vercel.json` (SPA fallback, cache headers for the service worker, CSP allowing
    only the Supabase project URL), README section; Matt connects Vercel (section 14).
    *As built (Forge #308):* `vercel.json` is generated from `src/mobile/deploy.ts`. vercel.json can't read
    env vars, so its CSP header allows `https://*.supabase.co`, and the build adds a `<meta>` CSP that allows
    only the project in `VITE_SUPABASE_URL` (the browser enforces both). README "Phone app: one-time
    Supabase + Vercel setup" has the click-by-click steps.
11. **Backups.** Daily `VACUUM INTO` snapshots with retention, "Download server copy" (or documented
    `supabase db dump`), restore steps in CLAUDE.md.

Later, not in this milestone: **L1** idea images via Supabase Storage; **L2** sync Watch List /
Up Next queue badge to the phone; **L3** remote MCP over Supabase so chat works with the PC off;
**L4** team sync (#73): invites, shared workspace, server-side task numbers.

---

## 14. Matt's setup checklist

- [ ] **Supabase account/project:** check how many free projects the account already has. Create a
      new project "forge-desk" (new account or org if both free slots are taken), region US West.
      Save the database password in your password manager. Never use the togetherforge.net projects.
- [ ] **Auth settings:** Authentication › Providers › Email on; Sign In / Providers › "Allow new
      users to sign up" **off**; Users › Add user (your email + a strong password, auto-confirm).
      Turn on TOTP MFA after task 4 works.
- [ ] **Copy two values** from Project Settings › API: the Project URL and the **publishable** key.
      Do not copy the secret/service-role key anywhere.
- [x] **Supabase CLI** (Forge #351): Claude Code does it with the guarded scripts (pinned devDependency,
      `npm run supabase:link` / `supabase:push`, Forge Desk's project only; CLAUDE.md › Supabase CLI).
      Matt's part: the one-time `supabase login` (click Allow). Whenever a merge adds a
      `supabase/migrations` file, the work queue runs `npm run supabase:push`.
- [ ] **Approve new dependencies** when their tasks come up: `@supabase/supabase-js`,
      `@sqlite.org/sqlite-wasm`, `@electric-sql/pglite` (tests only), possibly `vite-plugin-pwa`.
- [ ] **Forge Desk on the PC** (after task 4): Settings › Sync › paste URL + key, sign in, review the
      first-upload screen, upload.
- [ ] **Vercel** (after task 10): Hobby account, import the GitHub repo, set the build command/output
      from the README, add `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` env vars. Then in
      Supabase › Authentication › URL Configuration set the Site URL to the Vercel address.
- [ ] **Phone:** open the Vercel address in Chrome, sign in, menu › "Install app".

---

## 15. Matt's defaults: agree / flag

| Default | Verdict |
|---|---|
| Separate Supabase project, never the togetherforge.net ones | **Agree.** Flag: free-project limit (2 per account) and the 1-week inactivity pause (section 11) |
| Sign-in for Matt only, team-ready schema, team off | **Agree.** Use password + TOTP rather than magic links (PWA link handling on Android) |
| Never sync money / secrets / Explicit | **Agree**, and widened: email cache, Watch List, asset index, video stats, app settings, queue state and `repo_path` also stay local; idea images wait for Storage (section 4). Note that free text in descriptions/notes does sync |
| Phone offline, PC offline | **Agree.** One visible effect: an item created on the phone shows no `#number` until the PC has synced it (section 2) |
| PWA on Vercel free | **Agree.** Hobby is fine for personal use. A PWA can't sync in the background on Android, so it syncs when opened; no push notifications in v1 |

Considered and not recommended: a hosted sync product (PowerSync, ElectricSQL) — it would save
writing the engine but adds another account/vendor and still needs the business rules on the phone;
the data here is small and the rules are custom, so a ~1-file push/pull engine over two RPCs is the
smaller risk. End-to-end encryption of task text — it would stop the server from checking
invariants and make team sharing much harder; RLS + encryption at rest is the chosen trade-off.
