// ReviewService: the Review & Merge page's rules (Forge #160). Lists items in Review with their
// hand-back reports, inspects their branches, and merges one only when asked to (by the user's
// click in the app). Node-only. It never pushes.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TaskError, normalizeRepoPath, type TaskRepository } from '../db/repository.ts'
import type { Task } from '../db/model.ts'
import {
  REVIEW_DIFF_MAX_CHARS,
  type CommandRun,
  type MergePlan,
  type MergeResult,
  type ReviewBranchStatus,
  type ReviewDiff,
  type ReviewItem
} from './model.ts'
import { latestReport, startedBranch, verificationCommands } from './report.ts'
import { bumpRepoVersion, planVersionBump } from '../update/package-version.ts'
import type { VersionBump } from '../update/model.ts'
import type { AutoMergeRunning } from './policy.ts'
import {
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
}

export interface ReviewServiceOptions {
  /** The auto-merge pipeline running right now (another process), if any: merging in its repo waits. */
  autoMergeRunning?: () => AutoMergeRunning | null
}

export class ReviewService {
  private readonly repo: TaskRepository
  private readonly autoMergeRunning: () => AutoMergeRunning | null
  /** Repos with a merge (or follow-up command) running right now */
  private readonly busy = new Set<string>()

  constructor(repo: TaskRepository, opts: ReviewServiceOptions = {}) {
    this.repo = repo
    this.autoMergeRunning = opts.autoMergeRunning ?? (() => null)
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

  /** Why the work queue blocks merging in `repoPath` right now (it's working on a task there), or null. */
  queueBusy(repoPath: string): string | null {
    const q = this.repo.getQueueStatus()
    if (!q.alive || q.status !== 'running' || q.currentTaskId == null) return null
    const current = this.repo.getTask(q.currentTaskId)
    if (!current) return null
    const project = current.level === 'project' ? current : this.repo.getAncestors(current.id).find((a) => a.level === 'project')
    if (!project?.repoPath || normalizeRepoPath(project.repoPath) !== normalizeRepoPath(repoPath)) return null
    return `the work queue is working on #${current.id} “${current.title}” in this repo; wait until it finishes`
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
      verification: []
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
    } catch (err) {
      s.error = (err as Error).message
    }
    return s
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
    if (s.error) blockers.push(s.error)
    else {
      if (s.merged) blockers.push(`${branch} is already merged into ${base}. Use “Mark done” instead.`)
      else if (s.ahead === 0) blockers.push(`${branch} has no commits that aren’t on ${base}.`)
      if (s.dirty.length) {
        blockers.push(
          `The repo has uncommitted changes (${s.dirty.slice(0, 8).join(', ')}${s.dirty.length > 8 ? ', …' : ''}). Commit or stash them first.`
        )
      }
      if (s.queueBusy && !opts.auto) blockers.push(`Not now: ${s.queueBusy}.`)
      const pipeline = opts.auto ? null : this.autoMergeRunning()
      if (pipeline && normalizeRepoPath(pipeline.repoPath) === normalizeRepoPath(repoPath)) {
        blockers.push(`Not now: auto-merge is working on #${pipeline.taskId} in this repo; wait until it finishes.`)
      }
      if (mergeInProgress(repoPath)) blockers.push('A merge is already in progress in this repo.')
      if (this.busy.has(normalizeRepoPath(repoPath))) blockers.push('Another merge is running in this repo.')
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
    if (s.behind > 0 && !s.merged) warnings.push(`${base} has ${s.behind} commit(s) the branch doesn’t have; conflicts are possible.`)
    const steps: string[] = []
    const versionBump = !s.error && repoPath && base ? this.versionBump(repoPath, base) : null
    if (repoPath && base && branch) {
      if (s.currentBranch !== base) steps.push(showGit(repoPath, ['switch', base]))
      steps.push(showGit(repoPath, ['merge', '--no-ff', '--no-edit', '-m', this.mergeMessage(item.task, branch), branch]))
      if (versionBump) {
        steps.push(`(bump version ${versionBump.from} → ${versionBump.to} in ${versionBump.files.join(', ')})`)
        steps.push(showGit(repoPath, ['add', '--', ...versionBump.files]))
        steps.push(showGit(repoPath, ['commit', '--amend', '--no-edit']))
      }
      for (const c of s.verification) steps.push(`cd "${repoPath}" && ${c}`)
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
      blockers,
      warnings
    }
  }

  /**
   * Merge the item's branch into the base branch (--no-ff), then run the verification commands.
   * `expectedTip` is the branch tip the user confirmed; the merge refuses if it has moved.
   * - Refused: nothing is touched.
   * - Conflict: the merge is aborted and the previous branch checked out again.
   * - Verification fails: the merge stays (local only), the item stays in Review with a note;
   *   undoMerge() takes it back out.
   * - Success: the item is marked done with a note naming the merge commit.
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
    const key = normalizeRepoPath(repoPath)
    this.busy.add(key)
    const runs: CommandRun[] = []
    const step = (args: string[]): boolean => {
      const r = git(repoPath, args)
      runs.push({ command: showGit(repoPath, args), ok: r.ok, exitCode: r.code, output: `${r.stdout}${r.stderr}`.trim() })
      return r.ok
    }
    try {
      const original = currentBranch(repoPath)
      if (original !== plan.baseBranch && !step(['switch', plan.baseBranch])) {
        return result({ outcome: 'failed', message: `Couldn’t switch to ${plan.baseBranch}. Nothing was merged.`, runs })
      }
      const merged = step(['merge', '--no-ff', '--no-edit', '-m', this.mergeMessage(item.task, plan.branch), plan.branch])
      if (!merged) {
        const conflicts = conflictedFiles(repoPath)
        if (mergeInProgress(repoPath)) step(['merge', '--abort'])
        if (original && original !== plan.baseBranch) step(['switch', original])
        if (conflicts.length) {
          this.repo.addNote(
            taskId,
            `Merge of \`${plan.branch}\` into \`${plan.baseBranch}\` hit conflicts in: ${conflicts.map((f) => `\`${f}\``).join(', ')}. ` +
              'The merge was aborted; nothing changed.',
            'me'
          )
          return result({
            outcome: 'conflict',
            message: `Conflicts in ${conflicts.length} file(s). The merge was aborted and everything is as it was.`,
            conflicts,
            runs
          })
        }
        return result({ outcome: 'failed', message: 'git merge failed; it was aborted and everything is as it was.', runs })
      }
      const version = this.bumpVersion(repoPath, plan, runs, step)
      const mergeCommit = shortHash(repoPath, 'HEAD')
      const bumped = version ? ` Version bumped to ${version}.` : ''
      let failed: CommandRun | null = null
      for (const command of plan.verification) {
        if (failed) {
          runs.push({ command, ok: false, exitCode: null, output: '', skipped: true })
          continue
        }
        const r = await runCommand(command, repoPath)
        runs.push(r)
        if (!r.ok) failed = r
      }
      if (failed) {
        const tail = failed.output.split(/\r?\n/).slice(-30).join('\n')
        this.repo.addNote(
          taskId,
          `Merged \`${plan.branch}\` into \`${plan.baseBranch}\` as \`${mergeCommit}\` (local, not pushed), but \`${failed.command}\` failed ` +
            `(exit ${failed.exitCode ?? '?'}), so this stays in Review.${bumped}\n\n\`\`\`\n${tail}\n\`\`\``,
          'me'
        )
        return result({
          outcome: 'verify-failed',
          message: `Merged as ${mergeCommit}, but ${failed.command} failed. The merge is still in ${plan.baseBranch} (not pushed); undo it or fix it.`,
          mergeCommit,
          version,
          runs
        })
      }
      this.repo.addNote(
        taskId,
        `Merged \`${plan.branch}\` into \`${plan.baseBranch}\` as \`${mergeCommit}\` ${opts.auto ? 'by auto-merge' : 'from the Review page'} (not pushed).${bumped}` +
          (plan.verification.length ? ` Checks passed: ${plan.verification.map((c) => `\`${c}\``).join(', ')}.` : ''),
        opts.auto ? 'claude-code' : 'me'
      )
      if (!opts.auto) this.repo.completeTask(taskId)
      return result({
        outcome: 'merged',
        message: `Merged ${plan.branch} into ${plan.baseBranch} as ${mergeCommit}.${bumped} Not pushed.`,
        mergeCommit,
        version,
        runs,
        followUps
      })
    } finally {
      this.busy.delete(key)
    }
  }

  /**
   * Bump the minor version in the merged tree and amend it into the merge commit (so Undo merge,
   * `reset --keep HEAD^1`, takes the bump back out too). Returns the new version, or null when
   * the repo has no package.json version or the amend failed (then the files are restored).
   */
  private bumpVersion(repoPath: string, plan: MergePlan, runs: CommandRun[], step: (args: string[]) => boolean): string | null {
    if (!plan.versionBump) return null
    let bump: VersionBump | null
    try {
      bump = bumpRepoVersion(repoPath)
    } catch (err) {
      runs.push({ command: 'bump version', ok: false, exitCode: null, output: (err as Error).message })
      return null
    }
    if (!bump) return null
    runs.push({ command: `bump version ${bump.from} → ${bump.to} (${bump.files.join(', ')})`, ok: true, exitCode: 0, output: '' })
    if (step(['add', '--', ...bump.files]) && step(['commit', '--amend', '--no-edit'])) return bump.to
    git(repoPath, ['checkout', 'HEAD', '--', ...bump.files])
    return null
  }

  /**
   * Take back a merge made here whose checks failed: only while the base branch is checked out,
   * HEAD is still that merge commit and the tree is clean. `git reset --keep HEAD^1`.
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
