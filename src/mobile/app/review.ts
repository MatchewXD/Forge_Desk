// The phone's Review tab (Forge #358): reading the PC's Review snapshot and the commands from Supabase,
// sending Merge / Send back / Retry merge, and the pure helpers the screen uses. No browser imports, so
// test:mobile runs it against the PGlite "Supabase".
import {
  isFinalCommand,
  latestCommandFor,
  newCommandId,
  type RemoteCommand,
  type RemoteCommandKind,
  type RemoteFile,
  type RemoteReviewItem
} from '../../shared/review/remote-model.ts'

/** The bit of a signed-in supabase-js client this uses (RpcClient-shaped, like the sync engine's). */
export interface ReviewServer {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }>
  from(table: string): { select(columns: string): PromiseLike<{ data: unknown; error: { message: string } | null }> }
}

export interface ReviewState {
  items: RemoteReviewItem[]
  /** Newest first */
  commands: RemoteCommand[]
  publishedAt: string | null
  pcSeenAt: string | null
}

/** The PC counts as offline after this long without a heartbeat (it polls every 10 s). */
export const PC_OFFLINE_MS = 90_000
/** How often the open Review tab asks again. */
export const REVIEW_POLL_MS = 5_000

const fail = (what: string, message: string): Error =>
  new Error(/fetch|network/i.test(message) ? 'Can’t reach the sync server. Check the connection.' : `${what}: ${message}`)

/** Read the snapshot and the commands (RLS: only this account's workspace). */
export async function loadReview(server: ReviewServer): Promise<ReviewState> {
  const snap = await server.from('review_snapshots').select('items, published_at, pc_seen_at')
  if (snap.error) throw fail('Review', snap.error.message)
  const cmds = await server.from('review_commands').select('*')
  if (cmds.error) throw fail('Review', cmds.error.message)
  const row = ((snap.data as { items: RemoteReviewItem[] | null; published_at: string | null; pc_seen_at: string | null }[] | null) ?? [])[0]
  const commands = [...((cmds.data as RemoteCommand[] | null) ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at))
  const items = [...(row?.items ?? [])].sort((a, b) => b.sortAt.localeCompare(a.sortAt) || b.number - a.number)
  return { items, commands, publishedAt: row?.published_at ?? null, pcSeenAt: row?.pc_seen_at ?? null }
}

/** The account's workspace id (created on first use; the same one sync uses). */
export async function workspaceId(server: ReviewServer): Promise<string> {
  const r = await server.rpc('ensure_workspace', {})
  if (r.error || typeof r.data !== 'string') throw fail('Workspace', r.error?.message ?? 'none')
  return r.data
}

/**
 * Send a command. `id` is made once per tap (newCommandId) and reused when the send is retried, so a
 * repeated send is the same command. Returns the command (or the open merge it joined).
 */
export async function sendCommand(server: ReviewServer, ws: string, c: { id?: string; kind: RemoteCommandKind; taskUid: string; note?: string | null }): Promise<RemoteCommand> {
  if (c.kind === 'send_back' && !c.note?.trim()) throw new Error('Say what needs changing.')
  const r = await server.rpc('review_command', { ws, cmd_id: c.id ?? newCommandId(), cmd_task: c.taskUid, cmd_kind: c.kind, cmd_note: c.note ?? null })
  if (r.error) throw fail('Not sent', r.error.message)
  return r.data as RemoteCommand
}

/** "PC online" / "PC last seen 5 min ago · Forge Desk must be running" / never connected. */
export function pcStatus(pcSeenAt: string | null, now: number): { online: boolean; label: string } {
  if (!pcSeenAt) return { online: false, label: 'The PC hasn’t connected yet: Forge Desk must be running with Settings › Sync on' }
  const age = now - Date.parse(pcSeenAt)
  if (age <= PC_OFFLINE_MS) return { online: true, label: 'PC online' }
  return { online: false, label: `PC offline? Last seen ${ago(age)}. Forge Desk must be running` }
}

export function ago(ms: number): string {
  const m = Math.floor(ms / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} d ago`
}

/** "+12 −3", "binary". */
export function changeLabel(f: Pick<RemoteFile, 'added' | 'removed'>): string {
  if (f.added == null || f.removed == null) return 'binary'
  return `+${f.added} −${f.removed}`
}

/** Totals over the files: "4 files · +120 −8". */
export function filesSummary(files: readonly RemoteFile[]): string {
  const add = files.reduce((n, f) => n + (f.added ?? 0), 0)
  const del = files.reduce((n, f) => n + (f.removed ?? 0), 0)
  return `${files.length} file${files.length === 1 ? '' : 's'} · +${add} −${del}`
}

/** The command a card / the item screen shows: the newest one for the item, if not long finished. */
export function shownCommand(commands: readonly RemoteCommand[], taskUid: string, now: number, keepFinishedMs = 15 * 60_000): RemoteCommand | null {
  const c = latestCommandFor(commands, taskUid)
  if (!c) return null
  if (isFinalCommand(c) && now - Date.parse(c.updated_at) > keepFinishedMs) return null
  return c
}

/** Finished commands for items that left Review (merged / sent back), newest first: "Recently done". */
export function recentResults(state: ReviewState, now: number, withinMs = 24 * 3600_000): RemoteCommand[] {
  const open = new Set(state.items.map((i) => i.taskUid))
  const seen = new Set<string>()
  const out: RemoteCommand[] = []
  for (const c of state.commands) {
    if (open.has(c.task_uid) || seen.has(c.task_uid)) continue
    seen.add(c.task_uid)
    if (now - Date.parse(c.updated_at) <= withinMs) out.push(c)
  }
  return out
}

/** `#review/<uid>` (the link in a phone alert) → the uid; `#review` → ''; anything else → null. */
export function reviewLink(hash: string): string | null {
  const m = /^#review(?:\/([0-9a-f-]{36}))?\/?$/i.exec(hash.trim())
  if (!m) return null
  return m[1]?.toLowerCase() ?? ''
}
