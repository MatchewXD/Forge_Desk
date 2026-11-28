// Public entry point of the sync groundwork (Forge #299, docs/SYNC_PLAN.md). Node-only (node:sqlite
// types); tables.ts and hlc.ts are pure. The engine, Supabase schema and UI come in later tasks.
export * from './tables.ts'
export * from './hlc.ts'
export { installSyncTriggers, withSyncApplying, triggerSql, allTriggerSql, triggersVersion } from './triggers.ts'
export * from './state.ts'
export {
  SyncEngine,
  RpcSyncTransport,
  SyncTransportError,
  type SyncTransport,
  type RpcClient,
  type PushChange,
  type PushResult,
  type PulledRow,
  type PullPage,
  type SyncEngineOptions,
  type SyncRunResult
} from './engine.ts'
