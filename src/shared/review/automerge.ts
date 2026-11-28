// Auto-merge mode (Forge #207). Node-only (node:sqlite, node:child_process, node:fs).
//
// - AutoMergeStore: merge policy per project, the on/off + pause switches, the "running" marker and
//   the log of auto-merges, all in app_settings (shared by the app, the MCP server and the queue).
// - AutoMergePipeline: what the work queue runs right after a builder session sets a task to Review:
//   an independent reviewer session, the stop conditions, a DB backup before a migration merge
//   (Forge Desk), the merge itself through ReviewService (--no-ff + minor version bump + every
//   verification command from CLAUDE.md), the installer build (Forge Desk), and Undo.
// It never pushes. Anything doubtful falls back to manual review with the reason written on the task.
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { TaskError, normalizeRepoPath, type TaskRepository } from '../db/repository.ts'
import { PRIORITIES, type Note, type Priority, type Task } from '../db/model.ts'
import { toLocalDateString } from '../db/dates.ts'
import { DAILY_BACKUP_RE } from '../db/backups.ts'
import { DEFAULT_CHECKOUT } from '../update/service.ts'
import { bumpRepoVersion, packageVersion, withVersion } from '../update/package-version.ts'
import type { ReviewService } from './service.ts'
import type { MergeQueue } from './merge-queue.ts'
import type { MergeResult } from './model.ts'
import type { ReviewItem } from './model.ts'
import { advanceBranch, baseBranch, conflictedFiles, containedBranches, diffText, git, gitOut, isAncestor, prepareMergeWorktree, runCommand } from './git.ts'
import {
  AUTO_MERGE_BACKUPS_KEPT,
  AUTO_MERGE_ENABLED_KEY,
  AUTO_MERGE_LOG_KEY,
  AUTO_MERGE_LOG_MAX,
  AUTO_MERGE_PAUSED_KEY,
  AUTO_MERGE_RUNNING_KEY,
  AUTO_MERGE_STALE_SECONDS,
  AUTO_FIX_MAX_ROUNDS,
  AUTO_FIX_TITLE_PREFIX,
  MERGE_POLICY_KEY_PREFIX,
  applySafetyAnswers,
  autoFixOrigin,
  isAlwaysManual,
  defaultMergePolicy,
  detectStopConditions,
  hasManualFlag,
  hasMigration,
  isMergePolicy,
  parseReviewerVerdict,
  samePath,
  type AutoMergeEntry,
  type AutoMergeRunning,
  type AutoMergeSettings,
  type AutoMergeUndoResult,
  type MergePolicy,
  type ProjectMergePolicy,
  type ReviewerVerdict,
  type StopCondition
} from './policy.ts'

// ---------- settings + log ----------

export class AutoMergeStore {
  private readonly db: DatabaseSync
  private readonly tasks: TaskRepository

  constructor(db: DatabaseSync, tasks: TaskRepository) {
    this.db = db
    this.tasks = tasks
  }

  private get(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
    return r ? r.value : null
  }

