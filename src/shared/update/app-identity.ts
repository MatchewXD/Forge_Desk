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
