import { app, BrowserWindow, dialog, ipcMain, Notification, powerMonitor, shell } from 'electron'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { appendFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  AssetRepository,
  CountdownRepository,
  UpNextRepository,
  NowRepository,
  TaskRepository,
  WatchRepository,
  FileWatchSecrets,
  IdeaRepository,
  type CreateIdeaInput,
  type IdeaQuery,
  type IdeaSortUndo,
  type IdeaStatus,
  type IdeaToTaskInput,
  type UpdateIdeaInput,
  TimeRepository,
  DayJobRepository,
  type DayJobGroupBy,
  type DayJobSettings,
  parseClockifyFile,
  fetchClockifyHistory,
  verifyClockifyKey,
  checkClockifyKey,
  CLOCKIFY_CREDENTIAL_TARGET,
  type ClockifyEntry,
  type TimeCategoryInput,
  type TimerStartInput,
  type ClockifyMapping,
  type TimeEntryFilter,
  type TimeEntryInput,
  type TimeReportQuery,
  type UpdateTimeEntryInput,
  type WorkTypeInput,
  VideoRepository,
  fetchYouTubeStats,
  fetchYouTubeChannel,
  fetchPlaylistVideoIds,
  resolveChannelId,
  type VideoChannelSource,
  type VideoChannelUpdateInput,
  verifyYouTubeKey,
  checkYouTubeKey,
  YOUTUBE_CREDENTIAL_TARGET,
  type VideoRefreshResult,
  type VideoStatsQuery,
  type VideoUpdateInput,
  HealthRepository,
  searchUsdaFoods,
  getUsdaFood,
  verifyUsdaKey,
  checkUsdaKey,
  perServing,
  parseUsdaNutrients,
  USDA_CREDENTIAL_TARGET,
  toLocalDateString,
  addDays,
  type HealthSettings,
  type LogWorkoutInput,
  type MealSlot,
  type Nutrients,
  type RecipeStatus,
  WatchSummarizer,
  HotTopicRepository,
  HotTopicsRunner,
  YoutubePlaylistService,
  YOUTUBE_OAUTH_CREDENTIAL_TARGET,
  saveForLaterAndSync,
  syncWatchLater,
  WatchLaterRemote,
  AiNewsRepository,
  AiNewsRunner,
  WindowsCredentialStore,
  findYtDlp,
  WATCH_CHECK_INTERVAL_MINUTES,
  type ApiKeyStore,
  type WatchChannelMode,
  type HotTopicSettings,
  type WatchCheckResult,
  type CreateTaskInput,
  type Assignee,
  type TreeOptions,
  type UpdateTaskInput,
  type CreateCountdownInput,
  type UpdateCountdownInput,
  dataVersion,
  defaultDbPath,
  openDatabase
} from '../shared/db/index.ts'
import { takeDailySnapshot } from '../shared/db/backups.ts'
import { WebsiteTaskboardService, type WebsiteConfig } from '../shared/website/index.ts'
import { CALENDAR_REFRESH_MS, CalendarService } from '../shared/calendar/index.ts'
import {
  DpapiCredentialStore,
  EMAIL_REFRESH_MINUTES,
  EmailService,
  type EmailAccountInput,
  type EmailSyncResult
} from '../shared/email/index.ts'
import {
  MoneyService,
  getMoneyAiAccess,
  setMoneyAiAccess,
  type CsvImportTarget,
  type ManualAccountInput,
  type RuleMatch,
  type CategoryKind,
  type SortUndo,
  type SubscriptionInput,
  type TransactionQuery,
  type UpdateAccountInput,
  type UpdateSubscriptionInput
} from '../shared/money/index.ts'
import {
  AutoMergePipeline,
  MergeQueue,
  AutoMergeStore,
  ReviewActions,
  ReviewRemote,
  ReviewService,
  applyPendingRestore,
  requestRestore,
  type MergePolicy
} from '../shared/review/index.ts'
import {
  TASKS_ROWS_SCRIPT,
  TASKS_START_SCENARIOS,
  TEST_LAUNCH_RESULT_PREFIX,
  isTestLaunch,
  tasksStartPrefsScript,
  type TasksStartCheck,
  showWhenReady,
  windowModeOptions,
  type TestLaunchPage,
  type TestLaunchResult
} from '../shared/update/launch.ts'
import {
  START_MENU_SHORTCUT_NAME,
  STRAY_SHORTCUT_NAMES,
  appUserModelIdFor,
  isStrayDevShortcut,
  startMenuShortcutRepair,
  windowAppDetails
} from '../shared/update/app-identity.ts'
import { BriefService } from '../shared/brief/index.ts'
import { ALERTS_CREDENTIAL_TARGET, AlertService, type AlertConfig, type AlertSettings } from '../shared/alerts/index.ts'
import { SYNC_REFRESH_TOKEN_TARGET, SyncService, type SyncConfig, type SyncRunSummary } from '../shared/sync/index.ts'
import {
  CRASH_LOG_FILE,
  UNRESPONSIVE_GRACE_MS,
  UPDATE_CHECK_MINUTES,
  UpdateService,
  crashLogLine,
  installerFileName,
  shouldAutoReload,
  type CrashEvent,
  type RecoveryNotice,
  type UpdateStatus
} from '../shared/update/index.ts'
import { AnthropicSummaryClient, validateApiKey } from '../shared/db/watch-anthropic.ts'
import { CHANNELS, type IpcResult, type WatchSummarizerStatus } from '../preload/api'
import { registerAssetScheme, setupAssets } from './assets'
// Multi-size .ico (16-256px) used for the window and taskbar; `?asset` copies it next to the
// bundled main process so the path works in dev and in a packaged app.
import appIcon from '../../build/icon.ico?asset'

let db: DatabaseSync
let repo: TaskRepository
let watch: WatchRepository
let calendars: CalendarService
let countdowns: CountdownRepository
let upNext: UpNextRepository
let nowPage: NowRepository
let ideas: IdeaRepository
let time: TimeRepository
let dayJob: DayJobRepository
/** Entries read by the last Clockify file pick, waiting for the mapping screen to finish. */
let pendingClockify: ClockifyEntry[] | null = null
let mainWindow: BrowserWindow | null = null
let website: WebsiteTaskboardService
let email: EmailService
// Money data: separate encrypted file + Windows Credential Manager (see src/shared/money).
const money = new MoneyService()
let review: ReviewService
/** Auto-merge mode (Forge #207): policies, switches, log; the pipeline here is only used for Undo. */
let autoMerge: AutoMergeStore
let autoMergePipeline: AutoMergePipeline
let brief: BriefService
/** Phone alerts (Forge #315): ntfy push when work gets stuck; server + topic in Credential Manager only. */
let alerts: AlertService
/** Watch later → Matt's YouTube playlist (Forge #328); sign-in in Credential Manager only */
let youtubePlaylist: YoutubePlaylistService
/** The merge queue (Forge #325): Review-page merges run in the background, one at a time per repo. */
let mergeQueue: MergeQueue
/** The Review buttons as one code path (Forge #358): the Review page and the phone's commands. */
let reviewActions: ReviewActions
/** The phone's Review tab (Forge #358): publishes Review items, runs the phone's Merge / Send back. */
let reviewRemote: ReviewRemote
let watchLaterRemote: WatchLaterRemote
/** Settings › Sync (Forge #303): the phone-sync connection; refresh token in Credential Manager only. */
let sync: SyncService
let updates: UpdateService
let lastUpdate: UpdateStatus | null = null
let summarizer: WatchSummarizer
let hotTopics: HotTopicRepository
let hotRunner: HotTopicsRunner
/** AI News (Forge #326): AI news feeds grouped into story cards, refreshed each morning */
let aiNews: AiNewsRepository
let aiNewsRunner: AiNewsRunner
// The Anthropic API key lives in Windows Credential Manager; it's read once and kept only in this
// process's memory (undefined = not read yet). It never goes to the renderer, the DB or a log.
let keyStore: ApiKeyStore
/** The Clockify API key (Forge #182): Windows Credential Manager only; read when an API import runs. */
let clockifyKeys: ApiKeyStore
/** Video Stats (Forge #180): the YouTube Data API key, Windows Credential Manager only. */
let youtubeKeys: ApiKeyStore
let videos: VideoRepository
/** Health autopilot (Forge #202) */
let health: HealthRepository
/** The USDA FoodData Central key, Windows Credential Manager only. */
let usdaKeys: ApiKeyStore
let apiKey: string | null | undefined
let hasYtDlp = false

// The forge-asset:// scheme (asset files + thumbnails) must be registered before 'ready'.
registerAssetScheme()

