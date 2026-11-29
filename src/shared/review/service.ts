// ReviewService: the Review & Merge page's rules (Forge #160). Lists items in Review with their
// hand-back reports, inspects their branches, and merges one only when asked to (by the user's
// click in the app). Node-only. It never pushes.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TaskError, normalizeRepoPath, type TaskRepository } from '../db/repository.ts'
import type { Assignee, Task } from '../db/model.ts'
import {
  REVIEW_DIFF_MAX_CHARS,
  type CommandRun,
  type MergePlan,
  type MergeState,
  type MergeResult,
  type ReviewBranchStatus,
  type ReviewDiff,
  type ReviewItem
} from './model.ts'
import { latestReport, startedBranch, verificationCommands } from './report.ts'
import { cleanupMergedWorktrees, describeCleanup } from './worktrees.ts'
import { bumpRepoVersion, planVersionBump } from '../update/package-version.ts'
import type { VersionBump } from '../update/model.ts'
import { AUTO_FIX_TITLE_PREFIX, autoFixOrigin, type AutoMergeEntry, type AutoMergeRunning } from './policy.ts'
import {
  advanceBranch,
  baseBranch,
  branchExists,
  changedFiles,
  conflictedFiles,
  currentBranch,
  diffText,
  dirtyFiles,
  git,
  gitOut,
  isAncestor,
  isGitRoot,
  mergeInProgress,
  mergeWorktreePath,
  predictConflicts,
  prepareMergeWorktree,
  revCount,
  runCommand,
  shortHash,
  showGit,
  unmergedDependencies
} from './git.ts'

/** How a merge is made: by Matt's click on the Review page, or by the auto-merge pipeline (Forge #207). */
export interface MergeOptions {
  /** The auto-merge pipeline: it *is* the work queue, so the queue-busy check is skipped, the note says
   * "auto-merge", and the task is left in Review (the pipeline completes it after its own steps). */
  auto?: boolean
  /** Run from the merge queue (Forge #325): the queue keeps merges in a repo one at a time, so a
   * pipeline busy in this repo (reviewing, waiting its turn) doesn't refuse the merge. */
  queued?: boolean
  /** Called with what the merge is doing now ("merging", "running <check>", …) */
  onProgress?: (step: string) => void
}

export interface ReviewServiceOptions {
  /** The auto-merge pipeline running right now in a repo (another process), if any: merging there waits. */
  autoMergeRunning?: (repoPath: string) => AutoMergeRunning | null
  /** The auto-merge log, newest first (for "Waiting for Matt: <reason>" on the Review page) */
  autoMergeLog?: () => AutoMergeEntry[]
}

export class ReviewService {
  private readonly repo: TaskRepository
  private readonly autoMergeRunning: (repoPath: string) => AutoMergeRunning | null
  private readonly autoMergeLog: () => AutoMergeEntry[]
  /** Repos with a merge (or follow-up command) running right now */
  private readonly busy = new Set<string>()

  constructor(repo: TaskRepository, opts: ReviewServiceOptions = {}) {
    this.repo = repo
    this.autoMergeRunning = opts.autoMergeRunning ?? (() => null)
    this.autoMergeLog = opts.autoMergeLog ?? (() => [])
  }

  // ---------- reading ----------

  /** Every item in Review, newest first, with its project, repo, branch and latest report. */
  listItems(): ReviewItem[] {
    const items = this.repo.listTasks({ status: 'review' }).map((task) => this.item(task))
    return items.sort((a, b) => b.sortAt.localeCompare(a.sortAt) || b.task.id - a.task.id)
  }

  item(taskOrId: Task | number): ReviewItem {
    const task = typeof taskOrId === 'number' ? this.requireTask(taskOrId) : taskOrId
    const ancestors = this.repo.getAncestors(task.id)
    const project = task.level === 'project' ? task : (ancestors.find((a) => a.level === 'project') ?? null)
    const below = project ? ancestors.slice(ancestors.indexOf(project) + 1) : ancestors
    const notes = this.repo.listNotes(task.id)
    const report = latestReport(notes)
    const sortAt = report && report.createdAt > task.updatedAt ? report.createdAt : task.updatedAt
    return {
      task,
      project,
      path: below.filter((a) => a.id !== task.id).map((a) => a.title),
      repoPath: project?.repoPath ?? report?.repo ?? null,
      branch: report?.branch ?? startedBranch(notes),
      report,
      sortAt
    }
  }

