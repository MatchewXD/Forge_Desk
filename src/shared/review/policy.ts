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
  /** The same reasons as short labels ("money", "reviewer concern", …), for phone alerts (Forge #315) */
  shortReasons?: string[]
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
//
// Forge #313: the keyword checks used to stop merges on false alarms ("Matt reviews" inside a spec
// that listed the stop conditions, `DELETE FROM … WHERE id = ?`, pruning old backups, a coloured
// "stripe" in game code). Now:
// - [manual] comes only from the title tag or an explicit `[manual]` note, never from words inside
//   the description.
// - Money = real payment code (Stripe SDK imports and calls, payment/checkout/webhook endpoints,
//   charge/refund handling, Forge Desk's money module), matched as whole identifiers.
// - Deleting data = added lines only, and only real user-data deletion: DROP / TRUNCATE of a user
//   table, DELETE without a WHERE on a user table, deleting files outside the app's own backup /
//   cache / temp folders (or the live database, or a user folder).
// - Money and delete-data hits are "confirmable": the independent reviewer is asked about each
//   (`SAFETY: money: yes|no`), and only a hit it confirms (or doesn't answer) stops the merge.
// - Credentials, PC control and TFWebsite_2 stay as they were.

export type StopCategory = 'money' | 'credentials' | 'delete-data' | 'pc-control' | 'manual-tag' | 'matt-reviews'

export interface StopCondition {
  category: StopCategory
  reason: string
  /** The independent reviewer decides whether this keyword hit is real (money, delete-data) */
  confirmable?: boolean
}

/** Categories whose keyword hits the reviewer confirms or clears. */
export const REVIEWER_CONFIRMED_CATEGORIES: readonly StopCategory[] = ['money', 'delete-data']

export const STOP_LABEL: Record<StopCategory, string> = {
  money: 'touches money data or code',
  credentials: 'touches credentials or key storage',
  'delete-data': 'deletes user data or drops tables',
  'pc-control': 'controls the PC (shutdown, process kills, startup entries)',
  'manual-tag': 'the task is tagged [manual]',
  'matt-reviews': 'a [manual] note says Matt merges it himself'
}

/** Files whose content is only scanned by path rules (docs and tests mention these words freely). */
function isDocOrTest(path: string): boolean {
  return /\.(md|txt)$/i.test(path) || /(^|\/)(scripts\/[^/]*-smoke\.ts|[^/]*\.(test|spec)\.[jt]sx?|__tests__\/)/i.test(path) ||
    /(^|\/)scripts\/(fixtures|imap-mock)/i.test(path)
}

