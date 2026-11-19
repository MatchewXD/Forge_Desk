import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  AssetRepository,
  TaskRepository,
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

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  db?.close()
  if (process.platform !== 'darwin') app.quit()
})
