// Auto-merge mode (Forge #207): merge policy per project, the stop conditions that send a finished
// task back to manual review, and the reviewer's verdict. Pure module (types + helpers, no Node
// imports): safe to import from the renderer. The pipeline itself is in automerge.ts.

/** `auto` = the work queue may merge a finished task after the checks; `manual` = Matt clicks Merge. */
export type MergePolicy = 'auto' | 'manual'
export const MERGE_POLICIES: readonly MergePolicy[] = ['auto', 'manual']

/** app_settings keys */
export const MERGE_POLICY_KEY_PREFIX = 'mergePolicy.'
/** "Auto-merge on/off" (queue setting; default on). Off = the pipeline doesn't run at all. */
export const AUTO_MERGE_ENABLED_KEY = 'autoMerge.enabled'
/** The big "Pause auto-merge" switch: the reviewer still runs, but nothing is merged. */
export const AUTO_MERGE_PAUSED_KEY = 'autoMerge.paused'
/** JSON array of AutoMergeEntry, newest first, capped at AUTO_MERGE_LOG_MAX */
export const AUTO_MERGE_LOG_KEY = 'autoMerge.log'
/** JSON AutoMergeRunning while a pipeline runs (the queue hands out no task meanwhile) */
export const AUTO_MERGE_RUNNING_KEY = 'autoMerge.running'
export const AUTO_MERGE_LOG_MAX = 200
/** A running marker older than this is treated as dead (a pipeline never takes this long). */
export const AUTO_MERGE_STALE_SECONDS = 3 * 3600
/** Timestamped DB backups kept before migration merges */
export const AUTO_MERGE_BACKUPS_KEPT = 10

/**
 * Repos whose projects default to `auto`. Everything else (incl. new projects and TFWebsite_2,
 * whose main auto-deploys to production with real users, payments and auth) defaults to `manual`.
 */
export const AUTO_MERGE_DEFAULT_REPOS: readonly string[] = [
  'E:\\Coding\\Forge_Desk',
  'E:\\Coding\\Art_Projects',
  // Static site with no payments, passwords or user data: auto is fine even once it is live.
  'E:\\Coding\\Hive_Mind_Domination'
]

/**
 * Repos that are never merged automatically, whatever is saved (Forge #298): TFWebsite_2's main
 * deploys togetherforge.net to production. Only Matt merges it.
 */
export const ALWAYS_MANUAL_REPOS: readonly string[] = ['E:\\Coding\\TFWebsite_2']

export function isAlwaysManual(repoPath: string | null | undefined): boolean {
  return Boolean(repoPath) && ALWAYS_MANUAL_REPOS.some((r) => samePath(r, repoPath!))
}

// ---------- auto-fix (Forge #298) ----------

/** Automatic "Fix and re-hand-back" rounds per task before it waits for Matt. */
export const AUTO_FIX_MAX_ROUNDS = 2
export const AUTO_FIX_TITLE_PREFIX = 'Fix and re-hand-back #'

/** The original task a "Fix and re-hand-back #N: …" task belongs to, or null. */
export function autoFixOrigin(title: string): number | null {
  const m = /^Fix and re-hand-back #(\d+):/.exec(title.trim())
  return m ? Number(m[1]) : null
}

/** Same rule as TaskRepository's normalizeRepoPath (kept here so the renderer can use it). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string =>
    p
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/([a-z])\//i, '$1:/')
      .replace(/\/+$/, '')
      .toLowerCase()
  return norm(a) === norm(b)
}

/** The policy a project gets when none is saved: auto only for the known safe repos. */
export function defaultMergePolicy(repoPath: string | null | undefined): MergePolicy {
  if (!repoPath || isAlwaysManual(repoPath)) return 'manual'
  return AUTO_MERGE_DEFAULT_REPOS.some((r) => samePath(r, repoPath)) ? 'auto' : 'manual'
}

export function isMergePolicy(v: unknown): v is MergePolicy {
  return v === 'auto' || v === 'manual'
}

/** A project with a repo path and its merge policy (Settings, Review page, MCP get_merge_policy). */
export interface ProjectMergePolicy {
  projectId: number
  title: string
  repoPath: string
  policy: MergePolicy
  /** True when nothing is saved and the default applies */
  isDefault: boolean
  /** Always manual, can't be switched to auto (TFWebsite_2; Forge #298) */
  locked?: boolean
}

