// Sidebar navigation model: which pages are pinned (shown in the sidebar, in the user's order) and
// which live under the "More" menu. Pure module: safe to import from the renderer.
//
// A page is under "More" unless its definition says it is pinned by default, so adding a new page
// to the list never clutters the sidebar. Once the user pins, unpins or reorders anything, their
// choice is saved as NavPrefs and wins over the defaults for every page they have already seen.

export interface NavPageDef {
  id: string
  /**
   * Pinned by default? `true`, or `{ unlessPage }` = pinned unless that other page exists (e.g. Today
   * is pinned until a Brief page is added). Omitted = under "More".
   */
  pinned?: boolean | { unlessPage: string }
  /**
   * A default-pinned page that is new to saved prefs goes to the top of the pinned list instead of the
   * end (e.g. the Now page, Forge #181). Only affects pages the prefs have never seen.
   */
  top?: boolean
}

export interface NavPrefs {
  /** Pinned page ids, in sidebar order */
  pinned: string[]
  /** Every page id that existed when the prefs were saved (new pages get their default) */
  known: string[]
}

export interface NavLayout {
  /** Pinned page ids, in sidebar order */
  pinned: string[]
  /** The other page ids, in page-list order */
  more: string[]
}

/** Is this page pinned by default, given the full page list? */
export function isDefaultPinned(page: NavPageDef, pages: readonly NavPageDef[]): boolean {
  const p = page.pinned
  if (p === true) return true
  if (p && typeof p === 'object') return !pages.some((other) => other.id === p.unlessPage)
  return false
}

/** Default pinned ids, in page-list order. */
export function defaultPinned(pages: readonly NavPageDef[]): string[] {
  return pages.filter((p) => isDefaultPinned(p, pages)).map((p) => p.id)
}

/** Validate prefs loaded from storage; anything malformed counts as "no prefs". */
export function parseNavPrefs(raw: unknown): NavPrefs | null {
  if (!raw || typeof raw !== 'object') return null
  const { pinned, known } = raw as Record<string, unknown>
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')
  if (!strings(pinned) || !strings(known)) return null
  return { pinned, known }
}

/**
 * Split the pages into pinned and "More". Without prefs, the defaults apply. With prefs: the saved
 * pinned order is kept (ids of pages that no longer exist are dropped), and pages the prefs have never
 * seen are added to the end of the pinned list if they are pinned by default (the top, with `top`).
 */
export function resolveNav(pages: readonly NavPageDef[], prefs: NavPrefs | null): NavLayout {
  const ids = pages.map((p) => p.id)
  let pinned: string[]
  if (!prefs) {
    pinned = defaultPinned(pages)
  } else {
    const exists = new Set(ids)
    const known = new Set(prefs.known)
    pinned = []
    for (const id of prefs.pinned) if (exists.has(id) && !pinned.includes(id)) pinned.push(id)
    const top: string[] = []
    for (const p of pages) {
      if (!known.has(p.id) && !pinned.includes(p.id) && isDefaultPinned(p, pages)) (p.top ? top : pinned).push(p.id)
    }
    pinned = [...top, ...pinned]
  }
  const pinnedSet = new Set(pinned)
  return { pinned, more: ids.filter((id) => !pinnedSet.has(id)) }
}

function save(pages: readonly NavPageDef[], pinned: string[]): NavPrefs {
  return { pinned, known: pages.map((p) => p.id) }
}

/** Pin a page (added at the end of the pinned list) or unpin it (moved to "More"). Returns new prefs. */
export function setPinned(pages: readonly NavPageDef[], prefs: NavPrefs | null, id: string, pin: boolean): NavPrefs {
  const { pinned } = resolveNav(pages, prefs)
  const without = pinned.filter((x) => x !== id)
  const exists = pages.some((p) => p.id === id)
  return save(pages, pin && exists ? [...without, id] : without)
}

/**
 * Move a pinned page so it sits just before `beforeId` (another pinned page), or at the end when
 * `beforeId` is null. Unpinned pages are pinned by being moved. Returns new prefs.
 */
export function movePinned(
  pages: readonly NavPageDef[],
  prefs: NavPrefs | null,
  id: string,
  beforeId: string | null
): NavPrefs {
  const { pinned } = resolveNav(pages, prefs)
  if (!pages.some((p) => p.id === id) || id === beforeId) return save(pages, pinned)
  const without = pinned.filter((x) => x !== id)
  const at = beforeId == null ? -1 : without.indexOf(beforeId)
  if (at < 0) without.push(id)
  else without.splice(at, 0, id)
  return save(pages, without)
}

/**
 * Should the "More" button show a dot? True when any page under "More" has something new
 * (`alerts[id]` true: unread mail, unwatched videos, items due, …).
 */
export function moreHasAlert(layout: NavLayout, alerts: Readonly<Record<string, boolean | undefined>>): boolean {
  return layout.more.some((id) => Boolean(alerts[id]))
}
