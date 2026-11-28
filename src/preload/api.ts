// The typed API the preload script exposes to the renderer as `window.forge`.
// Type-only module: shared by preload (implementation) and renderer (consumer).
import type { WatchLaterItem } from '../shared/db/model.ts'
import type { YoutubePlaylistStatus } from '../shared/db/youtube-playlist-model.ts'
import type { AiNewsCard, AiNewsFeed, AiNewsOverview } from '../shared/db/ai-news-model.ts'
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
  CalendarEvent,
  CalendarSource,
  Note,
  QueueStatus,
  CreateTaskInput,
  CreateIdeaInput,
  Idea,
  IdeaImage,
  IdeaQuery,
  IdeaSearchResult,
  IdeaSortUndo,
  IdeaStatus,
  IdeaToTaskInput,
  UpdateIdeaInput,
  Task,
  TaskNode,
  TodayView,
  TreeOptions,
  UpdateTaskInput,
  WatchBackfillResult,
  WatchChannel,
  WatchCheckResult,
  WatchChannelMode,
  WatchList,
  WatchVideo,
  ClockifyImportResult,
  ClockifyMapping,
  ClockifyPreview,
  LifetimeTime,
  TimeCategory,
  TimeCategoryInput,
  TimerStartInput,
  RunningTimer,
  TimeEntryFilter,
  TimeEntryInput,
  TimeEntryWithPath,
  TimeReport,
  TimeReportQuery,
  UpdateTimeEntryInput,
  WeekTime,
  Timesheet,
  WorkType,
  WorkTypeInput,
  WatchSummaryStats,
  HotTopic,
  HotTopicSettings,
  HotTopicStats
} from '../shared/db/model.ts'
import type { WeeklyRecap } from '../shared/db/recap.ts'
import type { DayJobGroupBy, DayJobReport, DayJobSettings, DayJobStatus } from '../shared/db/day-job.ts'
import type { WebsiteConfig, WebsiteTaskboard } from '../shared/website/model.ts'
import type { EmailAccountInput, EmailList, EmailMessage, EmailSyncResult } from '../shared/email/model.ts'
import type {
  CategoryKind,
  CategoryRule,
  CsvImportResult,
  CsvImportTarget,
  ManualAccountInput,
  MoneyAccount,
  MoneyCategory,
  MoneyCheck,
  MoneyOverview,
  MoneyTransaction,
  MonthlySpending,
  RefreshResult,
  RuleMatch,
  SortGroup,
  SortUndo,
  Subscription,
  SubscriptionAlert,
  SubscriptionInput,
  SubscriptionsOverview,
  TransactionPage,
  TransactionQuery,
  UpdateAccountInput,
  UpdateSubscriptionInput
} from '../shared/money/model.ts'
import type {
  CommandRun,
  MergePlan,
  MergeQueueEntry,
  MergeQueueView,
  ReviewBranchStatus,
  ReviewDiff,
  ReviewItem
} from '../shared/review/model.ts'
import type { Brief } from '../shared/brief/model.ts'
import type { AlertConfig, AlertSendResult, AlertSettings, AlertsOverview } from '../shared/alerts/model.ts'
import type { FirstUploadSummary, SyncConfig, SyncOverview, SyncRunSummary } from '../shared/sync/model.ts'
import type {
  AutoMergeEntry,
  AutoMergeSettings,
  AutoMergeUndoResult,
  MergePolicy,
  ProjectMergePolicy
} from '../shared/review/policy.ts'
import type {
  VideoAddResult,
  VideoChannel,
  VideoChannelUpdateInput,
  VideoHistoryPoint,
  VideoRefreshResult,
  VideoStat,
  VideoStatsList,
  VideoStatsQuery,
  VideoUpdateInput
} from '../shared/db/video-model.ts'
import type { UpdateBuildResult, UpdateStatus } from '../shared/update/model.ts'
import type { RecoveryNotice } from '../shared/update/recovery.ts'
import type {
  Countdown,
  CountdownStatus,
  CreateCountdownInput,
  UpdateCountdownInput
} from '../shared/db/countdown.ts'
import type { UpNextList, UpNextSuggestion } from '../shared/db/up-next.ts'
import type { NowState } from '../shared/db/now.ts'
import type {
  CalorieTargets,
  Exercise,
  Food,
  GroceryList,
  HealthSettings,
  HealthToday,
  MealLogEntry,
  MealSlot,
  Measurement,
  Menu,
  NutrientKey,
  Nutrients,
  NutrientRow,
  FixSuggestion,
  LoggedSet,
  PrepPlan,
  RecipeStatus,
  RecipeView,
  Routine,
  StrengthRow,
  WeighIn,
  WeightProgress,
  Workout,
  WorkoutPlan
} from '../shared/db/health.ts'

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
  /** Weekly recap for the week containing `date` (default: this week) */
  getWeeklyRecap(date?: string): Promise<WeeklyRecap>
  createTask(input: CreateTaskInput): Promise<Task>
  updateTask(id: number, patch: UpdateTaskInput): Promise<Task>
  moveTask(id: number, newParentId: number | null, index?: number): Promise<Task>
  completeTask(id: number, cascade?: boolean): Promise<Task>
  reopenTask(id: number): Promise<Task>
  listNotes(taskId: number): Promise<Note[]>
  addNote(taskId: number, text: string, author?: Assignee): Promise<Note>
  deleteTask(id: number): Promise<void>
  dbPath(): Promise<string>
  /** An error boundary caught a page error (Forge #334): written to the crash log (no secrets) */
  reportRendererError(e: { page: string; message: string; stack?: string }): Promise<void>
  /** "Forge Desk recovered from a crash" once after an automatic reload, else null (Forge #334) */
  takeRecoveryNotice(): Promise<RecoveryNotice | null>
  getQueueStatus(): Promise<QueueStatus>
  /** "Shut down the PC when done" for the running /work-queue session (refused while stopped) */
  setQueueShutdownWhenDone(on: boolean): Promise<QueueStatus>
  /** Pause / resume one work-queue lane (Forge #310; null = the main lane) */
  setQueuePaused(paused: boolean, lane: number | null): Promise<QueueStatus>
  /** Stop one work-queue lane (Forge #310; null = the main lane): its runner ends at its next check */
  stopQueueLane(lane: number | null): Promise<QueueStatus>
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
  /** "Pull recent videos" (Forge #210): list a channel's videos from the last `hours` (default: the setting) */
  pullWatchRecent(channelId: string, hours?: number): Promise<WatchBackfillResult>
  /** "Recent videos on add" setting, in hours (0 = a new channel starts empty) */
  setWatchBackfillHours(hours: number): Promise<number>
  /** Calendar occurrences overlapping [from, to] (inclusive dates), from the cached feeds */
  getCalendarEvents(from: string, to?: string): Promise<CalendarEvent[]>
  listCalendars(): Promise<CalendarSource[]>
  /** Add a feed by its secret iCal address and download it. The address is never sent back. */
  addCalendar(name: string, url: string): Promise<CalendarSource[]>
  renameCalendar(id: string, name: string): Promise<CalendarSource[]>
  removeCalendar(id: string): Promise<CalendarSource[]>
  /** Re-download every feed now */
  refreshCalendars(): Promise<CalendarSource[]>
  /** Fires after calendar feeds were re-downloaded or changed */
  onCalendarChange(cb: () => void): () => void
  email: EmailApi
  /**
   * Link the member's private Patreon RSS link to a channel (fetched first; stored only in
   * watch-secrets.json in the app's data folder, never returned).
   */
  setWatchPatreon(channelId: string, url: string): Promise<WatchChannel>
  /** Unlink the Patreon feed (forgets the link and the Patreon episodes) */
  removeWatchPatreon(channelId: string): Promise<WatchChannel>
  /**
   * The Brief ("Since you were last here"). lastSeenAt: the visit to compare against; omit it to use
   * the stored last visit (the page passes the value it opened with, so cards don't vanish while open).
   */
  getBrief(lastSeenAt?: string | null): Promise<Brief>
  /** Record a visit now (opening the Brief, or "Mark all seen"); returns the stored time. */
  markBriefSeen(): Promise<string>
  /** Every countdown with readiness, per-part breakdown, next items and days left */
  getCountdowns(today?: string): Promise<CountdownStatus[]>
  createCountdown(input: CreateCountdownInput): Promise<Countdown>
  updateCountdown(id: number, patch: UpdateCountdownInput): Promise<Countdown>
  deleteCountdown(id: number): Promise<void>
  /** Up Next (Forge #176): the ordered focus list, Now first */
  upNext: {
    get(): Promise<UpNextList>
    /** Replace the list (drag reorder) */
    set(ids: number[]): Promise<UpNextList>
    /** Add at position (0 = Now; default the end); moves it if already there */
    add(id: number, position?: number): Promise<UpNextList>
    remove(id: number): Promise<UpNextList>
    /** Planning helper candidates (never changes the list) */
    suggestions(today?: string): Promise<UpNextSuggestion[]>
  }
  /** The Now page (Forge #181): rules in NowRepository */
  now: {
    /** The page's state (catches up with changes made elsewhere while a session runs) */
    get(): Promise<NowState>
    /** Get started: begin a work session */
    start(): Promise<NowState>
    /** Done → Next (cascade = also its open sub-items) */
    complete(cascade?: boolean): Promise<NowState>
    /** Skip for now: Now moves to the end of the list */
    skip(): Promise<NowState>
    /** Back: undo the last Done or Skip */
    back(): Promise<NowState>
    pause(): Promise<NowState>
    resume(): Promise<NowState>
    stop(): Promise<NowState>
    dismissSummary(): Promise<NowState>
    setAutoTimer(on: boolean): Promise<NowState>
  }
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
  /** Hot topics (Forge #200): "Got it" (optionally marking its videos watched / read), Mute, Undo, retry research */
  dismissHotTopic(id: number, markVideos: boolean): Promise<{ topic: HotTopic; markedVideoIds: string[] }>
  muteHotTopic(id: number): Promise<HotTopic>
  restoreHotTopic(id: number): Promise<HotTopic>
  retryHotTopicResearch(id: number): Promise<HotTopic>
  getHotTopicStats(): Promise<HotTopicStats>
  setHotTopicSettings(patch: Partial<HotTopicSettings>): Promise<HotTopicStats>
  /** Fires when the database is changed by another process (e.g. the MCP server). */
  onExternalChange(cb: () => void): () => void
  assets: AssetsApi
  money: MoneyApi
  review: ReviewApi
  update: UpdateApi
  autoMerge: AutoMergeApi
  alerts: AlertsApi
  /** Watch later (Forge #328) + the optional YouTube playlist sync. Tokens never reach the renderer. */
  watchLater: WatchLaterApi
  /** AI News (Forge #326): story cards from AI news feeds */
  aiNews: AiNewsApi
  /** Settings › Sync (Forge #303): the phone-sync connection. Tokens never reach the renderer. */
  sync: SyncApi
  ideas: IdeasApi
  time: TimeApi
  dayJob: DayJobApi
  videos: VideosApi
  health: HealthApi
}

