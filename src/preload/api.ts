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
  WatchChannelMode,
  WatchList,
  WatchSummaryStats,
  WatchVideo
} from '../shared/db/model.ts'
import type { WebsiteConfig, WebsiteTaskboard } from '../shared/website/model.ts'

/** The summary queue's state (main process only; mirrors SummarizerProgress in watch-summarizer.ts). */
export interface WatchSummarizerStatus {
  running: boolean
  done: number
  total: number
  currentTitle: string | null
  stopped: 'no_key' | 'auth' | 'cap' | 'rate' | null
  message: string | null
  finishedAt: string | null
  /** An Anthropic API key is saved in Windows Credential Manager (the key itself never leaves the main process) */
  hasApiKey: boolean
  /** yt-dlp was found (optional; used for transcripts and catch-up when installed) */
  hasYtDlp: boolean
}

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
  /**
   * Link the member's private Patreon RSS link to a channel (fetched first; stored only in
   * watch-secrets.json in the app's data folder, never returned).
   */
  setWatchPatreon(channelId: string, url: string): Promise<WatchChannel>
  /** Unlink the Patreon feed (forgets the link and the Patreon episodes) */
  removeWatchPatreon(channelId: string): Promise<WatchChannel>
  /** Watch (Watch List) or Summarize (Read list) */
  setWatchChannelMode(channelId: string, mode: WatchChannelMode): Promise<WatchChannel>
  /** Summary queue state + whether an API key is saved */
  getWatchSummarizer(): Promise<WatchSummarizerStatus>
  /** Verify the key with Anthropic (free call), then save it to Windows Credential Manager only */
  setAnthropicKey(key: string): Promise<WatchSummarizerStatus>
  removeAnthropicKey(): Promise<WatchSummarizerStatus>
  setWatchSummarySettings(patch: { model?: string; monthlyCapUsd?: number }): Promise<WatchSummaryStats>
  /** Try a failed summary again now */
  retryWatchSummary(videoId: string): Promise<WatchVideo>
  /** Start the summary queue now (it also runs after every feed check) */
  runWatchSummaries(): Promise<WatchSummarizerStatus>
  /** Summary queue progress, pushed by the main process */
  onWatchSummarizer(cb: (s: WatchSummarizerStatus) => void): () => void
  /** Fires when the database is changed by another process (e.g. the MCP server). */
  onExternalChange(cb: () => void): () => void
  assets: AssetsApi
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
  setWatchPatreon: 'watch:setPatreon',
  removeWatchPatreon: 'watch:removePatreon',
  setWatchChannelMode: 'watch:setMode',
  getWatchSummarizer: 'watch:summarizer',
  setAnthropicKey: 'watch:setApiKey',
  removeAnthropicKey: 'watch:removeApiKey',
  setWatchSummarySettings: 'watch:summarySettings',
  retryWatchSummary: 'watch:retrySummary',
  runWatchSummaries: 'watch:runSummaries',
  watchSummarizerChanged: 'watch:summarizerChanged',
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
  assetsChanged: 'assets:changed'
} as const
