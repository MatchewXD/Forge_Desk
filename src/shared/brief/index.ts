// Public entry point of the Brief module (Node-only: the service uses node:sqlite).
// Used by the Electron main process and the MCP server. The renderer imports only model.ts.
export * from './model.ts'
export {
  BRIEF_CARDS,
  claudeCodeCard,
  todayCard,
  watchCard,
  websiteCard,
  type BriefCardProvider,
  type BriefContext
} from './cards.ts'
export { BriefService, type BriefServiceOptions, type GetBriefOptions, type WebsiteSource } from './service.ts'