/** The Health page's data (Forge #202), one call. */
export interface HealthOverview {
  today: HealthToday
  settings: HealthSettings
  workDaysSource: 'day-job' | 'health'
  calories: CalorieTargets
  routines: Routine[]
  exercises: Exercise[]
  workouts: Workout[]
  weight: WeightProgress
  measurements: Measurement[]
  strength: StrengthRow[]
  menus: Menu[]
  recipes: RecipeView[]
  foods: Food[]
  suggestions: { recipeId: number; why: string }[]
  week: {
    from: string
    to: string
    days: { day: string; nutrients: Nutrients; exceptions: number }[]
    rows: NutrientRow[]
    targets: Nutrients
    low: NutrientKey[]
    suggestions: FixSuggestion[]
    nextWeek: { weekStart: string; menuId: number | null; menuName: string | null; reason: string }
    disclaimer: string
  }
  weekStart: string
  weekMenu: { menuId: number | null; reason: string }
  grocery: GroceryList
  prep: PrepPlan
}

/** Health autopilot (Forge #202). Rules live in HealthRepository. */
export interface HealthApi {
  today(): Promise<HealthToday>
  overview(): Promise<HealthOverview>
  logWorkout(input: { day?: string; status: 'done' | 'skipped'; routineId?: number | null; exercises?: { exercise: string | number; sets?: LoggedSet[] }[]; note?: string }): Promise<WorkoutPlan>
  clearWorkout(day: string): Promise<WorkoutPlan>
  unlogExercise(day: string, exerciseId: number): Promise<WorkoutPlan>
  logMeal(input: { day?: string; slot?: MealSlot | null; description: string; nutrients?: Nutrients }): Promise<MealLogEntry>
  removeMeal(id: number): Promise<void>
  weighIn(lb: number, day?: string): Promise<{ weighIn: WeighIn; progress: WeightProgress; calorieChange: string | null }>
  removeWeighIn(day: string): Promise<void>
  measure(input: { day?: string; waist?: number | null; chest?: number | null; shoulders?: number | null; arms?: number | null }): Promise<Measurement>
  updateSettings(patch: Partial<HealthSettings>): Promise<HealthSettings>
  setRecipeStatus(id: number, status: RecipeStatus, tested?: boolean): Promise<RecipeView>
  setWeekMenu(weekStart: string, menuId: number | null): Promise<{ menu: Menu | null; reason: string }>
  attachTasks(weekStart?: string): Promise<{ groceryTaskId: number | null; mealPrepTaskId: number | null; items: number; message: string }>
  usdaKeyStatus(): Promise<{ hasKey: boolean }>
  setUsdaKey(key: string): Promise<{ hasKey: boolean }>
  removeUsdaKey(): Promise<{ hasKey: boolean }>
  refreshFood(foodId: number): Promise<Food>
}

