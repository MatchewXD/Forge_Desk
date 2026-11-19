// Git and shell helpers for the Review & Merge page. Node-only (node:child_process).
// Every git call is `git -C <repo> …` with an argument list (no shell). Nothing here pushes.
import { spawn, spawnSync } from 'node:child_process'
import type { ChangedFile, CommandRun } from './model.ts'

export interface GitResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
}

export function git(repo: string, args: string[]): GitResult {
  const r = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
    // Never wait on an editor or a credential prompt.
    env: { ...process.env, GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' }
  })
  if (r.error) return { ok: false, code: null, stdout: '', stderr: r.error.message }
  return { ok: r.status === 0, code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/** stdout of a git command that must succeed (trimmed); throws with git's message otherwise. */
export function gitOut(repo: string, args: string[]): string {
  const r = git(repo, args)
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`)
  return r.stdout.trim()
}

/** How a git command is shown to the user (the dialog and the output log). */
export function showGit(repo: string, args: string[]): string {
  const q = (a: string): string => (/[\s"'()#&|<>]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)
  return ['git', '-C', q(repo), ...args.map(q)].join(' ')
}

export function isGitRoot(repo: string): string | null {
  const r = git(repo, ['rev-parse', '--show-toplevel'])
  return r.ok ? r.stdout.trim() : null
}

export function branchExists(repo: string, branch: string): boolean {
  return git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok
}

/** Same rule as /next-task: origin/HEAD, else main, else master. */
export function baseBranch(repo: string): string | null {
  const r = git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (r.ok && r.stdout.trim()) {
    const name = r.stdout.trim().replace(/^origin\//, '')
    if (branchExists(repo, name)) return name
  }
  for (const name of ['main', 'master']) if (branchExists(repo, name)) return name
  return null
}

export function currentBranch(repo: string): string | null {
  const r = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const name = r.ok ? r.stdout.trim() : ''
  return name && name !== 'HEAD' ? name : null
}

/** Uncommitted changes (incl. untracked files), as paths. */
export function dirtyFiles(repo: string): string[] {
  const out = gitOut(repo, ['status', '--porcelain'])
  return out ? out.split(/\r?\n/).map((l) => l.slice(3)) : []
}

export function isAncestor(repo: string, a: string, b: string): boolean {
  return git(repo, ['merge-base', '--is-ancestor', a, b]).ok
}

export function shortHash(repo: string, ref: string): string | null {
  const r = git(repo, ['rev-parse', '--short', ref])
  return r.ok ? r.stdout.trim() : null
}

export function revCount(repo: string, range: string): number {
  const r = git(repo, ['rev-list', '--count', range])
  return r.ok ? Number(r.stdout.trim()) || 0 : 0
}

/** Files the branch changes relative to where it left the base (base...branch). */
export function changedFiles(repo: string, base: string, branch: string): ChangedFile[] {
  const out = gitOut(repo, ['diff', '--name-status', '-M', `${base}...${branch}`])
  if (!out) return []
  return out.split(/\r?\n/).map((line) => {
    const parts = line.split('\t')
    return { status: parts[0], path: parts.slice(1).join(' → ') }
  })
}

export function diffText(repo: string, base: string, branch: string): string {
  return gitOut(repo, ['diff', '-M', '--no-color', `${base}...${branch}`])
}

function branchesMergedInto(repo: string, ref: string, notIn: string): string[] {
  const out = gitOut(repo, ['branch', '--format=%(refname:short)', '--merged', ref, '--no-merged', notIn])
  return out ? out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : []
}

/**
 * Unmerged local branches the branch was built on: their tips are in `branch` but not in
 * `base`. Only the closest ones are kept (a branch already contained in another listed one is
 * dropped), and a branch pointing at the same commit as `branch` doesn't count.
 */
export function unmergedDependencies(repo: string, base: string, branch: string): string[] {
  const tip = gitOut(repo, ['rev-parse', branch])
  const deps = branchesMergedInto(repo, branch, base).filter(
    (b) => b !== branch && b !== base && gitOut(repo, ['rev-parse', b]) !== tip
  )
  const contained = new Set<string>()
  for (const d of deps) {
    for (const inner of branchesMergedInto(repo, d, base)) if (inner !== d) contained.add(inner)
  }
  return deps.filter((d) => !contained.has(d))
}

/** Files with unresolved conflicts during a merge. */
export function conflictedFiles(repo: string): string[] {
  const out = git(repo, ['diff', '--name-only', '--diff-filter=U']).stdout.trim()
  return out ? out.split(/\r?\n/) : []
}

export function mergeInProgress(repo: string): boolean {
  return git(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).ok
}

const OUTPUT_MAX = 200_000

/**
 * Run one shell command in `cwd` (a verification or follow-up command from the repo's own
 * files), capturing stdout+stderr. Resolves (never rejects) with the result.
 */
export function runCommand(command: string, cwd: string, timeoutMs = 20 * 60_000): Promise<CommandRun> {
  return new Promise((resolve) => {
    let output = ''
    const add = (chunk: Buffer | string): void => {
      output += chunk.toString()
      if (output.length > OUTPUT_MAX * 2) output = output.slice(-OUTPUT_MAX)
    }
    let child
    try {
      child = spawn(command, { cwd, shell: true, windowsHide: true, env: { ...process.env, FORCE_COLOR: '0' } })
    } catch (err) {
      resolve({ command, ok: false, exitCode: null, output: (err as Error).message })
      return
    }
    const timer = setTimeout(() => {
      add(`\n[stopped after ${Math.round(timeoutMs / 60_000)} min]\n`)
      child.kill()
    }, timeoutMs)
    child.stdout?.on('data', add)
    child.stderr?.on('data', add)
    child.on('error', (err) => add(`\n${err.message}\n`))
    child.on('close', (code) => {
      clearTimeout(timer)
      const trimmed = output.length > OUTPUT_MAX ? `…\n${output.slice(-OUTPUT_MAX)}` : output
      resolve({ command, ok: code === 0, exitCode: code, output: trimmed })
    })
  })
}
