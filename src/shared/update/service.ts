// UpdateService (Forge #175): compares the running app's version with the Forge Desk checkout's
// base branch and, only when asked (the banner's button), runs `npm run dist` there and returns the
// installer it built. Node-only. It never pulls, pushes, switches branches or edits the checkout.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { baseBranch, currentBranch, dirtyFiles, git, isGitRoot } from '../review/git.ts'
import { installerFileName, type UpdateBuildResult, type UpdateStatus } from './model.ts'
import { packageVersion } from './package-version.ts'
import { isNewer } from './version.ts'

/** Where installers are built from unless FORGE_DESK_CHECKOUT says otherwise. */
export const DEFAULT_CHECKOUT = 'E:\\Coding\\Forge_Desk'

export interface UpdateServiceOptions {
  /** The running app's version (app.getVersion()) */
  installedVersion: string
  /** Default: FORGE_DESK_CHECKOUT, else DEFAULT_CHECKOUT */
  checkoutPath?: string
  /** False in a dev run: status() reports nothing available */
  enabled?: boolean
  /** Build command run in the checkout (default `npm run dist`) */
  command?: string
  /** Build timeout (default 30 min) */
  timeoutMs?: number
}

const OUTPUT_MAX = 400_000

export class UpdateService {
  readonly installedVersion: string
  readonly checkoutPath: string
  private readonly enabled: boolean
  private readonly command: string
  private readonly timeoutMs: number
  private building = false

  constructor(opts: UpdateServiceOptions) {
    this.installedVersion = opts.installedVersion
    this.checkoutPath = opts.checkoutPath ?? (process.env.FORGE_DESK_CHECKOUT || DEFAULT_CHECKOUT)
    this.enabled = opts.enabled ?? true
    this.command = opts.command ?? 'npm run dist'
    this.timeoutMs = opts.timeoutMs ?? 30 * 60_000
  }

  /** Read-only: the checkout's version on its base branch vs the running app. Never throws. */
  status(): UpdateStatus {
    const s: UpdateStatus = {
      enabled: this.enabled,
      installed: this.installedVersion,
      checkoutPath: this.checkoutPath,
      baseBranch: null,
      checkoutVersion: null,
      available: false,
      error: null,
      blockers: [],
      building: this.building,
      checkedAt: new Date().toISOString()
    }
    if (!this.enabled) return s
    const repo = this.checkoutPath
    if (!existsSync(repo)) return { ...s, error: `The Forge Desk checkout ${repo} doesn’t exist on this PC.` }
    if (!isGitRoot(repo)) return { ...s, error: `${repo} is not a git repo.` }
    try {
      s.baseBranch = baseBranch(repo)
      if (!s.baseBranch) return { ...s, error: `No base branch (origin/HEAD, main or master) in ${repo}.` }
      // The committed package.json on the base branch, whatever is checked out right now.
      const r = git(repo, ['show', `${s.baseBranch}:package.json`])
      s.checkoutVersion = r.ok ? packageVersion(r.stdout) : null
      if (!s.checkoutVersion) return { ...s, error: `No version in package.json on ${s.baseBranch}.` }
      s.available = isNewer(s.checkoutVersion, this.installedVersion)
      s.blockers = this.blockers(s.baseBranch)
    } catch (err) {
      s.error = (err as Error).message
    }
    return s
  }

  /** The build uses the checkout's working tree, so it must be the base branch with nothing uncommitted. */
  private blockers(base: string): string[] {
    const out: string[] = []
    const repo = this.checkoutPath
    const current = currentBranch(repo)
    if (current !== base) {
      out.push(`The checkout (${repo}) is on ${current ?? 'a detached HEAD'}, not ${base}. Switch it to ${base} first.`)
    }
    const dirty = dirtyFiles(repo)
    if (dirty.length) {
      out.push(`The checkout has uncommitted changes (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}).`)
    }
    if (existsSync(join(repo, 'package.json')) && !existsSync(join(repo, 'node_modules'))) {
      out.push(`The checkout has no node_modules; run npm install in ${repo} first.`)
    }
    return out
  }

  /**
   * Run the build command (`npm run dist`) in the checkout, streaming its output to `onOutput`,
   * then find the installer it wrote (dist/Forge-Desk-Setup-<version>.exe). Resolves, never rejects.
   */
  async build(onOutput: (chunk: string) => void = () => undefined): Promise<UpdateBuildResult> {
    const fail = (message: string, exitCode: number | null = null): UpdateBuildResult => ({
      ok: false,
      message,
      installer: null,
      exitCode
    })
    if (!this.enabled) return fail('Rebuilding is only offered in the installed app.')
    if (this.building) return fail('A rebuild is already running.')
    const s = this.status()
    if (s.error) return fail(s.error)
    if (s.blockers.length) return fail(s.blockers.join(' '))
    this.building = true
    try {
      const exitCode = await this.run(onOutput)
      if (exitCode !== 0) return fail(`${this.command} failed (exit ${exitCode ?? '?'}). Nothing was installed.`, exitCode)
      const version = packageVersion(readFileSync(join(this.checkoutPath, 'package.json'), 'utf8'))
      const installer = version ? join(this.checkoutPath, 'dist', installerFileName(version)) : null
      if (!installer || !existsSync(installer)) {
        return fail(`The build finished but ${installer ?? 'the installer'} wasn’t found.`, exitCode)
      }
      return { ok: true, message: `Built ${installerFileName(version!)}.`, installer, exitCode }
    } finally {
      this.building = false
    }
  }

  private run(onOutput: (chunk: string) => void): Promise<number | null> {
    return new Promise((resolve) => {
      let sent = 0
      const emit = (chunk: Buffer | string): void => {
        const text = chunk.toString()
        if (sent > OUTPUT_MAX) return
        sent += text.length
        onOutput(text)
      }
      emit(`> ${this.command}  (in ${this.checkoutPath})\n`)
      let child
      try {
        child = spawn(this.command, {
          cwd: this.checkoutPath,
          shell: true,
          windowsHide: true,
          env: { ...process.env, FORCE_COLOR: '0' }
        })
      } catch (err) {
        emit(`${(err as Error).message}\n`)
        resolve(null)
        return
      }
      const timer = setTimeout(() => {
        emit(`\n[stopped after ${Math.round(this.timeoutMs / 60_000)} min]\n`)
        child.kill()
      }, this.timeoutMs)
      child.stdout?.on('data', emit)
      child.stderr?.on('data', emit)
      child.on('error', (err) => emit(`\n${err.message}\n`))
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve(code)
      })
    })
  }
}
