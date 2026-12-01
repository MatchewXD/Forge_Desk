// The Android app (Forge #359): pure helpers for what only the Capacitor build does: deep links
// (forgedesk://review/<uid>), native notifications for "ready for review" / "merge stopped" fed by the
// PC's Review snapshot, and "a new version is available" from the GitHub releases. No browser or
// Capacitor imports, so test:mobile runs them; native-bridge.ts wires them to the plugins.
import type { RemoteReviewItem } from '../../shared/review/remote-model.ts'
import { isNewer, parseSemver } from '../../shared/update/version.ts'
import { reviewLink } from './review.ts'

/** The app's own URL scheme (AndroidManifest.xml intent filter). */
export const APP_SCHEME = 'forgedesk'
/** Where the APKs are published: GitHub releases tagged `android-v<version>` with the .apk attached. */
export const APK_RELEASES_REPO = 'MatchewXD/Forge_Desk'
export const APK_TAG_PREFIX = 'android-v'
/** The releases list the app reads (public repo, no token). */
export const APK_RELEASES_URL = `https://api.github.com/repos/${APK_RELEASES_REPO}/releases?per_page=20`
/** How often the app looks for a newer APK (and at every start). */
export const APK_CHECK_MS = 6 * 3600_000
/** How often the open app looks at the Review snapshot for notifications. */
export const NATIVE_ALERT_POLL_MS = 60_000

/**
 * A link that opened the app → the `#review…` hash to show, or null when it isn't one of ours.
 * Accepts `forgedesk://review/<uid>`, `forgedesk://review`, and `forgedesk://<anything>/#review/<uid>`
 * (what a phone alert's Click link looks like when the PC's "Phone app address" is `forgedesk://app`).
 */
export function deepLinkHash(url: string): string | null {
  let u: URL
  try {
    u = new URL(url.trim())
  } catch {
    return null
  }
  if (u.protocol !== `${APP_SCHEME}:`) return null
  if (u.hash && reviewLink(u.hash) !== null) return u.hash
  // forgedesk://review/<uid>: "review" parses as the host, the uid as the path.
  const path = `${u.host}${u.pathname}`.replace(/^\/+/, '').replace(/\/+$/, '')
  const hash = `#${path}`
  return reviewLink(hash) !== null ? hash : null
}

/** Android's versionCode for a version (android/app/build.gradle computes the same). */
export function versionCode(version: string): number | null {
  const v = parseSemver(version)
  return v ? v.major * 1_000_000 + v.minor * 1000 + v.patch : null
}

export interface GithubRelease {
  tag_name: string
  html_url: string
  draft?: boolean
  prerelease?: boolean
  published_at?: string | null
  assets?: { name: string; browser_download_url: string }[]
}

export interface ApkUpdate {
  version: string
  /** The .apk itself */
  url: string
  /** The release page (notes) */
  page: string
}

/** The newest published APK newer than `current`, or null. Drafts, pre-releases and releases without an .apk are skipped. */
export function latestApk(releases: readonly GithubRelease[], current: string): ApkUpdate | null {
  let best: ApkUpdate | null = null
  for (const r of releases) {
    if (r.draft || r.prerelease || !r.tag_name?.startsWith(APK_TAG_PREFIX)) continue
    const version = r.tag_name.slice(APK_TAG_PREFIX.length)
    if (!parseSemver(version)) continue
    const apk = (r.assets ?? []).find((a) => a.name.toLowerCase().endsWith('.apk') && a.browser_download_url.startsWith('https://'))
    if (!apk) continue
    if (!isNewer(version, current)) continue
    if (best && !isNewer(version, best.version)) continue
    best = { version, url: apk.browser_download_url, page: r.html_url }
  }
  return best
}

export interface NativeAlert {
  /** Stable key: one notification per event */
  key: string
  taskUid: string
  title: string
  body: string
}

/** The keys of what is in the snapshot now (an item in Review, a stopped merge). */
function eventsOf(items: readonly RemoteReviewItem[]): NativeAlert[] {
  const out: NativeAlert[] = []
  for (const i of items) {
    out.push({ key: `review:${i.taskUid}`, taskUid: i.taskUid, title: 'Ready for review', body: `#${i.number} ${i.title}` })
    if (i.merge?.status === 'stopped') {
      const reason = i.merge.reason ?? i.merge.label
      out.push({ key: `stopped:${i.taskUid}:${i.merge.at}`, taskUid: i.taskUid, title: 'Merge stopped', body: cut(`#${i.number} ${i.title}: ${reason}`, 200) })
    }
  }
  return out
}

/**
 * Which notifications to show for this snapshot. `seen` = keys already handled (null = the first look
 * on this phone: everything already there is recorded, nothing shown, so a new install isn't flooded).
 * Keys of events that left the snapshot are dropped, so an item that comes back to Review alerts again.
 */
export function reviewAlerts(items: readonly RemoteReviewItem[], seen: readonly string[] | null): { show: NativeAlert[]; seen: string[] } {
  const events = eventsOf(items)
  const keys = events.map((e) => e.key)
  if (seen === null) return { show: [], seen: keys }
  const before = new Set(seen)
  return { show: events.filter((e) => !before.has(e.key)), seen: keys }
}

/** A notification id Android accepts (a positive 31-bit int), stable per key. */
export function notificationId(key: string): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619)
  return (h >>> 1) || 1
}

function cut(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`
}
