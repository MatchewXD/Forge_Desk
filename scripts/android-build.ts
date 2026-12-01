// The Android APK build (Forge #359): the pure / filesystem-light parts of scripts/android-apk.ts, so
// test:mobile can check them without a JDK or the Android SDK. Where the tools are looked for, the
// one-time install steps, where the signing key lives and what the APK is called.
import { join } from 'node:path'

/** The release key's alias inside the keystore. */
export const KEY_ALIAS = 'forge-desk'
/** Windows Credential Manager entry with the keystore password (never in a file, never in git). */
export const KEYSTORE_CRED_TARGET = 'ForgeDesk/AndroidKeystorePassword'

export interface Env {
  [k: string]: string | undefined
}

/**
 * Where the signing keystore lives: FORGE_ANDROID_KEYSTORE, else next to the Forge Desk database
 * (%APPDATA%\ForgeDesk\android-signing\forge-desk-release.p12), outside the repo so `git clean` or a
 * fresh clone can never remove it, and git-ignored anyway (*.p12, android-signing/).
 */
export function keystorePath(env: Env): string {
  if (env.FORGE_ANDROID_KEYSTORE) return env.FORGE_ANDROID_KEYSTORE
  const appData = env.APPDATA || join(env.USERPROFILE || env.HOME || '.', 'AppData', 'Roaming')
  return join(appData, 'ForgeDesk', 'android-signing', 'forge-desk-release.p12')
}

const exe = (name: string, win: boolean): string => (win ? `${name}.exe` : name)

/** A JDK (17 or newer): JAVA_HOME, else the one Android Studio ships (jbr), else null. */
export function findJdk(env: Env, exists: (p: string) => boolean, win = true): string | null {
  const candidates = [
    env.JAVA_HOME,
    env.ProgramFiles && join(env.ProgramFiles, 'Android', 'Android Studio', 'jbr'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'Android Studio', 'jbr')
  ].filter((p): p is string => !!p)
  return candidates.find((p) => exists(join(p, 'bin', exe('java', win))) && exists(join(p, 'bin', exe('keytool', win)))) ?? null
}

/** The Android SDK: ANDROID_HOME, ANDROID_SDK_ROOT, else Android Studio's default folder, else null. */
export function findSdk(env: Env, exists: (p: string) => boolean): string | null {
  const candidates = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Android', 'Sdk')].filter((p): p is string => !!p)
  return candidates.find((p) => exists(join(p, 'platforms')) || exists(join(p, 'platform-tools'))) ?? null
}

/** What to install once, in plain steps, for whatever is missing. Empty = nothing missing. */
export function installSteps(missing: { jdk: boolean; sdk: boolean }): string[] {
  if (!missing.jdk && !missing.sdk) return []
  return [
    'One-time setup for building the Android app on this PC (about 15 minutes, ~5 GB):',
    '1. Download Android Studio from https://developer.android.com/studio and run the installer with the default options.',
    '2. Start Android Studio once and finish its Setup Wizard (Standard): it downloads the Android SDK into %LOCALAPPDATA%\\Android\\Sdk. Then close it.',
    '   (Android Studio brings its own Java (JDK) in "C:\\Program Files\\Android\\Android Studio\\jbr"; nothing else to install.)',
    '3. Run this command again. If you put the SDK or Java somewhere else, set ANDROID_HOME / JAVA_HOME to those folders.'
  ]
}

/** android/local.properties (git-ignored): Gradle's pointer to the SDK. */
export function localProperties(sdk: string): string {
  return `sdk.dir=${sdk.replace(/\\/g, '\\\\').replace(/:/g, '\\:')}\n`
}

export const apkFileName = (version: string): string => `Forge-Desk-${version}.apk`
export const releaseTag = (version: string): string => `android-v${version}`

/** keytool arguments for a new release key; the password only through the environment variable named. */
export function keytoolArgs(path: string, passwordEnv: string): string[] {
  return [
    '-genkeypair',
    '-keystore', path,
    '-storetype', 'PKCS12',
    '-alias', KEY_ALIAS,
    '-keyalg', 'RSA',
    '-keysize', '4096',
    '-validity', '36500',
    '-dname', 'CN=Forge Desk, O=Together Forge',
    `-storepass:env`, passwordEnv,
    `-keypass:env`, passwordEnv
  ]
}

/** What to do with a finished APK (printed after the build). */
export function publishSteps(version: string, apk: string): string[] {
  return [
    `Built ${apk}`,
    'To install it on the phone, and so installed apps see "new version available":',
    `1. GitHub › Forge_Desk › Releases › Draft a new release. Tag: ${releaseTag(version)} (create it on publish), title: Forge Desk ${version} (Android).`,
    `2. Drag ${apkFileName(version)} into the release's files, press Publish release.`,
    '3. On the phone: the app shows "Forge Desk ' + version + ' is available · Download" within a few hours (or at its next start); first install: README › Android app.'
  ]
}
