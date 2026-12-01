// The phone's Watch later tab (Forge #361): reading the PC's Watch later snapshot and the commands from
// Supabase and sending "Mark watched". No browser imports, so test:mobile runs it against the PGlite
// "Supabase". The Watch List stays on the PC; the PC publishes only the list's fields and runs the taps.
import { newCommandId } from '../../shared/review/remote-model.ts'
import type { RemoteWatchLaterItem, WatchLaterCommand } from '../../shared/db/watch-later-remote-model.ts'
import type { ReviewServer } from './review.ts'

export interface WatchLaterState {
  /** Matt's order, as the PC published it */
  items: RemoteWatchLaterItem[]
  /** Newest first */
  commands: WatchLaterCommand[]
  publishedAt: string | null
  pcSeenAt: string | null
}

/** How often the open tab asks again. */
export const WATCH_LATER_POLL_MS = 15_000

const fail = (what: string, message: string): Error =>
  new Error(/fetch|network/i.test(message) ? 'Can’t reach the sync server. Check the connection.' : `${what}: ${message}`)

/** Read the snapshot and the commands (RLS: only this account's workspace). */
export async function loadWatchLater(server: ReviewServer): Promise<WatchLaterState> {
  const snap = await server.from('watch_later_snapshots').select('items, published_at, pc_seen_at')
  if (snap.error) throw fail('Watch later', snap.error.message)
  const cmds = await server.from('watch_later_commands').select('*')
  if (cmds.error) throw fail('Watch later', cmds.error.message)
  const row = ((snap.data as { items: RemoteWatchLaterItem[] | null; published_at: string | null; pc_seen_at: string | null }[] | null) ?? [])[0]
  const commands = ((cmds.data as WatchLaterCommand[] | null) ?? [])
    .map((c) => ({ ...c, created_at: iso(c.created_at), updated_at: iso(c.updated_at) }))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
  return { items: [...(row?.items ?? [])], commands, publishedAt: row?.published_at ? iso(row.published_at) : null, pcSeenAt: row?.pc_seen_at ? iso(row.pc_seen_at) : null }
}

/** Timestamps as ISO strings, whatever the client hands back (PostgREST sends text, some clients Dates). */
function iso(v: unknown): string {
  const d = new Date(v as string)
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString()
}

/**
 * Mark a video watched: a command the PC runs. `id` is made once per tap and reused when the send is
 * retried, so a repeated send is the same command (and a second tap joins the open one).
 */
export async function sendWatched(server: ReviewServer, ws: string, videoId: string, id: string = newCommandId()): Promise<WatchLaterCommand> {
  const r = await server.rpc('watch_later_command', { ws, cmd_id: id, cmd_video: videoId, cmd_kind: 'watched' })
  if (r.error) throw fail('Not sent', r.error.message)
  return r.data as WatchLaterCommand
}

/** What a tap on an item opens: the YouTube watch link (Android hands it to the YouTube app) or the Patreon post. */
export function openUrl(item: Pick<RemoteWatchLaterItem, 'url'>): string | null {
  try {
    const u = new URL(item.url)
    return u.protocol === 'https:' ? u.href : null
  } catch {
    return null
  }
}

/** "Saved Nov 28" */
export function savedLabel(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : `Saved ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`
}
