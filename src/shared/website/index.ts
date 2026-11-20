// Public entry point of the read-only website taskboard module (Node-only: uses node:fs).
// Used by the Electron main process and the MCP server. The renderer imports only model.ts.
export * from './model.ts'
export {
  validateWebsiteConfig,
  buildTaskboard,
  normalizeCategory,
  WebsiteConfigError,
  ACTIVITY_KINDS,
  type TaskboardRaw,
  type SiteActivity,
  type SiteProject,
  type SiteTask
} from './taskboard.ts'
export { WebsiteTaskboardService, fetchTaskboardRaw, defaultWebsiteDir, type FetchLike } from './service.ts'