export interface AutoMergeSettings {
  /** Auto-merge on (default) / off */
  enabled: boolean
  /** "Pause auto-merge" switch */
  paused: boolean
  /** A pipeline running right now, or null */
  running: AutoMergeRunning | null
}

export interface AutoMergeRunning {
  taskId: number
  repoPath: string
  pid: number
  startedAt: string
  /** Where the pipeline writes its output */
  logPath: string | null
}

export type ReviewerVerdict = 'PASS' | 'CONCERN'

/** One run of the pipeline on a finished task: merged, or fell back to manual review. */
export interface AutoMergeEntry {
  id: number
  taskId: number
  taskTitle: string
  projectTitle: string | null
  repoPath: string
  branch: string
  baseBranch: string | null
  outcome: 'merged' | 'manual'
  /** Why it fell back to manual review (empty when merged) */
  reasons: string[]
  /** Plain-language one-liner (from the reviewer, else the task title) */
  summary: string
  reviewerVerdict: ReviewerVerdict | null
  /** The task note with the reviewer's report */
  reviewerNoteId: number | null
  mergeCommit: string | null
  version: string | null
  /** DB backup made before a merge that adds a migration (Forge Desk only) */
  backupPath: string | null
  hadMigration: boolean
  /** Installer build after a Forge Desk merge: null = not built, else ok/failed text */
  build: string | null
  createdAt: string
  undoneAt: string | null
  undoCommit: string | null
  /** The "Fix and re-hand-back" task queued instead of waiting for Matt (Forge #298) */
  autoFixTaskId?: number | null
  /** Checks that failed once and passed on the re-run (merged anyway, Forge #298) */
  flaky?: string[]
}

export interface AutoMergeUndoResult {
  entry: AutoMergeEntry
  revertCommit: string
  version: string | null
  /** The DB backup that can be restored (the merge had a migration), else null */
  backupPath: string | null
  /** Rebuild after the revert (Forge Desk only): null = not attempted */
  build: { ok: boolean; message: string } | null
}

// ---------- stop conditions ----------

export type StopCategory = 'money' | 'credentials' | 'delete-data' | 'pc-control' | 'manual-tag' | 'matt-reviews'

export interface StopCondition {
  category: StopCategory
  reason: string
}

export const STOP_LABEL: Record<StopCategory, string> = {
  money: 'touches money data or code',
  credentials: 'touches credentials or key storage',
  'delete-data': 'deletes user data or drops/rewrites tables',
  'pc-control': 'controls the PC (shutdown, process kills, startup entries)',
  'manual-tag': 'the task is tagged [manual]',
  'matt-reviews': 'the spec says Matt reviews it'
}

/** Files whose content is only scanned by path rules (docs and tests mention these words freely). */
function isDocOrTest(path: string): boolean {
  return /\.(md|txt)$/i.test(path) || /(^|\/)(scripts\/[^/]*-smoke\.ts|[^/]*\.(test|spec)\.[jt]sx?|__tests__\/)/i.test(path) ||
    /(^|\/)scripts\/(fixtures|imap-mock)/i.test(path)
}

