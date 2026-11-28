// Claude Code Stop hook (Forge #219): shows "Finished - your turn" only when the session is really
// done. Configured in ~/.claude/settings.json as
//   node E:/Coding/Forge_Desk/scripts/stop-hook.ts
// Reads the hook's JSON from stdin ({ transcript_path, … }), and stays silent while a background
// subagent / shell of this session is still running, or when the session is the /work-queue
// dispatcher and its runner is alive or has stopped (the runner shows "Queue empty" / "Queue stopped"
// itself; see scripts/queue.ts). Anything unexpected (no transcript, DB error) → notify as before.
// Always exits 0 and prints nothing, so it never blocks Claude Code.
import { readFileSync } from 'node:fs'
import { notify, readTranscriptFacts, stopHookShouldNotify } from './notify.ts'

const message = process.argv[2] || 'Finished - your turn'

/** The work-queue runner's state, read from the same DB as the app (FORGE_DESK_DB overrides). */
async function queueStatus(): Promise<{ alive: boolean; status: string } | null> {
  try {
    // Imported lazily: only work-queue sessions need the DB.
    const { TaskRepository, openDatabase, defaultDbPath } = await import('../src/shared/db/index.ts')
    const db = openDatabase(defaultDbPath())
    try {
      // Any lane (Forge #310): a lane's dispatcher is quiet while its runner is alive.
      const q = new TaskRepository(db).getQueueStatus()
      const lanes = q.lanes ?? [q]
      return { alive: lanes.some((l) => l.alive), status: q.status }
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

let show = true
try {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}') as { transcript_path?: string }
  if (input.transcript_path) {
    const facts = readTranscriptFacts(readFileSync(input.transcript_path, 'utf8'))
    const queue = facts.workQueue ? await queueStatus() : null
    show = stopHookShouldNotify(facts, queue)
  }
} catch {
  show = true
}
if (show) notify(message)
