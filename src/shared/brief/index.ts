// Public entry point of the Brief module (Node-only: the service uses node:sqlite).
// Used by the Electron main process and the MCP server. The renderer imports only model.ts.
export * from './model.ts'
export {
  BRIEF_CARDS,
  claudeCodeCard,
  todayCard,
  watchCard,
  websiteCard,
  calendarCard,
  emailCard,
  moneyCard,
  countdownCard,
  timeCard,
  ideasCard,
  healthCard,
  type BriefCardProvider,
  type BriefContext
} from './cards.ts'
export {
  BriefService,
  type BriefServiceOptions,
  type CalendarSourceLike,
  type CountdownSourceLike,
  type EmailSourceLike,
  type GetBriefOptions,
  type HealthSourceLike,
  type IdeaSourceLike,
  type HotTopicSourceLike,
  type MoneySourceLike,
  type TimeSourceLike,
  type WebsiteSource
} from './service.ts'