// Test launch (`--test-launch`, Forge #207): open every page invisibly on a temp DB copy and report
// console errors. Its own userData folder, so Matt's localStorage and settings are never touched.
const testLaunch = isTestLaunch(process.argv, process.env)
if (testLaunch) app.setPath('userData', join(tmpdir(), `forge-desk-test-launch-${process.pid}`))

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
    .then(async (r) => {
      // Forge #210: once, after the first check, list the videos the followed channels put out since
      // Fri Nov 20 (no-op afterwards; not in test launches, which run on a throwaway DB copy).
      if (!testLaunch) {
        try {
          const once = await watch.runOneTimeBackfill()
          if (once) {
            r.newVideos += once.added
            for (const e of once.errors) console.error('[watch] one-time backfill:', e)
          }
        } catch (err) {
          console.error('[watch] one-time backfill failed:', err instanceof Error ? err.message : err)
        }
      }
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

/**
 * Work through due summaries in the background (never awaited by a check or the UI), then look for
 * hot topics with the new summaries (Forge #200; no API call when nothing is new).
 */
function runSummaries(): void {
  summarizer
    .run()
    .catch((err) => console.error('[watch] summaries failed:', err instanceof Error ? err.message : err))
    .finally(runHotTopics)
}

function runHotTopics(): void {
  hotRunner
    .run()
    .catch((err) => console.error('[watch] hot topics failed:', err instanceof Error ? err.message : err))
    .finally(() => mainWindow?.webContents.send(CHANNELS.dbChanged))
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

// ---- Video Stats (Forge #180): YouTube stats refresh, daily per video while the app is open ----
let videoRefreshing: Promise<VideoRefreshResult> | null = null
let videoRefreshAgain = false

const videoChannelSource = (key: string): VideoChannelSource => ({
  playlistIds: (playlistId, stopAfterPage) => fetchPlaylistVideoIds(key, playlistId, undefined, { stopAfterPage })
})

/**
 * One refresh at a time: first followed channels' new uploads (Forge #209; the due ones, all with
 * force), then the stats of every video that is due. Without a saved key it does nothing. Asked for
 * while one runs, it runs once more afterwards (so videos just added get their stats right away).
 */
function refreshVideoStats(force = false): Promise<VideoRefreshResult> {
  if (videoRefreshing) {
    videoRefreshAgain = true
    return videoRefreshing
  }
  videoRefreshing = (async (): Promise<VideoRefreshResult> => {
    const key = await youtubeKeys.get()
    if (!key) return { updated: 0, missing: [], error: 'Save a YouTube Data API key first', ran: false }
    const sync = await videos.syncChannels(videoChannelSource(key), { force })
    for (const e of sync.errors) console.error('[videos] channel check failed:', e)
    return videos.refresh((ids) => fetchYouTubeStats(key, ids), { force })
  })().finally(() => {
    videoRefreshing = null
    mainWindow?.webContents.send(CHANNELS.dbChanged)
    if (videoRefreshAgain) {
      videoRefreshAgain = false
      void refreshVideoStats().catch(() => undefined)
    }
  })
  return videoRefreshing
}

/** Follow a channel on Video Stats (Forge #209): resolve it, import every upload, then fetch their stats. */
async function addVideoChannel(input: string): Promise<{ channel: ReturnType<VideoRepository['getChannel']>; added: number; existing: number; error: string | null }> {
  const key = await youtubeKeys.get()
  if (!key) throw new Error('Save a YouTube Data API key first')
  const { channelId, url } = await resolveChannelId(input)
  const info = await fetchYouTubeChannel(key, channelId)
  const channel = videos.addChannel({ ...info, url: info.handle ? `https://www.youtube.com/${info.handle}` : url })
  const sync = await videos.syncChannels(videoChannelSource(key), { channelId: channel.id })
  void refreshVideoStats().catch(() => undefined)
  mainWindow?.webContents.send(CHANNELS.dbChanged)
  return { channel: videos.getChannel(channel.id), added: sync.added, existing: sync.existing, error: sync.errors[0] ?? null }
}

function scheduleVideoRefresh(): void {
  // Each video is re-fetched once its stats are a day old, and followed channels are checked for new
  // uploads once a day; checking hourly keeps that close.
  const tick = (): void => {
    if (!videos.dueForRefresh().length && !videos.channelsDue().length) return
    refreshVideoStats().catch((err) => console.error('[videos] refresh failed:', err instanceof Error ? err.message : err))
  }
  setTimeout(tick, 20_000)
  setInterval(tick, 60 * 60_000)
}

// ---- Day job timer (Forge #198): auto-start at the start time, the 11 PM cutoff, PC activity ----
/** Last time the PC showed activity (keyboard/mouse), from Windows' idle time; null = not known yet. */
let lastActivity: Date | null = null
let activitySavedAt = 0

function runDayJob(): void {
  try {
    const r = dayJob.tick(new Date(), { lastActivityAt: lastActivity?.toISOString() ?? dayJob.getLastActivity() })
    if (r.started || r.backdated || r.capped || r.tookOverFrom) mainWindow?.webContents.send(CHANNELS.dbChanged)
  } catch (err) {
    console.error('[day-job] check failed:', err instanceof Error ? err.message : err)
  }
}

/** Read the idle time, then run the rules (the rules see the activity from before a sleep first). */
function dayJobMinute(): void {
  runDayJob()
  try {
    const idle = powerMonitor.getSystemIdleTime()
    const at = new Date(Date.now() - idle * 1000)
    if (!lastActivity || at > lastActivity) lastActivity = at
    // Stored every few minutes so a later run (or the MCP server) knows it after a restart.
    if (Date.now() - activitySavedAt >= 5 * 60_000) {
      dayJob.recordActivity(lastActivity)
      activitySavedAt = Date.now()
    }
  } catch {
    /* no idle time available */
  }
}

function scheduleDayJob(): void {
  runDayJob()
  setInterval(dayJobMinute, 60_000)
  // After sleep: run at once (with the activity from before the sleep), so 6:00 is backdated right away.
  powerMonitor.on('resume', runDayJob)
  powerMonitor.on('unlock-screen', runDayJob)
  powerMonitor.on('suspend', () => {
    if (lastActivity) dayJob.recordActivity(lastActivity)
  })
}

// ---- Health autopilot (Forge #202) ----
/** Everything the Health page shows, in one call. */
function healthOverview(): unknown {
  const weekStart = health.defaultWeekStart()
  const week = health.weeklyCheck()
  const weekMenu = health.menuForWeek(weekStart)
  return {
    today: health.getToday(),
    settings: health.getSettings(),
    workDaysSource: health.workDaysSource(),
    calories: health.calorieInfo(),
    routines: health.listRoutines(),
    exercises: health.listExercises(),
    workouts: health.listWorkouts(addDays(toLocalDateString(), -90)),
    weight: health.getWeightProgress(),
    measurements: health.listMeasurements(),
    strength: health.strengthProgress(),
    menus: health.listMenus(),
    recipes: health.listRecipes(),
    foods: health.listFoods(),
    suggestions: health.mealSuggestions().map((x) => ({ recipeId: x.recipe.id, why: x.why })),
    week,
    weekStart,
    weekMenu: { menuId: weekMenu.menu?.id ?? null, reason: weekMenu.reason },
    grocery: health.getGroceryList(weekStart),
    prep: health.getPrepPlan(weekStart)
  }
}

/** Refresh one food's nutrients from USDA FoodData Central (top Foundation / SR Legacy match for its name). */
async function refreshFoodFromUsda(foodId: number, fdcId?: number): Promise<unknown> {
  const key = await usdaKeys.get()
  if (!key) throw new Error('Save a FoodData Central API key first (Health › Settings)')
  const food = health.listFoods().find((f) => f.id === foodId)
  if (!food) throw new Error(`Food ${foodId} not found`)
  if (!food.grams) throw new Error(`Set the grams per serving for ${food.name} first`)
  let id = fdcId
  if (!id) {
    const cacheKey = `search:${food.name.toLowerCase()}`
    let hits = health.getUsdaCache(cacheKey) as { fdcId: number; description: string }[] | null
    if (!hits) {
      hits = await searchUsdaFoods(key, food.name, fetch)
      health.cacheUsda(cacheKey, hits)
    }
    if (!hits.length) throw new Error(`No FoodData Central match for "${food.name}"`)
    id = hits[0].fdcId
  }
  const cached = health.getUsdaCache(`food:${id}`) as { foodNutrients?: unknown } | null
  const data = cached ? { fdcId: id, raw: cached, per100g: parseUsdaNutrients(cached.foodNutrients) } : await getUsdaFood(key, id, fetch)
  return health.applyUsdaFood(foodId, data.fdcId, perServing(data.per100g, food.grams) as Nutrients, data.raw)
}

/**
 * Gentle desktop notifications (Forge #202): "Eat now" at each meal time (he forgets to eat during long
 * flow stretches), and the next morning's workout the evening before. Each fires once.
 */
// ---- Merge queue (Forge #325): start each repo's next Review-page merge in the background ----
function pumpMergeQueue(): void {
  try {
    for (const run of mergeQueue.pump()) void run.catch(() => undefined)
  } catch {
    // the next pump tries again
  }
}

function scheduleMergeQueue(): void {
  // A merge that was mid-run when the app closed is checked first, then the rest resume.
  mergeQueue.recover()
  pumpMergeQueue()
  setInterval(pumpMergeQueue, 5_000)
}

// ---- Sync (Forge #303): every 5 s ask whether a sync is due (start, every 60 s, 3 s after a local change) ----
/** After a sync run (or a connection change): tell the renderer; pulled rows also refresh the board. */
function syncFinished(r: SyncRunSummary | null): void {
  mainWindow?.webContents.send(CHANNELS.syncChanged)
  if (r && r.pulled > 0) mainWindow?.webContents.send(CHANNELS.dbChanged)
}

function scheduleSync(): void {
  let busy = false
  const tick = async (): Promise<void> => {
    if (busy) return
    busy = true
    try {
      const r = await sync.tick()
      if (r) syncFinished(r)
    } catch {
      // never breaks the app: the next tick tries again
    } finally {
      busy = false
    }
  }
  setTimeout(() => void tick(), 10_000)
  setInterval(() => void tick(), 5_000)
}

// ---- The phone's Review tab (Forge #358) + Watch later tab (Forge #361): every 10 s take the phone's commands, report, publish ----
function scheduleReviewRemote(): void {
  const tick = async (): Promise<void> => {
    const r = await reviewRemote.tick()
    // Forge #361: the phone's Watch later tab (its list + "Mark watched") on the same 10 s beat.
    const w = await watchLaterRemote.tick()
    // A phone command wrote to the board from this connection (no data_version bump): refresh the window.
    if (r.claimed > 0 || w.changed > 0) mainWindow?.webContents.send(CHANNELS.dbChanged)
  }
  setTimeout(() => void tick().catch(() => undefined), 15_000)
  setInterval(() => void tick().catch(() => undefined), 10_000)
}

// ---- Phone alerts (Forge #315): scan the board and send what's new every 30 s ----
function schedulePhoneAlerts(): void {
  let busy = false
  const tick = async (): Promise<void> => {
    if (busy) return
    busy = true
    try {
      await alerts.tick()
    } finally {
      busy = false
    }
  }
  setTimeout(() => void tick(), 20_000)
  setInterval(() => void tick(), 30_000)
}

// ---- AI News (Forge #326): refresh once each morning (checked every 15 min) and on Refresh now ----
async function refreshAiNews(): Promise<void> {
  try {
    await aiNewsRunner.run()
  } catch (err) {
    console.error('[ai-news] refresh failed:', err instanceof Error ? err.message : err)
  } finally {
    mainWindow?.webContents.send(CHANNELS.aiNewsChanged)
    mainWindow?.webContents.send(CHANNELS.dbChanged)
  }
}

function scheduleAiNews(): void {
  const tick = (): void => {
    if (aiNews.dailyDue(new Date())) void refreshAiNews()
  }
  setTimeout(tick, 15_000)
  setInterval(tick, 15 * 60_000)
}

function scheduleHealthReminders(): void {
  const fired = new Set<string>()
  const tick = (): void => {
    try {
      if (!Notification.isSupported()) return
      const now = new Date()
      const h = health.getToday(now)
      const s = health.getSettings()
      if (!s.eatReminders) return
      if (h.eatNow && !h.eatNow.exception) {
        const key = `eat:${h.date}:${h.eatNow.slot}`
        if (!fired.has(key)) {
          fired.add(key)
          const m = h.eatNow
          const where = m.container ? ` (container ${m.container}${m.storage === 'freezer' ? ', freezer' : ''})` : ''
          showNotification({ title: `Eat now: ${m.label}`, body: `${m.name ?? 'Your planned meal'}${where}`, silent: false })
        }
      }
      const tomorrow = addDays(h.date, 1)
      if (now.getHours() >= 20 && h.workout.next?.day === tomorrow) {
        const key = `eve:${h.date}`
        if (!fired.has(key)) {
          fired.add(key)
          showNotification({ title: `Tomorrow ${s.gymTime}: ${h.workout.next.routineName}`, body: h.workout.next.focus })
        }
      }
    } catch (err) {
      console.error('[health] reminder failed:', err instanceof Error ? err.message : err)
    }
  }
  setTimeout(tick, 15_000)
  setInterval(tick, 60_000)
}

// ---- Daily database snapshots (Forge #309): backups/forge-desk-YYYY-MM-DD.db, newest 14 kept ----
function scheduleDailyBackups(dbPath: string): void {
  const run = (): void => {
    try {
      const r = takeDailySnapshot(dbPath)
      if (r.created) console.log(`[backup] ${r.created}${r.removed.length ? ` (removed ${r.removed.length} old)` : ''}`)
    } catch (err) {
      console.error('[backup] daily snapshot failed:', err instanceof Error ? err.message : err)
    }
  }
  // A minute after start (out of the way of the first refreshes), then hourly: once a day it writes one.
  setTimeout(run, 60_000)
  setInterval(run, 60 * 60_000)
}

// ---- "A newer Forge Desk is ready" (Forge #175): installed version vs the checkout's base branch ----
function checkForUpdate(): UpdateStatus {
  // Forge #325: the banner waits while merges are queued / running in the checkout's repo.
  const status = updates.status()
  lastUpdate = { ...status, mergesPending: mergeQueue ? mergeQueue.active(status.checkoutPath).length : 0 }
  mainWindow?.webContents.send(CHANNELS.updateChanged, lastUpdate)
  return lastUpdate
}

function scheduleUpdateChecks(): void {
  // Read-only (one `git show`), so it's cheap: at start, then every UPDATE_CHECK_MINUTES.
  setTimeout(checkForUpdate, 5_000)
  setInterval(checkForUpdate, UPDATE_CHECK_MINUTES * 60_000)
}

/** Build the installer in the checkout, then start it and quit so it can replace this app. */
async function rebuildAndInstall() {
  const send = (chunk: string): void => mainWindow?.webContents.send(CHANNELS.updateOutput, chunk)
  const pending = updates.build(send)
  checkForUpdate() // shows "building"
  const result = await pending
  checkForUpdate()
  if (!result.ok || !result.installer) return result
  send(`\n${result.message} Starting the installer; Forge Desk will close so it can update.\n`)
  const child = spawn(result.installer, [], { detached: true, stdio: 'ignore', windowsHide: false })
  child.on('error', (err) => send(`\nCouldn’t start the installer: ${err.message}\n`))
  child.unref()
  setTimeout(() => app.quit(), 2_000)
  return result
}

/** "Update ready – Install": the installer for the checkout's version is already built (auto-merge ran npm run dist). */
function readyInstaller(): string | null {
  const v = lastUpdate?.checkoutVersion
  if (!lastUpdate?.available || !v) return null
  const file = join(updates.checkoutPath, 'dist', installerFileName(v))
  return existsSync(file) ? file : null
}

/** Start the already-built installer and quit (only on Matt's click; never automatically). */
function installReady(): { ok: boolean; message: string } {
  const installer = readyInstaller()
  if (!installer) return { ok: false, message: 'No built installer for the new version; use Rebuild and install.' }
  const child = spawn(installer, [], { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()
  setTimeout(() => app.quit(), 2_000)
  return { ok: true, message: `Starting ${basename(installer)}; Forge Desk will close so it can update.` }
}

// ---- Money ----
const MONEY_AUTO_CHECK_MS = 30 * 60_000

function moneyChanged(): void {
  mainWindow?.webContents.send(CHANNELS.moneyChanged)
}

/** IPC for a money call that changes data: tells the renderer to reload afterwards. */
function moneyWrite<A extends unknown[], T>(channel: string, fn: (...args: A) => T | Promise<T>): void {
  handle(channel, async (...args: A) => {
    try {
      return await fn(...args)
    } finally {
      moneyChanged()
    }
  })
}

function scheduleMoneyRefresh(): void {
  const tick = (): void => {
    // Only once Money has been set up, so a fresh install never touches Credential Manager.
    if (!money.hasData()) return
    void money.autoRefreshIfDue().then((r) => r && moneyChanged())
  }
  setTimeout(tick, 15_000)
  setInterval(tick, MONEY_AUTO_CHECK_MS)
}

function registerMoneyIpc(): void {
  const repo = (): ReturnType<MoneyService['open']> => money.open()
  handle(CHANNELS.moneyOverview, () => money.overview(getMoneyAiAccess(db)))
  handle(CHANNELS.moneyCheck, () => money.check())
  handle(CHANNELS.moneyTransactions, async (q?: TransactionQuery) => (await repo()).queryTransactions(q))
  handle(CHANNELS.moneySpending, async (month?: string) => (await repo()).monthlySpending(month))
  handle(CHANNELS.moneySortGroups, async () => (await repo()).sortGroups())
  handle(CHANNELS.moneyRules, async () => (await repo()).listRules())
  // Subscriptions & recurring payments (Forge #212). Nothing here can cancel or pay anything.
  handle(CHANNELS.moneySubscriptions, () => money.subscriptions())
  handle(CHANNELS.moneySubscriptionAlerts, () => money.subscriptionAlerts())
  moneyWrite(CHANNELS.moneyAddSubscription, async (input: SubscriptionInput) => (await repo()).addSubscription(input))
  moneyWrite(CHANNELS.moneyUpdateSubscription, async (id: number, patch: UpdateSubscriptionInput) => (await repo()).updateSubscription(id, patch))
  moneyWrite(CHANNELS.moneyDeleteSubscription, async (id: number) => (await repo()).deleteSubscription(id))
  moneyWrite(CHANNELS.moneyConfirmSuggestion, async (key: string, overrides?: Partial<SubscriptionInput>) =>
    (await repo()).confirmSuggestion(key, overrides)
  )
  moneyWrite(CHANNELS.moneyDismissSuggestion, async (key: string) => (await repo()).dismissSuggestion(key))
  moneyWrite(CHANNELS.moneyRestoreSuggestion, async (key: string) => (await repo()).restoreSuggestion(key))
  moneyWrite(CHANNELS.moneyAckSubscriptionAlert, async (id: string) => (await repo()).ackSubscriptionAlert(id))
  moneyWrite(CHANNELS.moneySetCategory, async (id: string, categoryId: number | null, learn?: boolean) =>
    (await repo()).setTransactionCategory(id, categoryId, { learn })
  )
  moneyWrite(CHANNELS.moneySortGroup, async (sourceKey: string, categoryId: number) => (await repo()).sortGroup(sourceKey, categoryId))
  moneyWrite(CHANNELS.moneyUndoSort, async (undo: SortUndo) => (await repo()).undoSort(undo))
  moneyWrite(CHANNELS.moneyCreateRule, async (pattern: string, match: RuleMatch, categoryId: number) =>
    (await repo()).createRule(pattern, match, categoryId)
  )
  moneyWrite(CHANNELS.moneyUpdateRule, async (id: number, patch: { pattern?: string; match?: RuleMatch; categoryId?: number }) =>
    (await repo()).updateRule(id, patch)
  )
  moneyWrite(CHANNELS.moneyDeleteRule, async (id: number) => (await repo()).deleteRule(id))
  moneyWrite(CHANNELS.moneyCreateCategory, async (name: string, kind?: CategoryKind) => (await repo()).createCategory(name, kind))
  moneyWrite(CHANNELS.moneyUpdateCategory, async (id: number, patch: { name?: string; kind?: CategoryKind; budgetCents?: number | null }) =>
    (await repo()).updateCategory(id, patch)
  )
  moneyWrite(CHANNELS.moneyDeleteCategory, async (id: number) => (await repo()).deleteCategory(id))
  moneyWrite(CHANNELS.moneyCreateAccount, async (input: ManualAccountInput) => (await repo()).createManualAccount(input))
  moneyWrite(CHANNELS.moneyUpdateAccount, async (id: number, patch: UpdateAccountInput) => (await repo()).updateAccount(id, patch))
  moneyWrite(CHANNELS.moneyDeleteAccount, async (id: number) => (await repo()).deleteAccount(id))
  moneyWrite(CHANNELS.moneyConnect, (token: string) => money.connect(token))
  moneyWrite(CHANNELS.moneyDisconnect, () => money.disconnect())
  moneyWrite(CHANNELS.moneyRefresh, () => money.refresh())
  moneyWrite(CHANNELS.moneyReset, () => money.reset())
  moneyWrite(CHANNELS.moneySetAiAccess, (on: boolean) => setMoneyAiAccess(db, on))
  moneyWrite(CHANNELS.moneyImportCsv, async (target: CsvImportTarget) => {
    const opts = {
      title: 'Import bank CSV',
      properties: ['openFile' as const],
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    }
    const pick = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts)
    if (pick.canceled || !pick.filePaths[0]) return null
    return money.importCsv(await readFile(pick.filePaths[0], 'utf8'), target)
  })
}

function registerIpc(dbPath: string): void {
  handle(CHANNELS.getTree, (opts?: TreeOptions) => repo.getTree(opts))
  handle(CHANNELS.getToday, (today?: string) => repo.getToday(today))
  handle(CHANNELS.getAncestors, (id: number) => repo.getAncestors(id))
  handle(CHANNELS.getWeeklyRecap, (date?: string) => repo.getWeeklyRecap(date))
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
  // Forge #334: error boundaries report page errors; the reloaded page asks for its notice once.
  handle(CHANNELS.reportRendererError, (e: { page?: string; message?: string; stack?: string }) =>
    logCrash({ kind: 'page-error', page: String(e?.page ?? ''), message: String(e?.message ?? ''), stack: e?.stack ? String(e.stack) : undefined })
  )
  handle(CHANNELS.takeRecoveryNotice, () => {
    const n = recoveryNotice
    recoveryNotice = null
    return n
  })
  handle(CHANNELS.getQueueStatus, () => repo.getQueueStatus())
  handle(CHANNELS.setQueueShutdownWhenDone, (on: boolean) => repo.setQueueShutdownWhenDone(on))
  handle(CHANNELS.setQueuePaused, (paused: boolean, lane: number | null) => {
    repo.setQueuePaused(paused, new Date(), lane)
    return repo.getQueueStatus()
  })
  handle(CHANNELS.stopQueueLane, (lane: number | null) => {
    repo.queueStop('stopped by Matt', new Date(), lane)
    return repo.getQueueStatus()
  })
  // Website taskboard (read-only, from Supabase): the main process does the fetching and caching.
  handle(CHANNELS.getWebsiteConfig, () => website.getConfig())
  handle(CHANNELS.saveWebsiteConfig, (input: WebsiteConfig) => website.saveConfig(input))
  handle(CHANNELS.getWebsiteTaskboard, (refresh?: boolean) => website.getTaskboard({ refresh }))
  handle(CHANNELS.getWatchList, () => watch.getWatchList())
  handle(CHANNELS.markWatched, (videoId: string) => watch.markWatched([videoId])[0])
  // Watch later (Forge #328): saved locally first; a YouTube video then goes onto the playlist.
  const laterChanged = <T>(out: T): T => {
    mainWindow?.webContents.send(CHANNELS.dbChanged)
    return out
  }
  handle(CHANNELS.watchLaterSave, async (videoId: string) => laterChanged(await saveForLaterAndSync(watch, youtubePlaylist, videoId)))
  handle(CHANNELS.watchLaterWatched, (videoId: string) => laterChanged(void watch.watchLaterWatched(videoId)))
  handle(CHANNELS.watchLaterRemove, (videoId: string) => laterChanged(watch.removeWatchLater(videoId)))
  handle(CHANNELS.watchLaterReorder, (videoIds: string[]) => laterChanged(watch.reorderWatchLater(videoIds)))
  handle(CHANNELS.watchLaterRetry, async (videoId: string) => {
    const item = watch.listWatchLater().find((i) => i.video.videoId === videoId)
    if (!item) throw new Error('That video isn’t on Watch later any more')
    return laterChanged(await syncWatchLater(watch, youtubePlaylist, { ...item, youtube: 'none' }))
  })
  handle(CHANNELS.youtubePlaylistStatus, () => youtubePlaylist.status())
  handle(CHANNELS.youtubePlaylistSaveClient, (clientId: string, clientSecret: string) => youtubePlaylist.saveClient(clientId, clientSecret))
  handle(CHANNELS.youtubePlaylistConnect, () => youtubePlaylist.connect())
  handle(CHANNELS.youtubePlaylistList, () => youtubePlaylist.listPlaylists())
  handle(CHANNELS.youtubePlaylistSet, async (p: { id: string; title: string }) => {
    youtubePlaylist.setPlaylist(p)
    return youtubePlaylist.status()
  })
  handle(CHANNELS.youtubePlaylistDisconnect, () => youtubePlaylist.disconnect())
  handle(CHANNELS.markUnwatched, (videoId: string) => watch.markUnwatched(videoId))
  handle(CHANNELS.removeWatchChannel, (channelId: string) => watch.removeChannel(channelId))
  handle(CHANNELS.setWatchHideShorts, (channelId: string, hide: boolean) => watch.setHideShorts(channelId, hide))
  handle(CHANNELS.addWatchChannel, (input: string, hideShorts: boolean) =>
    watch.addChannelFromInput(input, { hideShorts })
  )
  handle(CHANNELS.checkWatchFeeds, () => checkWatchFeeds())
  handle(CHANNELS.pullWatchRecent, async (channelId: string, hours?: number) => {
    const r = await watch.pullRecentVideos(channelId, { hours })
    runSummaries() // a Summarize channel's backfilled videos get summaries (within the monthly cap)
    mainWindow?.webContents.send(CHANNELS.dbChanged)
    return r
  })
  handle(CHANNELS.setWatchBackfillHours, (hours: number) => watch.setBackfillHours(hours))
  // Time tracking
  handle(CHANNELS.timeRunning, () => time.getRunning())
  handle(CHANNELS.timeStart, (taskId: number, opts?: { stopDayJob?: boolean }) =>
    time.startTimer(taskId, { stopDayJob: opts?.stopDayJob })
  )
  handle(CHANNELS.timeStop, () => time.stopTimer())
  handle(CHANNELS.timeEntries, (filter?: TimeEntryFilter) => time.listEntries(filter))
  handle(CHANNELS.timeAddEntry, (input: TimeEntryInput) => time.addEntry(input))
  handle(CHANNELS.timeUpdateEntry, (id: number, patch: UpdateTimeEntryInput) => time.updateEntry(id, patch))
  handle(CHANNELS.timeDeleteEntry, (id: number) => time.deleteEntry(id))
  handle(CHANNELS.timeReport, (query: TimeReportQuery) => time.getReport(query))
  handle(CHANNELS.timeWeek, (today?: string) => time.getWeekTime(today))
  handle(CHANNELS.timeTimesheet, (date: string, workTypeId?: number | null) =>
    time.getTimesheet(date, { workTypeId: workTypeId === undefined ? undefined : workTypeId })
  )
  handle(CHANNELS.timeWorkTypes, () => time.listWorkTypes())
  handle(CHANNELS.timeCreateWorkType, (input: WorkTypeInput) => time.createWorkType(input))
  handle(CHANNELS.timeUpdateWorkType, (id: number, patch: WorkTypeInput) => time.updateWorkType(id, patch))
  handle(CHANNELS.timeDeleteWorkType, (id: number) => time.deleteWorkType(id))
  handle(CHANNELS.timeMoveWorkType, (id: number, index: number) => time.moveWorkType(id, index))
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
  handle(CHANNELS.timeStartFree, (input: TimerStartInput) => time.start(input))
  handle(CHANNELS.timeCategories, () => time.listCategories())
  handle(CHANNELS.timeCreateCategory, (input: { client?: string; name: string; taskId?: number | null }) => time.createCategory(input))
  handle(CHANNELS.timeUpdateCategory, (id: number, patch: TimeCategoryInput) => time.updateCategory(id, patch))
  handle(CHANNELS.timeDeleteCategory, (id: number) => time.deleteCategory(id))
  handle(CHANNELS.timeLifetime, () => time.getLifetime())
  handle(CHANNELS.timeClockifyKeyStatus, async () => ({ hasKey: (await clockifyKeys.get()) !== null }))
  // The key only travels renderer -> main; it is verified, saved to Credential Manager, never sent back.
  handle(CHANNELS.timeSetClockifyKey, async (raw: string) => {
    const key = checkClockifyKey(raw)
    const user = await verifyClockifyKey(key)
    await clockifyKeys.set(key)
    return { hasKey: true, user }
  })
  handle(CHANNELS.timeRemoveClockifyKey, async () => {
    await clockifyKeys.delete()
    return { hasKey: false }
  })
  handle(CHANNELS.timeFetchClockifyApi, async () => {
    const key = await clockifyKeys.get()
    if (!key) throw new Error('Save your Clockify API key first')
    const res = await fetchClockifyHistory(key)
    if (res.entries.length === 0) throw new Error(`No finished time entries found in Clockify. ${res.warnings.slice(0, 3).join('; ')}`)
    pendingClockify = res.entries
    return time.previewClockify(res.source, res.entries, res.warnings.slice(0, 20))
  })
  handle(CHANNELS.timeImportClockify, (mapping: ClockifyMapping) => {
    if (!pendingClockify) throw new Error('Pick the Clockify file again')
    const result = time.importClockify(pendingClockify, mapping)
    pendingClockify = null
    return result
  })
  // Video Stats (Forge #180)
  handle(CHANNELS.videosList, (query?: VideoStatsQuery) => videos.list(query))
  handle(CHANNELS.videosAdd, (inputs: string[], link?: { categoryId?: number | null; taskId?: number | null }) => {
    const res = videos.add(inputs, link)
    if (res.added.length) void refreshVideoStats().catch(() => undefined)
    return res
  })
  handle(CHANNELS.videosUpdate, (id: number, patch: VideoUpdateInput) => videos.update(id, patch))
  handle(CHANNELS.videosRemove, (id: number) => videos.remove(id))
  handle(CHANNELS.videosHistory, (id: number) => videos.history(id))
  handle(CHANNELS.videosRefresh, (force?: boolean) => refreshVideoStats(!!force))
  handle(CHANNELS.videosKeyStatus, async () => ({ hasKey: (await youtubeKeys.get()) !== null }))
  // The key only travels renderer -> main; it is verified, saved to Credential Manager, never sent back.
  handle(CHANNELS.videosSetKey, async (raw: string) => {
    const key = checkYouTubeKey(raw)
    await verifyYouTubeKey(key)
    await youtubeKeys.set(key)
    void refreshVideoStats().catch(() => undefined)
    return { hasKey: true }
  })
  handle(CHANNELS.videosAddChannel, (input: string) => addVideoChannel(input))
  handle(CHANNELS.videosUpdateChannel, (id: number, patch: VideoChannelUpdateInput) => videos.updateChannel(id, patch))
  handle(CHANNELS.videosRemoveChannel, (id: number, removeVideos?: boolean) => videos.removeChannel(id, { removeVideos: !!removeVideos }))
  handle(CHANNELS.videosRemoveKey, async () => {
    await youtubeKeys.delete()
    return { hasKey: false }
  })
  // Day job timer (Forge #198): rules in DayJobRepository; the main process runs them on a timer.
  handle(CHANNELS.dayJobStatus, () => dayJob.getStatus())
  handle(CHANNELS.dayJobSaveSettings, (patch: Partial<DayJobSettings>) => {
    dayJob.saveSettings(patch)
    runDayJob() // a new start time / work day may apply right away
    return dayJob.getStatus()
  })
  handle(CHANNELS.dayJobReport, (query: { groupBy?: DayJobGroupBy; periods?: number }) => dayJob.getReport(query))
  handle(CHANNELS.dayJobDismissFlag, (entryId: number) => dayJob.dismissFlag(entryId))
  handle(CHANNELS.dayJobStop, () => (time.getRunning()?.dayJob ? time.stopTimer() : null))
  // Idea Vault
  handle(CHANNELS.ideasSearch, (q?: IdeaQuery) => ideas.search(q))
  handle(CHANNELS.ideasGet, (id: number) => ideas.getIdea(id))
  handle(CHANNELS.ideasInbox, () => ideas.inboxQueue())
  handle(CHANNELS.ideasCounts, () => ideas.counts())
  handle(CHANNELS.ideasTags, () => ideas.listTags())
  handle(CHANNELS.ideasCreate, (input: CreateIdeaInput) => ideas.createIdea({ ...input, addedBy: 'me' }))
  handle(CHANNELS.ideasUpdate, (id: number, patch: UpdateIdeaInput) => ideas.updateIdea(id, patch))
  handle(CHANNELS.ideasFile, (id: number, choice: { projectId: number | null; tags: string[]; status?: IdeaStatus }) =>
    ideas.fileIdea(id, choice).undo
  )
  handle(CHANNELS.ideasUndoSort, (undo: IdeaSortUndo) => ideas.undoSort(undo))
  handle(CHANNELS.ideasDelete, (id: number) => ideas.deleteIdea(id))
  handle(CHANNELS.ideasImages, (ideaId: number) => ideas.listImages(ideaId))
  handle(CHANNELS.ideasAddImage, (ideaId: number, name: string, dataUrl: string) => ideas.addImage(ideaId, name, dataUrl))
  handle(CHANNELS.ideasRemoveImage, (imageId: number) => ideas.removeImage(imageId))
  handle(CHANNELS.ideasToTask, (ideaId: number, input: IdeaToTaskInput) => ideas.turnIntoTask(repo, ideaId, input, 'me'))
  handle(CHANNELS.getCountdowns, (today?: string) => countdowns.getStatuses(today))
  handle(CHANNELS.createCountdown, (input: CreateCountdownInput) => countdowns.create(input))
  handle(CHANNELS.updateCountdown, (id: number, patch: UpdateCountdownInput) => countdowns.update(id, patch))
  handle(CHANNELS.deleteCountdown, (id: number) => countdowns.delete(id))
  // Health autopilot (Forge #202): rules in HealthRepository
  handle(CHANNELS.healthToday, () => health.getToday())
  handle(CHANNELS.healthOverview, () => healthOverview())
  handle(CHANNELS.healthLogWorkout, (input: LogWorkoutInput) => health.logWorkout(input))
  handle(CHANNELS.healthClearWorkout, (day: string) => health.clearWorkout(day))
  handle(CHANNELS.healthUnlogExercise, (day: string, exerciseId: number) => health.unlogExercise(day, exerciseId))
  handle(CHANNELS.healthLogMeal, (input: { day?: string; slot?: MealSlot | null; description: string; nutrients?: Nutrients }) => health.logMealException(input))
  handle(CHANNELS.healthRemoveMeal, (id: number) => health.removeMealException(id))
  handle(CHANNELS.healthWeighIn, (lb: number, day?: string) => health.logWeighIn(lb, day ?? toLocalDateString()))
  handle(CHANNELS.healthRemoveWeighIn, (day: string) => health.removeWeighIn(day))
  handle(CHANNELS.healthMeasure, (input: { day?: string; waist?: number | null; chest?: number | null; shoulders?: number | null; arms?: number | null }) =>
    health.logMeasurements(input)
  )
  handle(CHANNELS.healthUpdateSettings, (patch: Partial<HealthSettings>) => health.updateSettings(patch))
  handle(CHANNELS.healthSetRecipeStatus, (id: number, status: RecipeStatus, tested?: boolean) => health.setRecipeStatus(id, status, tested))
  handle(CHANNELS.healthSetWeekMenu, (weekStart: string, menuId: number | null) => health.setWeekMenu(weekStart, menuId))
  handle(CHANNELS.healthAttachTasks, (weekStart?: string) => health.attachWeekTasks(repo, weekStart ?? health.defaultWeekStart(), 'me'))
  handle(CHANNELS.healthUsdaKeyStatus, async () => ({ hasKey: (await usdaKeys.get()) !== null }))
  // The key only travels renderer -> main; it is verified, saved to Credential Manager, never sent back.
  handle(CHANNELS.healthSetUsdaKey, async (raw: string) => {
    const key = checkUsdaKey(raw)
    await verifyUsdaKey(key, fetch)
    await usdaKeys.set(key)
    return { hasKey: true }
  })
  handle(CHANNELS.healthRemoveUsdaKey, async () => {
    await usdaKeys.delete()
    return { hasKey: false }
  })
  handle(CHANNELS.healthRefreshFood, (foodId: number) => refreshFoodFromUsda(foodId))
  // Up Next (Forge #176): rules in UpNextRepository
  handle(CHANNELS.upNextGet, () => upNext.get())
  handle(CHANNELS.upNextSet, (ids: number[]) => upNext.set(ids))
  handle(CHANNELS.upNextAdd, (id: number, position?: number) => upNext.add(id, position ?? undefined))
  handle(CHANNELS.upNextRemove, (id: number) => upNext.remove(id))
  handle(CHANNELS.upNextSuggestions, (today?: string) => upNext.suggestions(today))
  // Now page (Forge #181): rules in NowRepository. get() first catches up with changes made elsewhere.
  handle(CHANNELS.nowGet, () => nowPage.sync())
  handle(CHANNELS.nowStart, () => nowPage.start())
  handle(CHANNELS.nowComplete, (cascade?: boolean) => nowPage.completeCurrent({ cascade }).state)
  handle(CHANNELS.nowSkip, () => nowPage.skip())
  handle(CHANNELS.nowBack, () => nowPage.back())
  handle(CHANNELS.nowPause, () => nowPage.pause())
  handle(CHANNELS.nowResume, () => nowPage.resume())
  handle(CHANNELS.nowStop, () => nowPage.stop())
  handle(CHANNELS.nowDismissSummary, () => nowPage.dismissSummary())
  handle(CHANNELS.nowSetAutoTimer, (on: boolean) => nowPage.setAutoTimer(on))
  // Brief ("Since you were last here"): cards built in src/shared/brief, last visit kept in app_settings.
  handle(CHANNELS.getBrief, (lastSeenAt?: string | null) => brief.getBrief({ lastSeenAt }))
  handle(CHANNELS.markBriefSeen, () => brief.markSeen())
  // Review & Merge. Writes from this connection don't bump data_version, so tell the renderer.
  const changed = <T>(out: T): T => {
    mainWindow?.webContents.send(CHANNELS.dbChanged)
    return out
  }
  handle(CHANNELS.reviewList, () => review.listItems())
  handle(CHANNELS.reviewStatus, (id: number) => review.status(id))
  handle(CHANNELS.reviewDiff, (id: number) => review.diff(id))
  handle(CHANNELS.reviewPlan, (id: number) => review.planMerge(id))
  // Forge #325: Merge only queues it and returns; the queue runs merges in the background.
  // Forge #339: a merge that stops at once (a conflict) has already finished by the time the pump
  // returns; answer with the entry's current state, not the "queued" one from before the pump.
  // Forge #358: the same ReviewActions run the phone's Merge / Send back commands (ReviewRemote).
  handle(CHANNELS.reviewMerge, (id: number, tip: string) => reviewActions.merge(id, tip))
  handle(CHANNELS.mergeQueueGet, () => mergeQueue.view())
  handle(CHANNELS.mergeQueueCancel, (entryId: number) => mergeQueue.cancel(entryId))
  handle(CHANNELS.mergeQueueDismiss, (entryId: number) => mergeQueue.dismiss(entryId))
  handle(CHANNELS.updateStatus, () => lastUpdate ?? checkForUpdate())
  handle(CHANNELS.updateCheck, () => checkForUpdate())
  handle(CHANNELS.updateRebuild, () => rebuildAndInstall())
  handle(CHANNELS.updateReadyInstaller, () => {
    if (!lastUpdate) checkForUpdate()
    return readyInstaller()
  })
  handle(CHANNELS.updateInstall, () => installReady())
  // Auto-merge mode (Forge #207)
  handle(CHANNELS.alertsGet, () => alerts.overview())
  // Settings › Sync (Forge #303)
  const syncAction = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } finally {
      syncFinished(null)
    }
  }
  handle(CHANNELS.syncGet, () => sync.overview())
  handle(CHANNELS.syncSaveConfig, (config: SyncConfig) => syncAction(async () => (sync.saveConfig(config), sync.overview())))
  handle(CHANNELS.syncRemoveConfig, () => syncAction(() => sync.removeConfig()))
  handle(CHANNELS.syncSignIn, (email: string, password: string) => syncAction(() => sync.signIn(email, password)))
  handle(CHANNELS.syncSignOut, () => syncAction(() => sync.signOut()))
  handle(CHANNELS.syncFirstUploadSummary, () => sync.firstUploadSummary())
  const syncRun = async (fn: () => Promise<SyncRunSummary>): Promise<SyncRunSummary> => {
    const r = await fn()
    syncFinished(r)
    return r
  }
  handle(CHANNELS.syncFirstUpload, () => syncRun(() => sync.firstUpload()))
  handle(CHANNELS.syncNow, () => syncRun(() => sync.syncNow()))
  handle(CHANNELS.syncReuploadAll, () => syncRun(() => sync.reuploadAll()))
  handle(CHANNELS.alertsSaveSettings, (patch: Partial<Omit<AlertSettings, 'configured'>>) => alerts.saveSettings(patch))
  handle(CHANNELS.alertsSaveConfig, (config: AlertConfig) => alerts.saveConfig(config))
  handle(CHANNELS.alertsRemoveConfig, () => alerts.removeConfig())
  handle(CHANNELS.alertsSendTest, (config?: AlertConfig) => alerts.sendTest(config))
  handle(CHANNELS.autoMergeGet, () => ({ settings: autoMerge.settings(), policies: autoMerge.listPolicies(), log: autoMerge.log().slice(0, 50) }))
  handle(CHANNELS.autoMergeSetPolicy, (projectId: number, policy: MergePolicy | null) => autoMerge.setPolicy(projectId, policy))
  handle(CHANNELS.autoMergeSetEnabled, (on: boolean) => autoMerge.setEnabled(on))
  handle(CHANNELS.autoMergeSetPaused, (paused: boolean) => autoMerge.setPaused(paused))
  handle(CHANNELS.autoMergeUndo, async (entryId: number) => {
    const result = await autoMergePipeline.undo(entryId)
    checkForUpdate()
    return changed(result)
  })
  handle(CHANNELS.autoMergeRestoreBackup, (entryId: number) => {
    const entry = autoMerge.entry(entryId)
    if (!entry.backupPath) throw new Error('That merge has no database backup')
    if (dbPath === ':memory:') throw new Error('No database file to restore')
    requestRestore(dbPath, entry.backupPath)
    // The DB can't be swapped while open: restart, and the swap happens before it is opened again.
    setTimeout(() => {
      app.relaunch()
      app.quit()
    }, 500)
    return { restarting: true }
  })
  handle(CHANNELS.reviewUndoMerge, (id: number, commit: string) => changed(review.undoMerge(id, commit)))
  handle(CHANNELS.reviewRunFollowUp, async (id: number, command: string) => changed(await review.runFollowUp(id, command)))
  handle(CHANNELS.reviewRequestConflictFix, (id: number, conflicts: string[]) =>
    changed(review.requestConflictFix(id, conflicts))
  )
  handle(CHANNELS.reviewSendBack, (id: number, note: string) => changed(reviewActions.sendBack(id, note)))
  handle(CHANNELS.reviewMarkDone, (id: number) => changed(review.markDone(id)))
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
  // Hot topics (Forge #200): rules in HotTopicRepository; detection + research in HotTopicsRunner.
  handle(CHANNELS.dismissHotTopic, (id: number, markVideos: boolean) => changed(hotTopics.dismiss(id, { markVideos })))
  handle(CHANNELS.muteHotTopic, (id: number) => changed(hotTopics.mute(id)))
  handle(CHANNELS.restoreHotTopic, (id: number) => {
    const t = hotTopics.restore(id)
    runHotTopics()
    return changed(t)
  })
  // AI News (Forge #326)
  const newsChanged = <T>(out: T): T => {
    mainWindow?.webContents.send(CHANNELS.aiNewsChanged)
    mainWindow?.webContents.send(CHANNELS.dbChanged)
    return out
  }
  handle(CHANNELS.aiNewsGet, () => aiNews.overview())
  handle(CHANNELS.aiNewsRefresh, async () => {
    await refreshAiNews()
    return aiNews.overview()
  })
  handle(CHANNELS.aiNewsGotIt, (id: number) => newsChanged(aiNews.gotIt(id)))
  handle(CHANNELS.aiNewsMute, (id: number) => newsChanged(aiNews.mute(id)))
  handle(CHANNELS.aiNewsRestore, (id: number) => newsChanged(aiNews.restore(id)))
  handle(CHANNELS.aiNewsSetSaved, (id: number, saved: boolean) => newsChanged(aiNews.setSaved(id, saved)))
  handle(CHANNELS.aiNewsAddToIdeas, (id: number) => newsChanged(aiNews.addToIdeas(id, ideas)))
  handle(CHANNELS.aiNewsAddFeed, (url: string, title?: string) => newsChanged(aiNews.addFeed(url, title ?? '')))
  handle(CHANNELS.aiNewsRemoveFeed, (id: number) => newsChanged(aiNews.removeFeed(id)))
  handle(CHANNELS.retryHotTopicResearch, (id: number) => {
    const t = hotTopics.retryResearch(id)
    runHotTopics()
    return changed(t)
  })
  handle(CHANNELS.getHotTopicStats, () => hotTopics.getStats())
  handle(CHANNELS.setHotTopicSettings, (patch: Partial<HotTopicSettings>) => {
    hotTopics.setSettings(patch)
    hotTopics.recomputeHot()
    runHotTopics()
    return changed(hotTopics.getStats())
  })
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

// ---- Crash recovery (Forge #334) ----
// The renderer dying (render-process-gone) or hanging (unresponsive for UNRESPONSIVE_GRACE_MS) used to
// leave an empty, one-colour window that ignored clicks until Forge Desk was restarted. Now the main
// process reloads it, at most once a minute, writes every event to logs/crash.log next to the DB (no
// secrets), and the reloaded page shows "Forge Desk recovered from a crash" once. Not in test launches
// (they must report a crash, not hide it).
let crashLogDir = ''
const autoReloads: number[] = []
let recoveryNotice: RecoveryNotice | null = null

function crashLogPath(): string {
  return join(crashLogDir || app.getPath('userData'), CRASH_LOG_FILE)
}

function logCrash(e: CrashEvent): void {
  try {
    const file = crashLogPath()
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${crashLogLine(e, new Date())}\n`)
  } catch (err) {
    console.error('[crash-log] could not write:', err instanceof Error ? err.message : err)
  }
  console.error(`[crash] ${e.kind}${e.reason ? `: ${e.reason}` : ''}${e.page ? ` (${e.page})` : ''}${e.message ? ` ${e.message}` : ''}`)
}

function watchForCrashes(win: BrowserWindow): void {
  let hung: ReturnType<typeof setTimeout> | null = null
  const reload = (reason: string): void => {
    const now = Date.now()
    if (!shouldAutoReload(autoReloads, now)) {
      logCrash({ kind: 'reloaded', reason: `not reloading again within a minute (${reason}); restart Forge Desk if it stays empty` })
      return
    }
    autoReloads.push(now)
    recoveryNotice = { at: new Date(now).toISOString(), reason, logPath: crashLogPath() }
    logCrash({ kind: 'reloaded', reason })
    if (!win.isDestroyed()) win.webContents.reload()
  }
  win.webContents.on('render-process-gone', (_e, d) => {
    if (hung) clearTimeout(hung)
    hung = null
    logCrash({ kind: 'renderer-gone', reason: `${d.reason} (exit code ${d.exitCode})` })
    if (d.reason !== 'clean-exit') reload(`the window's renderer ${d.reason === 'oom' ? 'ran out of memory' : d.reason}`)
  })
  win.on('unresponsive', () => {
    logCrash({ kind: 'unresponsive', reason: `no response; ending it after ${UNRESPONSIVE_GRACE_MS / 1000} s if it stays stuck` })
    if (hung) return
    hung = setTimeout(() => {
      hung = null
      // A hung renderer can't reload itself: end it, and render-process-gone reloads the window.
      if (!win.isDestroyed()) win.webContents.forcefullyCrashRenderer()
    }, UNRESPONSIVE_GRACE_MS)
  })
  win.on('responsive', () => {
    if (!hung) return
    clearTimeout(hung)
    hung = null
    logCrash({ kind: 'responsive', reason: 'it recovered by itself' })
  })
}

function createWindow(): void {
  const mode = windowModeOptions(testLaunch)
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    ...mode,
    title: 'Forge Desk',
    icon: appIcon,
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      ...mode.webPreferences
    }
  })

  // Forge #222: the taskbar button takes its icon from the exe, not from the Start menu shortcut.
  if (process.platform === 'win32' && app.isPackaged && !testLaunch) {
    try {
      mainWindow.setAppDetails(windowAppDetails(process.execPath))
    } catch (err) {
      console.error('[taskbar] setAppDetails failed:', err instanceof Error ? err.message : err)
    }
  }
  if (showWhenReady(testLaunch)) mainWindow.on('ready-to-show', () => mainWindow?.show())
  else void runTestLaunch(mainWindow)
  mainWindow.on('closed', () => (mainWindow = null))
  if (!testLaunch) watchForCrashes(mainWindow)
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Test launch: after load, open every page (the renderer exposes window.__forgeTest), collect console
 * errors per page, check the window stayed hidden and unfocused, print one result line and exit.
 */
