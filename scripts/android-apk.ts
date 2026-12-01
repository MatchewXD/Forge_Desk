// The Android app (Forge #359): build the signed release APK on this PC.
//   npm run android:apk                  build dist/android/Forge-Desk-<version>.apk (signed)
//   npm run android:apk -- status        JDK, Android SDK, keystore, password stored?
//   npm run android:apk -- keystore      make the release signing key, once (refuses to replace one)
//   npm run android:apk -- backup <dir>  copy the keystore to <dir> and print its password once, for a
//                                        password manager (losing either = reinstall instead of update)
//   npm run android:apk -- password      restore: store the keystore password (pasted / piped on stdin)
// The keystore file lives outside the repo (scripts/android-build.ts keystorePath(), git-ignored too) and
// its password only in Windows Credential Manager ("ForgeDesk/AndroidKeystorePassword"); the password
// reaches keytool and Gradle only through environment variables, never a command line or a file.
// Needs a JDK and the Android SDK (Android Studio brings both); without them it prints the one-time
// install steps. The web part is the same phone app (`vite build --mode android`), wrapped by Capacitor.
import { spawnSync, type SpawnSyncOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { WindowsCredentialStore } from '../src/shared/db/watch-keystore.ts'
import { KEYSTORE_CRED_TARGET, apkFileName, findJdk, findSdk, installSteps, keystorePath, keytoolArgs, localProperties, publishSteps } from './android-build.ts'

const repo = resolve(import.meta.dirname, '..')
const win = process.platform === 'win32'
const env = process.env
const version = (JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { version: string }).version
const store = new WindowsCredentialStore(env.FORGE_ANDROID_CRED_TARGET || KEYSTORE_CRED_TARGET, 'Forge Desk Android signing keystore password')
const ks = keystorePath(env)

class Stop extends Error {}

function run(cmd: string, args: string[], opts: SpawnSyncOptions = {}): void {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: repo, shell: false, ...opts })
  if (r.error) throw new Stop(`${basename(cmd)} could not start: ${r.error.message}`)
  if (r.status !== 0) throw new Stop(`${basename(cmd)} ${args[0] ?? ''} failed (exit ${r.status}).`)
}

async function password(): Promise<string | null> {
  if (!win) return null
  try {
    return await store.get()
  } catch {
    return null
  }
}

function tools(): { jdk: string; sdk: string } {
  const jdk = findJdk(env, existsSync, win)
  const sdk = findSdk(env, existsSync)
  const steps = installSteps({ jdk: !jdk, sdk: !sdk })
  if (steps.length) throw new Stop([`Missing: ${[!jdk && 'Java (JDK 17+)', !sdk && 'the Android SDK'].filter(Boolean).join(' and ')}.`, ...steps].join('\n'))
  return { jdk: jdk!, sdk: sdk! }
}

async function status(): Promise<void> {
  console.log(`Version:            ${version}`)
  console.log(`Java (JDK):         ${findJdk(env, existsSync, win) ?? 'not found'}`)
  console.log(`Android SDK:        ${findSdk(env, existsSync) ?? 'not found'}`)
  console.log(`Keystore:           ${ks} (${existsSync(ks) ? 'present' : 'missing: npm run android:apk -- keystore'})`)
  console.log(`Password stored:    ${(await password()) ? 'yes' : 'no'} (Credential Manager "${KEYSTORE_CRED_TARGET}")`)
}

async function makeKeystore(): Promise<void> {
  if (!win) throw new Stop('Credential Manager is Windows only.')
  if (existsSync(ks)) throw new Stop(`A keystore already exists at ${ks}. It is never replaced: a new key means the phone must uninstall the app first.`)
  if (await password()) throw new Stop(`Credential Manager already has "${KEYSTORE_CRED_TARGET}" but there is no keystore at ${ks}. Restore the keystore from your backup (or set FORGE_ANDROID_KEYSTORE to it) instead of making a new one.`)
  const { jdk } = tools()
  const pw = randomBytes(24).toString('base64url')
  mkdirSync(dirname(ks), { recursive: true })
  await store.set(pw)
  try {
    run(join(jdk, 'bin', win ? 'keytool.exe' : 'keytool'), keytoolArgs(ks, 'FORGE_ANDROID_KEYSTORE_PASSWORD'), { env: { ...env, FORGE_ANDROID_KEYSTORE_PASSWORD: pw } })
  } catch (err) {
    await store.delete().catch(() => undefined)
    throw err
  }
  console.log(`Made the release key: ${ks}`)
  console.log(`Its password is in Windows Credential Manager ("${KEYSTORE_CRED_TARGET}").`)
  console.log('Back both up now: npm run android:apk -- backup <folder on a USB stick or cloud drive>')
}