  private set(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
    else {
      this.db
        .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, value)
    }
  }

  // ----- merge policy -----

  private projectPolicy(project: Task): ProjectMergePolicy {
    const saved = this.get(`${MERGE_POLICY_KEY_PREFIX}${project.id}`)
    const repoPath = project.repoPath ?? ''
    if (isAlwaysManual(repoPath)) return { projectId: project.id, title: project.title, repoPath, policy: 'manual', isDefault: true, locked: true }
    return isMergePolicy(saved)
      ? { projectId: project.id, title: project.title, repoPath, policy: saved, isDefault: false }
      : { projectId: project.id, title: project.title, repoPath, policy: defaultMergePolicy(project.repoPath), isDefault: true }
  }

  /** Every project with a repo path and its merge policy. */
  listPolicies(): ProjectMergePolicy[] {
    return this.tasks
      .listTasks({ level: 'project' })
      .filter((p) => p.repoPath)
      .map((p) => this.projectPolicy(p))
  }

  getPolicy(projectId: number): ProjectMergePolicy {
    const p = this.tasks.getTask(projectId)
    if (!p || p.level !== 'project') throw new TaskError(`Project ${projectId} not found`)
    return this.projectPolicy(p)
  }

  /** The policy for a repo path (manual when no project has it). */
  policyForRepo(repoPath: string): MergePolicy {
    const p = this.tasks.listTasks({ level: 'project', repoPath })[0]
    return p ? this.projectPolicy(p).policy : 'manual'
  }

  /** Save a project's policy; null goes back to the default. Only projects with a repo path have one. */
  setPolicy(projectId: number, policy: MergePolicy | null): ProjectMergePolicy {
    const p = this.tasks.getTask(projectId)
    if (!p || p.level !== 'project') throw new TaskError(`Project ${projectId} not found`)
    if (!p.repoPath) throw new TaskError(`“${p.title}” has no Repo path, so there is nothing to merge`)
    if (policy !== null && !isMergePolicy(policy)) throw new TaskError('policy must be "auto" or "manual"')
    if (policy === 'auto' && isAlwaysManual(p.repoPath)) {
      throw new TaskError(`“${p.title}” is always merged by Matt (its main deploys the live website); it can’t be set to auto`)
    }
    this.set(`${MERGE_POLICY_KEY_PREFIX}${projectId}`, policy)
    return this.projectPolicy(p)
  }

  // ----- switches -----

  settings(now: Date = new Date()): AutoMergeSettings {
    return { enabled: this.get(AUTO_MERGE_ENABLED_KEY) !== '0', paused: this.get(AUTO_MERGE_PAUSED_KEY) === '1', running: this.running(now) }
  }

  setEnabled(on: boolean): AutoMergeSettings {
    this.set(AUTO_MERGE_ENABLED_KEY, on ? '1' : '0')
    return this.settings()
  }

  setPaused(paused: boolean): AutoMergeSettings {
    this.set(AUTO_MERGE_PAUSED_KEY, paused ? '1' : '0')
    return this.settings()
  }

  /**
   * Running pipelines (Forge #310: one per repo, different repos in parallel): those whose process is
   * alive and that aren't stale. Stored as a JSON array; the single object an older build wrote is
   * read too.
   */
  runningAll(now: Date = new Date()): AutoMergeRunning[] {
    return this.readRunning().filter(
      (r) => (now.getTime() - Date.parse(r.startedAt)) / 1000 <= AUTO_MERGE_STALE_SECONDS && processAlive(r.pid)
    )
  }

  /** A pipeline running now (the first one; see runningAll), else null. */
  running(now: Date = new Date()): AutoMergeRunning | null {
    return this.runningAll(now)[0] ?? null
  }

  /** The pipeline running in `repoPath` now, else null. */
  runningIn(repoPath: string, now: Date = new Date()): AutoMergeRunning | null {
    return this.runningAll(now).find((r) => samePath(r.repoPath, repoPath)) ?? null
  }

  /** Record a run (replacing any marker for the same repo or pid); null clears every marker. */
  setRunning(r: AutoMergeRunning | null): void {
    if (!r) return this.set(AUTO_MERGE_RUNNING_KEY, null)
    const rest = this.runningAll().filter((x) => x.pid !== r.pid && !samePath(x.repoPath, r.repoPath))
    this.set(AUTO_MERGE_RUNNING_KEY, JSON.stringify([...rest, r]))
  }

  /** Clear only this process's marker (a newer run may have replaced it). */
  clearRunning(pid: number): void {
    const rest = this.readRunning().filter((x) => x.pid !== pid)
    this.set(AUTO_MERGE_RUNNING_KEY, rest.length ? JSON.stringify(rest) : null)
  }

  private readRunning(): AutoMergeRunning[] {
    const raw = this.get(AUTO_MERGE_RUNNING_KEY)
    if (!raw) return []
    try {
      const v = JSON.parse(raw) as AutoMergeRunning | AutoMergeRunning[]
      return (Array.isArray(v) ? v : [v]).filter((r) => r && typeof r.pid === 'number' && typeof r.startedAt === 'string')
    } catch {
      return []
    }
  }

  // ----- log -----

  /** Every logged run, newest first. */
  log(): AutoMergeEntry[] {
    const raw = this.get(AUTO_MERGE_LOG_KEY)
    if (!raw) return []
    try {
      const list = JSON.parse(raw) as AutoMergeEntry[]
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  entry(id: number): AutoMergeEntry {
    const e = this.log().find((x) => x.id === id)
    if (!e) throw new TaskError(`Auto-merge ${id} not found`)
    return e
  }

  addEntry(e: Omit<AutoMergeEntry, 'id' | 'createdAt' | 'undoneAt' | 'undoCommit'>, now: Date = new Date()): AutoMergeEntry {
    const list = this.log()
    const entry: AutoMergeEntry = {
      ...e,
      id: list.reduce((m, x) => Math.max(m, x.id), 0) + 1,
      createdAt: now.toISOString(),
      undoneAt: null,
      undoCommit: null
    }
    this.set(AUTO_MERGE_LOG_KEY, JSON.stringify([entry, ...list].slice(0, AUTO_MERGE_LOG_MAX)))
    return entry
  }

  updateEntry(id: number, patch: Partial<AutoMergeEntry>): AutoMergeEntry {
    const list = this.log()
    const i = list.findIndex((x) => x.id === id)
    if (i < 0) throw new TaskError(`Auto-merge ${id} not found`)
    list[i] = { ...list[i], ...patch, id }
    this.set(AUTO_MERGE_LOG_KEY, JSON.stringify(list))
    return list[i]
  }

  /** Runs logged on a local date (default today), newest first. */
  onDay(day: string = toLocalDateString()): AutoMergeEntry[] {
    return this.log().filter((e) => toLocalDateString(new Date(e.createdAt)) === day)
  }
}

/** Is a process still running? (also the merge queue's liveness check, Forge #325) */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0) // signal 0 = existence check only
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// ---------- the reviewer ----------

/** Runs one independent reviewer session; resolves (never rejects) with its output. */
export type Reviewer = (input: { prompt: string; repoPath: string }) => Promise<{ ok: boolean; output: string }>

export const REVIEWER_DIFF_MAX_CHARS = 150_000

export function buildReviewerPrompt(input: {
  task: Task
  notes: Note[]
  project: string | null
  branch: string
  baseBranch: string
  files: string[]
  diff: string
  policy: MergePolicy
  /** Keyword safety hits the reviewer must confirm or clear (Forge #313) */
  safetyFlags?: StopCondition[]
  /** Unmerged branches contained in this one, merged along with it (Forge #313) */
  contained?: string[]
}): string {
  const flags = (input.safetyFlags ?? []).filter((f) => f.confirmable)
  const safety = flags.length
    ? [
        '',
        'The automatic keyword safety check flagged this change. Keyword checks give false alarms (a',
        '"stripe" of colour, `DELETE FROM … WHERE id = ?`, pruning old backups), so decide for each flag',
        'whether the change really does it. Real = money: handles real payments (Stripe or another payment',
        'API, checkout, charges, refunds, prices) or Matt’s finances; delete-data: deletes or drops user data',
        '(user tables, the live database, user folders; pruning the app’s own backups / caches / temp files',
        'is not). Flags:',
        ...flags.map((f) => `- ${f.category}: ${f.reason}`),
        'For each flag add one line before SUMMARY, exactly: SAFETY: <flag>: yes   or   SAFETY: <flag>: no',
        '(e.g. `SAFETY: money: no`), with a few words why. A flag you don’t answer stops the merge.'
      ]
    : []
  const contained = input.contained?.length
    ? [
        '',
        `This branch also contains the unmerged branch(es) ${input.contained.join(', ')}; their changes are in the diff and are merged with it.`
      ]
    : []
  const diff =
    input.diff.length > REVIEWER_DIFF_MAX_CHARS
      ? `${input.diff.slice(0, REVIEWER_DIFF_MAX_CHARS)}\n[… diff cut at ${REVIEWER_DIFF_MAX_CHARS} characters]`
      : input.diff
  const notes = input.notes.map((n) => `--- note ${n.createdAt} by ${n.author}\n${n.text}`).join('\n\n')
  return [
    'You are an independent code reviewer for Forge Desk tasks. Another Claude Code session built this task;',
    'you share no context with it. Review the change below against its spec. Do not edit files, run commands or',
    'merge anything: only read and judge.',
    '',
    'Check:',
    '1. Does it do what the spec (description + notes, later notes override earlier ones) asks?',
    '2. Obvious bugs.',
    '3. Data-loss risk (deleting or overwriting user data, destructive migrations).',
    '4. Secrets or credentials in the code.',
    '5. Anything outside the spec.',
    '',
    input.policy === 'manual'
      ? 'Matt will decide whether to merge this himself; write for him in plain language: is it safe to merge?'
      : 'If you pass it, it will be merged automatically, so only pass work you would merge yourself.',
    ...safety,
    ...contained,
    '',
    'Answer in short Markdown (at most ~15 lines), then end with exactly these two lines:',
    'SUMMARY: <one plain-language line saying what the change gives Matt, e.g. "Day-job timer: starts at 6 AM, report on the Time page">',
    'VERDICT: PASS   (or VERDICT: CONCERN, with the reasons above it)',
    '',
    `# Task #${input.task.id}: ${input.task.title}`,
    `Project: ${input.project ?? '?'} · branch ${input.branch} vs ${input.baseBranch}`,
    '',
    '## Spec (description)',
    input.task.description || '(empty)',
    '',
    '## Notes (oldest first)',
    notes || '(none)',
    '',
    '## Changed files',
    input.files.join('\n') || '(none)',
    '',
    '## Diff',
    '```diff',
    diff,
    '```'
  ].join('\n')
}

