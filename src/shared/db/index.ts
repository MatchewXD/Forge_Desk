// Public entry point of the shared database module (Node-only: depends on node:sqlite).
// Used by the Electron main process and the (Phase 1.5) MCP server.
export * from './model.ts'
export * from './dates.ts'
export { openDatabase, defaultDbPath, dataVersion } from './connection.ts'
export * from './recap.ts'
export { SCHEMA_VERSION } from './schema.ts'
export {
  TaskRepository,
  TaskError,
  normalizeRepoPath,
  QUEUE_STALE_SECONDS,
  QUEUE_STALE_RUNNING_SECONDS
} from './repository.ts'
export { AssetRepository, defaultAssetRoots, normalizeTag } from './assets.ts'
export { scanAssetRoots, readImageSize, pathKey } from './asset-scan.ts'
export { WatchRepository, type WatchRepositoryOptions } from './watch-repository.ts'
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
  feedUrl,
  type FetchLike,
  type FeedVideo,
  type ChannelFeed
} from './watch-feed.ts'
export { TimeRepository, TimeError, trackedSecondsByTask } from './time.ts'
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
