// The phone's Review tab (Forge #358): what the PC publishes to Supabase about items in Review, the
// commands the phone sends back (Merge / Send back / Retry merge), and pure helpers both sides use.
// Phone-safe and renderer-safe: types and pure functions only (no Node imports).
import type { MergeQueueEntry, MergeQueueStatus, MergeStateKind } from './model.ts'
import { mergeQueueLabel, mergeStopReason } from './model.ts'

export type RemoteCommandKind = 'merge' | 'send_back' | 'retry'
/**
 * queued (sent from the phone) → accepted (the PC took it; a merge is waiting in the merge queue) →
 * running (merging on the PC) → done / failed. `expired` = not finished within 24 hours.
 */
export type RemoteCommandStatus = 'queued' | 'accepted' | 'running' | 'done' | 'failed' | 'expired'

/** A row of public.review_commands (supabase/migrations/20261201000001_review_remote.sql). */
export interface RemoteCommand {
  id: string
  workspace_id: string
  task_uid: string
  kind: RemoteCommandKind
  note: string | null
  status: RemoteCommandStatus
  result: string | null
  created_at: string
  updated_at: string
}

export const REMOTE_FINAL_STATUSES: readonly RemoteCommandStatus[] = ['done', 'failed', 'expired']
export const isFinalCommand = (c: Pick<RemoteCommand, 'status'>): boolean => REMOTE_FINAL_STATUSES.includes(c.status)

export interface RemoteFile {
  /** git --name-status letter (A, M, D, R…) */
  status: string
  path: string
  /** Lines added / removed; null for a binary file */
  added: number | null
  removed: number | null
}

export interface RemoteFileDiff {
  path: string
  /** The file's diff (from its first @@), cut to REMOTE_DIFF_FILE_MAX characters */
  text: string
  /** Cut short: "trimmed, see PC" */
  trimmed: boolean
}

/** The item's latest merge-queue entry, for "Stopped: conflict in …" / "Merging… (running …)". */
export interface RemoteMerge {
  status: MergeQueueStatus
  /** mergeQueueLabel(): "Queued (1st)", "Merging… (running npm test)", "Merged ✓", "Stopped: …" */
  label: string
  /** Why it stopped (stopped only) */
  reason: string | null
  at: string
}

/** One item in Review as the phone sees it. No repo paths: the project's name is enough. */
export interface RemoteReviewItem {
  taskUid: string
  /** The #number (the PC's id) */
  number: number
  title: string
  project: string | null
  /** Ancestor titles below the project */
  path: string[]
  branch: string | null
  baseBranch: string | null
  /** Branch tip (short hash) */
  tip: string | null
  ahead: number
  behind: number
  files: RemoteFile[]
  diffs: RemoteFileDiff[]
  /** Some diffs were cut or left out: "trimmed, see PC" */
  diffTrimmed: boolean
  verdict: { verdict: 'PASS' | 'CONCERN'; summary: string | null; text: string; at: string } | null
  /** "Ready to merge" / "Conflicts in: …" / "Auto-fix queued (#N)" / "Waiting for Matt: …" */
  mergeState: { kind: MergeStateKind; text: string } | null
  merge: RemoteMerge | null
  /** "Needs your attention" points of the hand-back report */
  attention: string[]
  /** Why the branch can't be inspected (no branch, repo missing on the PC …) */
  error: string | null
  /** Newest of the report and the item's last update */
  sortAt: string
}

/** One file's diff on the phone is cut at this many characters. */
export const REMOTE_DIFF_FILE_MAX = 20_000
/** All diffs of one item together at most this many characters (later files are left out). */
export const REMOTE_DIFF_ITEM_MAX = 200_000
/** The whole snapshot stays well under the server's 4 MB limit. */
export const REMOTE_SNAPSHOT_MAX = 2_500_000
/** A command the PC hasn't taken after this long: "PC offline? Forge Desk must be running". */
export const REMOTE_PICKUP_WARN_MS = 60_000
/** Commands older than this expire (the server does it; the phone shows it the same way). */
export const REMOTE_COMMAND_TTL_MS = 24 * 3600_000

