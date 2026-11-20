// Public entry point of the calendar module (Node-only: CalendarService uses fs + fetch).
// Used by the Electron main process and the MCP server.
export {
  CalendarService,
  CalendarError,
  CALENDAR_REFRESH_MS,
  CALENDAR_MAX_RANGE_DAYS,
  defaultCalendarDir,
  feedUrlHint,
  normalizeFeedUrl,
  type CalendarServiceOptions
} from './service.ts'
export { parseIcs, expandEvents, zonedToUtc, zonedWall, resolveZone } from './ical.ts'
