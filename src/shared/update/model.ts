// Types for the "new version available, rebuild?" notice (Forge #175). Renderer-safe: types only.

/** Is the Forge Desk checkout's base branch newer than the running (installed) app? */
export interface UpdateStatus {
  /** False in a dev run (the app *is* the checkout); then nothing is offered */
  enabled: boolean
  /** Version of the running app (package.json it was built from) */
  installed: string
  /** The Forge Desk git checkout that installers are built from */
  checkoutPath: string
  /** Its base branch (origin/HEAD, else main, else master) */
  baseBranch: string | null
  /** package.json version on that branch, or null if it can't be read */
  checkoutVersion: string | null
  /** checkoutVersion is newer than installed */
  available: boolean
  /** Why the check failed (checkout missing, not a git repo, …), or null */
  error: string | null
  /** Why Rebuild can't run right now (checkout not on the base branch, uncommitted changes, …) */
  blockers: string[]
  /** A rebuild is running */
  building: boolean
  checkedAt: string
  /** Merges still queued / running in the checkout's repo (Forge #325): the banner waits until 0 */
  mergesPending?: number
}

/** A semver-minor bump of a repo's package.json (the Review page does one with every merge). */
export interface VersionBump {
  from: string
  to: string
  /** Files rewritten, relative to the repo (package.json, and package-lock.json when present) */
  files: string[]
}

export interface UpdateBuildResult {
  ok: boolean
  message: string
  /** The installer that was built (and is launched), when ok */
  installer: string | null
  exitCode: number | null
}

/** How often the running app re-checks the checkout (it also checks at start and after a merge). */
export const UPDATE_CHECK_MINUTES = 30

/** The installer electron-builder writes (electron-builder.yml › nsis.artifactName), relative to the checkout. */
export function installerFileName(version: string): string {
  return `Forge-Desk-Setup-${version}.exe`
}