/** Money (personal finances). Read-only towards the bank: SimpleFIN only ever fetches. */
export interface MoneyApi {
  overview(): Promise<MoneyOverview>
  /** Today screen card (never creates the money file) */
  check(): Promise<MoneyCheck>
  transactions(q?: TransactionQuery): Promise<TransactionPage>
  spending(month?: string): Promise<MonthlySpending>
  /** learn (default true) saves a rule for the transaction's source */
  setCategory(id: string, categoryId: number | null, learn?: boolean): Promise<MoneyTransaction>
  sortGroups(): Promise<SortGroup[]>
  sortGroup(sourceKey: string, categoryId: number): Promise<SortUndo>
  undoSort(undo: SortUndo): Promise<void>
  rules(): Promise<CategoryRule[]>
  createRule(pattern: string, match: RuleMatch, categoryId: number): Promise<CategoryRule>
  updateRule(id: number, patch: { pattern?: string; match?: RuleMatch; categoryId?: number }): Promise<CategoryRule>
  deleteRule(id: number): Promise<void>
  createCategory(name: string, kind?: CategoryKind): Promise<MoneyCategory>
  updateCategory(id: number, patch: { name?: string; kind?: CategoryKind; budgetCents?: number | null }): Promise<MoneyCategory>
  deleteCategory(id: number): Promise<void>
  createAccount(input: ManualAccountInput): Promise<MoneyAccount>
  updateAccount(id: number, patch: UpdateAccountInput): Promise<MoneyAccount>
  deleteAccount(id: number): Promise<void>
  /** Claim a SimpleFIN setup token (the access URL goes to Windows Credential Manager), then fetch */
  connect(setupToken: string): Promise<RefreshResult>
  disconnect(): Promise<void>
  refresh(): Promise<RefreshResult>
  /** Opens a file picker; null if cancelled */
  importCsv(target: CsvImportTarget): Promise<CsvImportResult | null>
  setAiAccess(on: boolean): Promise<boolean>
  /** Delete the money file and its key (when the key is lost) */
  reset(): Promise<void>
  /** Subscriptions & recurring payments (Forge #212): list, suggestions, totals, alerts */
  subscriptions(): Promise<SubscriptionsOverview>
  /** Today screen alerts (never creates the money file) */
  subscriptionAlerts(): Promise<SubscriptionAlert[]>
  addSubscription(input: SubscriptionInput): Promise<Subscription>
  updateSubscription(id: number, patch: UpdateSubscriptionInput): Promise<Subscription>
  deleteSubscription(id: number): Promise<void>
  /** Store a suggested recurring charge as a subscription (with optional edits) */
  confirmSuggestion(key: string, overrides?: Partial<SubscriptionInput>): Promise<Subscription>
  /** "Not a subscription": remembered, never suggested again */
  dismissSuggestion(key: string): Promise<void>
  restoreSuggestion(key: string): Promise<void>
  /** "Got it" on an upcoming / price / stopped alert */
  ackSubscriptionAlert(id: string): Promise<void>
  onChange(cb: () => void): () => void
}

