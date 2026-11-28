// Types for the Review & Merge page (Forge #160). Renderer-safe: types only, no Node imports.
import type { Assignee, Task } from '../db/model.ts'
import type { VersionBump } from '../update/model.ts'

/** The hand-back report a /next-task run leaves as a note, parsed. */
export interface ReviewReport {
  noteId: number
  createdAt: string
  author: Assignee
  /** The whole note (Markdown) */
  text: string
  repo: string | null
  branch: string | null
  commit: string | null
  /** Bullets under "Needs your attention" (empty when it says "Nothing.") */
  attention: string[]
  /** Commands named in "Needs your attention" (e.g. `npm run install:commands`), offered after a merge */
  followUps: string[]
}

/** An item in Review, with what the DB knows about its branch. */
export interface ReviewItem {
  task: Task
  /** The project the item belongs to (its ancestor at project level), if any */
  project: Task | null
  /** Ancestor titles below the project (milestone, …), for context */
  path: string[]
  /** The project's Repo path, else the repo the report names */
  repoPath: string | null
  /** The report's branch, else the branch from the "Started by Claude Code on branch …" note */
  branch: string | null
  report: ReviewReport | null
  /** Newest of the report note and the item's last update (sort key, newest first) */
  sortAt: string
}

export interface ChangedFile {
  /** git --name-status letter: A, M, D, R…, C… */
  status: string
  path: string
}

/** Live git state of an item's branch, as it would be merged. */
export interface ReviewBranchStatus {
  taskId: number
  repoPath: string | null
  branch: string | null
  /** Set when the repo or branch can't be inspected at all */
  error: string | null
  baseBranch: string | null
  currentBranch: string | null
  branchExists: boolean
  /** Branch tip (short hash) */
  tip: string | null
  /** The branch is already part of the base branch */
  merged: boolean
  /** Commits on the branch that aren't on the base */
  ahead: number
  /** Commits on the base that aren't on the branch */
  behind: number
  files: ChangedFile[]
  /** Unmerged local branches this branch was built on (merge those first), closest first */
  dependsOn: string[]
  /** Uncommitted changes in the repo (merging is refused while there are any) */
  dirty: string[]
  /** Why the work queue blocks merging in this repo right now, or null */
  queueBusy: string | null
  /** Verification commands from the repo's CLAUDE.md, run after the merge */
  verification: string[]
  /** One-line merge state for the Review page (Forge #298); null when there is nothing to merge */
  mergeState: MergeState | null
}

/**
 * Where an item stands (Forge #298): `ready` = merges cleanly, `conflicts` = merging now would
 * conflict, `autofix` = a "Fix and re-hand-back" task is queued for Claude Code, `waiting` = auto-merge
 * stopped and it waits for Matt (the reason in `text`).
 */
export type MergeStateKind = 'ready' | 'conflicts' | 'autofix' | 'waiting'

export interface MergeState {
  kind: MergeStateKind
  /** "Ready to merge" / "Conflicts in: a.ts, b.ts" / "Auto-fix queued (#312)" / "Waiting for Matt: …" */
  text: string
  conflicts: string[]
  fixTaskId: number | null
}

export interface ReviewDiff {
  taskId: number
  baseBranch: string
  branch: string
  files: ChangedFile[]
  diff: string
  /** The diff was cut at REVIEW_DIFF_MAX_CHARS */
  truncated: boolean
}

/** Exactly what Merge will do; shown in the confirmation dialog. */
export interface MergePlan {
  taskId: number
  repoPath: string
  baseBranch: string
  branch: string
  /** Branch tip the plan was made for; the merge refuses if it moved since */
  tip: string
  /** Commands, in order, as they will run */
  steps: string[]
  verification: string[]
  /**
   * The semver-minor bump of package.json (+ package-lock.json) that is amended into the merge
   * commit, from the base branch's version; null when the repo has no package.json version.
   */
  versionBump: VersionBump | null
  /** The separate worktree the merge and its checks run in (Forge #298); the repo folder isn't touched */
  worktree: string
  /** Reasons merging is refused right now (another merge running, already merged, …) */
  blockers: string[]
  /** Things to know before confirming (unmerged branches it was built on, …) */
  warnings: string[]
}

export interface CommandRun {
  command: string
  ok: boolean
  exitCode: number | null
  output: string
  /** Not run because an earlier step failed */
  skipped?: boolean
  /** The second try of a check that failed once (Forge #298) */
  retry?: boolean
}

export type MergeOutcome = 'merged' | 'conflict' | 'refused' | 'verify-failed' | 'failed'

export interface MergeResult {
  taskId: number
  outcome: MergeOutcome
  message: string
  baseBranch: string | null
  branch: string | null
  /** The merge commit (short hash) when the merge went in */
  mergeCommit: string | null
  /** package.json version after the merge's bump (null when nothing was bumped) */
  version: string | null
  /** Conflicting files (outcome 'conflict'); the merge was aborted */
  conflicts: string[]
  runs: CommandRun[]
  /** Follow-up commands from the report, to offer (each only after asking) */
  followUps: string[]
  /** Checks that failed once and passed when re-run (Forge #298: "flaky check") */
  flaky: string[]
}

/** Longest diff the page loads, in characters. */
export const REVIEW_DIFF_MAX_CHARS = 400_000

// ---------- merge queue (Forge #325) ----------

export type MergeQueueSource = 'manual' | 'auto'
export type MergeQueueStatus = 'queued' | 'running' | 'merged' | 'stopped' | 'cancelled'

/**
 * One merge in the queue (app_settings `mergeQueue`): one at a time per repo, in click order; different
 * repos run in parallel. Manual entries (Review page clicks) are run by whichever process gets to
 * them first (the app, or an auto-merge pipeline waiting behind them); an auto entry is run by its own
 * pipeline process (`ownerPid`).
 */
export interface MergeQueueEntry {
  id: number
  taskId: number
  taskTitle: string
  repoPath: string
  /** The branch tip Matt confirmed (the merge refuses if it moved) */
  tip: string
  source: MergeQueueSource
  status: MergeQueueStatus
  addedAt: string
  startedAt: string | null
  finishedAt: string | null
  /** Process running it (running) or waiting for its turn (an auto entry) */
  ownerPid: number | null
  /** What it is doing now ("merging", "running npm run test:db", …) */
  step: string | null
  /** Result line (merged / stopped / cancelled) */
  message: string | null
  /** The merge result (runs trimmed), for the result dialog */
  result: MergeResult | null
}

export interface MergeQueueView {
  entries: MergeQueueEntry[]
  /** queued + running */
  active: number
}

/** "Queued (2nd)", "Merging… (running checks)", "Merged ✓", "Stopped: …" for a card / list line. */
export function mergeQueueLabel(e: MergeQueueEntry, all: MergeQueueEntry[]): string {
  if (e.status === 'running') return `Merging… (${e.step ?? 'starting'})`
  if (e.status === 'merged') return 'Merged ✓'
  if (e.status === 'cancelled') return 'Cancelled'
  if (e.status === 'stopped') return `Stopped: ${e.message ?? 'see the task'}`
  const ahead = all.filter((x) => (x.status === 'queued' || x.status === 'running') && x.id < e.id && sameRepo(x.repoPath, e.repoPath)).length
  const n = ahead + 1
  const ord = n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`
  return `Queued (${ord})`
}

function sameRepo(a: string, b: string): boolean {
  const n = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return n(a) === n(b)
}
