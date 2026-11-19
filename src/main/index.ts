import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  AssetRepository,
  TaskRepository,
  WatchRepository,
  FileWatchSecrets,
  WatchSummarizer,
  WindowsCredentialStore,
  findYtDlp,
  WATCH_CHECK_INTERVAL_MINUTES,
  type ApiKeyStore,
  type WatchChannelMode,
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
import { AnthropicSummaryClient, validateApiKey } from '../shared/db/watch-anthropic.ts'
import { CHANNELS, type IpcResult, type WatchSummarizerStatus } from '../preload/api'
import { registerAssetScheme, setupAssets } from './assets'
// Multi-size .ico (16-256px) used for the window and taskbar; `?asset` copies it next to the
// bundled main process so the path works in dev and in a packaged app.
import appIcon from '../../build/icon.ico?asset'

let db: DatabaseSync
let repo: TaskRepository
let watch: WatchRepository
let mainWindow: BrowserWindow | null = null
let website: WebsiteTaskboardService
let summarizer: WatchSummarizer
// The Anthropic API key lives in Windows Credential Manager; it's read once and kept only in this
// process's memory (undefined = not read yet). It never goes to the renderer, the DB or a log.
let keyStore: ApiKeyStore
let apiKey: string | null | undefined
let hasYtDlp = false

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

/** One check at a time; a request while one runs gets that run's result. Summaries start after it. */
function checkWatchFeeds(): Promise<WatchCheckResult> {
  checking ??= watch
    .checkFeeds()
    .then((r) => {
      runSummaries()
      return r
    })
    .finally(() => {
      checking = null
      // This connection's own writes don't bump data_version, so tell the renderer directly.
      mainWindow?.webContents.send(CHANNELS.dbChanged)
    })
  return checking
}

async function loadApiKey(): Promise<string | null> {
  if (apiKey !== undefined) return apiKey
  try {
    apiKey = await keyStore.get()
  } catch (err) {
    console.error('[watch] reading the API key from Credential Manager failed:', err instanceof Error ? err.message : err)
    return null // not cached: try again next run
  }
  return apiKey
}

function summarizerStatus(): WatchSummarizerStatus {
  return { ...summarizer.status(), hasApiKey: Boolean(apiKey), hasYtDlp }
}

function pushSummarizer(): void {
  mainWindow?.webContents.send(CHANNELS.watchSummarizerChanged, summarizerStatus())
  mainWindow?.webContents.send(CHANNELS.dbChanged)
}

/** Work through due summaries in the background (never awaited by a check or the UI). */
function runSummaries(): void {
  summarizer.run().catch((err) => console.error('[watch] summaries failed:', err instanceof Error ? err.message : err))
}

function scheduleWatchChecks(): void {
  const runCheck = (): void => {
    checkWatchFeeds().catch((err) => console.error('[watch] check failed:', err))
  }
  // The first check comes from the renderer once it has loaded (so it can't miss the result).
  setInterval(runCheck, WATCH_CHECK_INTERVAL_MINUTES * 60_000)
  // Failed summaries retry after 10 min, 30 min, …: look for due ones more often than feed checks.
  setInterval(runSummaries, 10 * 60_000)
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
  handle(CHANNELS.setWatchChannelMode, (channelId: string, mode: WatchChannelMode) => {
    const ch = watch.setChannelMode(channelId, mode)
    runSummaries()
    return ch
  })
  handle(CHANNELS.getWatchSummarizer, async () => {
    await loadApiKey()
    return summarizerStatus()
  })
  // The key only travels renderer -> main; it is verified, saved to Credential Manager, never sent back.
  handle(CHANNELS.setAnthropicKey, async (raw: string) => {
    const key = validateApiKey(raw)
    await new AnthropicSummaryClient(key).verify(watch.getSummaryStats().model)
    await keyStore.set(key)
    apiKey = key
    runSummaries()
    return summarizerStatus()
  })
  handle(CHANNELS.removeAnthropicKey, async () => {
    await keyStore.delete()
    apiKey = null
    return summarizerStatus()
  })
  handle(CHANNELS.setWatchSummarySettings, (patch: { model?: string; monthlyCapUsd?: number }) => {
    const stats = watch.setSummarySettings(patch)
    runSummaries()
    return stats
  })
  handle(CHANNELS.retryWatchSummary, (videoId: string) => {
    const v = watch.retrySummary(videoId)
    runSummaries()
    return v
  })
  handle(CHANNELS.runWatchSummaries, () => {
    runSummaries()
    return summarizerStatus()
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
  // The Patreon RSS link is a secret: kept in watch-secrets.json next to the DB, never in the DB.
  watch = new WatchRepository(db, { secrets: new FileWatchSecrets(dirname(dbPath === ':memory:' ? defaultThumbBase() : dbPath)) })
  keyStore = new WindowsCredentialStore()
  summarizer = new WatchSummarizer({
    repo: watch,
    getClient: async () => {
      const key = await loadApiKey()
      return key ? new AnthropicSummaryClient(key) : null
    },
    onProgress: pushSummarizer
  })
  void findYtDlp().then((r) => (hasYtDlp = r !== null))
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
