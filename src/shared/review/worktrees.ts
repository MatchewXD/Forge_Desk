// Task worktrees (Forge #350). Node-only (node:fs, node:child_process via git.ts).
//
// Rule: a worktree for a task lives INSIDE its own repo, at `<repo>/.worktrees/<branch slug>`, never
// in the repo's parent folder (E:\Coding\Forge_Desk_dev, _dev2, … confused Matt). `.worktrees/` is
// ignored: Forge Desk's .gitignore lists it; in other repos the first worktree adds it to
// `.git/info/exclude`, so their history stays clean.
//
// Cleanup: once a branch is merged into the base branch its worktree is removed (only when it has no
// uncommitted or untracked work; a dirty one is kept and reported) and the merged branch is deleted
// (`git branch -d`; never forced). ReviewService.merge runs it after every merge (Review page and
// auto-merge), and `queue.ts stop` / a runner reaching its end runs it for the repos it works on.
// The merge worktree (`.git/forge-merge`) and the repo folder itself are never touched.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { baseBranch, branchExists, git, gitCommonDir, gitOut, isAncestor, listWorktrees, mergeWorktreePath } from './git.ts'

/** The folder inside each repo that holds its task worktrees. */
export const WORKTREES_DIR = '.worktrees'

const normPath = (p: string): string => resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/**
 * The folder name for a task or branch: `claude/task-350-foo` → `task-350-foo`, `350` → `task-350`.
 * Only letters, digits, `.`, `_` and `-`; never empty, never `.`/`..`.
 */
export function worktreeSlug(name: string | number): string {
  const raw = String(name).trim()
  if (/^\d+$/.test(raw)) return `task-${raw}`
  const slug = raw
    .replace(/^claude\//, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80)
    .replace(/[-.]+$/g, '')
  if (!slug) throw new Error(`“${raw}” can’t be used as a worktree name`)
  return slug
}

/** Where the worktree for `name` (a branch or task id) lives: `<repo>/.worktrees/<slug>`. */
export function taskWorktreePath(repo: string, name: string | number): string {
  return join(resolve(repo), WORKTREES_DIR, worktreeSlug(name))
}

/** Is `path` inside `<repo>/.worktrees/`? */
export function isInRepoWorktrees(repo: string, path: string): boolean {
  const dir = normPath(join(repo, WORKTREES_DIR))
  return normPath(path).startsWith(`${dir}/`)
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

/**
 * Create the worktree for `branch` at `<repo>/.worktrees/<slug>`: an existing branch is checked out
 * there, a new one is made from `base` (default the repo's base branch). Refuses when the folder
 * already exists.
 */
export function addTaskWorktree(repo: string, branch: string, base?: string): { path: string; branch: string; createdBranch: boolean } {
  const root = gitOut(repo, ['rev-parse', '--show-toplevel'])
  const path = taskWorktreePath(root, branch)
  if (existsSync(path)) throw new Error(`${path} already exists`)
  ensureWorktreesIgnored(root)
  if (branchExists(root, branch)) {
    gitOut(root, ['worktree', 'add', '-q', path, branch])
    return { path, branch, createdBranch: false }
  }
  const from = base ?? baseBranch(root)
  if (!from) throw new Error(`${root} has no base branch (origin/HEAD, main or master)`)
  gitOut(root, ['worktree', 'add', '-q', '-b', branch, path, from])
  return { path, branch, createdBranch: true }
}

export interface WorktreeCleanup {
  /** Worktrees removed (their branch was merged and they were clean) */
  removed: { path: string; branch: string }[]
  /** Worktrees left alone although their branch was merged, and why (e.g. uncommitted files) */
  kept: { path: string; branch: string; reason: string; files: string[] }[]
  /** Merged local branches deleted */
  branchesDeleted: string[]
}

/** Uncommitted and untracked files in a worktree (ignored ones don't count). */
export function worktreeChanges(path: string): string[] {
  const r = git(path, ['status', '--porcelain', '--untracked-files=all'])
  if (!r.ok) return [`(git status failed: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]})`]
  return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3))
}

