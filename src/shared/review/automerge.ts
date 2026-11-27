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
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { TaskError, normalizeRepoPath, type TaskRepository } from '../db/repository.ts'
import type { Note, Task } from '../db/model.ts'
import { toLocalDateString } from '../db/dates.ts'
import { DAILY_BACKUP_RE } from '../db/backups.ts'
import { DEFAULT_CHECKOUT } from '../update/service.ts'
import { bumpRepoVersion, packageVersion, withVersion } from '../update/package-version.ts'
import type { ReviewService } from './service.ts'
import { baseBranch, conflictedFiles, currentBranch, diffText, dirtyFiles, git, gitOut, isAncestor, runCommand, shortHash } from './git.ts'
import {
  AUTO_MERGE_BACKUPS_KEPT,
  AUTO_MERGE_ENABLED_KEY,
  AUTO_MERGE_LOG_KEY,
  AUTO_MERGE_LOG_MAX,
  AUTO_MERGE_PAUSED_KEY,
  AUTO_MERGE_RUNNING_KEY,
  AUTO_MERGE_STALE_SECONDS,
  MERGE_POLICY_KEY_PREFIX,
  defaultMergePolicy,
  detectStopConditions,
  hasMigration,
  isMergePolicy,
  parseReviewerVerdict,
  type AutoMergeEntry,
  type AutoMergeRunning,
  type AutoMergeSettings,
  type AutoMergeUndoResult,
  type MergePolicy,
  type ProjectMergePolicy,
  type ReviewerVerdict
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

  /** The pipeline running now (its process is alive and it isn't stale), else null. */
  running(now: Date = new Date()): AutoMergeRunning | null {
    const raw = this.get(AUTO_MERGE_RUNNING_KEY)
    if (!raw) return null
    let r: AutoMergeRunning
    try {
      r = JSON.parse(raw) as AutoMergeRunning
    } catch {
      return null
    }
    if ((now.getTime() - Date.parse(r.startedAt)) / 1000 > AUTO_MERGE_STALE_SECONDS) return null
    return processAlive(r.pid) ? r : null
  }

  setRunning(r: AutoMergeRunning | null): void {
    this.set(AUTO_MERGE_RUNNING_KEY, r ? JSON.stringify(r) : null)
  }

  /** Clear the marker only if it is this process's (a newer run may have replaced it). */
  clearRunning(pid: number): void {
    const raw = this.get(AUTO_MERGE_RUNNING_KEY)
    if (!raw) return
    try {
      if ((JSON.parse(raw) as AutoMergeRunning).pid !== pid) return
    } catch {
      // malformed: clear it
    }
    this.set(AUTO_MERGE_RUNNING_KEY, null)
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

function processAlive(pid: number): boolean {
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
}): string {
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
}

export type AutoMergeRunResult =
  | { outcome: 'skipped'; taskId: number; reason: string }
  | { outcome: 'merged' | 'manual'; taskId: number; entry: AutoMergeEntry }

export class AutoMergePipeline {
  private readonly o: Required<Omit<AutoMergePipelineOptions, 'dbPath' | 'backupDir'>> & { dbPath: string | null; backupDir: string | null }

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
      now: opts.now ?? (() => new Date())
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
    const reasons: string[] = []
    let verdict: ReviewerVerdict | null = null
    let summary: string | null = null
    let reviewerNoteId: number | null = null
    let files: string[] = []
    log(`#${taskId} ${task.title}: policy ${policy}, branch ${branch}`)

    if (status.error || !status.baseBranch) reasons.push(status.error ?? 'no base branch')
    else {
      files = status.files.map((f) => f.path)
      let diff = ''
      try {
        diff = diffText(repoPath, status.baseBranch, branch)
      } catch (err) {
        reasons.push(`couldn’t read the diff: ${(err as Error).message}`)
      }
      // a. The independent reviewer (also for manual repos: Matt gets a "safe to merge?" summary).
      log('reviewer: starting')
      const prompt = buildReviewerPrompt({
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
      log(`reviewer: ${verdict}`)

      // c. Stop conditions.
      if (verdict === 'CONCERN') reasons.push('the reviewer raised a concern (see the reviewer note)')
      for (const c of detectStopConditions({
        files,
        diff,
        title: task.title,
        description: task.description,
        notes: tasks.listNotes(taskId).filter((n) => n.author !== 'claude-code').map((n) => n.text)
      })) {
        reasons.push(c.reason)
      }
      if (status.merged) reasons.push(`${branch} is already merged into ${status.baseBranch}`)
      else if (status.ahead === 0) reasons.push(`${branch} has no commits that aren’t on ${status.baseBranch}`)
      if (status.dependsOn.length) reasons.push(`it is built on unmerged branch(es) ${status.dependsOn.join(', ')}; merge those first`)
      if (status.dirty.length) reasons.push(`the repo has uncommitted changes (${status.dirty.slice(0, 5).join(', ')})`)
    }
    if (policy === 'manual') reasons.unshift(`the merge policy for ${project.title} is manual: Matt merges it from the Review page`)
    else if (settings.paused) reasons.unshift('auto-merge is paused')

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
      build: null as string | null
    }
    const fallback = (why: string[]): AutoMergeRunResult => {
      const manualPolicy = policy === 'manual'
      tasks.addNote(
        taskId,
        manualPolicy
          ? `**Left in Review for Matt** (merge policy: manual). Reviewer verdict: ${verdict ?? 'none'}.` +
              (why.length > 1 ? `\n\nAlso:\n${why.slice(1).map((r) => `- ${r}`).join('\n')}` : '')
          : `**Auto-merge stopped; left in Review for Matt.**\n\n${why.map((r) => `- ${r}`).join('\n')}`,
        'claude-code'
      )
      const entry = store.addEntry({ ...base, outcome: 'manual', reasons: why }, this.o.now())
      log(`manual: ${why.join('; ')}`)
      return { outcome: 'manual', taskId, entry }
    }
    if (reasons.length) return fallback(reasons)

    // d. Backup of the real DB before a Forge Desk merge that adds a migration.
    if (base.hadMigration && this.isForgeDesk(repoPath)) {
      if (!this.o.dbPath || !this.o.backupDir) return fallback(['the change adds a migration, but there is no database file to back up first'])
      try {
        base.backupPath = backupDatabase(this.o.dbPath, this.o.backupDir, this.o.now())
        log(`backup: ${base.backupPath}`)
        tasks.addNote(taskId, `Database backed up before merging a migration: \`${base.backupPath}\``, 'claude-code')
      } catch (err) {
        return fallback([`the database backup before the migration failed: ${(err as Error).message}`])
      }
    }

    // b + e. Merge (--no-ff + minor version bump), then every verification command on the merged main.
    log('merge: starting (verification commands run after it)')
    const m = await review.merge(taskId, status.tip ?? '', { auto: true })
    log(`merge: ${m.outcome} ${m.message}`)
    if (m.outcome === 'conflict') return fallback([`merge conflicts in ${m.conflicts.join(', ')} (the merge was aborted)`])
    if (m.outcome === 'refused' || m.outcome === 'failed') return fallback([`the merge didn’t run: ${m.message}`])
    if (m.outcome === 'verify-failed') {
      const failed = m.runs.find((r) => !r.ok && !r.skipped)
      let undone = 'it was taken back out'
      try {
        review.undoMerge(taskId, m.mergeCommit!)
      } catch (err) {
        undone = `taking it back out failed (${(err as Error).message}); undo it by hand`
      }
      return fallback([`\`${failed?.command ?? 'a check'}\` failed after merging (exit ${failed?.exitCode ?? '?'}); ${undone}`])
    }
    base.mergeCommit = m.mergeCommit
    base.version = m.version

    // 4. Build the installer (Forge Desk); the app shows "Update ready – Install". Never installs by itself.
    if (this.isForgeDesk(repoPath)) {
      log(`build: ${this.o.distCommand}`)
      const b = await runCommand(this.o.distCommand, repoPath, 30 * 60_000)
      base.build = b.ok ? `built (${this.o.distCommand})` : `${this.o.distCommand} failed (exit ${b.exitCode ?? '?'})`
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
        `- Checks: every verification command from CLAUDE.md passed on the merged \`${status.baseBranch}\`.`,
        `- Backup: ${base.backupPath ? `\`${base.backupPath}\`` : 'none (no migration)'}`,
        ...(base.build ? [`- Installer: ${base.build}${base.build.startsWith('built') ? '; install it from the “Update ready” banner' : ''}`] : []),
        `- Undo: the Undo button on the Review page or the Brief (auto-merge #${entry.id}), or by hand: ` +
          `\`git -C "${repoPath}" revert -m 1 ${m.mergeCommit}\`, bump the minor version, rebuild` +
          (base.backupPath ? `, and restore the backup if the migration should go too.` : '.')
      ].join('\n'),
      'claude-code'
    )
    tasks.completeTask(taskId)
    log(`done: auto-merge #${entry.id}`)
    return { outcome: 'merged', taskId, entry }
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
    if (store.running()) throw new TaskError('Auto-merge is running right now; try again when it finishes')
    const repoPath = entry.repoPath
    const base = baseBranch(repoPath)
    if (!base) throw new TaskError('No base branch in the repo')
    const dirty = dirtyFiles(repoPath)
    if (dirty.length) throw new TaskError(`The repo has uncommitted changes (${dirty.slice(0, 5).join(', ')}); not undoing`)
    if (!isAncestor(repoPath, entry.mergeCommit, base)) throw new TaskError(`${entry.mergeCommit} isn’t on ${base} any more`)
    const parents = gitOut(repoPath, ['rev-list', '--parents', '-n', '1', entry.mergeCommit]).split(' ')
    if (parents.length !== 3) throw new TaskError(`${entry.mergeCommit} isn’t a merge commit`)
    if (currentBranch(repoPath) !== base) {
      const sw = git(repoPath, ['switch', base])
      if (!sw.ok) throw new TaskError(`Couldn’t switch to ${base}: ${sw.stderr.trim()}`)
    }
    const versionFiles = ['package.json', 'package-lock.json'].filter((f) => git(repoPath, ['cat-file', '-e', `HEAD:${f}`]).ok)
    const r = git(repoPath, ['revert', '-m', '1', '--no-commit', entry.mergeCommit])
    if (!r.ok) {
      const conflicts = conflictedFiles(repoPath)
      const other = conflicts.filter((f) => !versionFiles.includes(f))
      if (!conflicts.length || other.length) {
        git(repoPath, ['revert', '--abort'])
        throw new TaskError(
          `Undo hit conflicts${other.length ? ` in ${other.join(', ')}` : ''}; nothing changed. ` +
            `Revert by hand: git -C "${repoPath}" revert -m 1 ${entry.mergeCommit}`
        )
      }
    }
    // Keep HEAD's version (a later merge may have bumped it again), then bump it: newer than installed.
    for (const f of versionFiles) {
      if (conflictedFiles(repoPath).includes(f)) {
        git(repoPath, ['checkout', 'HEAD', '--', f])
        continue
      }
      const headVersion = packageVersion(git(repoPath, ['show', `HEAD:${f === 'package-lock.json' ? 'package.json' : f}`]).stdout)
      const file = join(repoPath, f)
      if (headVersion && existsSync(file)) writeFileSync(file, withVersion(readFileSync(file, 'utf8'), headVersion, f === 'package-lock.json'))
    }
    const bump = versionFiles.length ? bumpRepoVersion(repoPath) : null
    if (versionFiles.length) git(repoPath, ['add', '--', ...versionFiles])
    const task = tasks.getTask(entry.taskId)
    const msg = `Revert auto-merge of ${entry.branch} (Forge #${entry.taskId}${task ? `: ${task.title}` : ''})`
    const c = git(repoPath, ['commit', '--no-edit', '-m', msg])
    if (!c.ok) {
      git(repoPath, ['revert', '--abort'])
      git(repoPath, ['reset', '--merge'])
      throw new TaskError(`Undo couldn’t commit the revert: ${(c.stderr || c.stdout).trim()}`)
    }
    const revertCommit = shortHash(repoPath, 'HEAD') ?? ''
    const updated = store.updateEntry(entryId, { undoneAt: this.o.now().toISOString(), undoCommit: revertCommit })
    let build: AutoMergeUndoResult['build'] = null
    if ((opts.rebuild ?? true) && this.isForgeDesk(repoPath)) {
      const b = await runCommand(this.o.distCommand, repoPath, 30 * 60_000)
      build = { ok: b.ok, message: b.ok ? `Rebuilt (${this.o.distCommand}).` : `${this.o.distCommand} failed (exit ${b.exitCode ?? '?'}).` }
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

/** Today's auto-merge runs for the Brief ("Merged today"). */
export function autoMergesToday(store: AutoMergeStore, now: Date = new Date()): AutoMergeEntry[] {
  return store.onDay(toLocalDateString(now))
}
