// Task worktrees (Forge #350): the path rule (inside the repo, `.worktrees/<slug>`), ignoring
// `.worktrees/` without touching tracked files, `queue.ts worktree add`, and the cleanup (merged +
// clean → removed and branch deleted; dirty → kept; unmerged / just created → untouched; a
// node_modules junction never followed; the merge worktree and the repo folder never touched; a
// session stop sweeping and noting a kept one on its task). Throwaway git repos only.
//   node scripts/worktrees-smoke.ts
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { TaskRepository, openDatabase } from '../src/shared/db/index.ts'
import {
  WORKTREES_DIR,
  addTaskWorktree,
  cleanupMergedWorktrees,
  describeCleanup,
  ensureWorktreesIgnored,
  isInRepoWorktrees,
  taskWorktreePath,
  worktreeSlug
} from '../src/shared/review/index.ts'
import { legacyMergeWorktreePath, mergeWorktreePath, migrateLegacyMergeWorktree, prepareMergeWorktree, prepareWorktreesFolder } from '../src/shared/review/git.ts'

Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com'
})

const root = mkdtempSync(join(tmpdir(), 'forge-worktrees-'))
const g = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8' }).trim()
const write = (dir: string, file: string, text: string): void => writeFileSync(join(dir, file), text)
const commitAll = (dir: string, msg: string): void => {
  g(dir, 'add', '-A')
  g(dir, 'commit', '-q', '-m', msg)
}
const branches = (dir: string): string[] => g(dir, 'branch', '--format=%(refname:short)').split(/\r?\n/).filter(Boolean).sort()

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

/** A repo with one commit on main (and optionally a .gitignore). */
function makeRepo(name: string, gitignore?: string): string {
  const dir = join(root, 'Coding', name)
  mkdirSync(dir, { recursive: true })
  g(dir, 'init', '-q', '-b', 'main')
  write(dir, 'a.txt', 'a\n')
  if (gitignore !== undefined) write(dir, '.gitignore', gitignore)
  commitAll(dir, 'init')
  return dir
}

/** A task branch with one commit, made in a worktree at `path`; merged into main (--no-ff) if asked. */
function branchWithCommit(repo: string, branch: string, path: string, merge: boolean): void {
  g(repo, 'worktree', 'add', '-q', '-b', branch, path, 'main')
  write(path, `${branch.replace(/\W/g, '_')}.txt`, 'work\n')
  commitAll(path, `work on ${branch}`)
  if (merge) g(repo, 'merge', '--no-ff', '-q', '-m', `merge ${branch}`, branch)
}