/** Split `git diff` output into one chunk per file (keyed by the new path). */
export function splitDiff(diff: string): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = []
  const parts = diff.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git '))
  for (const part of parts) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part)
    const renamed = /^rename to (.+)$/m.exec(part)
    const path = renamed?.[1] ?? head?.[2] ?? head?.[1] ?? '?'
    out.push({ path: path.trim(), text: part })
  }
  return out
}

/** Lines added / removed in one file's diff (null when git says it's binary). */
export function countChanges(fileDiff: string): { added: number | null; removed: number | null } {
  if (/^Binary files .* differ$/m.test(fileDiff) || /^GIT binary patch$/m.test(fileDiff)) return { added: null, removed: null }
  let added = 0
  let removed = 0
  let inHunk = false
  for (const line of fileDiff.split('\n')) {
    if (line.startsWith('@@')) inHunk = true
    else if (!inHunk) continue
    else if (line.startsWith('+')) added++
    else if (line.startsWith('-')) removed++
  }
  return { added, removed }
}

/**
 * Per-file diffs for the phone: from the first hunk on (the header lines are noise on a phone), each
 * cut at `fileMax`, all together at most `itemMax` (files after that get an empty, trimmed entry).
 */
export function phoneDiffs(diff: string, fileMax = REMOTE_DIFF_FILE_MAX, itemMax = REMOTE_DIFF_ITEM_MAX): { diffs: RemoteFileDiff[]; counts: Map<string, { added: number | null; removed: number | null }>; trimmed: boolean } {
  const diffs: RemoteFileDiff[] = []
  const counts = new Map<string, { added: number | null; removed: number | null }>()
  let used = 0
  let trimmed = false
  for (const f of splitDiff(diff)) {
    counts.set(f.path, countChanges(f.text))
    const at = f.text.search(/^@@/m)
    let body = at >= 0 ? f.text.slice(at) : /^Binary files/m.test(f.text) ? 'Binary file' : ''
    let cut = false
    const room = Math.max(0, itemMax - used)
    const max = Math.min(fileMax, room)
    if (body.length > max) {
      const nl = body.lastIndexOf('\n', max)
      body = body.slice(0, nl > 0 ? nl : max)
      cut = true
    }
    used += body.length
    if (cut) trimmed = true
    diffs.push({ path: f.path, text: body, trimmed: cut })
  }
  return { diffs, counts, trimmed }
}

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'ctx' | 'meta'

/** One file's diff as lines with a kind each (for colouring on the phone). */
export function diffLines(text: string): { kind: DiffLineKind; text: string }[] {
  if (!text) return []
  return text.split('\n').map((line) => {
    if (line.startsWith('@@')) return { kind: 'hunk' as const, text: line }
    if (line.startsWith('+')) return { kind: 'add' as const, text: line }
    if (line.startsWith('-')) return { kind: 'del' as const, text: line }
    if (line.startsWith('\\')) return { kind: 'meta' as const, text: line }
    return { kind: 'ctx' as const, text: line }
  })
}

/** The latest auto-merge reviewer note ("## Reviewer: PASS|CONCERN …"), if any. */
export function latestReviewerVerdict(notes: readonly { text: string; createdAt: string }[]): RemoteReviewItem['verdict'] {
  for (let i = notes.length - 1; i >= 0; i--) {
    const m = /^\s*##\s+Reviewer:\s*(PASS|CONCERN)\b[^\n]*\n?([\s\S]*)$/i.exec(notes[i].text)
    if (!m) continue
    const rest = m[2]
    const summary = /Safe to merge\?[^·\n]*·\s*(.+)$/m.exec(rest)?.[1]?.trim() ?? null
    const text = rest.replace(/^Safe to merge\?.*$/m, '').trim()
    return { verdict: m[1].toUpperCase() as 'PASS' | 'CONCERN', summary, text: text.length > 3000 ? `${text.slice(0, 3000)}…` : text, at: notes[i].createdAt }
  }
  return null
}

