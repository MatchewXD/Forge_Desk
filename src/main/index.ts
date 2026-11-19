import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { basename } from 'node:path'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  AssetRepository,
  TaskRepository,
  WatchRepository,
  TimeRepository,
  parseClockifyFile,
  type ClockifyEntry,
  type ClockifyMapping,
  type TimeEntryFilter,
  type TimeEntryInput,
  type TimeReportQuery,
  type UpdateTimeEntryInput,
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
import { CHANNELS, type IpcResult } from '../preload/api'
import { registerAssetScheme, setupAssets } from './assets'
// Multi-size .ico (16-256px) used for the window and taskbar; `?asset` copies it next to the
// bundled main process so the path works in dev and in a packaged app.
import appIcon from '../../build/icon.ico?asset'

let db: DatabaseSync
let repo: TaskRepository
let watch: WatchRepository
let time: TimeRepository
/** Entries read by the last Clockify file pick, waiting for the mapping screen to finish. */
let pendingClockify: ClockifyEntry[] | null = null
let mainWindow: BrowserWindow | null = null
let website: WebsiteTaskboardService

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
  // Time tracking
  handle(CHANNELS.timeRunning, () => time.getRunning())
  handle(CHANNELS.timeStart, (taskId: number) => time.startTimer(taskId))
  handle(CHANNELS.timeStop, () => time.stopTimer())
  handle(CHANNELS.timeEntries, (filter?: TimeEntryFilter) => time.listEntries(filter))
  handle(CHANNELS.timeAddEntry, (input: TimeEntryInput) => time.addEntry(input))
  handle(CHANNELS.timeUpdateEntry, (id: number, patch: UpdateTimeEntryInput) => time.updateEntry(id, patch))
  handle(CHANNELS.timeDeleteEntry, (id: number) => time.deleteEntry(id))
  handle(CHANNELS.timeReport, (query: TimeReportQuery) => time.getReport(query))
  handle(CHANNELS.timeWeek, (today?: string) => time.getWeekTime(today))
  handle(CHANNELS.timeExportCsv, async (query: TimeReportQuery) => {
    const csv = time.reportCsv(query)
    const res = await dialog.showSaveDialog(mainWindow!, {
      title: 'Export time report',
      defaultPath: `forge-desk-time-${query.from}-to-${query.to}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    })
    if (res.canceled || !res.filePath) return null
    // BOM so Excel reads the UTF-8 (› in paths, accents) correctly.
    writeFileSync(res.filePath, String.fromCharCode(0xfeff) + csv, 'utf8')
    return res.filePath
  })
  handle(CHANNELS.timePickClockify, async () => {
    const res = await dialog.showOpenDialog(mainWindow!, {
      title: 'Import a Clockify Detailed report',
      properties: ['openFile'],
      filters: [{ name: 'Clockify export (CSV or Excel)', extensions: ['csv', 'xlsx'] }]
    })
    if (res.canceled || !res.filePaths[0]) return null
    const parsed = parseClockifyFile(res.filePaths[0])
    if (parsed.entries.length === 0) {
      throw new Error(`No time entries found in ${basename(res.filePaths[0])}. ${parsed.warnings.slice(0, 3).join('; ')}`)
    }
    pendingClockify = parsed.entries
    return time.previewClockify(basename(res.filePaths[0]), parsed.entries, parsed.warnings.slice(0, 20))
  })
  handle(CHANNELS.timeImportClockify, (mapping: ClockifyMapping) => {
    if (!pendingClockify) throw new Error('Pick the Clockify file again')
    const result = time.importClockify(pendingClockify, mapping)
    pendingClockify = null
    return result
  })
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
    void shell.openExternal(url)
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
  watch = new WatchRepository(db)
  time = new TimeRepository(db)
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

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  db?.close()
  if (process.platform !== 'darwin') app.quit()
})
