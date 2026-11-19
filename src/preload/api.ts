// The typed API the preload script exposes to the renderer as `window.forge`.
// Type-only module: shared by preload (implementation) and renderer (consumer).
import type {
  Asset,
  AssetFolder,
  AssetRoot,
  AssetScanResult,
  AssetSearch,
  AssetSearchResult,
  Assignee,
  Status,
  UpdateAssetInput,
  Note,
  QueueStatus,
  CreateTaskInput,
  Task,
  TaskNode,
  TodayView,
  TreeOptions,
  UpdateTaskInput,
  WatchChannel,
  WatchCheckResult,
  WatchList,
  WatchVideo,
  ClockifyImportResult,
  ClockifyMapping,
  ClockifyPreview,
  RunningTimer,
  TimeEntryFilter,
  TimeEntryInput,
  TimeEntryWithPath,
  TimeReport,
  TimeReportQuery,
  UpdateTimeEntryInput,
  WeekTime
} from '../shared/db/model.ts'
import type { WebsiteConfig, WebsiteTaskboard } from '../shared/website/model.ts'

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string }

export interface ForgeApi {
  getTree(opts?: TreeOptions): Promise<TaskNode[]>
  getToday(today?: string): Promise<TodayView>
  getAncestors(id: number): Promise<Task[]>
  createTask(input: CreateTaskInput): Promise<Task>
  updateTask(id: number, patch: UpdateTaskInput): Promise<Task>
  moveTask(id: number, newParentId: number | null, index?: number): Promise<Task>
  completeTask(id: number, cascade?: boolean): Promise<Task>
  reopenTask(id: number): Promise<Task>
  listNotes(taskId: number): Promise<Note[]>
  addNote(taskId: number, text: string, author?: Assignee): Promise<Note>
  deleteTask(id: number): Promise<void>
  dbPath(): Promise<string>
  getQueueStatus(): Promise<QueueStatus>
  /** Saved Supabase URL + public anon key for the website taskboard, or null */
  getWebsiteConfig(): Promise<WebsiteConfig | null>
  /** Validate and save it (rejects service-role / secret keys) */
  saveWebsiteConfig(config: WebsiteConfig): Promise<WebsiteConfig>
  /** Read-only website taskboard; cached, contacts the site at most every 5 min (1 min with refresh) */
  getWebsiteTaskboard(refresh?: boolean): Promise<WebsiteTaskboard>
  getWatchList(): Promise<WatchList>
  markWatched(videoId: string): Promise<WatchVideo>
  markUnwatched(videoId: string): Promise<WatchVideo>
  /** Resolve a channel URL / @handle over the network and follow it (current videos count as seen). */
  addWatchChannel(input: string, hideShorts: boolean): Promise<WatchChannel>
  removeWatchChannel(channelId: string): Promise<void>
  setWatchHideShorts(channelId: string, hide: boolean): Promise<WatchChannel>
  /** Check every channel's feed now (also runs on start and on a timer in the main process). */
  checkWatchFeeds(): Promise<WatchCheckResult>
  /** Fires when the database is changed by another process (e.g. the MCP server). */
  onExternalChange(cb: () => void): () => void
  assets: AssetsApi
  time: TimeApi
}

/** Time tracking (timer, entries, reports, Clockify import). */
export interface TimeApi {
  running(): Promise<RunningTimer | null>
  /** Start a timer on an item; stops any other running timer first */
  start(taskId: number): Promise<RunningTimer>
  /** Stop the running timer (null if none was running) */
  stop(): Promise<TimeEntryWithPath | null>
  entries(filter?: TimeEntryFilter): Promise<TimeEntryWithPath[]>
  addEntry(input: TimeEntryInput): Promise<TimeEntryWithPath>
  updateEntry(id: number, patch: UpdateTimeEntryInput): Promise<TimeEntryWithPath>
  deleteEntry(id: number): Promise<void>
  report(query: TimeReportQuery): Promise<TimeReport>
  week(today?: string): Promise<WeekTime>
  /** Save dialog + write the report's entries as CSV; resolves the path, or null if cancelled */
  exportCsv(query: TimeReportQuery): Promise<string | null>
  /** File dialog + read a Clockify Detailed report (CSV/XLSX); null if cancelled */
  pickClockifyFile(): Promise<ClockifyPreview | null>
  /** Import the file read by pickClockifyFile with this project mapping */
  importClockify(mapping: ClockifyMapping): Promise<ClockifyImportResult>
}