/** Read-only Gmail. The app password never reaches the renderer after it is saved. */
export interface EmailApi {
  /** Cached headers + per-tab counts (no network) */
  list(): Promise<EmailList>
  /** One message with its body, fetched live with BODY.PEEK (stays unread in Gmail) */
  get(id: string): Promise<EmailMessage>
  /** Sync now (also on start and every 5 minutes) */
  sync(): Promise<EmailSyncResult>
  /** Log in with these details without saving them */
  testAccount(input: EmailAccountInput): Promise<{ ok: true; address: string; mailbox: string }>
  /** Test, then save (DPAPI-encrypted) and sync */
  saveAccount(input: EmailAccountInput): Promise<{ address: string }>
  /** Forget the address + app password and the cached mail */
  removeAccount(): Promise<void>
}

/** Review & Merge page. Merging runs only from the user's click; nothing here pushes. */
export interface ReviewApi {
  /** Items in Review, newest first, with their parsed hand-back report */
  list(): Promise<ReviewItem[]>
  /** Live git state of the item's branch (base, ahead/behind, files, unmerged branches it was built on, blockers) */
  status(taskId: number): Promise<ReviewBranchStatus>
  /** Files changed + diff, read-only */
  diff(taskId: number): Promise<ReviewDiff>
  /** Exactly what Merge would run, for the confirmation dialog */
  plan(taskId: number): Promise<MergePlan>
  /**
   * Add the item to the merge queue (Forge #325) and return at once: the merge (refuses if the branch
   * tip isn't `expectedTip` any more) and its checks run in the background, one at a time per repo.
   * Returns the entry's state right after the queue was pumped: a merge that stops at once (a
   * conflict) comes back already `stopped` (Forge #339).
   */
  merge(taskId: number, expectedTip: string): Promise<MergeQueueEntry>
  /** The merge queue (oldest first) and how many are queued / running */
  queue(): Promise<MergeQueueView>
  /** Cancel a merge that hasn't started yet */
  cancelQueued(entryId: number): Promise<MergeQueueEntry>
  /** Hide a finished merge's result on its card (Forge #339) */
  dismissQueued(entryId: number): Promise<MergeQueueEntry>
  /** Called whenever the merge queue changes */
  onQueueChanged(cb: () => void): () => void
  /** Undo a merge made here whose checks failed */
  undoMerge(taskId: number, mergeCommit: string): Promise<CommandRun>
  /** Run a follow-up command that the item's report listed */
  runFollowUp(taskId: number, command: string): Promise<CommandRun>
  /** Queue a claude-code item to resolve merge conflicts on the same branch */
  requestConflictFix(taskId: number, conflicts: string[]): Promise<Task>
  sendBack(taskId: number, note: string): Promise<Task>
  markDone(taskId: number): Promise<Task>
}

/** "A newer Forge Desk is ready" (Forge #175): the installed app vs the checkout's base branch. */
export interface UpdateApi {
  /** Last check (the main process checks at start, every 30 min and after a merge) */
  status(): Promise<UpdateStatus>
  /** Check again now */
  check(): Promise<UpdateStatus>
  /**
   * Run `npm run dist` in the checkout (output arrives through onOutput), then launch the new
   * installer and quit so it can replace the app. Resolves with the result (only failures are seen).
   */
  rebuild(): Promise<UpdateBuildResult>
  /** The installer for the newer version if it is already built (auto-merge runs npm run dist), else null */
  readyInstaller(): Promise<string | null>
  /** "Update ready – Install": start that installer and quit (only on a click) */
  install(): Promise<{ ok: boolean; message: string }>
  /** Pushed after each check */
  onStatus(cb: (s: UpdateStatus) => void): () => void
  /** Build output, as it arrives */
  onOutput(cb: (chunk: string) => void): () => void
}

/** Auto-merge mode (Forge #207): merge policy per project, the switches, the log, Undo. */
export interface AutoMergeOverview {
  settings: AutoMergeSettings
  policies: ProjectMergePolicy[]
  /** Newest first (last 50) */
  log: AutoMergeEntry[]
}

/** Phone alerts (Forge #315): ntfy push when work gets stuck. The topic never comes back to the renderer. */
export interface AlertsApi {
  get(): Promise<AlertsOverview>
  saveSettings(patch: Partial<Omit<AlertSettings, 'configured'>>): Promise<AlertSettings>
  /** Validate and save the server + topic in Windows Credential Manager */
  saveConfig(config: AlertConfig): Promise<AlertsOverview>
  removeConfig(): Promise<AlertsOverview>
  /** Send a test message now (quiet hours don't apply); with `config`, to those unsaved values */
  sendTest(config?: AlertConfig): Promise<AlertSendResult>
}

