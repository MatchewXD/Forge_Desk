// Git and shell helpers for the Review & Merge page. Node-only (node:child_process).
// Every git call is `git -C <repo> …` with an argument list (no shell). Nothing here pushes.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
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
 * Every unmerged local branch fully contained in `branch` (its tip is an ancestor of `branch`, not
 * of `base`), not only the closest ones (Forge #313: merging `branch` brings them all in).
 */
export function containedBranches(repo: string, base: string, branch: string): string[] {
  return branchesMergedInto(repo, branch, base).filter((b) => b !== branch && b !== base && isAncestor(repo, b, branch))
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

// ---------- the merge worktree (Forge #298, moved by #353) ----------
//
// Merges (the Review page's button and auto-merge) never check out the base branch in the repo
// folder, where the work queue may be busy on a task branch with uncommitted changes. They happen
// in a separate, detached worktree, so they work while the queue runs, and the base branch is only
// moved once the merge and every check passed. It lives at `<repo>/.worktrees/forge-merge` (the
// Forge #350 folder, ignored by git). It used to be `.git/forge-merge`, but Vite refuses to serve
// files under `.git/` (`server.fs.deny`), so a vitest suite with `environment: 'jsdom'` couldn't
// load its setupFiles there (Forge #353); an old one is moved on first use.

/** The repo's shared git folder (absolute). */
export function gitCommonDir(repo: string): string {
  const dir = gitOut(repo, ['rev-parse', '--git-common-dir'])
  return isAbsolute(dir) ? dir : resolve(repo, dir)
}

/** The folder inside each repo that holds its worktrees (task worktrees and the merge worktree). */
export const WORKTREES_DIR = '.worktrees'
/** The merge worktree's folder name inside `.worktrees/` (never used for a task worktree). */
export const MERGE_WORKTREE_NAME = 'forge-merge'

/** The repo's main folder (where `.git` is), also when `repo` is one of its worktrees. */
export function mainRepoRoot(repo: string): string {
  const common = gitCommonDir(repo)
  if (basename(common) === '.git') return dirname(common)
  // A `.git` file pointing elsewhere (e.g. a submodule): the repo's own top level.
  return gitOut(repo, ['rev-parse', '--show-toplevel'])
}

/** Where the merge worktree of `repo` lives: `<repo>/.worktrees/forge-merge` (never under `.git/`). */
export function mergeWorktreePath(repo: string): string {
  return join(mainRepoRoot(repo), WORKTREES_DIR, MERGE_WORKTREE_NAME)
}

/** Where it lived before Forge #353: `<git common dir>/forge-merge`. */
export function legacyMergeWorktreePath(repo: string): string {
  return join(gitCommonDir(repo), MERGE_WORKTREE_NAME)
}

/** Is `path` the merge worktree of `repo` (the current place or the pre-#353 one)? */
export function isMergeWorktree(repo: string, path: string): boolean {
  return samePathText(path, mergeWorktreePath(repo)) || samePathText(path, legacyMergeWorktreePath(repo))
}

/**
 * Make sure git ignores `.worktrees/` in `repo`. Already ignored (e.g. Forge Desk's .gitignore) →
 * nothing changes; otherwise the line goes into `<git common dir>/info/exclude` (never a tracked file).
 */
export function ensureWorktreesIgnored(repo: string): { where: 'already' | 'exclude' } {
  if (git(repo, ['check-ignore', '-q', `${WORKTREES_DIR}/x`]).ok) return { where: 'already' }
  const info = join(gitCommonDir(repo), 'info')
  mkdirSync(info, { recursive: true })
  const exclude = join(info, 'exclude')
  const text = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
  if (!text.split(/\r?\n/).some((l) => l.trim() === `${WORKTREES_DIR}/` || l.trim() === `/${WORKTREES_DIR}/`)) {
    appendFileSync(exclude, `${text && !text.endsWith('\n') ? '\n' : ''}# task worktrees (Forge Desk)\n${WORKTREES_DIR}/\n`)
  }
  return { where: 'exclude' }
}

const TOOL_CONFIGS: { files: string[]; tool: string; fix: string }[] = [
  {
    files: ['vitest.config.js', 'vitest.config.mjs', 'vitest.config.ts', 'vitest.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.mts'],
    tool: 'Vite / vitest',
    fix: "add '**/.worktrees/**' to test.exclude (keeping configDefaults.exclude) and to server.watch.ignored"
  },
  { files: ['jest.config.js', 'jest.config.mjs', 'jest.config.ts', 'jest.config.cjs'], tool: 'Jest', fix: "add '/.worktrees/' to testPathIgnorePatterns and modulePathIgnorePatterns" },
  { files: ['.oxlintrc.json'], tool: 'oxlint', fix: 'add ".worktrees/**" to ignorePatterns' },
  { files: ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.ts', 'eslint.config.cjs'], tool: 'ESLint', fix: "add '.worktrees/**' to the ignores" }
]

/**
 * Keep `<repo>/.worktrees/` out of the repo's own tools, which would otherwise see every worktree
 * a second time from the repo folder (Forge #353): git ignores it (`ensureWorktreesIgnored`), and a
 * Godot project (project.godot) gets `.worktrees/.gdignore` so the editor, export and tests never
 * import the worktrees' scenes and scripts. Tool configs that can't safely be edited from here
 * (Vite / vitest, Jest, oxlint, ESLint) and don't mention `.worktrees` yet come back as warnings.
 */
export function prepareWorktreesFolder(repo: string): { dir: string; gdignore: boolean; warnings: string[] } {
  const root = mainRepoRoot(repo)
  const dir = join(root, WORKTREES_DIR)
  ensureWorktreesIgnored(root)
  mkdirSync(dir, { recursive: true })
  let gdignore = false
  if (existsSync(join(root, 'project.godot'))) {
    const file = join(dir, '.gdignore')
    if (!existsSync(file)) writeFileSync(file, '')
    gdignore = true
  }
  const warnings: string[] = []
  for (const c of TOOL_CONFIGS) {
    for (const f of c.files) {
      let text: string
      try {
        text = readFileSync(join(root, f), 'utf8')
      } catch {
        continue
      }
      if (!text.includes(WORKTREES_DIR)) warnings.push(`${f}: ${c.tool} would also scan ${WORKTREES_DIR}/ from the repo folder; ${c.fix}`)
    }
  }
  return { dir, gdignore, warnings }
}

/**
 * Unlink symlinks / junctions at the top of a worktree (e.g. a node_modules junction to the repo's
 * own node_modules) so removing the worktree can never delete what they point at.
 */
export function unlinkTopLevelLinks(path: string): void {
  let names: string[] = []
  try {
    names = readdirSync(path)
  } catch {
    return
  }
  for (const name of names) {
    const p = join(path, name)
    try {
      if (!lstatSync(p).isSymbolicLink()) continue
    } catch {
      continue
    }
    try {
      unlinkSync(p)
    } catch {
      rmdirSync(p) // a directory symlink / junction on Windows
    }
  }
}

const normPath = (p: string): string => resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const samePathText = (a: string, b: string): boolean => normPath(a) === normPath(b)

export interface WorktreeInfo {
  path: string
  head: string | null
  /** Branch checked out there (short name), null when detached */
  branch: string | null
}

export function listWorktrees(repo: string): WorktreeInfo[] {
  const out = git(repo, ['worktree', 'list', '--porcelain']).stdout
  const list: WorktreeInfo[] = []
  let cur: WorktreeInfo | null = null
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9).trim(), head: null, branch: null }
      list.push(cur)
    } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5).trim()
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '')
  }
  return list
}