const CODE_EXT = '(ts|tsx|js|jsx|mjs|cjs|py|rb|go|php|sql)'
const PATH_RULES: { category: StopCategory; re: RegExp }[] = [
  // A money folder, or a code file named after payments; not "stripe" in an asset or shader name.
  {
    category: 'money',
    re: new RegExp(
      `(^|/)(money|payments?|billing|checkout|simplefin|invoices?|stripe)/|(^|/)(stripe|payments?|billing|checkout|simplefin|invoices?)\\.${CODE_EXT}$`,
      'i'
    )
  },
  { category: 'credentials', re: /(^|\/)(\.env(\.|$)|[^/]*(secret|credential|keystore|key-store|keychain)[^/]*)/i },
  { category: 'pc-control', re: /(^|\/)tools\/shortcuts\//i }
]

/** Real payment code, as whole identifiers (Forge #313). */
const MONEY_LINE =
  /(\bfrom\s+|\brequire\s*\(\s*|\bimport\s*\(\s*|\bimport\s+)['"](stripe|@stripe\/[^'"]+)['"]|^\s*(import|from)\s+stripe\b|\bnew\s+Stripe\s*\(|\bstripe\.(charges|paymentIntents|checkout|customers|subscriptions|refunds|webhooks|invoices|prices|products|paymentMethods|setupIntents|billingPortal)\b|\bSTRIPE_[A-Z0-9_]+\b|\b(payment_intent|paymentIntents?|PaymentIntent|createCharge|createRefund|issueRefund|capturePayment|chargeCard)\b|\bcheckout\.sessions?\b|['"`]\/api\/(checkout|payments?|billing|webhooks?\/stripe)\b|\b(simplefin|SimpleFIN|MoneyRepository|MoneyService|paypal|PayPal)\b/

const LINE_RULES: { category: StopCategory; re: RegExp }[] = [
  {
    category: 'credentials',
    re: /\b(CredWrite|CredRead|CredDelete|ProtectedData|DPAPI|keytar|safeStorage|setPassword|getPassword|privateKey)\b|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|sk-ant-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}/
  },
  {
    category: 'pc-control',
    re: /\bshutdown(\.exe)?\s+\/[sraph]\b|\btaskkill\b|\bprocess\.kill\s*\(|\bStop-Process\b|setLoginItemSettings|CurrentVersion\\{1,2}Run|\bschtasks\b|\breg(\.exe)?\s+add\b|shell:startup|Start Menu\\{1,2}Programs\\{1,2}Startup/i
  }
]

/** Tables that hold no user data of their own: scratch tables of a rebuild, caches, the sync outbox. */
export function isScratchTable(name: string): boolean {
  const n = name.replace(/["`[\]]/g, '').replace(/^\w+\./, '')
  return /^(temp_|tmp_)|(_tmp|_temp|_new|_old|_backup|_cache|cache)$|^sync_outbox$/i.test(n)
}

/** A WHERE clause that pins rows: `<column> = <value>` or `<column> IN (` first (Forge #323). */
export function isNarrowWhere(clause: string): boolean {
  return /^\(?\s*[A-Za-z_][\w.]*\s*(?:=(?!=)\s*(?:\?|\$\{|\$\d|:\w|'|"|-?\d)|IN\s*\()/i.test(clause.trim())
}

/** Deleting files in the app's own backup / cache / temp folders (pruning) is fine… */
const PRUNE_CONTEXT = /backup|snapshot|cache|thumb|\btemp\b|\btmp\b|tmpdir|temp(Dir|File|Path)|partial\b/i
/** …but never the live database or a user folder. */
const PROTECTED_TARGET = /\b(defaultDbPath|FORGE_DESK_DB|dbPath|homedir|USERPROFILE|APPDATA|Art_Projects|Documents|Desktop)\b|forge-desk\.db(?![-\w])/
const FILE_DELETE = /\b(rmSync|rmdirSync|unlinkSync)\s*\(|\bfs(\.promises)?\.(rm|rmdir|unlink)\s*\(|\brm\s+-(rf|fr)\b|\bRemove-Item\b|\brmdir\s+\/s\b|\bdel\s+\/[sq]\b/i

/**
 * Real user-data deletion in one file's added lines (null = none). SQL: DROP TABLE / ALTER … DROP /
 * TRUNCATE of a user table, DELETE FROM a user table without a WHERE. Files: a delete call, unless
 * its context (the line, the 3 added lines before it, or the file's path) is a backup / cache /
 * temp folder and the line doesn't name the live DB or a user folder.
 */
export function findDataDeletion(file: string, lines: string[]): string | null {
  const text = lines.join('\n')
  const sql: RegExp[] = [
    /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\w."`[\]${}]+)/gi,
    /\bTRUNCATE\s+(?:TABLE\s+)?([\w."`[\]${}]+)/gi,
    /\bALTER\s+TABLE\s+([\w."`[\]${}]+)\s+DROP\b/gi
  ]
  for (const re of sql) {
    for (const m of text.matchAll(re)) {
      if (!m[1].includes('$') && isScratchTable(m[1])) continue
      return m[0].trim()
    }
  }
  for (const m of text.matchAll(/\bDELETE\s+FROM\s+([\w."`[\]${}]+)/gi)) {
    // The rest of the statement: up to the end of the SQL string or statement.
    const rest = text.slice(m.index! + m[0].length, m.index! + m[0].length + 300).split(/[;`'"]/)[0]
    // Narrow = the WHERE pins rows by equality on a column or an IN list (`id = ?`, `uid IN (…)`,
    // `task_id = ? AND tag = ?`); `id > 0`, `1 = 1`, `status != 'x'`, `created_at < ?` are not
    // (Forge #323), so the reviewer is asked about them.
    const where = /\bWHERE\b\s*([\s\S]*)$/i.exec(rest)
    if (where && isNarrowWhere(where[1])) continue
    if (!m[1].includes('$') && isScratchTable(m[1])) continue
    return m[0].trim()
  }
  for (let i = 0; i < lines.length; i++) {
    if (!FILE_DELETE.test(lines[i])) continue
    // Judged on the delete line itself (Forge #323): it must name a backup / cache / temp target and
    // nothing protected. The file's name or nearby lines no longer count.
    if (PRUNE_CONTEXT.test(lines[i]) && !PROTECTED_TARGET.test(lines[i])) continue
    return lines[i].trim()
  }
  return null
}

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
  /** The spec. Its words never stop a merge (Forge #313); kept for callers. */
  description: string
  /** Note texts: a note starting with `[manual]` = Matt merges it himself */
  notes: string[]
  /** The repo (TFWebsite_2 = live payments: a money stop no reviewer can clear) */
  repoPath?: string | null
}

/** The explicit "Matt merges this himself" flag: a note whose text starts with [manual]. */
export function hasManualFlag(notes: string[]): boolean {
  return notes.some((n) => /^\s*\[manual\]/i.test(n))
}

/**
 * Why this task must not be merged automatically (empty = none of the stop conditions apply).
 * Path rules look at every changed file; line rules at added lines of code files (not docs/tests).
 * Money and delete-data hits are `confirmable` (the reviewer confirms or clears them); a category
 * with any hit that isn't confirmable stays a hard stop.
 */
export function detectStopConditions(input: StopInput): StopCondition[] {
  const found = new Map<StopCategory, StopCondition>()
  const add = (category: StopCategory, detail: string, confirmable = false): void => {
    const have = found.get(category)
    if (have && (!have.confirmable || confirmable)) return
    found.set(category, { category, reason: `${STOP_LABEL[category]} (${detail})`, ...(confirmable ? { confirmable: true } : {}) })
  }
  if (/\[manual\]/i.test(input.title)) add('manual-tag', 'title')
  if (hasManualFlag(input.notes)) add('matt-reviews', '[manual] note')
  if (input.repoPath && /(^|[\\/])TFWebsite_2[\\/]*$/i.test(input.repoPath.trim())) add('money', 'TFWebsite_2: live payments')
  const paths = input.files.flatMap((f) => f.split(' → '))
  for (const p of paths) {
    for (const rule of PATH_RULES) if (rule.re.test(p)) add(rule.category, p, REVIEWER_CONFIRMED_CATEGORIES.includes(rule.category))
  }
  for (const [file, lines] of addedLinesByFile(input.diff)) {
    if (isDocOrTest(file)) continue
    for (const line of lines) {
      const money = MONEY_LINE.exec(line)
      if (money) add('money', `${file}: “${money[0].trim().slice(0, 40)}”`, true)
      for (const rule of LINE_RULES) {
        const m = rule.re.exec(line)
        if (m) add(rule.category, `${file}: “${m[0].trim().slice(0, 40)}”`)
      }
    }
    const del = findDataDeletion(file, lines)
    if (del) add('delete-data', `${file}: “${del.slice(0, 60)}”`, true)
  }
  const order: StopCategory[] = ['manual-tag', 'matt-reviews', 'money', 'credentials', 'delete-data', 'pc-control']
  return order.filter((c) => found.has(c)).map((c) => found.get(c)!)
}

/**
 * Apply the reviewer's SAFETY answers to the keyword hits: a confirmable hit the reviewer cleared
 * (`SAFETY: money: no`) is dropped; one it confirmed or didn't answer still stops the merge.
 */
export function applySafetyAnswers(
  stops: StopCondition[],
  safety: Partial<Record<StopCategory, boolean>>
): { stops: StopCondition[]; cleared: StopCondition[] } {
  const cleared = stops.filter((s) => s.confirmable && safety[s.category] === false)
  return { stops: stops.filter((s) => !cleared.includes(s)), cleared }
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
  /** The reviewer's text without the VERDICT/SUMMARY lines (SAFETY lines stay, so the note shows them) */
  body: string
  /** Answers to the keyword safety checks (`SAFETY: money: no`): true = real, false = false alarm (Forge #313) */
  safety: Partial<Record<StopCategory, boolean>>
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
  const safety: Partial<Record<StopCategory, boolean>> = {}
  for (const line of lines) {
    const k = /^\s*[*_#>\s-]*SAFETY\s*[*_]*\s*:\s*[*_`]*\s*(money|delete-data)\s*[*_`]*\s*:\s*[*_]*\s*(yes|no)\b/i.exec(line)
    if (k) safety[k[1].toLowerCase() as StopCategory] = k[2].toLowerCase() === 'yes'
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
  return { verdict, summary, body: body.join('\n').trim(), safety }
}