/** Settings › Sync (Forge #303). The password goes to the main process only for sign-in; tokens never come back. */
export interface SyncApi {
  get(): Promise<SyncOverview>
  /** Validate and save the Project URL + publishable key (secret / service-role keys are refused) */
  saveConfig(config: SyncConfig): Promise<SyncOverview>
  /** Sign out and forget the connection */
  removeConfig(): Promise<SyncOverview>
  signIn(email: string, password: string): Promise<SyncOverview>
  signOut(): Promise<SyncOverview>
  firstUploadSummary(): Promise<FirstUploadSummary>
  /** Switch sync on, upload the whole board, sync */
  firstUpload(): Promise<SyncRunSummary>
  syncNow(): Promise<SyncRunSummary>
  reuploadAll(): Promise<SyncRunSummary>
  /** Called after every sync run (and connection change) */
  onChanged(cb: () => void): () => void
}

export interface WatchLaterApi {
  /** Save for later (off the Watch List); a YouTube video also goes onto the playlist when connected */
  save(videoId: string): Promise<WatchLaterItem>
  watched(videoId: string): Promise<void>
  remove(videoId: string): Promise<void>
  reorder(videoIds: string[]): Promise<WatchLaterItem[]>
  /** Try the YouTube playlist again for a saved video */
  retry(videoId: string): Promise<WatchLaterItem>
  youtubeStatus(): Promise<YoutubePlaylistStatus>
  youtubeSaveClient(clientId: string, clientSecret: string): Promise<YoutubePlaylistStatus>
  /** Opens Google's consent page in the browser and waits (up to 5 min) for the sign-in */
  youtubeConnect(): Promise<YoutubePlaylistStatus>
  youtubePlaylists(): Promise<{ id: string; title: string }[]>
  youtubeSetPlaylist(p: { id: string; title: string }): Promise<YoutubePlaylistStatus>
  youtubeDisconnect(): Promise<YoutubePlaylistStatus>
}

/** AI News (Forge #326). */
export interface AiNewsApi {
  get(): Promise<AiNewsOverview>
  /** Fetch the feeds and write new cards now (returns when done) */
  refresh(): Promise<AiNewsOverview>
  gotIt(id: number): Promise<AiNewsCard>
  mute(id: number): Promise<AiNewsCard>
  restore(id: number): Promise<AiNewsCard>
  setSaved(id: number, saved: boolean): Promise<AiNewsCard>
  addToIdeas(id: number): Promise<AiNewsCard>
  addFeed(url: string, title?: string): Promise<AiNewsFeed>
  removeFeed(id: number): Promise<void>
  onChanged(cb: () => void): () => void
}

export interface AutoMergeApi {
  get(): Promise<AutoMergeOverview>
  /** null = back to the default */
  setPolicy(projectId: number, policy: MergePolicy | null): Promise<ProjectMergePolicy>
  setEnabled(on: boolean): Promise<AutoMergeSettings>
  setPaused(paused: boolean): Promise<AutoMergeSettings>
  /** git revert -m 1 of the merge, version bump, rebuild (Forge Desk); the task goes back to Review */
  undo(entryId: number): Promise<AutoMergeUndoResult>
  /** Restore the DB backup made before that merge: Forge Desk restarts and swaps it in first */
  restoreBackup(entryId: number): Promise<{ restarting: boolean }>
}

/** Idea Vault: ideas that aren't tasks yet. */
export interface IdeasApi {
  search(q?: IdeaQuery): Promise<IdeaSearchResult>
  get(id: number): Promise<Idea | null>
  /** The Inbox, oldest first (the sorting order) */
  inbox(): Promise<Idea[]>
  counts(): Promise<{ total: number; inbox: number }>
  tags(): Promise<{ tag: string; count: number }[]>
  create(input: CreateIdeaInput): Promise<Idea>
  update(id: number, patch: UpdateIdeaInput): Promise<Idea>
  /** Sort out of the Inbox; returns the undo record */
  file(id: number, choice: { projectId: number | null; tags: string[]; status?: IdeaStatus }): Promise<IdeaSortUndo>
  undoSort(undo: IdeaSortUndo): Promise<Idea>
  delete(id: number): Promise<void>
  images(ideaId: number): Promise<IdeaImage[]>
  /** dataUrl: base64 data: URL of a PNG / JPEG / GIF / WebP */
  addImage(ideaId: number, name: string, dataUrl: string): Promise<IdeaImage>
  removeImage(imageId: number): Promise<void>
  toTask(ideaId: number, input: IdeaToTaskInput): Promise<{ idea: Idea; task: Task }>
}

/** Day job timer (Forge #198): settings, today's status, the "time lost to the job" report. */
export interface DayJobApi {
  status(): Promise<DayJobStatus>
  saveSettings(patch: Partial<DayJobSettings>): Promise<DayJobStatus>
  report(query: { groupBy?: DayJobGroupBy; periods?: number }): Promise<DayJobReport>
  /** Stop flagging an entry the 11 PM cutoff stopped */
  dismissFlag(entryId: number): Promise<DayJobStatus>
  /** "I'm back at my desk": stop the day-job timer now */
  stop(): Promise<TimeEntryWithPath | null>
}

