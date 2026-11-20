// Version helpers (Forge #175). Pure, renderer-safe: no Node imports.
// Semver core only (MAJOR.MINOR.PATCH, optional -prerelease / +build); good enough for package.json.

export interface Semver {
  major: number
  minor: number
  patch: number
  /** Pre-release tag ("beta.1"), or '' */
  pre: string
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseSemver(v: string | null | undefined): Semver | null {
  const m = SEMVER.exec((v ?? '').trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? '' }
}

/** -1 / 0 / 1 like a sort comparator. Unparseable versions sort first (treated as older). */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number {
  const x = parseSemver(a)
  const y = parseSemver(b)
  if (!x || !y) return x ? 1 : y ? -1 : 0
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1
  }
  // A release is newer than its pre-releases; pre-releases compare as text.
  if (x.pre === y.pre) return 0
  if (!x.pre) return 1
  if (!y.pre) return -1
  return x.pre < y.pre ? -1 : 1
}

export function isNewer(candidate: string | null | undefined, than: string | null | undefined): boolean {
  return parseSemver(candidate) != null && compareVersions(candidate, than) > 0
}

/** Semver minor bump: 0.1.0 → 0.2.0, 1.4.2 → 1.5.0, 2.0.0-beta.1 → 2.1.0. Null if not semver. */
export function bumpMinor(v: string): string | null {
  const s = parseSemver(v)
  return s ? `${s.major}.${s.minor + 1}.0` : null
}
