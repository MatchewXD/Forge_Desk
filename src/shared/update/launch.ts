// Test launches of the built app (Forge #207): `electron . --test-launch` opens every page on a temp
// DB copy and reports console errors, **invisibly**: the window is never shown, never takes focus and
// never appears on the taskbar, so a check never pops up in front of Matt's work. Pure module (no
// Electron or Node imports), so the window options can be tested in plain Node.

export const TEST_LAUNCH_FLAG = '--test-launch'
/** The line prefix the app prints its JSON result after in a test launch */
export const TEST_LAUNCH_RESULT_PREFIX = 'FORGE_TEST_LAUNCH_RESULT '

export function isTestLaunch(argv: readonly string[], env: Record<string, string | undefined> = {}): boolean {
  return argv.includes(TEST_LAUNCH_FLAG) || env.FORGE_DESK_TEST_LAUNCH === '1'
}

/** The BrowserWindow options that differ in a test launch (merged over the normal ones). */
export interface WindowModeOptions {
  show: boolean
  skipTaskbar?: boolean
  focusable?: boolean
  x?: number
  y?: number
  webPreferences?: { backgroundThrottling?: boolean }
}

export function windowModeOptions(testLaunch: boolean): WindowModeOptions {
  if (!testLaunch) return { show: false } // shown on ready-to-show
  return {
    show: false,
    skipTaskbar: true,
    focusable: false,
    // Off-screen as a second guard, should anything ever call show().
    x: -32000,
    y: -32000,
    // Hidden windows are throttled by default; the page checks need timers to run normally.
    webPreferences: { backgroundThrottling: false }
  }
}

/** Should the window be shown when it is ready? Never in a test launch. */
export function showWhenReady(testLaunch: boolean): boolean {
  return !testLaunch
}

export interface TestLaunchPage {
  page: string
  errors: string[]
  /** Was the window visible while this page was open? (must be false) */
  visible: boolean
}

export interface TestLaunchResult {
  ok: boolean
  pages: TestLaunchPage[]
  /** Errors not tied to one page (load failures, crashes) */
  errors: string[]
  everVisible: boolean
  everFocused: boolean
  /**
   * Forge #224: the Tasks page right after a start, per scenario of saved prefs (fresh, and Matt's
   * real ones: a remembered assignee filter + a saved expand state). With "starts collapsed" on
   * (default) only vision rows may show: `deeperRows` must be 0.
   */
  tasksStart?: TasksStartCheck[]
  /**
   * Forge #334: a page made to throw (window.__forgeTest.crash) shows its error boundary while the
   * sidebar stays, and the next page draws normally again.
   */
  boundary?: { shown: boolean; sidebar: boolean; cleared: boolean }
}

export interface TasksStartCheck {
  scenario: string
  visionRows: number
  deeperRows: number
}

/**
 * Forge #224: localStorage prefs to start the Tasks-page check with (`forge:` keys, JSON values;
 * null removes the key). "saved-filter" is how Matt's installed app looked: a remembered "Me"
 * filter, which used to expand every branch on start.
 */
export const TASKS_START_SCENARIOS: { scenario: string; prefs: Record<string, unknown> }[] = [
  { scenario: 'fresh', prefs: { assigneeFilter: null, expanded: null, tasksStartCollapsed: null, tasksFocus: null } },
  { scenario: 'saved-filter', prefs: { assigneeFilter: 'me', expanded: [1, 2, 3, 4, 5], tasksStartCollapsed: null, tasksFocus: null } }
]

/** The renderer script that sets one scenario's prefs (the assignee filter is stored as a raw string). */
export function tasksStartPrefsScript(prefs: Record<string, unknown>): string {
  const lines = Object.entries(prefs).map(([k, v]) => {
    const key = JSON.stringify(`forge:${k}`)
    if (v === null) return `localStorage.removeItem(${key});`
    const raw = k === 'assigneeFilter' ? String(v) : JSON.stringify(v)
    return `localStorage.setItem(${key}, ${JSON.stringify(raw)});`
  })
  return `${lines.join('\n')}\ntrue`
}

/** Renderer script: count the Tasks tree's vision rows and deeper rows (add rows are not items). */
export const TASKS_ROWS_SCRIPT = `(() => {
  const rows = [...document.querySelectorAll('.tasks-view .tree-row:not(.add-row)')]
  const visionRows = rows.filter((r) => r.classList.contains('depth-0')).length
  return { visionRows, deeperRows: rows.length - visionRows }
})()`