/** AI asset library. Files are shown via forge-asset://file/<id> and forge-asset://thumb/<id>. */
export interface AssetsApi {
  search(q?: AssetSearch): Promise<AssetSearchResult>
  get(id: number): Promise<Asset | null>
  update(id: number, patch: UpdateAssetInput): Promise<Asset>
  /** Store dimensions/duration learned by the player */
  setMediaInfo(id: number, info: { width?: number; height?: number; duration?: number }): Promise<Asset>
  rescan(): Promise<AssetScanResult>
  folders(): Promise<AssetFolder[]>
  tags(): Promise<{ tag: string; count: number }[]>
  projects(): Promise<{ id: number; title: string; status: Status }[]>
  roots(): Promise<AssetRoot[]>
  addRoot(path: string): Promise<AssetRoot[]>
  removeRoot(path: string): Promise<AssetRoot[]>
  /** Folder picker; null if cancelled */
  pickFolder(): Promise<string | null>
  showInFolder(id: number): Promise<void>
  hasFfmpeg(): Promise<boolean>
  /** Fires after a rescan (file watcher / roots change) changed the index. */
  onChange(cb: () => void): () => void
}

export const CHANNELS = {
  getTree: 'tasks:getTree',
  getToday: 'tasks:getToday',
  getAncestors: 'tasks:getAncestors',
  createTask: 'tasks:create',
  updateTask: 'tasks:update',
  moveTask: 'tasks:move',
  completeTask: 'tasks:complete',
  reopenTask: 'tasks:reopen',
  listNotes: 'notes:list',
  addNote: 'notes:add',
  deleteTask: 'tasks:delete',
  dbPath: 'app:dbPath',
  getQueueStatus: 'queue:status',
  getWebsiteConfig: 'website:getConfig',
  saveWebsiteConfig: 'website:saveConfig',
  getWebsiteTaskboard: 'website:getTaskboard',
  getWatchList: 'watch:list',
  markWatched: 'watch:markWatched',
  markUnwatched: 'watch:markUnwatched',
  addWatchChannel: 'watch:addChannel',
  removeWatchChannel: 'watch:removeChannel',
  setWatchHideShorts: 'watch:setHideShorts',
  checkWatchFeeds: 'watch:check',
  dbChanged: 'db:changed',
  assetsSearch: 'assets:search',
  assetsGet: 'assets:get',
  assetsUpdate: 'assets:update',
  assetsSetMediaInfo: 'assets:setMediaInfo',
  assetsRescan: 'assets:rescan',
  assetsFolders: 'assets:folders',
  assetsTags: 'assets:tags',
  assetsProjects: 'assets:projects',
  assetsRoots: 'assets:roots',
  assetsAddRoot: 'assets:addRoot',
  assetsRemoveRoot: 'assets:removeRoot',
  assetsPickFolder: 'assets:pickFolder',
  assetsShowInFolder: 'assets:showInFolder',
  assetsFfmpeg: 'assets:ffmpeg',
  assetsChanged: 'assets:changed',
  timeRunning: 'time:running',
  timeStart: 'time:start',
  timeStop: 'time:stop',
  timeEntries: 'time:entries',
  timeAddEntry: 'time:addEntry',
  timeUpdateEntry: 'time:updateEntry',
  timeDeleteEntry: 'time:deleteEntry',
  timeReport: 'time:report',
  timeWeek: 'time:week',
  timeExportCsv: 'time:exportCsv',
  timePickClockify: 'time:pickClockify',
  timeImportClockify: 'time:importClockify'
} as const
