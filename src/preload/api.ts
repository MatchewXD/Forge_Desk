// The typed API the preload script exposes to the renderer as `window.forge`.
// Type-only module: shared by preload (implementation) and renderer (consumer).
import type {
  Assignee,
  CalendarEvent,
  CalendarSource,
  Note,
  QueueStatus,
  CreateTaskInput,
  Task,
  TaskNode,
  TodayView,
  TreeOptions,
  UpdateTaskInput
} from '../shared/db/model.ts'

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string }

export interface ForgeApi {
  getTree(opts?: TreeOptions): Promise<TaskNode[]>
  getToday(today?: string): Promise<TodayView>
  getAncestors(id: number): Promise<Task[]>
  createTask(input: CreateTaskInput): Promise<Task>
  updateTask(id: number, patch: UpdateTaskInput): Promise<Task>
  moveTask(id: number, newParentId: number | null, index?: number): Promise<Task>
  completeTask(id: number, cascade?: boolean): Promise<Task>
  reopenTask(id: number): Promise<Task>
  listNotes(taskId: number): Promise<Note[]>
  addNote(taskId: number, text: string, author?: Assignee): Promise<Note>
  deleteTask(id: number): Promise<void>
  dbPath(): Promise<string>
  getQueueStatus(): Promise<QueueStatus>
  /** Calendar occurrences overlapping [from, to] (inclusive dates), from the cached feeds */
  getCalendarEvents(from: string, to?: string): Promise<CalendarEvent[]>
  listCalendars(): Promise<CalendarSource[]>
  /** Add a feed by its secret iCal address and download it. The address is never sent back. */
  addCalendar(name: string, url: string): Promise<CalendarSource[]>
  renameCalendar(id: string, name: string): Promise<CalendarSource[]>
  removeCalendar(id: string): Promise<CalendarSource[]>
  /** Re-download every feed now */
  refreshCalendars(): Promise<CalendarSource[]>
  /** Fires after calendar feeds were re-downloaded or changed */
  onCalendarChange(cb: () => void): () => void
  /** Fires when the database is changed by another process (e.g. the MCP server). */
  onExternalChange(cb: () => void): () => void
}

export const CHANNELS = {
  getTree: 'tasks:getTree',
  getToday: 'tasks:getToday',
  getAncestors: 'tasks:getAncestors',
  createTask: 'tasks:create',
  updateTask: 'tasks:update',
  moveTask: 'tasks:move',
  completeTask: 'tasks:complete',
  reopenTask: 'tasks:reopen',
  listNotes: 'notes:list',
  addNote: 'notes:add',
  deleteTask: 'tasks:delete',
  dbPath: 'app:dbPath',
  getQueueStatus: 'queue:status',
  getCalendarEvents: 'calendar:events',
  listCalendars: 'calendar:list',
  addCalendar: 'calendar:add',
  renameCalendar: 'calendar:rename',
  removeCalendar: 'calendar:remove',
  refreshCalendars: 'calendar:refresh',
  calendarChanged: 'calendar:changed',
  dbChanged: 'db:changed'
} as const