/**
 * The default reviewer: a fresh, headless Claude Code session (`claude -p`), prompt on stdin, with
 * the tools that change things disallowed. FORGE_DESK_REVIEWER_CMD (a JSON array, e.g.
 * ["node","stub.js"]) replaces the whole command (tests use a stub; nothing calls Claude there).
 */
export function claudeReviewer(timeoutMs = 15 * 60_000): Reviewer {
  return ({ prompt, repoPath }) =>
    new Promise((done) => {
      const override = process.env.FORGE_DESK_REVIEWER_CMD
      const [program, ...args] = override
        ? (JSON.parse(override) as string[])
        : // Space-separated (not commas): a claude.cmd install would split commas when run through cmd.
          ['claude', '-p', '--output-format', 'text', '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch']
      const env = { ...process.env }
      // A nested session refuses to start when it thinks it runs inside another one.
      delete env.CLAUDECODE
      let output = ''
      let child
      try {
        child = spawn(program, args, { cwd: repoPath, shell: !override && process.platform === 'win32', windowsHide: true, env })
      } catch (err) {
        done({ ok: false, output: (err as Error).message })
        return
      }
      const timer = setTimeout(() => {
        output += `\n[reviewer stopped after ${Math.round(timeoutMs / 60_000)} min]`
        child.kill()
      }, timeoutMs)
      child.stdout?.on('data', (c: Buffer) => (output += c.toString()))
      child.stderr?.on('data', (c: Buffer) => (output += c.toString()))
      child.on('error', (err) => (output += `\n${err.message}`))
      child.on('close', (code) => {
        clearTimeout(timer)
        done({ ok: code === 0, output: output.trim() })
      })
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(prompt)
    })
}

// ---------- DB backups ----------

const BACKUP_RE = /^forge-desk-\d{8}-\d{6}(-\d+)?\.db$/

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Where backups of `dbPath` go: a `backups` folder next to it. */
export function backupDirFor(dbPath: string): string {
  return join(dirname(dbPath), 'backups')
}

function vacuumInto(source: string, target: string): void {
  // Read-only source connection: the backup can never change the real database.
  const src = new DatabaseSync(source, { readOnly: true })
  try {
    src.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
  } finally {
    src.close()
  }
}

/** Timestamped `VACUUM INTO` copy of the DB (read-only source); keeps the newest AUTO_MERGE_BACKUPS_KEPT. */
export function backupDatabase(dbPath: string, dir: string = backupDirFor(dbPath), now: Date = new Date()): string {
  if (!existsSync(dbPath)) throw new Error(`The database ${dbPath} doesn’t exist`)
  mkdirSync(dir, { recursive: true })
  let target = join(dir, `forge-desk-${stamp(now)}.db`)
  for (let i = 2; existsSync(target); i++) target = join(dir, `forge-desk-${stamp(now)}-${i}.db`)
  vacuumInto(dbPath, target)
  const old = readdirSync(dir)
    .filter((f) => BACKUP_RE.test(f))
    .sort()
  for (const f of old.slice(0, Math.max(0, old.length - AUTO_MERGE_BACKUPS_KEPT))) rmSync(join(dir, f), { force: true })
  return target
}

const RESTORE_MARKER = 'restore-pending.json'

/**
 * Ask for `backupPath` to be restored over the DB at the next start (the app relaunches; the
 * database can't be swapped while it is open). The backup must be in the DB's backups folder.
 */
export function requestRestore(dbPath: string, backupPath: string): void {
  const dir = resolve(backupDirFor(dbPath))
  const file = resolve(backupPath)
  const name = file.slice(dir.length + 1)
  // An auto-merge backup or a daily snapshot (Forge #309).
  if (dirname(file).toLowerCase() !== dir.toLowerCase() || !(BACKUP_RE.test(name) || DAILY_BACKUP_RE.test(name))) {
    throw new TaskError('Only a backup from Forge Desk’s backups folder can be restored')
  }
  if (!existsSync(file)) throw new TaskError(`The backup ${file} doesn’t exist any more`)
  writeFileSync(join(dirname(dbPath), RESTORE_MARKER), JSON.stringify({ backupPath: file, requestedAt: new Date().toISOString() }))
}

/**
 * At start, before the DB is opened: if a restore was requested, keep a safety copy of the current
 * DB (backups/before-restore-<time>.db), then put the backup in its place. Returns what happened.
 */
export function applyPendingRestore(dbPath: string, now: Date = new Date()): { restored: string; safetyCopy: string | null } | null {
  const marker = join(dirname(dbPath), RESTORE_MARKER)
  if (!existsSync(marker)) return null
  let backupPath: string
  try {
    backupPath = (JSON.parse(readFileSync(marker, 'utf8')) as { backupPath: string }).backupPath
  } catch {
    rmSync(marker, { force: true })
    return null
  }
  rmSync(marker, { force: true })
  if (!backupPath || !existsSync(backupPath)) return null
  let safetyCopy: string | null = null
  if (existsSync(dbPath)) {
    const dir = backupDirFor(dbPath)
    mkdirSync(dir, { recursive: true })
    safetyCopy = join(dir, `before-restore-${stamp(now)}.db`)
    vacuumInto(dbPath, safetyCopy)
  }
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true })
  copyFileSync(backupPath, dbPath)
  return { restored: backupPath, safetyCopy }
}

