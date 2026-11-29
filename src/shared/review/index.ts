// Public entry point of the Review & Merge module (Node-only: node:child_process, node:fs).
// Used by the Electron main process. The renderer imports only model.ts.
export * from './model.ts'
export { ReviewService } from './service.ts'
export { MergeQueue, MERGE_QUEUE_KEY, MERGE_QUEUE_KEEP_FINISHED, type MergeQueueOptions } from './merge-queue.ts'
export {
  parseReport,
  latestReport,
  startedBranch,
  isReportNote,
  extractCommands,
  verificationCommands
} from './report.ts'
export {
  git,
  runCommand,
  baseBranch,
  unmergedDependencies,
  MERGE_WORKTREE_NAME,
  mergeWorktreePath,
  legacyMergeWorktreePath,
  migrateLegacyMergeWorktree,
  prepareMergeWorktree
} from './git.ts'
export {
  WORKTREES_DIR,
  worktreeSlug,
  taskWorktreePath,
  isInRepoWorktrees,
  ensureWorktreesIgnored,
  addTaskWorktree,
  cleanupMergedWorktrees,
  deleteMergedBranch,
  describeCleanup,
  type WorktreeCleanup
} from './worktrees.ts'
export { type MergeOptions, type ReviewServiceOptions } from './service.ts'
// Auto-merge mode (Forge #207). policy.ts is renderer-safe; automerge.ts is Node-only.
export * from './policy.ts'
export {
  AutoMergeStore,
  AutoMergePipeline,
  claudeReviewer,
  buildReviewerPrompt,
  backupDatabase,
  backupDirFor,
  requestRestore,
  applyPendingRestore,
  autoMergesToday,
  REVIEWER_DIFF_MAX_CHARS,
  type Reviewer,
  type AutoMergePipelineOptions,
  type AutoMergeRunResult
} from './automerge.ts'