/** The folder where `branch` is checked out (not the merge worktree), or null. */
export function checkoutOf(repo: string, branch: string): string | null {
  return listWorktrees(repo).find((w) => w.branch === branch && !isMergeWorktree(repo, w.path))?.path ?? null
}

/**
 * Move a pre-#353 merge worktree out of `.git/` (Forge #353): a clean one is removed (its top-level
 * junctions unlinked first, so the repo's node_modules is never followed) and pruned; the caller
 * then makes the new one in `.worktrees/`. One with uncommitted work, or that git won't remove, is
 * left where it is (and never used again). Returns what happened, '' when there was none.
 */
export function migrateLegacyMergeWorktree(repo: string): string {
  const legacy = legacyMergeWorktreePath(repo)
  if (!listWorktrees(repo).some((w) => samePathText(w.path, legacy))) return ''
  if (!existsSync(legacy)) {
    git(repo, ['worktree', 'prune'])
    return `pruned the missing old merge worktree ${legacy}`
  }
  if (mergeInProgress(legacy)) git(legacy, ['merge', '--abort'])
  const status = git(legacy, ['status', '--porcelain', '--untracked-files=all'])
  if (!status.ok || status.stdout.trim()) return `kept the old merge worktree ${legacy}: it has uncommitted changes`
  unlinkTopLevelLinks(legacy)
  const r = git(repo, ['worktree', 'remove', legacy])
  if (!r.ok) return `kept the old merge worktree ${legacy}: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}`
  git(repo, ['worktree', 'prune'])
  return `removed the old merge worktree ${legacy}`
}

