# Forge Desk
A personal dashboard for all of my projects and productive working stuff to keep everything in one place and organized.

Electron + React + TypeScript desktop app with a local SQLite database. See [CLAUDE.md](CLAUDE.md) for architecture and roadmap.

## Getting started

Requires Node.js 22.13+ (uses the built-in `node:sqlite`).

```sh
npm install
npm run dev        # launch the app with hot reload
npm run test:db    # smoke-test the shared database layer
npm run test:mcp   # end-to-end test of the MCP server
npm run test:queue # end-to-end test of the /work-queue runner
npm run typecheck
```

## Install as a normal Windows app

```sh
npm run dist
```

Then run `dist\Forge-Desk-Setup-<version>.exe`. It installs for your user only (no admin) and adds a desktop shortcut and a Start menu entry. The installed app uses the same database as `npm run dev` and the MCP server. To update, bump `version` in `package.json`, run `npm run dist` again, and run the new installer over the old one. The installer isn't code-signed, so on first run Windows SmartScreen asks you to confirm (*More info › Run anyway*).

## MCP server (let Claude manage your tasks)

`src/mcp/server.ts` exposes `list_tasks`, `get_task`, `create_task`, `update_task`, `move_task`, `complete_task`, `add_note`, `list_notes`, `get_today`, `get_queue_status` and `set_queue_paused` over stdio, against the same database as the app. Changes appear in the running app within ~2 seconds.

- **Claude Code:** register it once at user scope so it's available in every repo:
  `claude mcp add --scope user forge-desk -e FORGE_DESK_AGENT=claude-code -- node E:/Coding/Forge_Desk/src/mcp/server.ts`
- **Claude Desktop:** add to `%APPDATA%\Claude\claude_desktop_config.json` and restart the app:

```json
{
  "mcpServers": {
    "forge-desk": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["E:\\Coding\\Forge_Desk\\src\\mcp\\server.ts"]
    }
  }
}
```

Data is stored in `%APPDATA%\ForgeDesk\forge-desk.db` (override with the `FORGE_DESK_DB` environment variable).

## Handing work to Claude Code

0. One-time setup: `npm run install:commands` (installs `/next-task` and `/work-queue` for all repos), register the MCP server at user scope (above), and in Forge Desk set the **Repo path** of each project you want Claude Code to work on (select the project, detail panel). The repo needs a `CLAUDE.md` that names its build/test commands.
1. In Forge Desk, set an item's **Assignee** to *Claude Code* and write the spec in its description and notes.
2. In Claude Code, in that project's repo, run `/next-task` (or `/next-task <id>`). It needs a clean working tree.
3. Claude builds the highest-priority item on a `claude/task-<id>-…` branch, runs the tests, commits, writes a report note on the item and sets it to **Review**.
4. Read the note in the detail panel, check the branch, then mark the item done, or add a note and set it back to *To do*.

### Work queue mode (hands-off)

Let a Claude Code session pick up queued work by itself while you only talk to Claude in chat:

1. Open a terminal in the folder that contains all your linked repos (`E:\Coding`) and start Claude Code there, with Remote Control if you want to watch it from your phone: `claude --remote-control "Work queue"`.
2. Run `/work-queue` (4 hours) or `/work-queue 8` (max 16).
3. Anything assigned to *Claude Code* under a project with a Repo path is picked up automatically, highest priority first, one at a time, each in a fresh subagent following `/next-task`. Finished items land in **Review** with a report note.
4. The sidebar badge in Forge Desk shows whether the queue is waiting, working, paused, stopped or not responding. Claude in chat can check it (`get_queue_status`) and pause/resume it (`set_queue_paused`).

It never pushes or merges. It skips (blocks with a note) tasks whose repo has uncommitted changes, and stops after the time limit or after 3 tasks in a row end blocked.

### Parallel lanes (one runner per project)

One big project can keep the single runner busy for hours while everything else waits. Run a **lane** per project instead: each lane is its own Claude Code session that only takes that project's tasks, so several projects move at once.

- One terminal per project, e.g. `cd E:\Coding\Hex_Arc` → `claude --remote-control "Magus lane"` → `/work-queue Magus Ascendant` (or `/work-queue 8 Magus Ascendant` for 8 hours). The lane is a project title, the repo's folder name or its repo path.
- A plain `/work-queue` (the main lane) keeps working on every project that no running lane owns.
- **Start several at once:** `npm run lanes -- "Magus Ascendant" "Forge Desk"` opens one Windows Terminal tab per lane in `E:\Coding` (`--hours N`, default 16; `--dir <folder>`; `--dry-run` only prints the commands). Lanes that are already running are skipped.
- Rules: one runner per repo (a second lane for the same project refuses to start, and no lane takes a task in a repo another lane is working in); each task is claimed in one database transaction, so two runners never get the same task; auto-merges run one at a time per repo, different repos in parallel.
- The sidebar badge lists every lane with **Pause** / **Stop**; Claude in chat sees them in `get_queue_status` (`lanes`) and can pause one (`set_queue_paused` with `lane`) or all (without).
- **Usage:** every running lane uses your Claude plan at the same time. Two lanes use it about twice as fast as one, so more lanes = you reach the plan's limits sooner.

