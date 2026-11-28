// Public entry point of the version / update module (Forge #175). Node-only (node:fs,
// node:child_process). The renderer imports only model.ts and version.ts.
export * from './model.ts'
export * from './version.ts'
export * from './recovery.ts'
export { packageVersion, withVersion, planVersionBump, bumpRepoVersion } from './package-version.ts'
export { UpdateService, DEFAULT_CHECKOUT, type UpdateServiceOptions } from './service.ts'
