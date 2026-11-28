// A Clockify time entry and its import key, without the file readers (clockify.ts is Node-only), so
// TimeRepository, and with it TaskRepository, also runs on the phone (Forge #306).

/** One time entry read from a Clockify export. */
export interface ClockifyEntry {
  project: string
  client: string
  task: string
  description: string
  /** Comma-separated tag names ('' = none) */
  tags: string
  /** null when the export has no Billable column */
  billable: boolean | null
  start: Date
  end: Date
}

/** Identity of an imported entry, so importing the same export twice adds nothing. */
export function clockifyKey(e: ClockifyEntry): string {
  return `clockify|${e.start.toISOString()}|${e.end.toISOString()}|${e.project}|${e.task}|${e.description}`
}