/** `branch` has commits of its own and all of them are in `base`. */
export function isMergedBranch(repo: string, base: string, branch: string): boolean {
  const tip = git(repo, ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`]).stdout.trim()
  const baseTip = git(repo, ['rev-parse', '-q', '--verify', `refs/heads/${base}^{commit}`]).stdout.trim()
  // Same commit as the base = just created, nothing merged yet: leave it.
  if (!tip || !baseTip || tip === baseTip) return false
  if (!isAncestor(repo, tip, baseTip)) return false
  // A tip on the base's own first-parent line has no commits of its own (a branch made from an older
  // base, maybe about to be worked on): not "merged". Merges are --no-ff, so merged work is never there.
  const line = git(repo, ['rev-list', '--first-parent', baseTip]).stdout
  return !line.split(/\r?\n/).includes(tip)
}

/**
 * Delete a branch that is merged into `base`. `git branch -d` (never -D); when the repo folder has
 * another branch checked out, `-d` compares with that one, so a branch verified merged into `base`
 * is removed with a compare-and-swap `update-ref -d` instead. Returns null when deleted, else why not.
 */
export function deleteMergedBranch(repo: string, base: string, branch: string): string | null {
  if (branch === base) return 'it is the base branch'
  if (!isMergedBranch(repo, base, branch)) return `it isn’t merged into ${base}`
  const at = listWorktrees(repo).find((w) => w.branch === branch)
  if (at) return `it is checked out in ${at.path}`
  const tip = gitOut(repo, ['rev-parse', `refs/heads/${branch}`])
  if (git(repo, ['branch', '-d', branch]).ok) return null
  const r = git(repo, ['update-ref', '-d', `refs/heads/${branch}`, tip])
  return r.ok ? null : (r.stderr || r.stdout).trim() || 'git refused'
}

/**
 * Unlink symlinks / junctions at the top of a worktree (e.g. a node_modules junction to the repo's
 * own node_modules) so removing the worktree can never delete what they point at.
 */
function unlinkTopLevelLinks(path: string): void {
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

/**
 * Remove the worktrees of `repo` whose branch is merged into `base` (default the repo's base branch)
 * and have no uncommitted or untracked work, then delete those merged branches and `git worktree
 * prune`. `branches` limits it to those branches (after a merge: the merged one); then a merged
 * branch that has no worktree is deleted too. A dirty worktree is kept and listed in `kept`.
 * Never touches the repo folder itself, the merge worktree, detached worktrees or unmerged branches.
 */
export function cleanupMergedWorktrees(repo: string, opts: { base?: string; branches?: string[] } = {}): WorktreeCleanup {
  const out: WorktreeCleanup = { removed: [], kept: [], branchesDeleted: [] }
  const base = opts.base ?? baseBranch(repo)
  if (!base) return out
  git(repo, ['worktree', 'prune'])
  const only = opts.branches ? new Set(opts.branches) : null
  const merge = normPath(mergeWorktreePath(repo))
  const [main, ...linked] = listWorktrees(repo)
  const toDelete = new Set<string>()
  for (const w of linked) {
    if (!w.branch || normPath(w.path) === merge || (main && normPath(w.path) === normPath(main.path))) continue
    if (only && !only.has(w.branch)) continue
    if (w.branch === base || !isMergedBranch(repo, base, w.branch)) continue
    if (existsSync(w.path)) {
      const files = worktreeChanges(w.path)
      if (files.length) {
        out.kept.push({ path: w.path, branch: w.branch, reason: 'it has uncommitted or untracked work', files })
        continue
      }
      unlinkTopLevelLinks(w.path)
      const r = git(repo, ['worktree', 'remove', w.path])
      if (!r.ok) {
        out.kept.push({ path: w.path, branch: w.branch, reason: `git worktree remove failed: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}`, files: [] })
        continue
      }
    }
    out.removed.push({ path: w.path, branch: w.branch })
    toDelete.add(w.branch)
  }
  git(repo, ['worktree', 'prune'])
  for (const b of only ?? []) if (b !== base) toDelete.add(b)
  for (const b of toDelete) {
    if (!branchExists(repo, b)) continue
    if (!deleteMergedBranch(repo, base, b)) out.branchesDeleted.push(b)
  }
  return out
}

/** One line for a note: what the cleanup did ('' when it did nothing). */
export function describeCleanup(c: WorktreeCleanup): string {
  const parts: string[] = []
  if (c.removed.length) parts.push(`Removed worktree${c.removed.length > 1 ? 's' : ''} ${c.removed.map((w) => `\`${w.path}\``).join(', ')}.`)
  if (c.branchesDeleted.length) parts.push(`Deleted merged branch${c.branchesDeleted.length > 1 ? 'es' : ''} ${c.branchesDeleted.map((b) => `\`${b}\``).join(', ')}.`)
  for (const k of c.kept) {
    const files = k.files.length ? `: ${k.files.slice(0, 10).map((f) => `\`${f}\``).join(', ')}${k.files.length > 10 ? ', …' : ''}` : ''
    parts.push(`Kept worktree \`${k.path}\` (\`${k.branch}\`, merged) because ${k.reason}${files}.`)
  }
  return parts.join(' ')
}
