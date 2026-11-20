import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  AssetRepository,
  TaskRepository,
  WatchRepository,
  FileWatchSecrets,
  WATCH_CHECK_INTERVAL_MINUTES,
  type WatchCheckResult,
  type CreateTaskInput,
  type Assignee,
  type TreeOptions,
  type UpdateTaskInput,
  dataVersion,
  defaultDbPath,
  openDatabase
} from '../shared/db/index.ts'
import { WebsiteTaskboardService, type WebsiteConfig } from '../shared/website/index.ts'
import { CALENDAR_REFRESH_MS, CalendarService } from '../shared/calendar/index.ts'
import {
  DpapiCredentialStore,
  EMAIL_REFRESH_MINUTES,
  EmailService,
  type EmailAccountInput,
  type EmailSyncResult
} from '../shared/email/index.ts'
import { CHANNELS, type IpcResult } from '../preload/api'
import { registerAssetScheme, setupAssets } from './assets'
// Multi-size .ico (16-256px) used for the window and taskbar; `?asset` copies it next to the
// bundled main process so the path works in dev and in a packaged app.
import appIcon from '../../build/icon.ico?asset'

let db: DatabaseSync
let repo: TaskRepository
let watch: WatchRepository
let calendars: CalendarService
let mainWindow: BrowserWindow | null = null
let website: WebsiteTaskboardService
let email: EmailService

// The forge-asset:// scheme (asset files + thumbnails) must be registered before 'ready'.
registerAssetScheme()