async function runTestLaunch(win: BrowserWindow): Promise<void> {
  const result: TestLaunchResult = { ok: false, pages: [], errors: [], everVisible: false, everFocused: false }
  let current: string[] = result.errors
  win.webContents.on('console-message', (...a: unknown[]) => {
    const e = a[0] as { level?: unknown; message?: unknown }
    const level = e?.level ?? a[1]
    const message = String(e?.message ?? a[2] ?? '')
    if (level === 'error' || level === 3) current.push(message)
  })
  win.webContents.on('render-process-gone', (_e, d) => result.errors.push(`renderer gone: ${d.reason}`))
  win.webContents.on('did-fail-load', (_e, code, desc) => result.errors.push(`load failed: ${code} ${desc}`))
  win.webContents.on('preload-error', (_e, path, err) => result.errors.push(`preload error in ${path}: ${err.message}`))
  win.on('show', () => (result.everVisible = true))
  win.on('focus', () => (result.everFocused = true))
  const finish = (): void => {
    result.ok =
      !result.everVisible && !result.everFocused && result.errors.length === 0 && result.pages.length > 0 &&
      result.pages.every((p) => !p.errors.length && !p.visible)
    process.stdout.write(`${TEST_LAUNCH_RESULT_PREFIX}${JSON.stringify(result)}\n`)
    app.exit(result.ok ? 0 : 1)
  }
  const timeout = setTimeout(() => {
    result.errors.push('test launch timed out')
    finish()
  }, 180_000)
  try {
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()))
    await sleep(2_000)
    // Forge #224: the Tasks page must open with only the visions showing, also with saved prefs
    // (a remembered assignee filter used to expand every branch on start). Each scenario sets its
    // prefs, reloads (= an app start) and opens Tasks. The last reload restores fresh prefs.
    const reload = (): Promise<void> =>
      new Promise<void>((r) => {
        win.webContents.once('did-finish-load', () => r())
        win.webContents.reload()
      })
    result.tasksStart = []
    for (const s of [...TASKS_START_SCENARIOS, TASKS_START_SCENARIOS[0]]) {
      await win.webContents.executeJavaScript(tasksStartPrefsScript(s.prefs))
      await reload()
      await sleep(2_000)
      if (result.tasksStart.length === TASKS_START_SCENARIOS.length) break
      await win.webContents.executeJavaScript(`window.__forgeTest.go('tasks')`)
      await sleep(1_500)
      const rows = (await win.webContents.executeJavaScript(TASKS_ROWS_SCRIPT)) as Omit<TasksStartCheck, 'scenario'>
      result.tasksStart.push({ scenario: s.scenario, ...rows })
      if (rows.deeperRows > 0)
        result.errors.push(`Tasks page opened expanded (${s.scenario}): ${rows.deeperRows} rows below the visions`)
    }
    const pages = (await win.webContents.executeJavaScript('window.__forgeTest ? window.__forgeTest.pages : null')) as string[] | null
    if (!pages?.length) result.errors.push('the renderer exposed no pages (window.__forgeTest missing)')
    for (const page of pages ?? []) {
      const entry: TestLaunchPage = { page, errors: [], visible: false }
      current = entry.errors
      await win.webContents.executeJavaScript(`window.__forgeTest.go(${JSON.stringify(page)})`)
      await sleep(1_200)
      entry.visible = win.isVisible()
      result.pages.push(entry)
    }
    // Forge #334: a page that throws shows its error boundary, the app around it keeps working, and
    // the next page is fine. The deliberate error's console output isn't counted as a failure.
    current = []
    const js = (code: string): Promise<unknown> => win.webContents.executeJavaScript(code)
    const boundaryShown = "document.body.innerText.includes('Something went wrong on this page')"
    await js(`window.__forgeTest.go('brief')`)
    await sleep(800)
    await js('window.__forgeTest.crash()')
    await sleep(800)
    const shown = Boolean(await js(boundaryShown))
    const sidebar = Boolean(await js("Boolean(document.querySelector('.sidebar'))"))
    await js(`window.__forgeTest.go('now')`)
    await sleep(800)
    const cleared = !(await js(boundaryShown))
    result.boundary = { shown, sidebar, cleared }
    if (!shown || !sidebar || !cleared) result.errors.push(`error boundary check failed: ${JSON.stringify(result.boundary)}`)
    current = result.errors
  } catch (err) {
    result.errors.push((err as Error).message)
  }
  clearTimeout(timeout)
  finish()
}