  /** Why the work queue blocks merging in `repoPath` right now (a lane is working on a task there; Forge #310: any lane), or null. */
  queueBusy(repoPath: string): string | null {
    const lanes = this.repo.getQueueStatus().lanes ?? []
    for (const q of lanes) {
      if (!q.alive || q.status !== 'running' || q.currentTaskId == null) continue
      const current = this.repo.getTask(q.currentTaskId)
      if (!current) continue
      const project = current.level === 'project' ? current : this.repo.getAncestors(current.id).find((a) => a.level === 'project')
      if (!project?.repoPath || normalizeRepoPath(project.repoPath) !== normalizeRepoPath(repoPath)) continue
      return `the work queue is working on #${current.id} “${current.title}” in this repo; wait until it finishes`
    }
    return null
  }

  /** Verification commands from the repo's CLAUDE.md (empty if there is none or it names none). */
  verification(repoPath: string): string[] {
    const file = join(repoPath, 'CLAUDE.md')
    return existsSync(file) ? verificationCommands(readFileSync(file, 'utf8')) : []
  }

  /** Live git state of the item's branch. Never throws for repo problems: they go in `error`. */
  status(taskId: number): ReviewBranchStatus {
    const item = this.item(taskId)
    const s: ReviewBranchStatus = {
      taskId,
      repoPath: item.repoPath,
      branch: item.branch,
      error: null,
      baseBranch: null,
      currentBranch: null,
      branchExists: false,
      tip: null,
      merged: false,
      ahead: 0,
      behind: 0,
      files: [],
      dependsOn: [],
      dirty: [],
      queueBusy: null,
      verification: [],
      mergeState: null
    }
    const repoPath = item.repoPath
    if (!repoPath) return { ...s, error: 'No repo: set the project’s Repo path in Forge Desk.' }
    if (!existsSync(repoPath)) return { ...s, error: `The repo path ${repoPath} doesn’t exist on this PC.` }
    if (!isGitRoot(repoPath)) return { ...s, error: `${repoPath} is not a git repo.` }
    try {
      s.baseBranch = baseBranch(repoPath)
      s.currentBranch = currentBranch(repoPath)
      s.dirty = dirtyFiles(repoPath)
      s.queueBusy = this.queueBusy(repoPath)
      s.verification = this.verification(repoPath)
      if (!s.baseBranch) return { ...s, error: 'No base branch (origin/HEAD, main or master) in this repo.' }
      if (!item.branch) return { ...s, error: 'No branch: the item has no hand-back report naming one.' }
      s.branchExists = branchExists(repoPath, item.branch)
      if (!s.branchExists) return { ...s, error: `The branch ${item.branch} doesn’t exist in ${repoPath}.` }
      s.tip = shortHash(repoPath, item.branch)
      s.merged = isAncestor(repoPath, item.branch, s.baseBranch)
      s.ahead = revCount(repoPath, `${s.baseBranch}..${item.branch}`)
      s.behind = revCount(repoPath, `${item.branch}..${s.baseBranch}`)
      s.files = changedFiles(repoPath, s.baseBranch, item.branch)
      s.dependsOn = s.merged ? [] : unmergedDependencies(repoPath, s.baseBranch, item.branch)
      if (!s.merged && s.ahead > 0) s.mergeState = this.mergeState(item, repoPath, s.baseBranch, item.branch)
    } catch (err) {
      s.error = (err as Error).message
    }
    return s
  }

  /** The open "Fix and re-hand-back" task queued for this item (or for the task it fixes), if any. */
  autoFixTask(task: Task): Task | null {
    const origin = autoFixOrigin(task.title) ?? task.id
    const prefix = `${AUTO_FIX_TITLE_PREFIX}${origin}:`
    return (
      this.repo
        .listTasks({ assignee: 'claude-code' })
        .filter((t) => t.id > task.id && t.title.startsWith(prefix) && t.status !== 'done')
        .sort((a, b) => b.id - a.id)[0] ?? null
    )
  }

