// Public entry point of the sync groundwork (Forge #299, docs/SYNC_PLAN.md). Node-only (node:sqlite
// types); tables.ts, hlc.ts and model.ts are pure. SyncService = Settings › Sync on the PC (Forge #303).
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
export * from './model.ts'
export { SupabaseRest, SupabaseError, type AuthSession, type SupabaseErrorKind, type SupabaseRestOptions } from './supabase-rest.ts'
export { SyncService, supabaseBackend, type SyncBackend, type SyncBackendFactory, type SyncServiceOptions, type TokenStore } from './service.ts'