### Phone alerts when work gets stuck (ntfy)

Forge Desk can push a short alert to your Android phone when an auto-merge stops and waits for you, a task is set to blocked, or the work queue stops, dies or hits its blocked streak (optional: an evening summary). Setup, once:

1. Install **ntfy** from Google Play (free, no account).
2. In Forge Desk open **Settings › Notifications** and press **Suggest a topic** (a long random name: anyone who knows it can read your alerts). In ntfy tap **+** and subscribe to exactly that topic on ntfy.sh.
3. Back in Forge Desk press **Save**, then **Send test**: the test alert should show on your phone within seconds.

Alerts are plain text, at most ~200 characters (task number, title, reason; never code, notes or secrets), one per event, grouped when several come within a minute, and held during quiet hours (default 11 PM–7 AM Pacific) until morning. Each kind can be switched off there. The server and topic are kept only in Windows Credential Manager. Alerts are sent by the app (every 30 s while it runs) and by the work-queue runner.

### Desktop shortcut: Forge Start

Run `npm run install:shortcuts` once (or `npm run install:shortcuts -- -Hours 6` to change the queue length; default 16, max 16; add `-- -Shutdown` to shut the PC down when the run reaches its time limit, off by default). It puts one shortcut on the desktop, **Forge Start** (the Forge Desk icon with an amber play badge), and removes the old **Forge Workday** / **Forge Weekend** shortcuts if they are there. Forge Start opens the Claude desktop app and Forge Desk, then a Windows Terminal tab in `E:\Coding` running `claude --remote-control "Work queue" --permission-mode acceptEdits "/work-queue 16"`, on any day of the week.

Forge Desk is found by its Start-menu AppID (`com.forgedesk.app`), then by name, and if neither works it starts `Forge Desk.exe` from the install folder Windows has on record (so a custom install folder works), then from `%LOCALAPPDATA%\Programs\Forge Desk`. Anything already running is skipped (the Claude Code tab too, if a `/work-queue` runner is alive). Problems (an app not installed, `claude` not on PATH) show in a message box. The shortcut runs `tools/shortcuts/launch.ps1` from this checkout, so re-run `install:shortcuts` if the repo moves. Try it without launching anything: `powershell -ExecutionPolicy Bypass -File tools/shortcuts/launch.ps1 -DryRun`.

### Watch later: YouTube playlist (optional, one-time setup)

**Watch later** on a Watch List card saves the video to Forge Desk's own Watch later list (works for Patreon too). If you connect YouTube, saving a YouTube video also adds it to one of your YouTube playlists (by default the one named "Up Next"). Forge Desk only ever *adds* videos; it never removes anything from your playlists. This needs a free Google Cloud project of your own, set up once (about 10 minutes; every step needs you, because it's your Google account):

1. Go to https://console.cloud.google.com/ and create a project (e.g. "Forge Desk").
2. **APIs & Services › Library:** search "YouTube Data API v3" and press **Enable**.
3. **APIs & Services › OAuth consent screen:** User type **External**, app name "Forge Desk", your email as support and developer contact. Scopes: you can skip this page. **Test users:** add your own Google account. Leave the app in "Testing" (it only needs to work for you).
4. **APIs & Services › Credentials › Create credentials › OAuth client ID:** Application type **Desktop app**, name "Forge Desk". Copy the **Client ID** and **Client secret**.
5. In Forge Desk: **Watch List › Watch later › YouTube playlist**, paste both and press **Save** (they're kept in Windows Credential Manager only), then **Connect YouTube**. Your browser opens Google's sign-in: pick your account and allow access (Google warns that the app isn't verified, because it's your own test app: choose *Continue*). Forge Desk picks your "Up Next" playlist; **Choose playlist…** changes it.

If adding to YouTube fails (offline, quota, signed out), the video is still saved in Forge Desk and the item says "Not added to YouTube: <reason>" with **Retry**. **Disconnect** forgets the sign-in; nothing changes on YouTube. In "Testing" mode Google may ask you to connect again about once a week.