/**
 * Forge #217: a dev run that showed a toast left `Electron.lnk` in the Start menu with the installed
 * app's AUMID, so Windows listed Forge Desk as "Electron". The installed app removes such a shortcut
 * (only one that starts the stock electron.exe with our AUMID). Best effort, never throws.
 */
function removeStrayStartMenuShortcuts(): void {
  if (process.platform !== 'win32' || !app.isPackaged || testLaunch) return
  const programs = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  for (const name of STRAY_SHORTCUT_NAMES) {
    const lnk = join(programs, name)
    try {
      if (existsSync(lnk) && isStrayDevShortcut(shell.readShortcutLink(lnk))) {
        unlinkSync(lnk)
        console.log(`[start-menu] removed stray dev shortcut ${lnk}`)
      }
    } catch (err) {
      console.error('[start-menu] could not check', lnk, err instanceof Error ? err.message : err)
    }
  }
}

/**
 * Forge #222: Electron's first toast rewrites `Programs\Forge Desk.lnk` without an icon, and the
 * taskbar (which takes our AUMID's icon from that shortcut) showed a blank page. The installed app
 * gives the shortcut back the exe's icon, or recreates it if it's gone. Best effort, never throws.
 */
function repairStartMenuShortcut(): void {
  if (process.platform !== 'win32' || !app.isPackaged || testLaunch) return
  const lnk = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', START_MENU_SHORTCUT_NAME)
  try {
    const current = existsSync(lnk) ? shell.readShortcutLink(lnk) : null
    const fix = startMenuShortcutRepair(current, process.execPath, existsSync)
    if (!fix) return
    if (shell.writeShortcutLink(lnk, fix.operation, fix.options)) {
      console.log(`[start-menu] ${fix.operation === 'create' ? 'created' : 'repaired'} ${lnk} (${fix.reason})`)
    } else {
      console.error('[start-menu] could not write', lnk)
    }
  } catch (err) {
    console.error('[start-menu] could not check', lnk, err instanceof Error ? err.message : err)
  }
}