  /** "Ready to merge" / "Conflicts in: …" / "Auto-fix queued (#N)" / "Waiting for Matt: …" (Forge #298). */
  private mergeState(item: ReviewItem, repoPath: string, base: string, branch: string): MergeState {
    const fix = this.autoFixTask(item.task)
    if (fix) return { kind: 'autofix', text: `Auto-fix queued (#${fix.id})`, conflicts: [], fixTaskId: fix.id }
    const conflicts = predictConflicts(repoPath, base, branch) ?? []
    if (conflicts.length) {
      const text = `Conflicts in: ${conflicts.slice(0, 6).join(', ')}${conflicts.length > 6 ? ', …' : ''}`
      return { kind: 'conflicts', text, conflicts, fixTaskId: null }
    }
    const handedBack = item.report?.createdAt ?? ''
    const last = this.autoMergeLog().find((e) => e.taskId === item.task.id)
    if (last && last.outcome === 'manual' && !last.autoFixTaskId && last.createdAt >= handedBack) {
      return { kind: 'waiting', text: `Waiting for Matt: ${last.reasons[0] ?? 'auto-merge stopped'}`, conflicts: [], fixTaskId: null }
    }
    return { kind: 'ready', text: 'Ready to merge', conflicts: [], fixTaskId: null }
  }

  /** Files changed + the full diff (base...branch), read-only. */
  diff(taskId: number): ReviewDiff {
    const s = this.status(taskId)
    if (s.error || !s.repoPath || !s.baseBranch || !s.branch) throw new TaskError(s.error ?? 'Nothing to show')
    let diff = diffText(s.repoPath, s.baseBranch, s.branch)
    const truncated = diff.length > REVIEW_DIFF_MAX_CHARS
    if (truncated) diff = diff.slice(0, REVIEW_DIFF_MAX_CHARS)
    return { taskId, baseBranch: s.baseBranch, branch: s.branch, files: s.files, diff, truncated }
  }

  // ---------- merging ----------

  /**
   * Every merge from the Review page bumps the semver-minor version in package.json (Forge #175),
   * so the installed app can tell a newer build is ready. Planned from the base branch's committed
   * package.json; null when the repo has none (or no semver version).
   */
  versionBump(repoPath: string, base: string): VersionBump | null {
    const pkg = git(repoPath, ['show', `${base}:package.json`])
    if (!pkg.ok) return null
    const hasLock = git(repoPath, ['cat-file', '-e', `${base}:package-lock.json`]).ok
    return planVersionBump(pkg.stdout, hasLock)
  }

  private mergeMessage(task: Task, branch: string): string {
    return `Merge ${branch} (Forge #${task.id}: ${task.title})`
  }