/**
 * A clean, detached merge worktree at `base`'s tip. Created on first use; afterwards any leftover
 * merge is aborted and tracked changes / untracked files are thrown away (only there; ignored build
 * caches stay). The repo's node_modules is linked in (junction) so its checks can run without an
 * install. Throws when the worktree can't be prepared (nothing in the repo folder is touched).
 */
export function prepareMergeWorktree(repo: string, base: string): string {
  const path = mergeWorktreePath(repo)
  migrateLegacyMergeWorktree(repo)
  prepareWorktreesFolder(repo)
  const registered = listWorktrees(repo).some((w) => samePathText(w.path, path))
  if (!registered) {
    git(repo, ['worktree', 'prune'])
    if (existsSync(path)) throw new Error(`${path} exists but isn’t a git worktree of ${repo}; move it away`)
    gitOut(repo, ['worktree', 'add', '--detach', '-q', path, base])
  } else {
    // Safety: only ever clean the merge worktree itself.
    if (!samePathText(gitCommonDir(path), gitCommonDir(repo)) || samePathText(path, repo)) {
      throw new Error(`${path} isn’t this repo’s merge worktree`)
    }
    if (mergeInProgress(path)) git(path, ['merge', '--abort'])
    if (git(path, ['rev-parse', '-q', '--verify', 'REVERT_HEAD']).ok) git(path, ['revert', '--abort'])
    gitOut(path, ['reset', '--hard', '-q'])
    gitOut(path, ['clean', '-fdq'])
    gitOut(path, ['checkout', '--detach', '-q', base])
  }
  const modules = join(repo, 'node_modules')
  const linked = join(path, 'node_modules')
  if (existsSync(modules) && !existsSync(linked)) {
    try {
      symlinkSync(modules, linked, 'junction')
    } catch {
      // Checks that need it will fail and say so.
    }
  }
  return path
}

/**
 * Move `branch` from `from` to `to` (a commit that contains `from`). Where the branch is checked
 * out (e.g. main in the repo folder), that checkout is fast-forwarded (`merge --ff-only`, which keeps
 * unrelated uncommitted changes and refuses to overwrite any); elsewhere the ref is updated with a
 * compare-and-swap (`update-ref <new> <old>`). Returns null on success, else why it didn't move.
 */
export function advanceBranch(repo: string, branch: string, from: string, to: string): string | null {
  const now = git(repo, ['rev-parse', `refs/heads/${branch}`]).stdout.trim()
  if (now !== from) return `${branch} moved while merging (now ${now.slice(0, 7)}); nothing was changed, try again`
  const checkout = checkoutOf(repo, branch)
  if (checkout) {
    const r = git(checkout, ['merge', '--ff-only', '-q', to])
    if (!r.ok) {
      return `${branch} is checked out in ${checkout} and couldn’t be fast-forwarded (${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}); nothing was changed`
    }
    return null
  }
  const r = git(repo, ['update-ref', '-m', 'Forge Desk merge', `refs/heads/${branch}`, to, from])
  return r.ok ? null : `couldn’t move ${branch}: ${(r.stderr || r.stdout).trim()}`
}

/**
 * Would merging `branch` into `base` conflict? Read-only (`git merge-tree --write-tree`, git ≥ 2.38).
 * Returns the conflicting files ([] = merges cleanly), or null when git can't tell.
 */
export function predictConflicts(repo: string, base: string, branch: string): string[] | null {
  const r = git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', base, branch])
  if (r.code === 0) return []
  if (r.code !== 1) return null
  const lines = r.stdout.split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean)
  return [...new Set(lines)]
}
