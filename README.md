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

Forge Desk can push a short alert to your Android phone when an auto-merge (or a merge from the Review page or the phone) stops and waits for you, a task is set to blocked, or the work queue stops, dies or hits its blocked streak (optional: an evening summary, and "a task arrives in Review"). With the phone app's address filled in, tapping an alert about a task opens it on the phone's Review tab (see "Review and merge from the phone" below). Setup, once:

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

## Phone app: one-time Supabase + Vercel setup

The phone app (`src/mobile`) is a website you install on your phone. It keeps its own copy of the board and syncs it with the PC through a Supabase project of your own. Vercel hosts the website for free. Most steps need you, because they are your accounts; Claude Code does the Supabase tables (step 4). About 30 minutes. Do it in this order.

### 1. Supabase: create the project

1. Go to https://supabase.com/dashboard and sign in (or sign up).
2. Check how many projects you already have. The free plan allows **2 active free projects**. If both are taken (for example by the togetherforge.net projects), make a **new organization** or a **separate Supabase account** for Forge Desk. **Never use the togetherforge.net projects for Forge Desk.**
3. Press **New project**. Name: `forge-desk`. Database password: press **Generate a password** and save it in your password manager. Region: **West US** (the one nearest you). Plan: **Free**. Press **Create new project** and wait until it says it's ready (a minute or two).

### 2. Supabase: sign-in for you only

1. Left sidebar: **Authentication › Sign In / Providers**. Make sure **Email** is enabled. Turn **Allow new users to sign up** **off** and press **Save** (so nobody else can make an account).
2. **Authentication › Users › Add user › Create new user.** Enter your email and a strong password (save it in your password manager), tick **Auto Confirm User**, press **Create user**.

### 3. Supabase: copy two values (and only these two)

1. Left sidebar: **Project Settings** (gear icon) **› Data API**: copy the **Project URL** (looks like `https://abcdefghijkl.supabase.co`).
2. **Project Settings › API Keys**: copy the **Publishable key** (starts with `sb_publishable_`). If you only see the older keys, use the one labelled **anon public**.
3. **Never copy the secret key** (`sb_secret_…`) or the **service_role** key anywhere. Forge Desk refuses them, but don't paste them into Vercel, chat or a file.

### 4. Supabase: create the tables (Claude Code does this)

Claude Code applies the tables itself with the repo's guarded scripts (`npm run supabase:*`, see CLAUDE.md › Supabase CLI). They only ever touch the project whose Project URL is `VITE_SUPABASE_URL` in `.env.local` (git-ignored) and refuse the togetherforge.net projects. Your part:

1. Put the two values from step 3 in `E:\Coding\Forge_Desk\.env.local` (git-ignored, never committed) as two lines: `VITE_SUPABASE_URL=<Project URL>` and `VITE_SUPABASE_PUBLISHABLE_KEY=<publishable key>`.
2. Once only, if the Supabase CLI on this PC isn't logged in yet: when Claude Code runs `npm run supabase:login`, a browser tab asks to allow the Supabase CLI. Click **Allow**.
3. Only if Claude Code asks: run `npm run supabase:password` in the repo folder and paste the database password from step 1 (it goes into Windows Credential Manager, never a file).

Claude Code then runs `npm run supabase:link` and `npm run supabase:push` (which shows the migrations, applies them and checks the tables, row level security and functions exist). Later, whenever Forge Desk says the server needs updating ("run supabase db push"), the work queue runs `npm run supabase:push`; you don't.

### 5. Forge Desk on the PC

1. Open Forge Desk › **Settings › Sync (phone app)**. Paste the Project URL and the publishable key, press **Save**.
2. Sign in with the email and password from step 2.
3. Press **Review the first upload…**, read the list and the warning (task descriptions, notes and idea text are uploaded as they are; money, email, Watch List, assets, repo paths and secrets stay on the PC), then **Upload N rows and start syncing**.

### 6. Vercel: host the phone app