// ---------- the pipeline ----------

export interface AutoMergePipelineOptions {
  store: AutoMergeStore
  review: ReviewService
  tasks: TaskRepository
  reviewer?: Reviewer
  /** The real DB (backups are made of it); null or ':memory:' = no backups */
  dbPath?: string | null
  backupDir?: string
  /** The Forge Desk checkout (backups, installer build): default FORGE_DESK_CHECKOUT, else DEFAULT_CHECKOUT */
  forgeDeskRepo?: string
  /** Installer build after a Forge Desk merge (default `npm run dist`) */
  distCommand?: string
  /** Progress lines (the queue writes them to its log file) */
  log?: (line: string) => void
  now?: () => Date
  /** The merge queue (Forge #325): the merge step waits for its turn behind the Review page's merges */
  mergeQueue?: MergeQueue | null
}

export type AutoMergeRunResult =
  | { outcome: 'skipped'; taskId: number; reason: string }
  | { outcome: 'merged' | 'manual'; taskId: number; entry: AutoMergeEntry }

export class AutoMergePipeline {
  private readonly o: Required<Omit<AutoMergePipelineOptions, 'dbPath' | 'backupDir' | 'mergeQueue'>> & {
    dbPath: string | null
    backupDir: string | null
    mergeQueue: MergeQueue | null
  }

  constructor(opts: AutoMergePipelineOptions) {
    const dbPath = opts.dbPath && opts.dbPath !== ':memory:' ? opts.dbPath : null
    this.o = {
      store: opts.store,
      review: opts.review,
      tasks: opts.tasks,
      reviewer: opts.reviewer ?? claudeReviewer(),
      dbPath,
      backupDir: opts.backupDir ?? (dbPath ? backupDirFor(dbPath) : null),
      forgeDeskRepo: opts.forgeDeskRepo ?? (process.env.FORGE_DESK_CHECKOUT || DEFAULT_CHECKOUT),
      distCommand: opts.distCommand ?? 'npm run dist',
      log: opts.log ?? (() => undefined),
      now: opts.now ?? (() => new Date()),
      mergeQueue: opts.mergeQueue ?? null
    }
  }

  /**
   * The merge step, through the merge queue when there is one (Forge #325): wait for this repo's
   * earlier merges (running Review-page merges ahead of it right here), merge, record the result.
   */
  private async queuedMerge(taskId: number, tip: string, log: (line: string) => void): Promise<MergeResult> {
    const q = this.o.mergeQueue
    if (!q) return this.o.review.merge(taskId, tip, { auto: true })
    let entry: { id: number } | null = null
    try {
      if (q.active(this.o.review.item(taskId).repoPath ?? '').length) log('merge: waiting for its turn in the merge queue')
      entry = await q.acquire(taskId, tip)
      const id = entry.id
      const m = await this.o.review.merge(taskId, tip, { auto: true, queued: true, onProgress: (step) => q.progress(id, step) })
      q.done(id, m)
      return m
    } catch (err) {
      const message = `the merge queue: ${(err as Error).message}`
      if (entry) q.done(entry.id, null, message)
      return { taskId, outcome: 'failed', message, baseBranch: null, branch: null, mergeCommit: null, version: null, conflicts: [], runs: [], followUps: [], flaky: [] }
    }
  }

  isForgeDesk(repoPath: string): boolean {
    return normalizeRepoPath(repoPath) === normalizeRepoPath(this.o.forgeDeskRepo)
  }

  /** Should `done` start the pipeline for this task? (status review, auto-merge on, project with a repo) */
  wants(taskId: number): string | null {
    const t = this.o.tasks.getTask(taskId)
    if (!t) return `task ${taskId} not found`
    if (t.status !== 'review') return `status is ${t.status}, not review`
    if (!this.o.store.settings().enabled) return 'auto-merge is off'
    const item = this.o.review.item(t)
    if (!item.project?.repoPath) return 'the task has no project with a Repo path'
    if (!item.branch) return 'no branch in the hand-back report'
    return null
  }

