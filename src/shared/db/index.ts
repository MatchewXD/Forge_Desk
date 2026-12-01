// Public entry point of the shared database module (Node-only: depends on node:sqlite).
// Used by the Electron main process and the (Phase 1.5) MCP server.
export * from './model.ts'
export * from './dates.ts'
export { openDatabase, defaultDbPath, dataVersion } from './connection.ts'
export * from './recap.ts'
export { SCHEMA_VERSION, migrate } from './schema.ts'
export type { DbLike, DbStatement, SqlValue } from './db-like.ts'
export {
  takeDailySnapshot,
  listDailyBackups,
  dailyBackupPath,
  backupsDir,
  DAILY_BACKUPS_KEPT,
  DAILY_BACKUP_RE,
  type BackupFile,
  type SnapshotResult
} from './backups.ts'
export {
  TaskRepository,
  TaskError,
  normalizeRepoPath,
  QUEUE_STALE_SECONDS,
  QUEUE_STALE_RUNNING_SECONDS,
  QUEUE_TIME_LIMIT_REASON,
  QUEUE_NOTICE_KEY,
  type QueueNoticeKind
} from './repository.ts'
export { AssetRepository, defaultAssetRoots, normalizeTag } from './assets.ts'
export { scanAssetRoots, readImageSize, pathKey } from './asset-scan.ts'
export {
  WatchRepository,
  WATCH_FEED_SIZE,
  ONE_TIME_BACKFILL_SINCE,
  summaryRetryDelayMs,
  type WatchRepositoryOptions,
  type SummaryJob
} from './watch-repository.ts'
export {
  fetchTranscript,
  fetchVideoInfo,
  listChannelUploads,
  findYtDlp,
  parseJson3,
  parseTimedTextXml,
  parseCaptions,
  parsePlayerResponse,
  needsPoToken,
  pickTrack,
  captionTracksFromPage,
  watchUrl,
  type Transcript,
  type TranscriptCue,
  type YtDlpRunner
} from './watch-youtube.ts'
export {
  summarizeTranscript,
  transcriptText,
  chunkParagraphs,
  estimateSummaryCost,
  estimateTokens,
  SummaryApiError,
  SUMMARY_SCHEMA,
  SUMMARY_CHUNK_CHARS,
  type SummaryClient,
  type SummaryRequest,
  type SummaryResponse,
  type SummaryResult,
  type SummaryCall
} from './watch-summary.ts'
export { WatchSummarizer, type SummarizerProgress, type SummarizerStop, type SummarizerDeps } from './watch-summarizer.ts'
export {
  HotTopicRepository,
  type TopicCandidate,
  type TopicContext,
  type TopicGroup,
  type ResearchJob
} from './watch-topics.ts'
export {
  HotTopicsRunner,
  heuristicGroups,
  parseTopicGroups,
  buildTopicPrompt,
  buildResearchPrompt,
  estimateTopicCost,
  estimateResearchCost,
  TOPIC_SCHEMA,
  TOPIC_BATCH_SIZE,
  type HotTopicsDeps,
  type HotTopicsRunResult,
  type HotTopicsStop
} from './watch-topic-ai.ts'
export { WindowsCredentialStore, MemoryKeyStore, DEFAULT_CREDENTIAL_TARGET, type ApiKeyStore } from './watch-keystore.ts'
export { YoutubePlaylistService, YoutubePlaylistError, saveForLaterAndSync, syncWatchLater, YOUTUBE_OAUTH_CREDENTIAL_TARGET, YOUTUBE_PLAYLIST_SCOPE, DEFAULT_WATCH_LATER_PLAYLIST, type YoutubePlaylistStatus, type PlaylistSettings } from './youtube-playlist.ts'
export { WATCH_LATER_KEY } from './watch-repository.ts'
export { WatchLaterRemote, WATCH_LATER_REMOTE_STATE_KEY, WATCH_LATER_REMOTE_REFRESH_MS, type WatchLaterRemoteTick } from './watch-later-remote.ts'
export { remoteWatchLaterItem, visibleWatchLater, durationLabel as watchDurationLabel, type RemoteWatchLaterItem, type WatchLaterCommand } from './watch-later-remote-model.ts'
// AI News (Forge #326)
export * from './ai-news-model.ts'
export { parseNewsFeed, heuristicNewsGroups, parseNewsGroups, parseNewsCards, plainText, type NewsFeedItem, type NewsGroup } from './ai-news.ts'
export { AiNewsRepository, AiNewsRunner, AI_NEWS_PAUSED_CAP, AI_NEWS_PAUSED_NO_KEY, type AiNewsRunnerDeps } from './ai-news-repository.ts'
// The Anthropic SDK client (watch-anthropic.ts) is deliberately not exported here, so the MCP
// server never loads the SDK; the app's main process imports it directly.
export {
  parsePatreonFeed,
  fetchPatreonFeed,
  validatePatreonFeedUrl,
  htmlToText,
  type PatreonEpisode,
  type PatreonFeed
} from './watch-patreon.ts'
export { matchEpisodes, normalizeTitle, titleSimilarity, scorePair, type EpisodeMatch } from './watch-match.ts'
export {
  FileWatchSecrets,
  MemoryWatchSecrets,
  defaultSecretsDir,
  type WatchSecretStore
} from './watch-secrets.ts'
export * from './countdown.ts'
export * from './up-next.ts'
export { UpNextRepository } from './up-next-repository.ts'
export * from './now.ts'
export { NowRepository } from './now-repository.ts'
export { CountdownRepository } from './countdown-repository.ts'
export { IdeaRepository, parseImageDataUrl } from './ideas.ts'
export { parseMarkdown, parseInline, markdownToPlain, type MdBlock, type MdInline } from './markdown.ts'
export {
  WatchError,
  parseChannelInput,
  parseChannelFeed,
  channelIdFromPage,
  fetchChannelFeed,
  resolveChannel,
  resolveChannelId,
  feedUrl,
  type FetchLike,
  type FeedVideo,
  type ChannelFeed
} from './watch-feed.ts'
export { TimeRepository, TimeError, DayJobRunningError, trackedSecondsByTask, totalsByWorkType, WORK_TYPE_NAME_MAX } from './time.ts'
export * from './day-job.ts'
export { DayJobRepository, readDayJobSettings, resolveDayJobItem, dayJobItemIds, type DayJobCalendarLike } from './day-job-repository.ts'
export {
  parseClockifyFile,
  parseClockifyRows,
  parseCsv,
  readXlsx,
  clockifyKey,
  CLOCKIFY_NO_PROJECT,
  type ClockifyEntry,
  type ClockifyParseResult
} from './clockify.ts'
export {
  fetchClockifyHistory,
  checkClockifyKey,
  verifyClockifyKey,
  ClockifyApiError,
  CLOCKIFY_API_BASE,
  CLOCKIFY_CREDENTIAL_TARGET,
  type ClockifyApiResult
} from './clockify-api.ts'
export * from './video-model.ts'
export { VideoRepository, VideoError, videoTitleScore, type VideoChannelSource } from './videos.ts'
export {
  fetchYouTubeStats,
  fetchYouTubeChannel,
  fetchPlaylistVideoIds,
  channelShortsPlaylistId,
  channelUploadsPlaylistId,
  verifyYouTubeKey,
  checkYouTubeKey,
  YouTubeApiError,
  YOUTUBE_API_BASE,
  YOUTUBE_CREDENTIAL_TARGET,
  type YouTubeFetch,
  type YouTubeStatsResult,
  type YouTubeVideoData,
  type YouTubeChannelData
} from './youtube-api.ts'
export * from './health.ts'
export { HealthRepository, HealthError, parseRanges, type AddExerciseInput, type AddRoutineInput, type AddFoodInput, type AddRecipeInput, type LogWorkoutInput, type WeeklyCheck } from './health-repository.ts'
export {
  searchUsdaFoods,
  getUsdaFood,
  verifyUsdaKey,
  checkUsdaKey,
  parseUsdaNutrients,
  perServing,
  UsdaApiError,
  USDA_API_BASE,
  USDA_CREDENTIAL_TARGET,
  type UsdaFetch,
  type UsdaFood,
  type UsdaSearchHit
} from './usda.ts'