function handle<A extends unknown[], T>(channel: string, fn: (...args: A) => T | Promise<T>): void {
  ipcMain.handle(channel, async (_event, ...args): Promise<IpcResult<T>> => {
    try {
      return { ok: true, data: await fn(...(args as A)) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}

// ---- Watch List feed checks: every WATCH_CHECK_INTERVAL_MINUTES, and on demand (app start, Check now) ----
let checking: Promise<WatchCheckResult> | null = null

/** One check at a time; a request while one runs gets that run's result. */
function checkWatchFeeds(): Promise<WatchCheckResult> {
  checking ??= watch
    .checkFeeds()
    .finally(() => {
      checking = null
      // This connection's own writes don't bump data_version, so tell the renderer directly.
      mainWindow?.webContents.send(CHANNELS.dbChanged)
    })
  return checking
}

function scheduleWatchChecks(): void {
  const runCheck = (): void => {
    checkWatchFeeds().catch((err) => console.error('[watch] check failed:', err))
  }
  // The first check comes from the renderer once it has loaded (so it can't miss the result).
  setInterval(runCheck, WATCH_CHECK_INTERVAL_MINUTES * 60_000)
}

// ---- Email (read-only Gmail): sync on start (asked by the renderer) and every EMAIL_REFRESH_MINUTES ----
let emailSyncing: Promise<EmailSyncResult> | null = null

function syncEmail(): Promise<EmailSyncResult> {
  emailSyncing ??= email.sync().finally(() => {
    emailSyncing = null
    mainWindow?.webContents.send(CHANNELS.dbChanged)
  })
  return emailSyncing
}

function scheduleEmailSync(): void {
  setInterval(() => {
    syncEmail().catch((err) => console.error('[email] sync failed:', err instanceof Error ? err.message : err))
  }, EMAIL_REFRESH_MINUTES * 60_000)
}

function registerIpc(dbPath: string): void {
  handle(CHANNELS.getTree, (opts?: TreeOptions) => repo.getTree(opts))
  handle(CHANNELS.getToday, (today?: string) => repo.getToday(today))
  handle(CHANNELS.getAncestors, (id: number) => repo.getAncestors(id))
  handle(CHANNELS.createTask, (input: CreateTaskInput) => repo.createTask(input))
  handle(CHANNELS.updateTask, (id: number, patch: UpdateTaskInput) => repo.updateTask(id, patch))
  handle(CHANNELS.moveTask, (id: number, parentId: number | null, index?: number) =>
    repo.moveTask(id, parentId, index)
  )
  handle(CHANNELS.completeTask, (id: number, cascade?: boolean) =>
    repo.completeTask(id, { cascade })
  )
  handle(CHANNELS.reopenTask, (id: number) => repo.reopenTask(id))
  handle(CHANNELS.listNotes, (taskId: number) => repo.listNotes(taskId))
  handle(CHANNELS.addNote, (taskId: number, text: string, author?: Assignee) =>
    repo.addNote(taskId, text, author)
  )
  handle(CHANNELS.deleteTask, (id: number) => repo.deleteTask(id))
  handle(CHANNELS.dbPath, () => dbPath)
  handle(CHANNELS.getQueueStatus, () => repo.getQueueStatus())
  // Website taskboard (read-only, from Supabase): the main process does the fetching and caching.
  handle(CHANNELS.getWebsiteConfig, () => website.getConfig())
  handle(CHANNELS.saveWebsiteConfig, (input: WebsiteConfig) => website.saveConfig(input))
  handle(CHANNELS.getWebsiteTaskboard, (refresh?: boolean) => website.getTaskboard({ refresh }))
  handle(CHANNELS.getWatchList, () => watch.getWatchList())
  handle(CHANNELS.markWatched, (videoId: string) => watch.markWatched([videoId])[0])
  handle(CHANNELS.markUnwatched, (videoId: string) => watch.markUnwatched(videoId))
  handle(CHANNELS.removeWatchChannel, (channelId: string) => watch.removeChannel(channelId))
  handle(CHANNELS.setWatchHideShorts, (channelId: string, hide: boolean) => watch.setHideShorts(channelId, hide))
  handle(CHANNELS.addWatchChannel, (input: string, hideShorts: boolean) =>
    watch.addChannelFromInput(input, { hideShorts })
  )
  handle(CHANNELS.checkWatchFeeds, () => checkWatchFeeds())
  // The link only travels renderer -> main; it is never sent back or logged.
  handle(CHANNELS.setWatchPatreon, (channelId: string, url: string) => watch.setPatreonFeed(channelId, url))
  handle(CHANNELS.removeWatchPatreon, (channelId: string) => watch.removePatreonFeed(channelId))
  // Email: read-only Gmail. Credentials stay in the main process (DPAPI); only the address goes out.
  handle(CHANNELS.emailList, () => email.getList())
  handle(CHANNELS.emailGet, (id: string) => email.getMessage(id))
  handle(CHANNELS.emailSync, () => syncEmail())
  handle(CHANNELS.emailTestAccount, (input: EmailAccountInput) => email.testAccount(input))
  handle(CHANNELS.emailSaveAccount, async (input: EmailAccountInput) => {
    const out = await email.saveAccount(input)
    void syncEmail().catch(() => undefined)
    return out
  })
  handle(CHANNELS.emailRemoveAccount, async () => {
    await email.removeAccount()
    mainWindow?.webContents.send(CHANNELS.dbChanged)
  })
  handle(CHANNELS.getCalendarEvents, (from: string, to?: string) => calendars.getEvents(from, to))
  handle(CHANNELS.listCalendars, () => calendars.listSources())
  handle(CHANNELS.addCalendar, async (name: string, url: string) => {
    calendars.addSource(name, url)
    return refreshCalendars(true)
  })
  handle(CHANNELS.renameCalendar, (id: string, name: string) => {
    calendars.renameSource(id, name)
    notifyCalendarChanged()
    return calendars.listSources()
  })
  handle(CHANNELS.removeCalendar, (id: string) => {
    calendars.removeSource(id)
    notifyCalendarChanged()
    return calendars.listSources()
  })
  handle(CHANNELS.refreshCalendars, () => refreshCalendars(true))
}

function notifyCalendarChanged(): void {
  mainWindow?.webContents.send(CHANNELS.calendarChanged)
}

/** Re-download calendar feeds (read-only; failures keep the cached copy) and tell the renderer. */
async function refreshCalendars(force: boolean) {
  const sources = await calendars.refresh({ force, maxAgeMs: CALENDAR_REFRESH_MS - 60_000 })
  notifyCalendarChanged()
  return sources
}

/** Calendar feeds: download on start, then every CALENDAR_REFRESH_MS (20 min). */
function scheduleCalendarRefresh(): void {
  void refreshCalendars(true)
  setInterval(() => void refreshCalendars(false), CALENDAR_REFRESH_MS)
}

/**
 * PRAGMA data_version changes only when a *different* connection commits, so this
 * detects edits from the MCP server (Phase 1.5) and tells the renderer to reload.
 */
function watchExternalChanges(): void {
  let last = dataVersion(db)
  setInterval(() => {
    const v = dataVersion(db)
    if (v !== last) {
      last = v
      mainWindow?.webContents.send(CHANNELS.dbChanged)
    }
  }, 1500)
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    show: false,
    title: 'Forge Desk',
    icon: appIcon,
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => (mainWindow = null))
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Links (also from the sandboxed email frame) open in the default browser; web and mail links only.
    if (/^(https?:|mailto:)/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function defaultThumbBase(): string {
  return join(app.getPath('appData'), 'ForgeDesk', 'forge-desk.db')
}

app.whenReady().then(() => {
  app.setAppUserModelId('com.forgedesk.app')
  const dbPath = defaultDbPath()
  db = openDatabase(dbPath)
  repo = new TaskRepository(db)
  website = new WebsiteTaskboardService()
  // The Patreon RSS link is a secret: kept in watch-secrets.json next to the DB, never in the DB.
  watch = new WatchRepository(db, { secrets: new FileWatchSecrets(dirname(dbPath === ':memory:' ? defaultThumbBase() : dbPath)) })
  calendars = new CalendarService()
  email = new EmailService(db, { credentials: new DpapiCredentialStore() })
  registerIpc(dbPath)
  setupAssets({
    assets: new AssetRepository(db),
    tasks: repo,
    thumbsDir: join(dirname(dbPath === ':memory:' ? defaultThumbBase() : dbPath), 'thumbs'),
    getWindow: () => mainWindow,
    handle
  })
  watchExternalChanges()
  createWindow()
  scheduleWatchChecks()
  scheduleCalendarRefresh()
  scheduleEmailSync()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  db?.close()
  if (process.platform !== 'darwin') app.quit()
})