/** The latest merge-queue entry of an item, as the phone shows it. */
export function remoteMerge(e: MergeQueueEntry | null, all: MergeQueueEntry[]): RemoteMerge | null {
  if (!e || e.status === 'cancelled' || e.dismissedAt) return null
  return { status: e.status, label: mergeQueueLabel(e, all), reason: e.status === 'stopped' ? mergeStopReason(e) : null, at: e.finishedAt ?? e.startedAt ?? e.addedAt }
}

/** A merge-queue entry as a command's status + result line (what the PC reports back). */
export function commandFromMerge(e: MergeQueueEntry, all: MergeQueueEntry[]): { status: RemoteCommandStatus; result: string } {
  if (e.status === 'queued') return { status: 'accepted', result: `${mergeQueueLabel(e, all)} on the PC` }
  if (e.status === 'running') return { status: 'running', result: mergeQueueLabel(e, all) }
  if (e.status === 'merged') return { status: 'done', result: `Merged${e.result?.mergeCommit ? ` as ${e.result.mergeCommit}` : ''}${e.result?.version ? `, version ${e.result.version}` : ''}` }
  if (e.status === 'cancelled') return { status: 'failed', result: 'Cancelled on the PC' }
  return { status: 'failed', result: `Stopped: ${mergeStopReason(e)}` }
}

/**
 * What the phone shows for a command right now: Queued → Merging on PC → Merged / Failed, plus a
 * warning when the PC hasn't taken a queued command within REMOTE_PICKUP_WARN_MS.
 */
export function commandView(
  c: Pick<RemoteCommand, 'kind' | 'status' | 'result' | 'created_at'>,
  now: number
): { label: string; tone: 'wait' | 'run' | 'ok' | 'bad'; final: boolean; offline: boolean } {
  const age = now - Date.parse(c.created_at)
  const merge = c.kind !== 'send_back'
  switch (c.status) {
    case 'queued': {
      const offline = age > REMOTE_PICKUP_WARN_MS
      return {
        label: offline ? 'Waiting for the PC… PC offline? Forge Desk must be running' : 'Queued: waiting for the PC',
        tone: offline ? 'bad' : 'wait',
        final: false,
        offline
      }
    }
    case 'accepted':
      return { label: c.result ?? (merge ? 'Queued on the PC' : 'Taken by the PC'), tone: 'wait', final: false, offline: false }
    case 'running':
      return { label: `Merging on PC${c.result ? `: ${c.result.replace(/^Merging…\s*/, '')}` : '…'}`, tone: 'run', final: false, offline: false }
    case 'done':
      return { label: c.result ?? (merge ? 'Merged' : 'Sent back'), tone: 'ok', final: true, offline: false }
    case 'failed':
      return { label: `Failed: ${c.result ?? 'see the PC'}`, tone: 'bad', final: true, offline: false }
    default:
      return { label: c.result ?? 'Expired: not finished within 24 hours', tone: 'bad', final: true, offline: false }
  }
}

/** The newest command for a task (or null). */
export function latestCommandFor(commands: readonly RemoteCommand[], taskUid: string): RemoteCommand | null {
  let best: RemoteCommand | null = null
  for (const c of commands) if (c.task_uid === taskUid && (!best || c.created_at > best.created_at)) best = c
  return best
}

/** Can the phone offer Retry merge (the last merge stopped) or Merge (nothing running)? */
export function reviewButtons(item: Pick<RemoteReviewItem, 'merge' | 'error' | 'branch'>, open: RemoteCommand | null): { merge: boolean; retry: boolean; sendBack: boolean } {
  const busy = !!open && !isFinalCommand(open)
  const running = item.merge?.status === 'queued' || item.merge?.status === 'running'
  const stopped = item.merge?.status === 'stopped'
  const canMerge = !busy && !running && !!item.branch && !item.error
  return { merge: canMerge && !stopped, retry: canMerge && stopped, sendBack: !busy && !running }
}

/** A random v4 uuid for a new command (made on the phone, so a repeated send is the same command). */
export function newCommandId(random: (n: number) => Uint8Array = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))): string {
  const b = random(16)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