  /** Exactly what Merge would run now, plus what blocks it and what to know first. */
  planMerge(taskId: number, opts: MergeOptions = {}): MergePlan {
    const item = this.item(taskId)
    const s = this.status(taskId)
    const repoPath = s.repoPath ?? ''
    const base = s.baseBranch ?? ''
    const branch = s.branch ?? ''
    const blockers: string[] = []
    const warnings: string[] = []
    let worktree = ''
    if (s.error) blockers.push(s.error)
    else {
      worktree = mergeWorktreePath(repoPath)
      if (s.merged) blockers.push(`${branch} is already merged into ${base}. Use “Mark done” instead.`)
      else if (s.ahead === 0) blockers.push(`${branch} has no commits that aren’t on ${base}.`)
      // The repo folder's own state (a task branch, uncommitted changes, the queue working there)
      // doesn't block anything: the merge runs in its own worktree (Forge #298).
      const pipeline = opts.auto || opts.queued ? null : this.autoMergeRunning(repoPath)
      if (pipeline && normalizeRepoPath(pipeline.repoPath) === normalizeRepoPath(repoPath)) {
        blockers.push(`Not now: auto-merge is working on #${pipeline.taskId} in this repo; wait until it finishes.`)
      }
      if (this.busy.has(normalizeRepoPath(repoPath))) blockers.push('Another merge is running in this repo.')
      if (s.dirty.length && s.currentBranch === base) {
        warnings.push(
          `${base} is checked out in ${repoPath} with uncommitted changes; it is fast-forwarded after the merge, which refuses if the merge changes those files.`
        )
      }
    }
    if (s.dependsOn.length) {
      const named = s.dependsOn.map((b) => {
        const other = this.listItems().find((i) => i.branch === b && i.task.id !== taskId)
        return other ? `${b} (#${other.task.id})` : b
      })
      warnings.push(
        `${branch} was built on ${named.length === 1 ? 'an unmerged branch' : 'unmerged branches'}: ${named.join(', ')}. ` +
          `Merging it now brings ${named.length === 1 ? 'that branch' : 'those'} in too. Merge ${named.length === 1 ? 'it' : 'them'} first if ${named.length === 1 ? 'it needs' : 'they need'} its own review.`
      )
    }
    if (!s.error && !s.verification.length) {
      warnings.push('No verification commands found in the repo’s CLAUDE.md, so nothing is checked after merging.')
    }
    if (s.mergeState?.kind === 'conflicts') warnings.push(`${s.mergeState.text}. The merge will stop and change nothing.`)
    else if (s.behind > 0 && !s.merged) warnings.push(`${base} has ${s.behind} commit(s) the branch doesn’t have; conflicts are possible.`)
    const steps: string[] = []
    const versionBump = !s.error && repoPath && base ? this.versionBump(repoPath, base) : null
    if (repoPath && base && branch && worktree) {
      steps.push(`(merge worktree ${worktree}, detached at ${base}; the repo folder isn’t touched)`)
      steps.push(showGit(worktree, ['merge', '--no-ff', '--no-edit', '-m', this.mergeMessage(item.task, branch), branch]))
      if (versionBump) {
        steps.push(`(bump version ${versionBump.from} → ${versionBump.to} in ${versionBump.files.join(', ')})`)
        steps.push(showGit(worktree, ['add', '--', ...versionBump.files]))
        steps.push(showGit(worktree, ['commit', '--amend', '--no-edit']))
      }
      for (const c of s.verification) steps.push(`cd "${worktree}" && ${c}`)
      steps.push(`(all checks passed → move ${base} to the merge commit; a failing check is re-run once, and if it fails again ${base} stays as it is)`)
    }
    return {
      taskId,
      repoPath,
      baseBranch: base,
      branch,
      tip: s.tip ?? '',
      steps,
      verification: s.verification,
      versionBump,
      worktree,
      blockers,
      warnings
    }
  }