1. Go to https://vercel.com/signup and sign up with **Continue with GitHub** (the free **Hobby** plan; fine for a personal tool).
2. On the dashboard press **Add New… › Project**. Under **Import Git Repository** find **Forge_Desk** and press **Import**. (If it isn't listed, press **Adjust GitHub App Permissions** and give Vercel access to the Forge_Desk repository.)
3. On the **Configure Project** page:
   - **Project Name:** `forge-desk` (this becomes the address, e.g. `forge-desk.vercel.app`; if it's taken Vercel adds a few letters).
   - **Framework Preset:** **Other**. **Root Directory:** leave it as `./`.
   - **Build and Output Settings:** leave them alone. The repo's `vercel.json` already sets them (install `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci`, build `npm run build:mobile`, output `dist-mobile`).
   - **Environment Variables:** add two:
     - Key `VITE_SUPABASE_URL`, value: the Project URL from step 3.
     - Key `VITE_SUPABASE_PUBLISHABLE_KEY`, value: the publishable key from step 3.
4. Press **Deploy** and wait for "Congratulations!" (a few minutes). Copy the address it shows (e.g. `https://forge-desk.vercel.app`).
5. From now on every push to `main` on GitHub builds and publishes the phone app again by itself. Nothing in Forge Desk pushes; that stays your call.

### 7. Supabase: tell it the app's address

1. Back in Supabase: **Authentication › URL Configuration**. Set **Site URL** to the Vercel address from step 6 (e.g. `https://forge-desk.vercel.app`) and press **Save**.
2. For the Android app (see "Android app" below): on the same page under **Redirect URLs** press **Add URL**, enter `forgedesk://app` and press **Save**. Sign-in in the app is email + password (+ your 2FA code) on the app's own screen, so it never leaves the app; this entry is only there so any Supabase email link (e.g. a password reset) may come back to the app instead of a website.

### 8. Phone

1. On your Android phone open the Vercel address in **Chrome**.
2. Sign in with the email and password from step 2.
3. Chrome menu (⋮) › **Add to Home screen › Install** (or **Install app**). Open Forge Desk from the home screen from now on. It works offline and syncs when it's open and online.

### Review and merge from the phone (Forge #358)

The phone app opens on **Review**: everything Claude Code handed back, the same list as the PC's Review page.

- Each card shows the item (`#number`, title, project), the reviewer's verdict (**PASS** / **CONCERN**), the files changed (+/- lines) and where the merge stands (Ready to merge, Conflicts in …, Stopped: …).
- Tap a card for the details: the reviewer's text, "Needs your attention", branch and commits, every changed file (tap one for its diff; big diffs are trimmed, the PC has the rest), the task's description and Claude Code's notes (latest first).
- **Merge** / **Retry merge** (after a stopped merge) / **Send back** (type what needs changing; it becomes a note and the task goes back to the queue). The phone only sends the request: **Forge Desk on the PC does the merge**, through the very same merge queue and checks as the PC's Merge button, and reports back. The screen shows it live: *Queued → Merging on PC → Merged* (or *Failed: <reason>*). If the PC hasn't picked it up within a minute it says **"PC offline? Forge Desk must be running"**; the request waits up to 24 hours, then expires.
- A double tap never merges twice: the server keeps one open merge per item, and the PC runs each request once.
- Needs: sync set up (steps 1-5 above, signed in and first upload done) and Forge Desk running on the PC. The PC checks for new requests every 10 seconds and publishes the Review list whenever it changes. Repo paths never leave the PC (the phone sees the project's name).
- **Server update (once):** the Review tab needs the `20261201000001_review_remote.sql` migration on Supabase; Claude Code applies it with `npm run supabase:push`.
- **Alerts that open the item:** in Forge Desk **Settings › Notifications**, fill in **Phone app address** (your Vercel address, e.g. `https://forge-desk.vercel.app`). Tapping a phone alert about a task (a stopped merge, a blocked task, and, if you switch it on, "a task arrives in Review") then opens it on the phone's Review tab.

### Time on the phone (Forge #360)

The **Time** tab shows today's and this week's tracked time (Monday to today, ticking while a timer runs), the running timer with **Stop**, **Start timer on…** (search any open item) plus one-tap restarts of the items you timed last, and this week's entries by day. Tap an entry to fix its **start** and **end** (a running timer only has a start, e.g. to backdate it). It all works offline and syncs with the PC like the rest of the board; nothing new is needed on Supabase.

### Watch later on the phone (Forge #361)

The **Later** tab shows the PC's **Watch later** list in your order: thumbnail, length (when known), title and channel. Tap a video to open it (in the Android app a YouTube link opens the YouTube app; a Patreon episode opens its post). **Watched** marks it watched: like Review, the phone only sends the request and **Forge Desk on the PC** marks it watched (the same as its own Mark watched), so it disappears from the list on both. If the PC is off the request waits (up to 7 days) and the tab says so.

- Only what the list needs goes to Supabase (title, channel, length, thumbnail and link of each saved video, published by the PC whenever the list changes); descriptions, summaries, the rest of the Watch List and the Patreon RSS link stay on the PC. Save videos for later on the PC's Watch List as before.
- **Server update (once):** the tab needs the `20261202000001_watch_later_remote.sql` migration on Supabase; Claude Code applies it with `npm run supabase:push`.

### Android app (Forge #359)

The same phone app, wrapped as a real Android app with [Capacitor](https://capacitorjs.com): full screen with no Chrome bar, its own icon, native notifications, installed from an APK file (no Play Store). It is the same code as the Vercel web app (`src/mobile`); the web app keeps working.

#### Install on the phone (each new phone, once)

1. On the phone open https://github.com/MatchewXD/Forge_Desk/releases and tap the newest **Forge Desk … (Android)** release, then the `Forge-Desk-<version>.apk` file. Chrome downloads it (if it warns "This type of file can harm your device", tap **Download anyway**).
2. Tap the download (or open **Files › Downloads** and tap the .apk). The first time, Android says installing unknown apps isn't allowed: tap **Settings**, switch on **Allow from this source** for Chrome (or Files, whichever opened it), and go back.
3. Tap **Install**. If Play Protect asks, tap **More details › Install anyway** (it doesn't know apps that aren't from the Play Store).
4. Open **Forge Desk** from the home screen. Sign in with the email and password from step 2 of the setup above (and the 2FA code if you have one). The board downloads and the app opens on Review.
5. When it asks to send notifications, tap **Allow**.
6. If you used the Chrome install before: remove that one (long-press its icon › **Uninstall** / **Remove**) so you don't have two.
7. Optional, so tapping an ntfy alert opens the app: in Forge Desk on the PC, **Settings › Notifications › Phone app address** = `forgedesk://app`.

#### Updates

When a newer APK is published, the app shows **"Forge Desk <version> is available · Download"** (it checks at start and every few hours). Tap **Download**, then open the file: Android installs it over the old one and keeps your sign-in and board. (This only works with APKs signed with the same key; see "The signing key" below.)

#### Notifications: what works and the limits

- **In the app:** while the app is open or was recently in the background, it looks at the PC's Review list every minute and shows a native notification for **"Ready for review: #N title"** and **"Merge stopped: #N title: reason"**, once each. Tapping one opens the item.
- **While the app is closed:** Android stops apps in the background, so the app itself can't check. For alerts at any time, keep using **ntfy** (README › "Phone alerts when work gets stuck"): it is a real push that arrives within seconds even when Forge Desk is closed. Switch on "a task arrives in Review" there if you want that one too, and set **Phone app address** to `forgedesk://app` so tapping the alert opens the item in the app. (Real push straight into the app would need a Firebase project and server keys on the PC; ntfy gives the same result without them.)
- Notifications are plain text (number, title, reason); no code or secrets.

#### Building the APK (on this PC)

Chosen: **build on this PC** rather than GitHub Actions, because the signing key and its password can then stay on the PC (a file outside the repo + Windows Credential Manager, like the Supabase password) and never go into GitHub secrets; and a build doesn't depend on pushing.

One-time setup (about 15 minutes, ~5 GB):

1. Install **Android Studio** from https://developer.android.com/studio (default options). Start it once and finish the **Setup Wizard** (Standard): it downloads the Android SDK into `%LOCALAPPDATA%\Android\Sdk`. Close it. (It brings its own Java; nothing else to install. `npm run android:apk -- status` shows what it found.)
2. In `E:\Coding\Forge_Desk`: `npm run android:apk -- keystore`. This makes the release signing key once (see below).
3. Back it up right away: `npm run android:apk -- backup <folder>` (a USB stick or a cloud-drive folder). It copies the key file there and prints its password once: save the password in your password manager as "Forge Desk Android keystore".

Each release:

1. `npm run android:apk` builds `dist\android\Forge-Desk-<version>.apk` (signed; the version is package.json's, the same as the PC app's). It uses `.env.local`'s Supabase URL + publishable key, so the app needs no setup on the phone.
2. Publish it: GitHub › Forge_Desk › **Releases › Draft a new release**, tag `android-v<version>` (e.g. `android-v0.41.0`, "create new tag on publish"), title `Forge Desk <version> (Android)`, drag the .apk into the files, **Publish release**. Installed apps then offer the update. (The tag must start with `android-v` and the release must have the .apk attached; drafts and pre-releases are ignored.)

#### The signing key (keep it safe)

- **Where:** the key file is `%APPDATA%\ForgeDesk\android-signing\forge-desk-release.p12` (next to the Forge Desk database, outside the repo; `*.p12` / `*.jks` / `android-signing/` are git-ignored as well). Its password is only in **Windows Credential Manager** as `ForgeDesk/AndroidKeystorePassword`. Neither is ever in git, a log or a command line.
- **Why it matters:** Android installs an update only if it is signed with the same key. **If the key or its password is lost, the next APK can't update the installed app**: you'd have to uninstall it (the board downloads again from the server; nothing synced is lost) and install the new one, and make a new key.
- **Back up** both with `npm run android:apk -- backup <folder>` (key file + password for your password manager). **Restore** on a new PC: put the file back at the path above (or set `FORGE_ANDROID_KEYSTORE` to it) and run `npm run android:apk -- password`, then paste the password and press Enter (it goes into Credential Manager). `npm run android:apk -- keystore` never replaces an existing key.

### What the hosting config does (`vercel.json`)

- **Single-page app:** any address that isn't a real file opens the app; a missing script or icon gives a plain 404 instead.
- **Caching:** `sw.js` (the offline service worker), the page and the manifest are always re-checked, so a new build reaches the phone on its next open ("A new version is ready · Reload"). The hashed files in `assets/` are cached for a year (their names change with every build).
- **Content-Security-Policy:** the app may load only its own files and talk only to Supabase. The header in `vercel.json` allows Supabase projects in general (`https://*.supabase.co`, because `vercel.json` can't read your settings), and the build adds a second policy inside the page that allows **only** the project in `VITE_SUPABASE_URL`; the browser applies both. `'wasm-unsafe-eval'` is there because the phone's SQLite database is WebAssembly. No inline scripts, no other websites, the app can't be framed.
- `vercel.json` is generated from `src/mobile/deploy.ts`; `npm run test:mobile` fails if they differ. Try the same headers locally: `npm run build:mobile`, then `npx vite preview --config vite.mobile.config.mts` (http://localhost:4174).
