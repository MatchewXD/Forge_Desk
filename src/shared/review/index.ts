// Public entry point of the Review & Merge module (Node-only: node:child_process, node:fs).
// Used by the Electron main process. The renderer imports only model.ts.
export * from './model.ts'
export { ReviewService } from './service.ts'
export {
  parseReport,
  latestReport,
  startedBranch,
  isReportNote,
  extractCommands,
  verificationCommands
} from './report.ts'
export { git, runCommand, baseBranch, unmergedDependencies } from './git.ts'