/** Time tracking (timer, entries, reports, Clockify import). */
export interface TimeApi {
  running(): Promise<RunningTimer | null>
  /**
   * Start a timer on an item; stops any other running timer first. A running day-job timer is only
   * replaced with `stopDayJob` (otherwise this rejects with DAY_JOB_RUNNING_MESSAGE).
   */
  start(taskId: number, opts?: { stopDayJob?: boolean }): Promise<RunningTimer>
  /** Free-text timer: description + item, category or client › project (Forge #182) */
  startFree(input: TimerStartInput): Promise<RunningTimer>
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
  /** Weekly timesheet (days × projects) for the week containing `date` */
  timesheet(date: string, workTypeId?: number | null): Promise<Timesheet>
  /** Work types (editable list), in list order */
  workTypes(): Promise<WorkType[]>
  createWorkType(input: WorkTypeInput): Promise<WorkType>
  updateWorkType(id: number, patch: WorkTypeInput): Promise<WorkType>
  /** Items and entries that used it go back to inheriting */
  deleteWorkType(id: number): Promise<void>
  moveWorkType(id: number, index: number): Promise<WorkType[]>
  /** Time categories (Clockify client › project), with totals and links */
  categories(): Promise<TimeCategory[]>
  createCategory(input: { client?: string; name: string; taskId?: number | null }): Promise<TimeCategory>
  /** Rename, or link to an item (null unlinks) */
  updateCategory(id: number, patch: TimeCategoryInput): Promise<TimeCategory>
  deleteCategory(id: number): Promise<void>
  /** All-time totals per vision › project › milestone and per Clockify client › project */
  lifetime(): Promise<LifetimeTime>
  /** Whether a Clockify API key is saved (the key itself never comes back) */
  clockifyKeyStatus(): Promise<{ hasKey: boolean }>
  /** Verify and save the Clockify API key in Windows Credential Manager; resolves the Clockify user name */
  setClockifyKey(key: string): Promise<{ hasKey: boolean; user: string }>
  removeClockifyKey(): Promise<{ hasKey: boolean }>
  /** Read the whole Clockify history over the API (saved key) for the mapping screen */
  fetchClockifyApi(): Promise<ClockifyPreview>
}