  async run(taskId: number): Promise<AutoMergeRunResult> {
    const { store, review, tasks, log } = this.o
    const skip = this.wants(taskId)
    if (skip) return { outcome: 'skipped', taskId, reason: skip }
    const task = tasks.getTask(taskId)!
    const item = review.item(task)
    const project = item.project!
    const repoPath = project.repoPath!
    const branch = item.branch!
    const policy = store.getPolicy(project.id).policy
    const settings = store.settings()
    const status = review.status(taskId)
    const reasons: StopReason[] = []
    /** Fixable: the auto-fix task can deal with it (Forge #298). Everything else waits for Matt. */
    const stop = (text: string, short: string, fixable = false): void => {
      reasons.push({ text, short, fixable })
    }
    let reviewerBody: string | null = null
    let failure: string | null = null
    let verdict: ReviewerVerdict | null = null
    let summary: string | null = null
    let reviewerNoteId: number | null = null
    let files: string[] = []
    /** Unmerged branches fully contained in this one: merged with it, their tasks marked done (Forge #313) */
    let contained: string[] = []
    log(`#${taskId} ${task.title}: policy ${policy}, branch ${branch}`)

    if (status.error || !status.baseBranch) stop(status.error ?? 'no base branch', 'repo problem')
    else {
      files = status.files.map((f) => f.path)
      let diff = ''
      try {
        diff = diffText(repoPath, status.baseBranch, branch)
      } catch (err) {
        stop(`couldn’t read the diff: ${(err as Error).message}`, 'diff unreadable')
      }
      // Keyword safety checks first: the reviewer confirms or clears the money / delete-data hits.
      const hits = detectStopConditions({
        files,
        diff,
        title: task.title,
        description: task.description,
        notes: tasks.listNotes(taskId).filter((n) => n.author !== 'claude-code').map((n) => n.text),
        repoPath
      })
      if (!status.merged && status.dependsOn.length) {
        try {
          contained = containedBranches(repoPath, status.baseBranch, branch)
        } catch {
          contained = [...status.dependsOn]
        }
      }
      // a. The independent reviewer (also for manual repos: Matt gets a "safe to merge?" summary).
      log('reviewer: starting')
      const prompt = buildReviewerPrompt({
        safetyFlags: hits,
        contained,
        task,
        notes: tasks.listNotes(taskId),
        project: project.title,
        branch,
        baseBranch: status.baseBranch,
        files,
        diff,
        policy
      })
      const out = await this.o.reviewer({ prompt, repoPath })
      const parsed = parseReviewerVerdict(out.ok ? out.output : '')
      verdict = parsed.verdict
      summary = parsed.summary
      const safe = verdict === 'PASS' ? 'Safe to merge? **Yes**' : 'Safe to merge? **Not without a look**'
      const body = out.ok
        ? parsed.body || '(no details)'
        : `The reviewer session failed, so this counts as CONCERN.\n\n\`\`\`\n${out.output.slice(-2000)}\n\`\`\``
      const note = tasks.addNote(
        taskId,
        `## Reviewer: ${verdict}\n${safe}${summary ? ` · ${summary}` : ''}\n\n${body}\n\n` +
          `_Independent reviewer session (fresh Claude Code, no shared context with the builder) on \`${status.baseBranch}...${branch}\` at \`${status.tip ?? '?'}\`._`,
        'claude-code'
      )
      reviewerNoteId = note.id
      reviewerBody = body
      log(`reviewer: ${verdict}`)

      // c. Stop conditions. Safety stops always wait for Matt; the rest can be auto-fixed.
      if (verdict === 'CONCERN') {
        if (out.ok) stop('the reviewer raised a concern (see the reviewer note)', 'reviewer concern', true)
        else stop('the reviewer session failed, so it counts as a concern (see the reviewer note)', 'reviewer failed')
      }
      // A confirmable hit stops only when the reviewer confirmed it or didn't answer (Forge #313).
      const safety = applySafetyAnswers(hits, out.ok ? parsed.safety : {})
      for (const c of safety.stops) {
        stop(c.confirmable ? `${c.reason}; the reviewer ${parsed.safety[c.category] ? 'confirmed it' : 'didn’t clear it'}` : c.reason, c.category)
      }
      if (safety.cleared.length) log(`safety: cleared by the reviewer: ${safety.cleared.map((c) => c.category).join(', ')}`)
      if (status.merged) stop(`${branch} is already merged into ${status.baseBranch}`, 'already merged')
      else if (status.ahead === 0) stop(`${branch} has no commits that aren’t on ${status.baseBranch}`, 'nothing to merge')
      // Built on unmerged branches: they are all inside this branch (it was built on them) and the
      // reviewer saw their changes in the diff, so they merge with it (Forge #313). Only a branch
      // that isn't fully contained (can't happen for git's --merged list, but checked) stops it.
      const loose = status.dependsOn.filter((d) => !contained.includes(d))
      if (loose.length) stop(`it is built on unmerged branch(es) ${loose.join(', ')} that aren’t fully contained in it; merge those first`, `built on unmerged ${loose.join(', ')}`, true)
      // A contained branch's task tagged [manual] (title or a "[manual]" note) is Matt's to merge: a
      // branch built on it must not merge it past him (Forge #323). Hard stop, never auto-fixed.
      for (const t of this.containedTasks(taskId, repoPath, contained)) {
        if (/\[manual\]/i.test(t.title) || hasManualFlag(tasks.listNotes(t.id).map((n) => n.text))) {
          stop(`it contains the branch of #${t.id} “${t.title}”, which is marked [manual]: Matt merges that himself`, 'manual-tag')
        }
      }
      // Uncommitted changes in the repo folder don't matter any more: the merge runs in its own worktree.
    }
    if (policy === 'manual') {
      reasons.unshift({
        text: isAlwaysManual(repoPath)
          ? `${project.title} is always merged by Matt (its main deploys the live website)`
          : `the merge policy for ${project.title} is manual: Matt merges it from the Review page`,
        short: 'manual policy',
        fixable: false
      })
    } else if (settings.paused) reasons.unshift({ text: 'auto-merge is paused', short: 'paused', fixable: false })

    const base = {
      taskId,
      taskTitle: task.title,
      projectTitle: project.title,
      repoPath,
      branch,
      baseBranch: status.baseBranch,
      summary: summary ?? task.title,
      reviewerVerdict: verdict,
      reviewerNoteId,
      hadMigration: hasMigration(files),
      backupPath: null as string | null,
      mergeCommit: null as string | null,
      version: null as string | null,
      build: null as string | null,
      flaky: [] as string[]
    }
    const fallback = (stops: StopReason[]): AutoMergeRunResult => {
      const why = stops.map((r) => r.text)
      const manualPolicy = policy === 'manual'
      // Fixable reasons only (in an auto repo, not paused): queue a "Fix and re-hand-back" task
      // instead of waiting for Matt, at most AUTO_FIX_MAX_ROUNDS times per task (Forge #298).
      const fix =
        !manualPolicy && stops.every((r) => r.fixable)
          ? this.queueAutoFix(task, item, status.baseBranch, stops, { reviewerBody: verdict === 'CONCERN' ? reviewerBody : null, failure })
          : null
      tasks.addNote(
        taskId,
        manualPolicy
          ? `**Left in Review for Matt** (merge policy: manual). Reviewer verdict: ${verdict ?? 'none'}.` +
              (why.length > 1 ? `\n\nAlso:\n${why.slice(1).map((r) => `- ${r}`).join('\n')}` : '')
          : fix?.task
            ? `**Auto-merge stopped; auto-fix queued: #${fix.task.id}** (round ${fix.round} of ${AUTO_FIX_MAX_ROUNDS}). ` +
              `Claude Code fixes it on \`${branch}\` and hands back; auto-merge then runs again.\n\n${why.map((r) => `- ${r}`).join('\n')}`
            : `**Auto-merge stopped; left in Review for Matt.**${fix ? ` ${fix.note}` : ''}\n\n${why.map((r) => `- ${r}`).join('\n')}`,
        'claude-code'
      )
      if (fix?.task) this.afterAutoFixQueued(task, fix.task, fix.round)
      const entry = store.addEntry(
        { ...base, outcome: 'manual', reasons: why, shortReasons: stops.map((r) => r.short), autoFixTaskId: fix?.task?.id ?? null },
        this.o.now()
      )
      log(`manual: ${why.join('; ')}${fix?.task ? ` (auto-fix #${fix.task.id})` : ''}`)
      return { outcome: 'manual', taskId, entry }
    }
    if (reasons.length) return fallback(reasons)

    // d. Backup of the real DB before a Forge Desk merge that adds a migration.
    if (base.hadMigration && this.isForgeDesk(repoPath)) {
      if (!this.o.dbPath || !this.o.backupDir) {
        return fallback([{ text: 'the change adds a migration, but there is no database file to back up first', short: 'no backup', fixable: false }])
      }
      try {
        base.backupPath = backupDatabase(this.o.dbPath, this.o.backupDir, this.o.now())
        log(`backup: ${base.backupPath}`)
        tasks.addNote(taskId, `Database backed up before merging a migration: \`${base.backupPath}\``, 'claude-code')
      } catch (err) {
        return fallback([{ text: `the database backup before the migration failed: ${(err as Error).message}`, short: 'backup failed', fixable: false }])
      }
    }

    // b + e. Merge (--no-ff + minor version bump), then every verification command on the merged main.
    log('merge: starting (verification commands run after it)')
    const m = await this.queuedMerge(taskId, status.tip ?? '', log)
    log(`merge: ${m.outcome} ${m.message}`)
    if (m.outcome === 'conflict') {
      return fallback([
        { text: `merge conflicts in ${m.conflicts.join(', ')} (the merge was aborted; main is unchanged)`, short: `merge conflicts in ${m.conflicts.slice(0, 3).join(', ')}`, fixable: true }
      ])
    }
    if (m.outcome === 'refused' || m.outcome === 'failed') return fallback([{ text: `the merge didn’t run: ${m.message}`, short: 'merge failed', fixable: false }])
    if (m.outcome === 'verify-failed') {
      const failed = [...m.runs].reverse().find((r) => !r.ok && !r.skipped)
      failure = failed ? `$ ${failed.command}\n${failed.output.split(/\r?\n/).slice(-60).join('\n')}` : null
      return fallback([
        {
          text: `\`${failed?.command ?? 'a check'}\` failed after merging, also on the re-run (exit ${failed?.exitCode ?? '?'}); ${status.baseBranch} was not changed`,
          short: `failing check ${failed?.command ?? ''}`.trim(),
          fixable: true
        }
      ])
    }
    base.mergeCommit = m.mergeCommit
    base.version = m.version
    base.flaky = m.flaky

    // 4. Build the installer (Forge Desk); the app shows "Update ready – Install". Never installs by itself.
    if (this.isForgeDesk(repoPath)) {
      log(`build: ${this.o.distCommand}`)
      const b = await this.buildInstaller(repoPath, status.baseBranch!)
      base.build = b.ok ? `built (${this.o.distCommand})` : `${this.o.distCommand} failed (${b.message})`
      log(`build: ${base.build}`)
    }

    // f. Done, with a note on what merged and how to undo it.
    const entry = store.addEntry({ ...base, outcome: 'merged', reasons: [] }, this.o.now())
    tasks.addNote(
      taskId,
      [
        `## Auto-merged`,
        `\`${branch}\` → \`${status.baseBranch}\` as \`${m.mergeCommit}\` (local, not pushed)${m.version ? `, version ${m.version}` : ''}.`,
        `- Reviewer: ${verdict}${summary ? ` · ${summary}` : ''}`,
        `- Checks: every verification command from CLAUDE.md passed on the merged \`${status.baseBranch}\`` +
          (m.flaky.length ? ` (flaky, passed on the re-run: ${m.flaky.map((c) => `\`${c}\``).join(', ')}; a task to fix that is queued).` : '.'),
        `- Backup: ${base.backupPath ? `\`${base.backupPath}\`` : 'none (no migration)'}`,
        ...(base.build ? [`- Installer: ${base.build}${base.build.startsWith('built') ? '; install it from the “Update ready” banner' : ''}`] : []),
        `- Undo: the Undo button on the Review page or the Brief (auto-merge #${entry.id}), or by hand: ` +
          `\`git -C "${repoPath}" revert -m 1 ${m.mergeCommit}\`, bump the minor version, rebuild` +
          (base.backupPath ? `, and restore the backup if the migration should go too.` : '.')
      ].join('\n'),
      'claude-code'
    )
    tasks.completeTask(taskId)
    this.completeFixedOrigin(task, m.mergeCommit)
    this.completeContained(taskId, repoPath, contained, m.mergeCommit)
    log(`done: auto-merge #${entry.id}`)
    return { outcome: 'merged', taskId, entry }
  }

  /**
   * Tasks in Review whose branch was merged along with this one (fully contained in it): note
   * "merged via #N" and mark them done (Forge #313).
   */
  /** Open tasks (not done) in this repo whose branch is one of `contained` (Forge #313 / #323). */
  private containedTasks(taskId: number, repoPath: string, contained: string[]): Task[] {
    if (!contained.length) return []
    const { tasks, review } = this.o
    const out: Task[] = []
    for (const t of tasks.listTasks({})) {
      if (t.id === taskId || t.status === 'done' || t.level === 'vision' || t.level === 'project') continue
      const it = review.item(t)
      const b = it.branch
      if (!b || !contained.includes(b) || !it.repoPath || normalizeRepoPath(it.repoPath) !== normalizeRepoPath(repoPath)) continue
      out.push(t)
    }
    return out
  }

  private completeContained(taskId: number, repoPath: string, contained: string[], mergeCommit: string | null): void {
    if (!contained.length) return
    const { tasks, review } = this.o
    for (const t of tasks.listTasks({ status: 'review' })) {
      if (t.id === taskId) continue
      const it = review.item(t)
      const b = it.branch
      if (!b || !contained.includes(b) || !it.repoPath || normalizeRepoPath(it.repoPath) !== normalizeRepoPath(repoPath)) continue
      tasks.addNote(t.id, `Merged via #${taskId}: \`${b}\` was fully contained in its branch (merge commit \`${mergeCommit ?? '?'}\`).`, 'claude-code')
      tasks.completeTask(t.id)
      this.o.log(`contained: #${t.id} (${b}) done, merged via #${taskId}`)
    }
  }

  // ---------- auto-fix (Forge #298) ----------

  /** Every "Fix and re-hand-back" task made for `origin` (any status), oldest first. */
  autoFixTasks(origin: number): Task[] {
    const prefix = `${AUTO_FIX_TITLE_PREFIX}${origin}:`
    return this.o.tasks
      .listTasks({ assignee: 'claude-code' })
      .filter((t) => t.title.startsWith(prefix))
      .sort((a, b) => a.id - b.id)
  }

  /**
   * Queue a claude-code task right after `task` (same parent) to fix what stopped the merge on the
   * same branch and hand back again. Null task (with a note) once AUTO_FIX_MAX_ROUNDS were used.
   */
  private queueAutoFix(
    task: Task,
    item: ReviewItem,
    base: string | null,
    stops: StopReason[],
    details: { reviewerBody: string | null; failure: string | null }
  ): { task: Task | null; round: number; note: string } {
    const { tasks } = this.o
    const origin = autoFixOrigin(task.title) ?? task.id
    const used = this.autoFixTasks(origin).length
    if (used >= AUTO_FIX_MAX_ROUNDS) {
      return { task: null, round: used, note: `Auto-fix already tried ${used} round${used === 1 ? '' : 's'}, so it waits for Matt now.` }
    }
    if (task.parentId == null) return { task: null, round: used, note: 'No auto-fix: the item has no parent to add it under.' }
    const originTask = tasks.getTask(origin) ?? task
    const round = used + 1
    const branch = item.branch ?? '?'
    const baseName = base ?? 'main'
    const short = stops.map((r) => r.short).join('; ')
    const title = `${AUTO_FIX_TITLE_PREFIX}${origin}: ${short.length > 110 ? `${short.slice(0, 109)}…` : short}`
    const dependsOn = stops.some((r) => r.short.startsWith('built on unmerged'))
    const description = [
      `Auto-merge of #${origin} “${originTask.title}” stopped (auto-fix round ${round} of ${AUTO_FIX_MAX_ROUNDS}). ` +
        'Fix it on the same branch and hand back; auto-merge then runs again by itself.',
      '',
      `**Work on the existing branch \`${branch}\`** in \`${item.repoPath ?? '?'}\` (base \`${baseName}\`); don't create a new branch.`,
      '',
      '### Why it stopped',
      ...stops.map((r) => `- ${r.text}`),
      ...(details.reviewerBody ? ['', '### The reviewer’s note', details.reviewerBody] : []),
      ...(details.failure ? ['', '### Failing output', '```', details.failure, '```'] : []),
      '',
      '### What to do',
      `1. \`git switch ${branch}\`, then merge the latest \`${baseName}\` into it and resolve any conflicts, keeping both sides' intent.`,
      ...(dependsOn
        ? [
            `2. It was built on another unmerged branch: rebuild it on \`${baseName}\` so it only carries #${origin}'s own commits ` +
              `(e.g. \`git rebase --onto ${baseName} <that branch> ${branch}\`), and note the dependency instead.`
          ]
        : []),
      `${dependsOn ? 3 : 2}. Fix each point above. The spec is #${origin} (description + notes); read it with get_task.`,
      `${dependsOn ? 4 : 3}. Run every verification command from CLAUDE.md and make them pass.`,
      `${dependsOn ? 5 : 4}. Commit on \`${branch}\` and hand back with the usual report (**Branch:** \`${branch}\`), status review. Don't merge or push.`
    ].join('\n')
    const fix = tasks.createTask({
      parentId: task.parentId,
      level: task.level,
      title,
      assignee: 'claude-code',
      priority: higherPriority(originTask.priority, 'high'),
      description
    })
    // Right after the current one among its siblings.
    const siblings = tasks
      .listTasks({ parentId: task.parentId })
      .filter((t) => t.id !== fix.id)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
    const at = siblings.findIndex((t) => t.id === task.id)
    if (at >= 0) tasks.moveTask(fix.id, task.parentId, at + 1)
    return { task: fix, round, note: '' }
  }

  /** Notes on the original task; an earlier fix task that didn't pass is closed in favour of the new one. */
  private afterAutoFixQueued(task: Task, fix: Task, round: number): void {
    const { tasks } = this.o
    const origin = autoFixOrigin(task.title)
    if (origin != null && origin !== task.id) {
      if (tasks.getTask(origin)) tasks.addNote(origin, `Auto-fix round ${round - 1} (#${task.id}) didn’t pass auto-merge; round ${round} queued: #${fix.id}.`, 'claude-code')
      tasks.addNote(task.id, `Continued in #${fix.id} (auto-fix round ${round} of ${AUTO_FIX_MAX_ROUNDS}).`, 'claude-code')
      tasks.completeTask(task.id)
    }
  }

  /** A fix task merged: its original task (and any older fix rounds still open) are done too. */
  private completeFixedOrigin(task: Task, mergeCommit: string | null): void {
    const { tasks } = this.o
    const origin = autoFixOrigin(task.title)
    if (origin == null || origin === task.id) return
    for (const t of [tasks.getTask(origin), ...this.autoFixTasks(origin)]) {
      if (!t || t.id === task.id || t.status === 'done') continue
      tasks.addNote(t.id, `Merged through auto-fix #${task.id}${mergeCommit ? ` as \`${mergeCommit}\`` : ''}.`, 'claude-code')
      tasks.completeTask(t.id)
    }
  }

  /**
   * `npm run dist` (Forge Desk) on the freshly merged base branch, in the merge worktree, then the
   * installers are copied into the checkout's dist/ (where the app's "Update ready" banner looks).
   */
  private async buildInstaller(repoPath: string, base: string): Promise<{ ok: boolean; message: string }> {
    let wt: string
    try {
      wt = prepareMergeWorktree(repoPath, base)
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
    const b = await runCommand(this.o.distCommand, wt, 30 * 60_000)
    if (!b.ok) return { ok: false, message: `exit ${b.exitCode ?? '?'}` }
    copyDistFiles(wt, repoPath)
    return { ok: true, message: 'built' }
  }

  /**
   * Undo an auto-merge: `git revert -m 1 <merge>` on the base branch (later merges stay), with the
   * version moved forward (HEAD's version, bumped) so the installed app sees a newer build, then
   * rebuild (Forge Desk). The task goes back to Review. The DB backup (if any) is only offered.
   */
  async undo(entryId: number, opts: { rebuild?: boolean } = {}): Promise<AutoMergeUndoResult> {
    const { store, tasks } = this.o
    const entry = store.entry(entryId)
    if (entry.outcome !== 'merged' || !entry.mergeCommit) throw new TaskError('That run didn’t merge anything')
    if (entry.undoneAt) throw new TaskError(`Already undone (${entry.undoCommit ?? ''})`)
    if (store.runningIn(entry.repoPath)) throw new TaskError('Auto-merge is running in this repo right now; try again when it finishes')
    const repoPath = entry.repoPath
    const base = baseBranch(repoPath)
    if (!base) throw new TaskError('No base branch in the repo')
    if (!isAncestor(repoPath, entry.mergeCommit, base)) throw new TaskError(`${entry.mergeCommit} isn’t on ${base} any more`)
    const parents = gitOut(repoPath, ['rev-list', '--parents', '-n', '1', entry.mergeCommit]).split(' ')
    if (parents.length !== 3) throw new TaskError(`${entry.mergeCommit} isn’t a merge commit`)
    // The revert is made in the merge worktree (Forge #298), then the base branch is moved to it.
    const from = gitOut(repoPath, ['rev-parse', `refs/heads/${base}`])
    const wt = prepareMergeWorktree(repoPath, base)
    const versionFiles = ['package.json', 'package-lock.json'].filter((f) => git(wt, ['cat-file', '-e', `HEAD:${f}`]).ok)
    const r = git(wt, ['revert', '-m', '1', '--no-commit', entry.mergeCommit])
    if (!r.ok) {
      const conflicts = conflictedFiles(wt)
      const other = conflicts.filter((f) => !versionFiles.includes(f))
      if (!conflicts.length || other.length) {
        git(wt, ['revert', '--abort'])
        throw new TaskError(
          `Undo hit conflicts${other.length ? ` in ${other.join(', ')}` : ''}; nothing changed. ` +
            `Revert by hand: git -C "${repoPath}" revert -m 1 ${entry.mergeCommit}`
        )
      }
    }
    // Keep HEAD's version (a later merge may have bumped it again), then bump it: newer than installed.
    for (const f of versionFiles) {
      if (conflictedFiles(wt).includes(f)) {
        git(wt, ['checkout', 'HEAD', '--', f])
        continue
      }
      const headVersion = packageVersion(git(wt, ['show', `HEAD:${f === 'package-lock.json' ? 'package.json' : f}`]).stdout)
      const file = join(wt, f)
      if (headVersion && existsSync(file)) writeFileSync(file, withVersion(readFileSync(file, 'utf8'), headVersion, f === 'package-lock.json'))
    }
    const bump = versionFiles.length ? bumpRepoVersion(wt) : null
    if (versionFiles.length) git(wt, ['add', '--', ...versionFiles])
    const task = tasks.getTask(entry.taskId)
    const msg = `Revert auto-merge of ${entry.branch} (Forge #${entry.taskId}${task ? `: ${task.title}` : ''})`
    const c = git(wt, ['commit', '--no-edit', '-m', msg])
    if (!c.ok) {
      git(wt, ['revert', '--abort'])
      git(wt, ['reset', '--merge'])
      throw new TaskError(`Undo couldn’t commit the revert: ${(c.stderr || c.stdout).trim()}`)
    }
    const revertSha = gitOut(wt, ['rev-parse', 'HEAD'])
    const moved = advanceBranch(repoPath, base, from, revertSha)
    if (moved) throw new TaskError(`Undo: the revert was made in the merge worktree, but ${moved}`)
    const revertCommit = gitOut(wt, ['rev-parse', '--short', 'HEAD'])
    const updated = store.updateEntry(entryId, { undoneAt: this.o.now().toISOString(), undoCommit: revertCommit })
    let build: AutoMergeUndoResult['build'] = null
    if ((opts.rebuild ?? true) && this.isForgeDesk(repoPath)) {
      const b = await this.buildInstaller(repoPath, base)
      build = { ok: b.ok, message: b.ok ? `Rebuilt (${this.o.distCommand}).` : `${this.o.distCommand} failed (${b.message}).` }
    }
    if (task) {
      tasks.addNote(
        entry.taskId,
        `Auto-merge undone: \`${entry.mergeCommit}\` reverted on \`${base}\` as \`${revertCommit}\`` +
          `${bump ? ` (version ${bump.to})` : ''}. The branch \`${entry.branch}\` is unchanged; back in Review.` +
          (entry.backupPath ? ` The merge had a migration; the DB backup is \`${entry.backupPath}\`.` : '') +
          (build ? ` ${build.message}` : ''),
        'me'
      )
      if (task.status !== 'review') tasks.updateTask(entry.taskId, { status: 'review' })
    }
    return { entry: updated, revertCommit, version: bump?.to ?? null, backupPath: entry.backupPath, build }
  }
}

/** A reason the pipeline didn't merge. `fixable` = an auto-fix task can deal with it (Forge #298). */
interface StopReason {
  text: string
  /** A few words for the fix task's title */
  short: string
  fixable: boolean
}

function higherPriority(a: Priority, b: Priority): Priority {
  return PRIORITIES.indexOf(a) >= PRIORITIES.indexOf(b) ? a : b
}

/** Copy the build's top-level files (installers) from `<from>/dist` into `<to>/dist`. */
function copyDistFiles(from: string, to: string): void {
  const src = join(from, 'dist')
  if (!existsSync(src)) return
  const dest = join(to, 'dist')
  mkdirSync(dest, { recursive: true })
  for (const f of readdirSync(src)) {
    const file = join(src, f)
    if (statSync(file).isFile()) copyFileSync(file, join(dest, f))
  }
}

/** Today's auto-merge runs for the Brief ("Merged today"). */
export function autoMergesToday(store: AutoMergeStore, now: Date = new Date()): AutoMergeEntry[] {
  return store.onDay(toLocalDateString(now))
}