try {
  console.log('worktrees-smoke')

  await test('path rule: <repo>/.worktrees/<slug>, never the parent folder', () => {
    assert.equal(WORKTREES_DIR, '.worktrees')
    assert.equal(worktreeSlug('claude/task-350-worktrees-inside-repo'), 'task-350-worktrees-inside-repo')
    assert.equal(worktreeSlug(350), 'task-350')
    assert.equal(worktreeSlug('350'), 'task-350')
    assert.equal(worktreeSlug('feature/Some thing!'), 'feature-Some-thing')
    assert.equal(worktreeSlug('claude/../../evil'), 'evil')
    assert.throws(() => worktreeSlug('claude/..'), /can’t be used/)
    assert.throws(() => worktreeSlug('  '), /can’t be used/)
    const repo = resolve('E:/Coding/Hex_Arc')
    const p = taskWorktreePath(repo, 'claude/task-7-aim-bar')
    assert.equal(p, join(repo, '.worktrees', 'task-7-aim-bar'))
    assert.ok(isInRepoWorktrees(repo, p))
    assert.ok(!isInRepoWorktrees(repo, resolve('E:/Coding/Hex_Arc_dev')), 'a sibling folder is not inside the repo')
    assert.ok(!isInRepoWorktrees(repo, repo))
  })

  await test('ignoring .worktrees/: .gitignore that lists it is left alone; others get .git/info/exclude', () => {
    const fd = makeRepo('fd', 'node_modules/\n.worktrees/\n')
    const before = existsSync(join(fd, '.git', 'info', 'exclude')) ? readFileSync(join(fd, '.git', 'info', 'exclude'), 'utf8') : ''
    assert.deepEqual(ensureWorktreesIgnored(fd), { where: 'already' })
    const after = existsSync(join(fd, '.git', 'info', 'exclude')) ? readFileSync(join(fd, '.git', 'info', 'exclude'), 'utf8') : ''
    assert.equal(after, before)

    const other = makeRepo('other')
    assert.deepEqual(ensureWorktreesIgnored(other), { where: 'exclude' })
    assert.deepEqual(ensureWorktreesIgnored(other), { where: 'already' }, 'idempotent')
    const exclude = readFileSync(join(other, '.git', 'info', 'exclude'), 'utf8')
    assert.equal(exclude.split(/\r?\n/).filter((l) => l === '.worktrees/').length, 1)
    assert.equal(g(other, 'status', '--porcelain'), '', 'no tracked file changed')
  })

  await test('addTaskWorktree: new branch from main inside the repo; an existing branch; refuses an existing folder', () => {
    const repo = makeRepo('adder')
    const a = addTaskWorktree(repo, 'claude/task-1-first')
    assert.deepEqual(a, { path: join(g(repo, 'rev-parse', '--show-toplevel'), '.worktrees', 'task-1-first'), branch: 'claude/task-1-first', createdBranch: true, warnings: [] })
    assert.throws(() => addTaskWorktree(repo, 'forge-merge'), /reserved for the merge worktree/)
    assert.ok(existsSync(join(a.path, 'a.txt')))
    assert.equal(g(a.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'claude/task-1-first')
    assert.equal(g(repo, 'status', '--porcelain'), '', 'the repo folder stays clean (.worktrees ignored)')
    g(repo, 'branch', 'claude/task-2-existing')
    const b = addTaskWorktree(repo, 'claude/task-2-existing')
    assert.equal(b.createdBranch, false)
    assert.throws(() => addTaskWorktree(repo, 'claude/task-1-first'), /already exists/)
    assert.ok(!existsSync(join(root, 'Coding', 'adder_dev')), 'nothing next to the repo')
  })

  await test('Forge #353: .worktrees/ kept out of the repo’s tools (.gdignore for Godot, warnings for Vite / oxlint)', () => {
    const godot = makeRepo('godot')
    write(godot, 'project.godot', '[application]\n')
    commitAll(godot, 'godot project')
    const t = addTaskWorktree(godot, 'claude/task-1-g')
    assert.ok(existsSync(join(godot, '.worktrees', '.gdignore')), 'Godot never imports the worktrees')
    assert.deepEqual(t.warnings, [])
    assert.ok(existsSync(join(prepareMergeWorktree(godot, 'main'), 'project.godot')))
    assert.equal(g(godot, 'status', '--porcelain'), '')

    const web = makeRepo('web')
    write(web, 'vite.config.js', "export default { test: { setupFiles: ['./src/setupTests.js'] } }\n")
    write(web, '.oxlintrc.json', '{ "ignorePatterns": [".worktrees/**"] }\n')
    commitAll(web, 'configs')
    const w = prepareWorktreesFolder(web)
    assert.equal(w.gdignore, false)
    assert.ok(!existsSync(join(web, '.worktrees', '.gdignore')))
    assert.equal(w.warnings.length, 1, 'oxlint already ignores it')
    assert.match(w.warnings[0], /^vite\.config\.js: Vite \/ vitest would also scan \.worktrees\/.*test\.exclude/)
    write(web, 'vite.config.js', "export default { test: { exclude: ['**/node_modules/**', '**/.worktrees/**'] } }\n")
    assert.deepEqual(prepareWorktreesFolder(web).warnings, [])
    assert.equal(g(web, 'status', '--porcelain'), 'M vite.config.js', 'only the test’s own edit; nothing else touched')
  })

  await test('Forge #353: the merge worktree moves out of .git/ (clean → removed; dirty → kept, never used)', () => {
    const repo = makeRepo('mover', 'node_modules/\n')
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true })
    write(join(repo, 'node_modules', 'pkg'), 'index.js', 'keep me\n')
    const legacy = legacyMergeWorktreePath(repo)
    assert.equal(legacy, join(g(repo, 'rev-parse', '--absolute-git-dir'), 'forge-merge'))
    assert.equal(mergeWorktreePath(repo), join(repo, '.worktrees', 'forge-merge'))
    g(repo, 'worktree', 'add', '--detach', '-q', legacy, 'main')
    symlinkSync(join(repo, 'node_modules'), join(legacy, 'node_modules'), 'junction')
    const wt = prepareMergeWorktree(repo, 'main')
    assert.equal(wt, join(repo, '.worktrees', 'forge-merge'))
    assert.ok(!existsSync(legacy), 'the clean old one is removed')
    assert.equal(readFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'keep me\n', 'its junction was never followed')
    assert.ok(existsSync(join(wt, 'node_modules', 'pkg', 'index.js')), 'node_modules linked into the new one')
    assert.equal(migrateLegacyMergeWorktree(repo), '', 'nothing left to move')
    assert.equal(g(repo, 'status', '--porcelain'), '')

    const dirty = makeRepo('mover2')
    const old2 = legacyMergeWorktreePath(dirty)
    g(dirty, 'worktree', 'add', '--detach', '-q', old2, 'main')
    write(old2, 'stray.txt', 'x\n')
    const wt2 = prepareMergeWorktree(dirty, 'main')
    assert.equal(wt2, join(dirty, '.worktrees', 'forge-merge'))
    assert.ok(existsSync(join(old2, 'stray.txt')), 'an old one with changes is left alone')
    assert.match(migrateLegacyMergeWorktree(dirty), /kept the old merge worktree .*uncommitted changes/)
  })

  await test('queue.ts worktree add makes it inside the repo and prints it', () => {
    const repo = makeRepo('cli')
    const db = join(root, 'cli.db')
    const out = execFileSync(process.execPath, [resolve(import.meta.dirname, 'queue.ts'), 'worktree', 'add', 'claude/task-9-cli', '--repo', repo], {
      encoding: 'utf8',
      env: { ...process.env, FORGE_DESK_DB: db, FORGE_DESK_ALERTS: 'off', FORGE_DESK_NOTIFY_CMD: 'off' }
    })
    const j = JSON.parse(out.trim()) as { event: string; path: string; branch: string }
    assert.equal(j.event, 'worktree')
    assert.equal(resolve(j.path), resolve(repo, '.worktrees', 'task-9-cli'))
    assert.ok(existsSync(join(j.path, 'a.txt')))
    // and the brief tells task subagents to use it, with the placeholder filled in
    const brief = execFileSync(process.execPath, [resolve(import.meta.dirname, 'queue.ts'), 'brief'], {
      encoding: 'utf8',
      env: { ...process.env, FORGE_DESK_DB: db }
    })
    assert.ok(!brief.includes('{{FORGE_DESK}}'))
    assert.match(brief, /scripts\/queue\.ts worktree add <branch> --repo/)
    assert.match(brief, /never next to it/)
  })

  await test('cleanup: merged + clean → removed and branch deleted; dirty → kept; unmerged / just created → untouched', () => {
    const repo = makeRepo('clean', 'node_modules/\n')
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true })
    write(join(repo, 'node_modules', 'pkg'), 'index.js', 'keep me\n')
    const wt = (s: string): string => join(repo, '.worktrees', s)
    ensureWorktreesIgnored(repo)
    branchWithCommit(repo, 'claude/task-1-merged', wt('task-1-merged'), true)
    // a node_modules junction to the repo's own node_modules must never be followed
    symlinkSync(join(repo, 'node_modules'), join(wt('task-1-merged'), 'node_modules'), 'junction')
    assert.equal(g(wt('task-1-merged'), 'status', '--porcelain', '--untracked-files=all'), '', 'the junction is ignored')
    branchWithCommit(repo, 'claude/task-2-dirty', wt('task-2-dirty'), true)
    write(wt('task-2-dirty'), 'notes.txt', 'unsaved\n') // untracked work
    branchWithCommit(repo, 'claude/task-3-open', wt('task-3-open'), false)
    g(repo, 'worktree', 'add', '-q', '-b', 'claude/task-4-new', wt('task-4-new'), 'main') // just created
    // a legacy worktree next to the repo (the old Forge_Desk_dev style), merged and clean
    const legacy = join(root, 'Coding', 'clean_dev')
    branchWithCommit(repo, 'claude/task-5-legacy', legacy, true)
    // the merge worktree and the repo folder (on another branch) are never touched
    const mergeWt = prepareMergeWorktree(repo, 'main')
    g(repo, 'switch', '-q', '-c', 'claude/task-6-here')
    write(repo, 'here.txt', 'uncommitted in the repo folder\n')

    const c = cleanupMergedWorktrees(repo)
    assert.deepEqual(c.removed.map((w) => w.branch).sort(), ['claude/task-1-merged', 'claude/task-5-legacy'])
    assert.ok(!existsSync(wt('task-1-merged')))
    assert.ok(!existsSync(legacy))
    assert.equal(readFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'keep me\n', 'the junction’s target survives')
    assert.deepEqual(c.kept.map((k) => [k.branch, k.files]), [['claude/task-2-dirty', ['notes.txt']]])
    assert.ok(existsSync(join(wt('task-2-dirty'), 'notes.txt')), 'the dirty worktree is left alone')
    assert.deepEqual(c.branchesDeleted.sort(), ['claude/task-1-merged', 'claude/task-5-legacy'])
    assert.deepEqual(branches(repo), ['claude/task-2-dirty', 'claude/task-3-open', 'claude/task-4-new', 'claude/task-6-here', 'main'])
    assert.ok(existsSync(wt('task-3-open')) && existsSync(wt('task-4-new')))
    assert.ok(existsSync(mergeWt), 'the merge worktree stays')
    assert.equal(readFileSync(join(repo, 'here.txt'), 'utf8'), 'uncommitted in the repo folder\n')
    assert.equal(g(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'claude/task-6-here')
    assert.match(describeCleanup(c), /Kept worktree .*task-2-dirty.*uncommitted or untracked work: `notes\.txt`/)

    // once the work is saved (committed and merged), the next cleanup removes it too
    commitAll(wt('task-2-dirty'), 'save notes')
    g(repo, 'switch', '-q', 'main')
    rmSync(join(repo, 'here.txt'))
    g(repo, 'merge', '--no-ff', '-q', '-m', 'merge 2 again', 'claude/task-2-dirty')
    const c2 = cleanupMergedWorktrees(repo)
    assert.deepEqual(c2.removed.map((w) => w.branch), ['claude/task-2-dirty'])
    assert.deepEqual(c2.kept, [])
    assert.equal(cleanupMergedWorktrees(repo).removed.length, 0, 'idempotent')
  })

  await test('cleanup after a merge (branches): only that branch, also when it has no worktree', () => {
    const repo = makeRepo('after', '.worktrees/\n')
    branchWithCommit(repo, 'claude/task-1-a', join(repo, '.worktrees', 'task-1-a'), true)
    branchWithCommit(repo, 'claude/task-2-b', join(repo, '.worktrees', 'task-2-b'), true)
    g(repo, 'branch', 'claude/task-3-c', 'claude/task-1-a') // merged, no worktree
    const c = cleanupMergedWorktrees(repo, { base: 'main', branches: ['claude/task-1-a', 'claude/task-3-c'] })
    assert.deepEqual(c.removed.map((w) => w.branch), ['claude/task-1-a'])
    assert.deepEqual(c.branchesDeleted.sort(), ['claude/task-1-a', 'claude/task-3-c'])
    assert.ok(existsSync(join(repo, '.worktrees', 'task-2-b')), 'another merged worktree is left for the session sweep')
  })

  await test('queue.ts stop sweeps the session’s repos and notes a kept worktree on its task', () => {
    const repoPath = makeRepo('sweep', '.worktrees/\n')
    const dbPath = join(root, 'sweep.db')
    const db = openDatabase(dbPath)
    const tasks = new TaskRepository(db)
    const vision = tasks.createTask({ title: 'V', level: 'vision' })
    const project = tasks.createTask({ title: 'Sweep', level: 'project', parentId: vision.id, repoPath })
    const ms = tasks.createTask({ title: 'M', level: 'milestone', parentId: project.id })
    const kept = tasks.createTask({ title: 'Dirty one', level: 'task', parentId: ms.id })
    branchWithCommit(repoPath, 'claude/task-1-done', join(repoPath, '.worktrees', 'task-1-done'), true)
    const dirtyBranch = `claude/task-${kept.id}-dirty`
    branchWithCommit(repoPath, dirtyBranch, join(repoPath, '.worktrees', 'dirty'), true)
    write(join(repoPath, '.worktrees', 'dirty'), 'wip.txt', 'wip\n')
    tasks.queueStart(1)
    db.close()
    const env = { ...process.env, FORGE_DESK_DB: dbPath, FORGE_DESK_ALERTS: 'off', FORGE_DESK_NOTIFY_CMD: 'off' }
    const out = JSON.parse(
      execFileSync(process.execPath, [resolve(import.meta.dirname, 'queue.ts'), 'stop', 'test'], { encoding: 'utf8', env }).trim()
    ) as { event: string; worktrees: { removed: string[]; kept: string[]; branchesDeleted: string[] }[] }
    assert.equal(out.event, 'stopped')
    assert.equal(out.worktrees.length, 1)
    assert.deepEqual(out.worktrees[0].branchesDeleted, ['claude/task-1-done'])
    assert.equal(out.worktrees[0].kept.length, 1)
    assert.ok(!existsSync(join(repoPath, '.worktrees', 'task-1-done')))
    assert.ok(existsSync(join(repoPath, '.worktrees', 'dirty', 'wip.txt')))
    const db2 = openDatabase(dbPath)
    const notes = new TaskRepository(db2).listNotes(kept.id)
    db2.close()
    assert.match(notes.at(-1)!.text, /^Work queue stopped: Kept worktree .*dirty.*`wip\.txt`.*Remove it by hand/)
  })

  console.log(`worktrees-smoke: ${passed} passed`)
} finally {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // a worktree file may still be locked on Windows; the temp folder is cleaned up later
  }
}
