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
}
