// Public entry point of the shared database module (Node-only: depends on node:sqlite).
// Used by the Electron main process and the (Phase 1.5) MCP server.
export * from './model.ts'
export * from './dates.ts'
export { openDatabase, defaultDbPath, dataVersion } from './connection.ts'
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
export { WatchRepository } from './watch-repository.ts'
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
