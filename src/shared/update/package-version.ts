// Reading and bumping a repo's package.json version (Forge #175). Node-only (node:fs).
// Used by the Review page's merge (minor bump) and by the "new version available" check.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VersionBump } from './model.ts'
import { bumpMinor, parseSemver } from './version.ts'

/** The `version` of a package.json text, or null if missing / not JSON / not semver. */
export function packageVersion(text: string): string | null {
  try {
    const v = (JSON.parse(text.replace(/^﻿/, '')) as { version?: unknown }).version
    return typeof v === 'string' && parseSemver(v) ? v : null
  } catch {
    return null
  }
}

/**
 * Re-serialize a JSON file with a new version, keeping its indentation, line endings and final
 * newline, like `npm version` does. `lock` also sets `packages[""].version` (package-lock.json v2/v3).
 */
export function withVersion(text: string, version: string, lock = false): string {
  const bom = text.startsWith('﻿') ? '﻿' : ''
  const body = text.slice(bom.length)
  const data = JSON.parse(body) as { version?: string; packages?: Record<string, { version?: string }> }
  data.version = version
  if (lock && data.packages?.['']) data.packages[''].version = version
  const indent = /^[ \t]+(?=")/m.exec(body)?.[0] ?? '  '
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const out = JSON.stringify(data, null, indent).replace(/\n/g, eol)
  return bom + out + (/\r?\n$/.test(body) ? eol : '')
}

/** What a minor bump of `repoPath`'s package.json would be (nothing is written), or null. */
export function planVersionBump(packageJsonText: string | null, hasLock: boolean): VersionBump | null {
  const from = packageJsonText == null ? null : packageVersion(packageJsonText)
  const to = from ? bumpMinor(from) : null
  if (!from || !to) return null
  return { from, to, files: hasLock ? ['package.json', 'package-lock.json'] : ['package.json'] }
}

/** Bump the minor version in the repo's working tree (package.json + package-lock.json). Null if it has none. */
export function bumpRepoVersion(repoPath: string): VersionBump | null {
  const pkgFile = join(repoPath, 'package.json')
  if (!existsSync(pkgFile)) return null
  const lockFile = join(repoPath, 'package-lock.json')
  const pkg = readFileSync(pkgFile, 'utf8')
  const bump = planVersionBump(pkg, existsSync(lockFile))
  if (!bump) return null
  writeFileSync(pkgFile, withVersion(pkg, bump.to))
  if (bump.files.includes('package-lock.json')) {
    writeFileSync(lockFile, withVersion(readFileSync(lockFile, 'utf8'), bump.to, true))
  }
  return bump
}