async function backup(dir: string | undefined): Promise<void> {
  if (!dir) throw new Stop('Say where: npm run android:apk -- backup <folder>')
  const pw = await password()
  if (!existsSync(ks) || !pw) throw new Stop('No keystore / password to back up yet (npm run android:apk -- keystore).')
  mkdirSync(dir, { recursive: true })
  const to = join(dir, basename(ks))
  copyFileSync(ks, to)
  console.log(`Copied the keystore to ${to}`)
  console.log(`Keystore password (save it in your password manager as "Forge Desk Android keystore"; not printed again): ${pw}`)
}

async function restorePassword(): Promise<void> {
  if (!win) throw new Stop('Credential Manager is Windows only.')
  if (process.stdin.isTTY) console.log('Paste the keystore password and press Enter:')
  const pw = await new Promise<string>((done) => {
    let buf = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (c: string) => {
      buf += c
      if (buf.includes('\n')) {
        process.stdin.pause()
        done(buf)
      }
    })
    process.stdin.on('end', () => done(buf))
  })
  const value = pw.split(/\r?\n/)[0].trim()
  if (!value) throw new Stop('No password given; nothing stored.')
  await store.set(value)
  console.log(`Stored in Windows Credential Manager as "${KEYSTORE_CRED_TARGET}".`)
}

async function build(): Promise<void> {
  const { jdk, sdk } = tools()
  const pw = await password()
  if (!existsSync(ks) || !pw) throw new Stop(`No signing key yet. Run once: npm run android:apk -- keystore\n(keystore: ${ks})`)
  if (!existsSync(join(repo, '.env.local'))) console.warn('Note: no .env.local, so the app will ask for the Supabase Project URL + publishable key on first start.')
  const npx = win ? 'npx.cmd' : 'npx'
  run(process.execPath, [join(repo, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'vite.mobile.config.mts', '--mode', 'android'])
  run(npx, ['cap', 'sync', 'android'], { shell: win })
  writeFileSync(join(repo, 'android', 'local.properties'), localProperties(sdk))
  const gradleEnv = { ...env, JAVA_HOME: jdk, ANDROID_HOME: sdk, FORGE_ANDROID_KEYSTORE: ks, FORGE_ANDROID_KEYSTORE_PASSWORD: pw }
  const gradlew = join(repo, 'android', win ? 'gradlew.bat' : 'gradlew')
  run(gradlew, ['assembleRelease', '--no-daemon'], { cwd: join(repo, 'android'), env: gradleEnv, shell: win })
  const built = join(repo, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
  if (!existsSync(built)) throw new Stop(`Gradle finished but ${built} is missing (unsigned? check the keystore).`)
  const outDir = join(repo, 'dist', 'android')
  mkdirSync(outDir, { recursive: true })
  const out = join(outDir, apkFileName(version))
  copyFileSync(built, out)
  console.log(publishSteps(version, out).join('\n'))
}

const [cmd = 'build', ...rest] = process.argv.slice(2)
try {
  if (cmd === 'status') await status()
  else if (cmd === 'keystore') await makeKeystore()
  else if (cmd === 'backup') await backup(rest[0])
  else if (cmd === 'password') await restorePassword()
  else if (cmd === 'build') await build()
  else throw new Stop(`Unknown command "${cmd}". Use: build (default), status, keystore, backup <folder>, password.`)
} catch (err) {
  console.error(err instanceof Stop ? err.message : err)
  process.exitCode = 1
}