  /**
   * Merge the item's branch into the base branch (--no-ff) in the merge worktree, bump the version,
   * run the verification commands there, and only then move the base branch (Forge #298).
   * `expectedTip` is the branch tip the user confirmed; the merge refuses if it has moved.
   * - Refused / conflict / a failing check: the base branch is untouched (the repo folder too).
   * - A check that fails once and passes on the re-run: merged, with a "flaky check" note and a
   *   low-priority task to make it deterministic.
   * - Success: the item is marked done (Review page) with a note naming the merge commit.
   */
  async merge(taskId: number, expectedTip: string, opts: MergeOptions = {}): Promise<MergeResult> {
    const item = this.item(taskId)
    const plan = this.planMerge(taskId, opts)
    const followUps = item.report?.followUps ?? []
    const result = (r: Partial<MergeResult> & Pick<MergeResult, 'outcome' | 'message'>): MergeResult => ({
      taskId,
      baseBranch: plan.baseBranch || null,
      branch: plan.branch || null,
      mergeCommit: null,
      version: null,
      conflicts: [],
      runs: [],
      followUps: [],
      flaky: [],
      ...r
    })
    if (plan.blockers.length) return result({ outcome: 'refused', message: plan.blockers.join(' ') })
    if (expectedTip && plan.tip !== expectedTip) {
      return result({
        outcome: 'refused',
        message: `${plan.branch} moved from ${expectedTip} to ${plan.tip} since you opened the dialog. Review it again.`
      })
    }
    const repoPath = plan.repoPath
    const base = plan.baseBranch
    const author = opts.auto ? 'claude-code' : 'me'
    const key = normalizeRepoPath(repoPath)
    this.busy.add(key)
    const runs: CommandRun[] = []
    try {
      const from = gitOut(repoPath, ['rev-parse', `refs/heads/${base}`])
      let wt: string
      try {
        wt = prepareMergeWorktree(repoPath, base)
      } catch (err) {
        return result({ outcome: 'failed', message: `Couldn’t prepare the merge worktree: ${(err as Error).message}. Nothing was merged.` })
      }
      const step = (args: string[]): boolean => {
        const r = git(wt, args)
        runs.push({ command: showGit(wt, args), ok: r.ok, exitCode: r.code, output: `${r.stdout}${r.stderr}`.trim() })
        return r.ok
      }
      const progress = opts.onProgress ?? (() => undefined)
      progress('merging')
      const merged = step(['merge', '--no-ff', '--no-edit', '-m', this.mergeMessage(item.task, plan.branch), plan.branch])
      if (!merged) {
        const conflicts = conflictedFiles(wt)
        if (mergeInProgress(wt)) step(['merge', '--abort'])
        if (conflicts.length) {
          this.repo.addNote(
            taskId,
            `Merge of \`${plan.branch}\` into \`${base}\` hit conflicts in: ${conflicts.map((f) => `\`${f}\``).join(', ')}. ` +
              `The merge was aborted; \`${base}\` and the repo folder are unchanged.`,
            author
          )
          return result({
            outcome: 'conflict',
            message: `Conflict in ${conflicts.slice(0, 6).join(', ')}${conflicts.length > 6 ? ', …' : ''}. The merge was aborted; ${base} is unchanged.`,
            conflicts,
            runs
          })
        }
        return result({ outcome: 'failed', message: `git merge failed; it was aborted and ${base} is unchanged.`, runs })
      }
      const version = this.bumpVersion(wt, plan, runs, step)
      const mergeSha = gitOut(wt, ['rev-parse', 'HEAD'])
      const mergeCommit = gitOut(wt, ['rev-parse', '--short', 'HEAD'])
      const bumped = version ? ` Version bumped to ${version}.` : ''
      let failed: CommandRun | null = null
      const flaky: string[] = []
      for (const command of plan.verification) {
        if (failed) {
          runs.push({ command, ok: false, exitCode: null, output: '', skipped: true })
          continue
        }
        progress(`running ${command}`)
        const first = await runCommand(command, wt)
        runs.push(first)
        if (first.ok) continue
        // Re-run a failing check once: passing the second time = flaky, not broken (Forge #298).
        progress(`re-running ${command}`)
        const again: CommandRun = { ...(await runCommand(command, wt)), retry: true }
        runs.push(again)
        if (again.ok) flaky.push(command)
        else failed = again
      }
      if (failed) {
        const tail = failed.output.split(/\r?\n/).slice(-30).join('\n')
        this.repo.addNote(
          taskId,
          `Merging \`${plan.branch}\` into \`${base}\` (in the merge worktree) worked, but \`${failed.command}\` failed twice ` +
            `(exit ${failed.exitCode ?? '?'}), so \`${base}\` was **not** changed and this stays in Review.\n\n\`\`\`\n${tail}\n\`\`\``,
          author
        )
        return result({
          outcome: 'verify-failed',
          message: `${failed.command} failed (also on the re-run), so ${base} was not changed. Fix the branch and merge again.`,
          runs,
          flaky
        })
      }
      const moved = advanceBranch(repoPath, base, from, mergeSha)
      if (moved) {
        this.repo.addNote(taskId, `Merged and checked in the merge worktree, but ${moved}.`, author)
        return result({ outcome: 'failed', message: `Merged and checked, but ${moved}.`, runs, flaky })
      }
      runs.push({ command: `(move ${base} to ${mergeCommit})`, ok: true, exitCode: 0, output: '' })
      this.repo.addNote(
        taskId,
        `Merged \`${plan.branch}\` into \`${base}\` as \`${mergeCommit}\` ${opts.auto ? 'by auto-merge' : 'from the Review page'} (not pushed).${bumped}` +
          (plan.verification.length ? ` Checks passed: ${plan.verification.map((c) => `\`${c}\``).join(', ')}.` : ''),
        author
      )
      for (const command of flaky) this.reportFlaky(item.task, command, mergeCommit)
      this.cleanupAfterMerge(taskId, repoPath, base, plan.branch, author)
      if (!opts.auto) this.repo.completeTask(taskId)
      return result({
        outcome: 'merged',
        message:
          `Merged ${plan.branch} into ${base} as ${mergeCommit}.${bumped}` +
          `${flaky.length ? ` Flaky: ${flaky.join(', ')} (passed on the re-run).` : ''} Not pushed.`,
        mergeCommit,
        version,
        runs,
        followUps,
        flaky
      })
    } finally {
      this.busy.delete(key)
    }
  }

  /**
   * After a merge (Forge #350): remove the merged branch's worktree (only when it has no uncommitted
   * or untracked work) and delete the merged branch. Never fails the merge; a kept worktree or a
   * cleanup error is noted on the item.
   */
  private cleanupAfterMerge(taskId: number, repoPath: string, base: string, branch: string, author: Assignee): void {
    try {
      const c = cleanupMergedWorktrees(repoPath, { base, branches: [branch] })
      const text = describeCleanup(c)
      if (c.kept.length) this.repo.addNote(taskId, `After the merge: ${text} Remove it by hand once that work is saved.`, author)
      // A branch with no worktree is just deleted, without a note (the merge note says enough).
      else if (c.removed.length) this.repo.addNote(taskId, `After the merge: ${text}`, author)
    } catch (err) {
      this.repo.addNote(taskId, `Merged, but cleaning up the branch's worktree failed: ${(err as Error).message}`, author)
    }
  }

  /**
   * A check failed once and passed on the re-run: note it ("flaky check: …") and queue one
   * low-priority claude-code task to make it deterministic (not a second one while that is open).
   */
  private reportFlaky(task: Task, command: string, mergeCommit: string): void {
    this.repo.addNote(task.id, `flaky check: \`${command}\` failed once and passed on the re-run during the merge (\`${mergeCommit}\`).`, 'claude-code')
    if (task.parentId == null) return
    const title = `Make the flaky check deterministic: ${command}`
    const open = this.repo.listTasks({ assignee: 'claude-code' }).find((t) => t.title === title && t.status !== 'done')
    if (open) {
      this.repo.addNote(open.id, `Flaky again while merging #${task.id} (\`${mergeCommit}\`).`, 'claude-code')
      return
    }
    this.repo.createTask({
      parentId: task.parentId,
      level: task.level,
      title,
      assignee: 'claude-code',
      priority: 'low',
      description:
        `\`${command}\` (a verification command from this repo's CLAUDE.md) failed and then passed when re-run, unchanged, ` +
        `while merging #${task.id} “${task.title}” (\`${mergeCommit}\`). Find what makes it nondeterministic (timing, ordering, ` +
        `shared state, network, …) and make it pass or fail reliably. Verification commands must pass. Commit and hand back.`
    })
  }

  /**
   * Bump the minor version in the merged tree and amend it into the merge commit, so there is one
   * merge commit. Returns the new version, or null when the repo has no package.json version or the
   * amend failed (then the files are restored).
   */
  private bumpVersion(dir: string, plan: MergePlan, runs: CommandRun[], step: (args: string[]) => boolean): string | null {
    if (!plan.versionBump) return null
    let bump: VersionBump | null
    try {
      bump = bumpRepoVersion(dir)
    } catch (err) {
      runs.push({ command: 'bump version', ok: false, exitCode: null, output: (err as Error).message })
      return null
    }
    if (!bump) return null
    runs.push({ command: `bump version ${bump.from} → ${bump.to} (${bump.files.join(', ')})`, ok: true, exitCode: 0, output: '' })
    if (step(['add', '--', ...bump.files]) && step(['commit', '--amend', '--no-edit'])) return bump.to
    git(dir, ['checkout', 'HEAD', '--', ...bump.files])
    return null
  }

  /**
   * Take back a merge made by an older build, whose failed checks left it on the base branch: only
   * while the base branch is checked out, HEAD is still that merge commit and the tree is clean.
   * `git reset --keep HEAD^1`. (Since Forge #298 a failing merge never reaches the base branch.)
   */
  undoMerge(taskId: number, mergeCommit: string): CommandRun {
    const item = this.item(taskId)
    const repoPath = item.repoPath
    if (!repoPath) throw new TaskError('No repo for this item')
    const base = baseBranch(repoPath)
    if (!base || currentBranch(repoPath) !== base) throw new TaskError(`${base ?? 'The base branch'} isn’t checked out any more`)
    if (shortHash(repoPath, 'HEAD') !== mergeCommit) throw new TaskError(`HEAD is no longer the merge commit ${mergeCommit}`)
    const parents = gitOut(repoPath, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')
    if (parents.length !== 3) throw new TaskError(`${mergeCommit} isn’t a merge commit`)
    const dirty = dirtyFiles(repoPath)
    if (dirty.length) throw new TaskError(`The repo has uncommitted changes (${dirty.slice(0, 5).join(', ')}); not undoing`)
    const args = ['reset', '--keep', 'HEAD^1']
    const r = git(repoPath, args)
    const run: CommandRun = { command: showGit(repoPath, args), ok: r.ok, exitCode: r.code, output: `${r.stdout}${r.stderr}`.trim() }
    if (!r.ok) throw new TaskError(`Undo failed: ${run.output}`)
    this.repo.addNote(taskId, `Undid the merge \`${mergeCommit}\` (\`git reset --keep HEAD^1\` on \`${base}\`).`, 'me')
    return run
  }

  /** Run one follow-up command the item's report listed (only those), in its repo. */
  async runFollowUp(taskId: number, command: string): Promise<CommandRun> {
    const item = this.item(taskId)
    if (!item.repoPath) throw new TaskError('No repo for this item')
    if (!item.report?.followUps.includes(command)) {
      throw new TaskError('Only commands listed in the item’s report can be run from here')
    }
    const key = normalizeRepoPath(item.repoPath)
    if (this.busy.has(key)) throw new TaskError('Something else is running in this repo')
    this.busy.add(key)
    try {
      const run = await runCommand(command, item.repoPath)
      this.repo.addNote(taskId, `Ran follow-up \`${command}\`: ${run.ok ? 'ok' : `failed (exit ${run.exitCode ?? '?'})`}.`, 'me')
      return run
    } finally {
      this.busy.delete(key)
    }
  }

  /** Conflict: queue a claude-code item (next to this one) to resolve it on the same branch. */
  requestConflictFix(taskId: number, conflicts: string[]): Task {
    const item = this.item(taskId)
    const task = item.task
    if (task.parentId == null) throw new TaskError('This item has no parent to add the follow-up under')
    const base = item.repoPath ? baseBranch(item.repoPath) : null
    const files = conflicts.length ? conflicts.map((f) => `- \`${f}\``).join('\n') : '- (not recorded)'
    const created = this.repo.createTask({
      parentId: task.parentId,
      level: task.level,
      title: `Resolve merge conflicts: #${task.id} ${task.title}`,
      assignee: 'claude-code',
      priority: task.priority === 'urgent' ? 'urgent' : 'high',
      description:
        `Merging \`${item.branch}\` into \`${base ?? 'the base branch'}\` in \`${item.repoPath ?? '?'}\` (Forge #${task.id}) hit conflicts in:\n\n${files}\n\n` +
        `**Work on the existing branch \`${item.branch}\` instead of creating a new one:** switch to it, ` +
        `\`git merge ${base ?? '<base>'}\` into it, resolve the conflicts keeping both sides' intent, run the verification commands, ` +
        `and commit on \`${item.branch}\`. Don't merge into ${base ?? 'the base branch'} and don't push. ` +
        `Hand back with the usual report (Branch: \`${item.branch}\`), then #${task.id} can be merged from the Review page.`
    })
    this.repo.addNote(taskId, `Asked Claude Code to resolve the merge conflicts: #${created.id}.`, 'me')
    return created
  }

  /** Send back: add the user's note and set the item to todo. */
  sendBack(taskId: number, text: string): Task {
    if (!text?.trim()) throw new TaskError('Say what needs changing')
    this.requireTask(taskId)
    this.repo.addNote(taskId, text, 'me')
    return this.repo.updateTask(taskId, { status: 'todo' })
  }

  /** Mark done without merging (e.g. merged by hand, or nothing to merge). */
  markDone(taskId: number): Task {
    this.requireTask(taskId)
    this.repo.addNote(taskId, 'Marked done without merging (Review page).', 'me')
    return this.repo.completeTask(taskId)
  }

  private requireTask(id: number): Task {
    const t = this.repo.getTask(id)
    if (!t) throw new TaskError(`Task ${id} not found`)
    return t
  }
}