const PATH_RULES: { category: StopCategory; re: RegExp }[] = [
  { category: 'money', re: /(^|\/)(money|payments?|billing|stripe|checkout|simplefin|invoices?)([\/._-]|$)/i },
  { category: 'credentials', re: /(^|\/)(\.env(\.|$)|[^/]*(secret|credential|keystore|key-store|keychain)[^/]*)/i },
  { category: 'pc-control', re: /(^|\/)tools\/shortcuts\//i }
]

const LINE_RULES: { category: StopCategory; re: RegExp }[] = [
  { category: 'money', re: /\b(stripe|simplefin|MoneyRepository|MoneyService|paypal|payment_intent)\b/i },
  {
    category: 'credentials',
    re: /\b(CredWrite|CredRead|CredDelete|ProtectedData|DPAPI|keytar|safeStorage|setPassword|getPassword|privateKey)\b|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|sk-ant-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}/
  },
  {
    category: 'delete-data',
    re: /\b(DROP\s+(TABLE|COLUMN|INDEX)|DELETE\s+FROM|TRUNCATE\s+TABLE|ALTER\s+TABLE\s+\w+\s+(RENAME|DROP))\b|\b(rmSync|rmdirSync|unlinkSync)\s*\(|rm\s+-rf\b|Remove-Item\b/i
  },
  {
    category: 'pc-control',
    re: /\bshutdown(\.exe)?\s+\/[sraph]\b|\btaskkill\b|\bprocess\.kill\s*\(|\bStop-Process\b|setLoginItemSettings|CurrentVersion\\{1,2}Run|\bschtasks\b|\breg(\.exe)?\s+add\b|shell:startup|Start Menu\\{1,2}Programs\\{1,2}Startup/i
  }
]

/** Added lines per file, from a unified diff (`git diff`). */
export function addedLinesByFile(diff: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  let file: string | null = null
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = / b\/(.+)$/.exec(line)
      file = m ? m[1] : null
      if (file && !out.has(file)) out.set(file, [])
      continue
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim()
      if (p !== '/dev/null') {
        file = p.replace(/^b\//, '')
        if (!out.has(file)) out.set(file, [])
      }
      continue
    }
    if (line.startsWith('---')) continue
    if (file && line.startsWith('+')) out.get(file)!.push(line.slice(1))
  }
  return out
}

export interface StopInput {
  /** Changed paths (renames: either side) */
  files: string[]
  /** Unified diff base...branch */
  diff: string
  title: string
  description: string
  /** Note texts (the spec's later notes) */
  notes: string[]
}

/**
 * Why this task must not be merged automatically (empty = none of the stop conditions apply).
 * Path rules look at every changed file; line rules at added lines of code files (not docs/tests).
 */
export function detectStopConditions(input: StopInput): StopCondition[] {
  const found = new Map<StopCategory, string>()
  const add = (category: StopCategory, detail: string): void => {
    if (!found.has(category)) found.set(category, `${STOP_LABEL[category]} (${detail})`)
  }
  if (/\[manual\]/i.test(input.title)) add('manual-tag', 'title')
  const specs = [input.description, ...input.notes]
  if (specs.some((s) => /\bMatt\s+(reviews|must review|will review|checks it)\b|\bleave (it|this) in Review\b|\[manual\]/i.test(s))) {
    add('matt-reviews', 'spec')
  }
  const paths = input.files.flatMap((f) => f.split(' → '))
  for (const p of paths) {
    for (const rule of PATH_RULES) if (rule.re.test(p)) add(rule.category, p)
  }
  for (const [file, lines] of addedLinesByFile(input.diff)) {
    if (isDocOrTest(file)) continue
    for (const line of lines) {
      for (const rule of LINE_RULES) {
        const m = rule.re.exec(line)
        if (m) add(rule.category, `${file}: “${m[0].trim().slice(0, 40)}”`)
      }
    }
  }
  const order: StopCategory[] = ['manual-tag', 'matt-reviews', 'money', 'credentials', 'delete-data', 'pc-control']
  return order.filter((c) => found.has(c)).map((category) => ({ category, reason: found.get(category)! }))
}

/** Does the change add a database migration? (Forge Desk: schema.ts; generally a migrations folder or schema file.) */
export function hasMigration(files: string[]): boolean {
  return files
    .flatMap((f) => f.split(' → '))
    .some((p) => /(^|\/)(migrations?\/|schema\.(ts|js|sql)$|[^/]*\.sql$)/i.test(p))
}

// ---------- the reviewer ----------

export interface ParsedReview {
  verdict: ReviewerVerdict
  /** One plain-language line for the "Merged today" card, or null */
  summary: string | null
  /** The reviewer's text without the VERDICT/SUMMARY lines */
  body: string
}

/**
 * Read the reviewer's answer. It must end with `VERDICT: PASS` or `VERDICT: CONCERN` (the last one
 * wins); anything else (no verdict, empty output) counts as CONCERN, so a broken reviewer never
 * lets a merge through.
 */
export function parseReviewerVerdict(text: string): ParsedReview {
  const lines = (text ?? '').split(/\r?\n/)
  let verdict: ReviewerVerdict = 'CONCERN'
  let found = false
  let summary: string | null = null
  const body: string[] = []
  for (const line of lines) {
    const v = /^\s*[*_#>\s-]*VERDICT\s*[*_]*\s*:\s*[*_]*\s*(PASS|CONCERN)\b/i.exec(line)
    if (v) {
      verdict = v[1].toUpperCase() as ReviewerVerdict
      found = true
      continue
    }
    const s = /^\s*[*_#>\s-]*SUMMARY\s*[*_]*\s*:\s*[*_]*\s*(.+?)\s*$/i.exec(line)
    if (s) {
      summary = s[1].replace(/[*_]+$/, '').trim().slice(0, 200) || null
      continue
    }
    body.push(line)
  }
  if (!found) verdict = 'CONCERN'
  return { verdict, summary, body: body.join('\n').trim() }
}