/** Video Stats (Forge #180): time spent vs views per YouTube video. */
export interface VideosApi {
  list(query?: VideoStatsQuery): Promise<VideoStatsList>
  /** Links or ids, one per line; stats are fetched right after (when a key is saved) */
  add(inputs: string[], link?: { categoryId?: number | null; taskId?: number | null }): Promise<VideoAddResult>
  update(id: number, patch: VideoUpdateInput): Promise<VideoStat>
  remove(id: number): Promise<void>
  history(id: number): Promise<VideoHistoryPoint[]>
  /** Fetch stats now (force = every video, not only the ones older than a day) */
  refresh(force?: boolean): Promise<VideoRefreshResult>
  /** Whether a YouTube Data API key is saved (the key itself never comes back) */
  keyStatus(): Promise<{ hasKey: boolean }>
  /** Verify and save the key in Windows Credential Manager */
  setKey(key: string): Promise<{ hasKey: boolean }>
  removeKey(): Promise<{ hasKey: boolean }>
  /** Follow a channel (URL, @handle or UC… id, Forge #209): imports every public upload, then fetches stats */
  addChannel(input: string): Promise<{ channel: VideoChannel | null; added: number; existing: number; error: string | null }>
  updateChannel(id: number, patch: VideoChannelUpdateInput): Promise<VideoChannel>
  /** Stop following; removeVideos also drops its imported videos that have no time link or notes */
  removeChannel(id: number, removeVideos?: boolean): Promise<{ removedVideos: number; keptVideos: number }>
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
  getWeeklyRecap: 'tasks:weeklyRecap',
  createTask: 'tasks:create',
  updateTask: 'tasks:update',
  moveTask: 'tasks:move',
  completeTask: 'tasks:complete',
  reopenTask: 'tasks:reopen',
  listNotes: 'notes:list',
  addNote: 'notes:add',
  deleteTask: 'tasks:delete',
  dbPath: 'app:dbPath',
  reportRendererError: 'app:reportRendererError',
  takeRecoveryNotice: 'app:takeRecoveryNotice',
  getQueueStatus: 'queue:status',
  setQueueShutdownWhenDone: 'queue:setShutdownWhenDone',
  setQueuePaused: 'queue:setPaused',
  stopQueueLane: 'queue:stopLane',
  getWebsiteConfig: 'website:getConfig',
  saveWebsiteConfig: 'website:saveConfig',
  getWebsiteTaskboard: 'website:getTaskboard',
  getWatchList: 'watch:list',
  markWatched: 'watch:markWatched',
  watchLaterSave: 'watchLater:save',
  watchLaterWatched: 'watchLater:watched',
  watchLaterRemove: 'watchLater:remove',
  watchLaterReorder: 'watchLater:reorder',
  watchLaterRetry: 'watchLater:retry',
  youtubePlaylistStatus: 'youtubePlaylist:status',
  youtubePlaylistSaveClient: 'youtubePlaylist:saveClient',
  youtubePlaylistConnect: 'youtubePlaylist:connect',
  youtubePlaylistList: 'youtubePlaylist:list',
  youtubePlaylistSet: 'youtubePlaylist:set',
  youtubePlaylistDisconnect: 'youtubePlaylist:disconnect',
  markUnwatched: 'watch:markUnwatched',
  addWatchChannel: 'watch:addChannel',
  removeWatchChannel: 'watch:removeChannel',
  setWatchHideShorts: 'watch:setHideShorts',
  checkWatchFeeds: 'watch:check',
  pullWatchRecent: 'watch:pullRecent',
  setWatchBackfillHours: 'watch:setBackfillHours',
  setWatchPatreon: 'watch:setPatreon',
  removeWatchPatreon: 'watch:removePatreon',
  getBrief: 'brief:get',
  markBriefSeen: 'brief:markSeen',
  getCountdowns: 'countdowns:list',
  createCountdown: 'countdowns:create',
  updateCountdown: 'countdowns:update',
  deleteCountdown: 'countdowns:delete',
  upNextGet: 'upNext:get',
  upNextSet: 'upNext:set',
  upNextAdd: 'upNext:add',
  upNextRemove: 'upNext:remove',
  upNextSuggestions: 'upNext:suggestions',
  nowGet: 'now:get',
  nowStart: 'now:start',
  nowComplete: 'now:complete',
  nowSkip: 'now:skip',
  nowBack: 'now:back',
  nowPause: 'now:pause',
  nowResume: 'now:resume',
  nowStop: 'now:stop',
  nowDismissSummary: 'now:dismissSummary',
  nowSetAutoTimer: 'now:setAutoTimer',
  setWatchChannelMode: 'watch:setMode',
  getWatchSummarizer: 'watch:summarizer',
  setAnthropicKey: 'watch:setApiKey',
  removeAnthropicKey: 'watch:removeApiKey',
  setWatchSummarySettings: 'watch:summarySettings',
  retryWatchSummary: 'watch:retrySummary',
  runWatchSummaries: 'watch:runSummaries',
  watchSummarizerChanged: 'watch:summarizerChanged',
  dismissHotTopic: 'watch:dismissHotTopic',
  muteHotTopic: 'watch:muteHotTopic',
  restoreHotTopic: 'watch:restoreHotTopic',
  retryHotTopicResearch: 'watch:retryHotTopicResearch',
  aiNewsGet: 'aiNews:get',
  aiNewsRefresh: 'aiNews:refresh',
  aiNewsGotIt: 'aiNews:gotIt',
  aiNewsMute: 'aiNews:mute',
  aiNewsRestore: 'aiNews:restore',
  aiNewsSetSaved: 'aiNews:setSaved',
  aiNewsAddToIdeas: 'aiNews:addToIdeas',
  aiNewsAddFeed: 'aiNews:addFeed',
  aiNewsRemoveFeed: 'aiNews:removeFeed',
  aiNewsChanged: 'aiNews:changed',
  getHotTopicStats: 'watch:hotTopicStats',
  setHotTopicSettings: 'watch:hotTopicSettings',
  dbChanged: 'db:changed',
  emailList: 'email:list',
  emailGet: 'email:get',
  emailSync: 'email:sync',
  emailTestAccount: 'email:testAccount',
  emailSaveAccount: 'email:saveAccount',
  emailRemoveAccount: 'email:removeAccount',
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
  getCalendarEvents: 'calendar:events',
  listCalendars: 'calendar:list',
  addCalendar: 'calendar:add',
  renameCalendar: 'calendar:rename',
  removeCalendar: 'calendar:remove',
  refreshCalendars: 'calendar:refresh',
  calendarChanged: 'calendar:changed',
  moneyOverview: 'money:overview',
  moneyCheck: 'money:check',
  moneyTransactions: 'money:transactions',
  moneySpending: 'money:spending',
  moneySetCategory: 'money:setCategory',
  moneySortGroups: 'money:sortGroups',
  moneySortGroup: 'money:sortGroup',
  moneyUndoSort: 'money:undoSort',
  moneyRules: 'money:rules',
  moneyCreateRule: 'money:createRule',
  moneyUpdateRule: 'money:updateRule',
  moneyDeleteRule: 'money:deleteRule',
  moneyCreateCategory: 'money:createCategory',
  moneyUpdateCategory: 'money:updateCategory',
  moneyDeleteCategory: 'money:deleteCategory',
  moneyCreateAccount: 'money:createAccount',
  moneyUpdateAccount: 'money:updateAccount',
  moneyDeleteAccount: 'money:deleteAccount',
  moneyConnect: 'money:connect',
  moneyDisconnect: 'money:disconnect',
  moneyRefresh: 'money:refresh',
  moneyImportCsv: 'money:importCsv',
  moneySetAiAccess: 'money:setAiAccess',
  moneyReset: 'money:reset',
  moneySubscriptions: 'money:subscriptions',
  moneySubscriptionAlerts: 'money:subscriptionAlerts',
  moneyAddSubscription: 'money:addSubscription',
  moneyUpdateSubscription: 'money:updateSubscription',
  moneyDeleteSubscription: 'money:deleteSubscription',
  moneyConfirmSuggestion: 'money:confirmSuggestion',
  moneyDismissSuggestion: 'money:dismissSuggestion',
  moneyRestoreSuggestion: 'money:restoreSuggestion',
  moneyAckSubscriptionAlert: 'money:ackSubscriptionAlert',
  moneyChanged: 'money:changed',
  reviewList: 'review:list',
  reviewStatus: 'review:status',
  reviewDiff: 'review:diff',
  reviewPlan: 'review:plan',
  reviewMerge: 'review:merge',
  reviewUndoMerge: 'review:undoMerge',
  reviewRunFollowUp: 'review:runFollowUp',
  reviewRequestConflictFix: 'review:requestConflictFix',
  reviewSendBack: 'review:sendBack',
  reviewMarkDone: 'review:markDone',
  updateStatus: 'update:status',
  updateCheck: 'update:check',
  updateRebuild: 'update:rebuild',
  updateReadyInstaller: 'update:readyInstaller',
  updateInstall: 'update:install',
  autoMergeGet: 'autoMerge:get',
  mergeQueueGet: 'mergeQueue:get',
  mergeQueueCancel: 'mergeQueue:cancel',
  mergeQueueDismiss: 'mergeQueue:dismiss',
  mergeQueueChanged: 'mergeQueue:changed',
  alertsGet: 'alerts:get',
  syncGet: 'sync:get',
  syncSaveConfig: 'sync:saveConfig',
  syncRemoveConfig: 'sync:removeConfig',
  syncSignIn: 'sync:signIn',
  syncSignOut: 'sync:signOut',
  syncFirstUploadSummary: 'sync:firstUploadSummary',
  syncFirstUpload: 'sync:firstUpload',
  syncNow: 'sync:now',
  syncReuploadAll: 'sync:reuploadAll',
  syncChanged: 'sync:changed',
  alertsSaveSettings: 'alerts:saveSettings',
  alertsSaveConfig: 'alerts:saveConfig',
  alertsRemoveConfig: 'alerts:removeConfig',
  alertsSendTest: 'alerts:sendTest',
  autoMergeSetPolicy: 'autoMerge:setPolicy',
  autoMergeSetEnabled: 'autoMerge:setEnabled',
  autoMergeSetPaused: 'autoMerge:setPaused',
  autoMergeUndo: 'autoMerge:undo',
  autoMergeRestoreBackup: 'autoMerge:restoreBackup',
  updateChanged: 'update:changed',
  updateOutput: 'update:output',
  ideasSearch: 'ideas:search',
  ideasGet: 'ideas:get',
  ideasInbox: 'ideas:inbox',
  ideasCounts: 'ideas:counts',
  ideasTags: 'ideas:tags',
  ideasCreate: 'ideas:create',
  ideasUpdate: 'ideas:update',
  ideasFile: 'ideas:file',
  ideasUndoSort: 'ideas:undoSort',
  ideasDelete: 'ideas:delete',
  ideasImages: 'ideas:images',
  ideasAddImage: 'ideas:addImage',
  ideasRemoveImage: 'ideas:removeImage',
  ideasToTask: 'ideas:toTask',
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
  timeImportClockify: 'time:importClockify',
  timeTimesheet: 'time:timesheet',
  timeWorkTypes: 'time:workTypes',
  timeCreateWorkType: 'time:createWorkType',
  timeUpdateWorkType: 'time:updateWorkType',
  timeDeleteWorkType: 'time:deleteWorkType',
  timeMoveWorkType: 'time:moveWorkType',
  timeStartFree: 'time:startFree',
  timeCategories: 'time:categories',
  timeCreateCategory: 'time:createCategory',
  timeUpdateCategory: 'time:updateCategory',
  timeDeleteCategory: 'time:deleteCategory',
  timeLifetime: 'time:lifetime',
  timeClockifyKeyStatus: 'time:clockifyKeyStatus',
  timeSetClockifyKey: 'time:setClockifyKey',
  timeRemoveClockifyKey: 'time:removeClockifyKey',
  timeFetchClockifyApi: 'time:fetchClockifyApi',
  dayJobStatus: 'dayJob:status',
  dayJobSaveSettings: 'dayJob:saveSettings',
  dayJobReport: 'dayJob:report',
  dayJobDismissFlag: 'dayJob:dismissFlag',
  dayJobStop: 'dayJob:stop',
  videosList: 'videos:list',
  videosAdd: 'videos:add',
  videosUpdate: 'videos:update',
  videosRemove: 'videos:remove',
  videosHistory: 'videos:history',
  videosRefresh: 'videos:refresh',
  videosKeyStatus: 'videos:keyStatus',
  videosSetKey: 'videos:setKey',
  videosRemoveKey: 'videos:removeKey',
  videosAddChannel: 'videos:addChannel',
  videosUpdateChannel: 'videos:updateChannel',
  videosRemoveChannel: 'videos:removeChannel',
  healthToday: 'health:today',
  healthOverview: 'health:overview',
  healthLogWorkout: 'health:logWorkout',
  healthClearWorkout: 'health:clearWorkout',
  healthUnlogExercise: 'health:unlogExercise',
  healthLogMeal: 'health:logMeal',
  healthRemoveMeal: 'health:removeMeal',
  healthWeighIn: 'health:weighIn',
  healthRemoveWeighIn: 'health:removeWeighIn',
  healthMeasure: 'health:measure',
  healthUpdateSettings: 'health:updateSettings',
  healthSetRecipeStatus: 'health:setRecipeStatus',
  healthSetWeekMenu: 'health:setWeekMenu',
  healthAttachTasks: 'health:attachTasks',
  healthUsdaKeyStatus: 'health:usdaKeyStatus',
  healthSetUsdaKey: 'health:setUsdaKey',
  healthRemoveUsdaKey: 'health:removeUsdaKey',
  healthRefreshFood: 'health:refreshFood'
} as const
