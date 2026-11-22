// The app's Windows identity (Forge #217). Pure helpers, no Electron imports.
//
// Windows groups Start menu entries, taskbar buttons and toast notifications by AppUserModelID
// (AUMID). Electron (45+) creates a Start menu shortcut for the current AUMID the first time it
// shows a toast, if none exists, named after the running exe's product name. A dev run
// (`npm run dev`, node_modules/electron/dist/electron.exe) that showed a health reminder therefore
// made `Electron.lnk` with the installed app's AUMID, and Get-StartApps (one entry per AUMID) then
// listed the installed Forge Desk as "Electron" with the atom icon. So dev runs use their own AUMID,
// and the installed app removes such a stray shortcut on start.
import { basename } from 'node:path'

/** The installed app's AUMID; must match `appId` in electron-builder.yml. */
export const APP_USER_MODEL_ID = 'com.forgedesk.app'
/** Unpackaged runs (npm run dev, test launches) never share the installed app's identity. */
export const DEV_APP_USER_MODEL_ID = 'com.forgedesk.app.dev'

export function appUserModelIdFor(packaged: boolean): string {
  return packaged ? APP_USER_MODEL_ID : DEV_APP_USER_MODEL_ID
}

/** Start menu shortcut names Electron gives a dev run's toast shortcut (Programs\<name>). */
export const STRAY_SHORTCUT_NAMES = ['Electron.lnk']

/**
 * True for a Start menu shortcut that claims the installed app's AUMID but starts the stock
 * Electron binary (a leftover from a dev run). Only these are ever removed.
 */
export function isStrayDevShortcut(details: { target?: string; appUserModelId?: string }): boolean {
  if (details.appUserModelId !== APP_USER_MODEL_ID || !details.target) return false
  return basename(details.target.replace(/\\/g, '/')).toLowerCase() === 'electron.exe'
}

// Forge #222: Electron's first toast (the Health "Eat now" reminder, 15 s after start) rewrites the
// installer's `Programs\Forge Desk.lnk` with the AUMID and a toast activator but **no icon**, and the
// taskbar, which takes an AUMID window's icon from that Start menu shortcut, then showed a blank
// white page. The installed app repairs (or recreates) the shortcut, and also sets the window's
// relaunch icon so the taskbar button never depends on the shortcut.

/** The installed app's Start menu shortcut (Programs\<name>), as electron-builder names it. */
export const START_MENU_SHORTCUT_NAME = 'Forge Desk.lnk'

/** Shortcut fields as Electron's shell.readShortcutLink / writeShortcutLink use them. */
export interface ShortcutFields {
  target?: string
  cwd?: string
  args?: string
  description?: string
  icon?: string
  iconIndex?: number
  appUserModelId?: string
  toastActivatorClsid?: string
}

export type ShortcutRepair =
  | { operation: 'create'; options: ShortcutFields & { target: string }; reason: string }
  | { operation: 'update'; options: ShortcutFields & { target: string }; reason: string }

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

function dirOf(p: string): string {
  const s = p.replace(/\//g, '\\')
  const i = s.lastIndexOf('\\')
  return i > 0 ? s.slice(0, i) : s
}

/**
 * What to do with the installed app's Start menu shortcut, given what is there now (`null` = no
 * shortcut) and the running exe. Returns null when it is fine or not ours to touch:
 * - missing → create it (target/cwd = the exe, our AUMID, the exe's icon);
 * - ours (target = this exe) but without an icon, with an icon file `iconExists` says is gone, or
 *   with a different AUMID → update only the icon / AUMID (the toast activator and the rest stay);
 * - a shortcut with that name that starts something else (e.g. an older install folder) is left
 *   alone: the installer owns it.
 */
export function startMenuShortcutRepair(
  current: ShortcutFields | null,
  exePath: string,
  iconExists: (path: string) => boolean = () => true
): ShortcutRepair | null {
  if (!current) {
    return {
      operation: 'create',
      reason: 'missing',
      options: {
        target: exePath,
        cwd: dirOf(exePath),
        description: 'Forge Desk',
        icon: exePath,
        iconIndex: 0,
        appUserModelId: APP_USER_MODEL_ID
      }
    }
  }
  if (!current.target || !samePath(current.target, exePath)) return null
  const reasons: string[] = []
  // The target stays the shortcut's own (Electron's ShortcutDetails type requires one).
  const options: ShortcutFields & { target: string } = { target: current.target }
  if (!current.icon) reasons.push('no icon')
  else if (!iconExists(current.icon)) reasons.push('icon file missing')
  if (reasons.length) {
    options.icon = exePath
    options.iconIndex = 0
  }
  if (current.appUserModelId !== APP_USER_MODEL_ID) {
    reasons.push('wrong AppUserModelID')
    options.appUserModelId = APP_USER_MODEL_ID
  }
  return reasons.length ? { operation: 'update', reason: reasons.join(', '), options } : null
}

/**
 * Per-window taskbar identity (BrowserWindow.setAppDetails): the button's icon comes straight from
 * the exe's embedded icon, and pinning relaunches the installed exe, whatever the shortcut says.
 */
export function windowAppDetails(exePath: string): {
  appId: string
  appIconPath: string
  appIconIndex: number
  relaunchCommand: string
  relaunchDisplayName: string
} {
  return {
    appId: APP_USER_MODEL_ID,
    appIconPath: exePath,
    appIconIndex: 0,
    relaunchCommand: `"${exePath}"`,
    relaunchDisplayName: 'Forge Desk'
  }
}