/** Shows a toast, then repairs the Start menu shortcut Electron may have just rewritten (Forge #222). */
function showNotification(options: Electron.NotificationConstructorOptions): void {
  const n = new Notification(options)
  n.on('show', () => setTimeout(repairStartMenuShortcut, 2000))
  n.show()
}

function defaultThumbBase(): string {
  return join(app.getPath('appData'), 'ForgeDesk', 'forge-desk.db')
}

app.whenReady().then(() => {
  // Dev runs get their own AUMID so their toast shortcut never hides the installed app (Forge #217).
  app.setAppUserModelId(appUserModelIdFor(app.isPackaged))
  removeStrayStartMenuShortcuts()
  repairStartMenuShortcut()
  const dbPath = defaultDbPath()
  crashLogDir = dbPath === ':memory:' ? '' : dirname(dbPath)
  // A DB backup restore asked for from an auto-merge Undo happens here, before the DB is opened.
  if (!testLaunch && dbPath !== ':memory:') {
    try {
      const restored = applyPendingRestore(dbPath)
      if (restored) console.log(`[auto-merge] restored ${restored.restored} (previous DB kept as ${restored.safetyCopy})`)
    } catch (err) {
      console.error('[auto-merge] restore failed:', err instanceof Error ? err.message : err)
    }
  }
  db = openDatabase(dbPath)
  repo = new TaskRepository(db)
  website = new WebsiteTaskboardService()
  // The Patreon RSS link is a secret: kept in watch-secrets.json next to the DB, never in the DB.
  watch = new WatchRepository(db, { secrets: new FileWatchSecrets(dirname(dbPath === ':memory:' ? defaultThumbBase() : dbPath)) })
  calendars = new CalendarService()
  email = new EmailService(db, { credentials: new DpapiCredentialStore() })
  autoMerge = new AutoMergeStore(db, repo)
  review = new ReviewService(repo, { autoMergeRunning: (repoPath) => autoMerge.runningIn(repoPath), autoMergeLog: () => autoMerge.log() })
  autoMergePipeline = new AutoMergePipeline({ store: autoMerge, review, tasks: repo, dbPath })
  mergeQueue = new MergeQueue({
    db,
    tasks: repo,
    review,
    onChange: () => {
      mainWindow?.webContents.send(CHANNELS.mergeQueueChanged)
      mainWindow?.webContents.send(CHANNELS.dbChanged)
    },
    // A merge bumps the version: once the queue is empty, the "newer Forge Desk" banner may apply.
    onFinished: () => {
      if (mergeQueue.active().length === 0) checkForUpdate()
    }
  })
  alerts = new AlertService({
    db,
    tasks: repo,
    autoMergeLog: () => autoMerge.log(),
    store: new WindowsCredentialStore(ALERTS_CREDENTIAL_TARGET, 'ntfy server and topic for Forge Desk phone alerts')
  })
  sync = new SyncService({
    db,
    dir: dirname(dbPath === ':memory:' ? defaultThumbBase() : dbPath),
    store: new WindowsCredentialStore(SYNC_REFRESH_TOKEN_TARGET, 'Forge Desk sync sign-in (Supabase refresh token)')
  })
  reviewActions = new ReviewActions({ review, queue: mergeQueue, pump: pumpMergeQueue })
  reviewRemote = new ReviewRemote({ db, tasks: repo, review, queue: mergeQueue, actions: reviewActions, connect: () => sync.remote() })
  watchLaterRemote = new WatchLaterRemote({ db, watch, connect: () => sync.remote() })
  // Only the installed app offers a rebuild; a dev run is the checkout itself.
  updates = new UpdateService({
    installedVersion: app.getVersion(),
    enabled: app.isPackaged || process.env.FORGE_DESK_UPDATE_CHECK === '1'
  })
  countdowns = new CountdownRepository(db, repo)
  upNext = new UpNextRepository(db)
  nowPage = new NowRepository(db)
  ideas = new IdeaRepository(db)
  time = new TimeRepository(db)
  dayJob = new DayJobRepository(db, time, { calendar: calendars })
  videos = new VideoRepository(db)
  health = new HealthRepository(db)
  // The Brief reads every feature (each source optional; Money respects "Hide amounts" in the UI).
  brief = new BriefService(db, {
    tasks: repo,
    watch,
    website,
    calendar: calendars,
    email,
    money,
    countdowns,
    time,
    ideas,
    dayJob,
    hotTopics: { listHot: (now: Date) => hotTopics.listHot(now) },
    aiNews: { top: (n?: number) => aiNews.top(n) },
    health,
    autoMerges: { onDay: (day: string) => autoMerge.onDay(day) }
  })
  keyStore = new WindowsCredentialStore()
  clockifyKeys = new WindowsCredentialStore(CLOCKIFY_CREDENTIAL_TARGET, 'Clockify API key for the Forge Desk time import')
  youtubeKeys = new WindowsCredentialStore(YOUTUBE_CREDENTIAL_TARGET, 'YouTube Data API key for Forge Desk Video Stats')
  usdaKeys = new WindowsCredentialStore(USDA_CREDENTIAL_TARGET, 'USDA FoodData Central API key for Forge Desk Health')
  summarizer = new WatchSummarizer({
    repo: watch,
    getClient: async () => {
      const key = await loadApiKey()
      return key ? new AnthropicSummaryClient(key) : null
    },
    onProgress: pushSummarizer
  })
  hotTopics = new HotTopicRepository(db, watch)
  youtubePlaylist = new YoutubePlaylistService({
    store: new WindowsCredentialStore(YOUTUBE_OAUTH_CREDENTIAL_TARGET, 'Forge Desk Watch later YouTube sign-in'),
    settings: {
      get: () => {
        const row = db.prepare("SELECT value FROM app_settings WHERE key = 'watch.laterPlaylist'").get() as { value: string } | undefined
        try {
          return row ? (JSON.parse(row.value) as { id: string; title: string }) : null
        } catch {
          return null
        }
      },
      set: (p) => {
        if (!p) db.prepare("DELETE FROM app_settings WHERE key = 'watch.laterPlaylist'").run()
        else db.prepare("INSERT INTO app_settings (key, value) VALUES ('watch.laterPlaylist', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(p))
      }
    },
    openBrowser: (url) => shell.openExternal(url)
  })
  aiNews = new AiNewsRepository(db, watch)
  aiNewsRunner = new AiNewsRunner({
    repo: aiNews,
    watch,
    getClient: async () => {
      const key = await loadApiKey()
      return key ? new AnthropicSummaryClient(key) : null
    }
  })
  hotRunner = new HotTopicsRunner({
    topics: hotTopics,
    watch,
    getClient: async () => {
      const key = await loadApiKey()
      return key ? new AnthropicSummaryClient(key) : null
    }
  })
  void findYtDlp().then((r) => (hasYtDlp = r !== null))
  registerIpc(dbPath)
  registerMoneyIpc()
  setupAssets({
    assets: new AssetRepository(db),
    tasks: repo,
    thumbsDir: join(dirname(dbPath === ':memory:' ? defaultThumbBase() : dbPath), 'thumbs'),
    getWindow: () => mainWindow,
    handle
  })
  watchExternalChanges()
  createWindow()
  // A test launch only opens the pages: no feed checks, syncs, timers, reminders or update checks.
  if (!testLaunch) {
    scheduleWatchChecks()
    scheduleCalendarRefresh()
    scheduleEmailSync()
    scheduleMoneyRefresh()
    scheduleUpdateChecks()
    scheduleVideoRefresh()
    scheduleDayJob()
    scheduleHealthReminders()
    scheduleAiNews()
    scheduleDailyBackups(dbPath)
    schedulePhoneAlerts()
    scheduleMergeQueue()
    scheduleSync()
    scheduleReviewRemote()
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  db?.close()
  if (process.platform !== 'darwin') app.quit()
})
