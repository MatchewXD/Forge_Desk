// Test of auto-merge mode (Forge #207) against throwaway git repos, temp databases and a stub
// reviewer (never Claude, never the real repos or DB):
//   npm run test:automerge
// Covers: merge-policy defaults and saving; a stop condition per category (money / credentials /
// deleting data / PC control / [manual] / "Matt reviews"); the reviewer verdict parser; the pipeline:
// PASS → merged (--no-ff, minor version bump, checks, installer build, task done, notes), two tasks
// merged one after the other (the second built on the first), reviewer CONCERN → manual, a failing
// check → manual (merge taken back out), a stop condition → manual, manual policy (reviewer note
// only), paused, off; the DB backup before a migration merge (+ keep the last 10); Undo (git revert
// -m 1 with a later merge on top, version moved forward, rebuild, task back in Review); the DB
// restore at start; the Brief's "Merged today" card; the Review page waiting while a pipeline runs;
// the hidden test-launch window options; and that nothing is ever pushed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TaskRepository, openDatabase, toLocalDateString } from '../src/shared/db/index.ts'
import {
  AutoMergePipeline,
  AutoMergeStore,
  ReviewService,
  applyPendingRestore,
  backupDatabase,
  defaultMergePolicy,
  detectStopConditions,
  applySafetyAnswers,
  hasMigration,
  parseReviewerVerdict,
  requestRestore,
  type Reviewer
} from '../src/shared/review/index.ts'
import { mergedTodayCard, type BriefContext } from '../src/shared/brief/cards.ts'
import { TEST_LAUNCH_FLAG, isTestLaunch, showWhenReady, windowModeOptions } from '../src/shared/update/launch.ts'

Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com'
})

const root = mkdtempSync(join(tmpdir(), 'forge-automerge-'))
const g = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
const write = (dir: string, file: string, text: string): void => {
  mkdirSync(join(dir, file, '..'), { recursive: true })
  writeFileSync(join(dir, file), text)
}
const commitAll = (dir: string, msg: string): void => {
  g(dir, 'add', '-A')
  g(dir, 'commit', '-q', '-m', msg)
}
const version = (dir: string): string => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const dbPath = join(root, 'data', 'forge-desk.db')
const backupDir = join(root, 'data', 'backups')
const db = openDatabase(dbPath)
const repo = new TaskRepository(db)
const store = new AutoMergeStore(db, repo)

try {
  console.log('automerge-smoke')

  // ---------- policy ----------
  await test('merge policy defaults: auto for Forge Desk / Art Projects / Hive Mind Domination, manual otherwise', () => {
    assert.equal(defaultMergePolicy('E:\\Coding\\Forge_Desk'), 'auto')
    assert.equal(defaultMergePolicy('e:/coding/forge_desk/'), 'auto')
    assert.equal(defaultMergePolicy('/e/Coding/Art_Projects'), 'auto')
    assert.equal(defaultMergePolicy('E:\\Coding\\Hive_Mind_Domination'), 'auto')
    assert.equal(defaultMergePolicy('E:\\Coding\\TFWebsite_2'), 'manual')
    assert.equal(defaultMergePolicy('E:\\Coding\\Brand_New'), 'manual')
    assert.equal(defaultMergePolicy(null), 'manual')
    const v = repo.createTask({ title: 'Policies' })
    const fd = repo.createTask({ parentId: v.id, title: 'Forge Desk', repoPath: 'E:\\Coding\\Forge_Desk' })
    const tf = repo.createTask({ parentId: v.id, title: 'TF Website', repoPath: 'E:\\Coding\\TFWebsite_2' })
    const fresh = repo.createTask({ parentId: v.id, title: 'New one', repoPath: 'E:\\Coding\\New_One' })
    const none = repo.createTask({ parentId: v.id, title: 'No repo' })
    const list = new Map(store.listPolicies().map((p) => [p.projectId, p]))
    assert.equal(list.get(fd.id)!.policy, 'auto')
    assert.equal(list.get(tf.id)!.policy, 'manual')
    assert.equal(list.get(fresh.id)!.policy, 'manual')
    assert.ok(!list.has(none.id), 'projects without a repo path have no policy')
    assert.deepEqual([store.setPolicy(fresh.id, 'auto').policy, store.getPolicy(fresh.id).isDefault], ['auto', false])
    assert.equal(store.policyForRepo('e:/coding/new_one'), 'auto')
    assert.equal(store.setPolicy(fresh.id, null).policy, 'manual')
    assert.throws(() => store.setPolicy(none.id, 'auto'), /no Repo path/)
    const s = store.settings()
    assert.deepEqual([s.enabled, s.paused, s.running], [true, false, null])
    for (const p of [fd, tf, fresh, none]) repo.updateTask(p.id, { repoPath: null })
  })

  // ---------- stop conditions ----------
  const diffOf = (file: string, ...added: string[]): string =>
    `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,${added.length} @@\n${added.map((l) => `+${l}`).join('\n')}\n`
  const stops = (files: string[], diff: string, extra: Partial<{ title: string; description: string; notes: string[] }> = {}) =>
    detectStopConditions({ files, diff, title: extra.title ?? 'A task', description: extra.description ?? '', notes: extra.notes ?? [] }).map(
      (c) => c.category
    )

  await test('stop conditions: one per category, and a clean change has none', () => {
    assert.deepEqual(stops(['src/shared/money/repository.ts'], diffOf('src/shared/money/repository.ts', 'const x = 1')), ['money'])
    assert.deepEqual(stops(['src/app.ts'], diffOf('src/app.ts', 'const s = new MoneyService()')), ['money'])
    assert.deepEqual(stops(['src/shared/email/credentials.ts'], diffOf('src/shared/email/credentials.ts', 'x')), ['credentials'])
    assert.deepEqual(stops(['src/keys.ts'], diffOf('src/keys.ts', "const key = 'sk-ant-api03-abcdefghijklmnop'")), ['credentials'])
    assert.deepEqual(stops(['src/db.ts'], diffOf('src/db.ts', 'DROP TABLE tasks;')), ['delete-data'])
    assert.deepEqual(stops(['src/db.ts'], diffOf('src/db.ts', "db.exec('DELETE FROM ideas WHERE 1')")), ['delete-data'])
    assert.deepEqual(stops(['src/power.ts'], diffOf('src/power.ts', "run('shutdown /s /t 0')")), ['pc-control'])
    assert.deepEqual(stops(['src/kill.ts'], diffOf('src/kill.ts', 'process.kill(pid)')), ['pc-control'])
    assert.deepEqual(stops(['src/boot.ts'], diffOf('src/boot.ts', 'app.setLoginItemSettings({ openAtLogin: true })')), ['pc-control'])
    assert.deepEqual(stops(['src/a.ts'], diffOf('src/a.ts', 'x'), { title: '[manual] Change the rules' }), ['manual-tag'])
    // Forge #313: words in the spec never stop a merge; only the title tag or a [manual] note.
    assert.deepEqual(stops(['src/a.ts'], diffOf('src/a.ts', 'x'), { description: 'Build it. Matt reviews this one.' }), [])
    assert.deepEqual(stops(['src/a.ts'], diffOf('src/a.ts', 'x'), { notes: ['This task itself is manual: leave it in Review for Matt.'] }), [])
    assert.deepEqual(stops(['src/a.ts'], diffOf('src/a.ts', 'x'), { notes: ['[manual] I merge this one myself.'] }), ['matt-reviews'])
    assert.deepEqual(stops(['src/feature.ts'], diffOf('src/feature.ts', 'export const add = (a, b) => a + b')), [])
    // Docs and tests may mention these words without counting.
    assert.deepEqual(stops(['README.md', 'scripts/x-smoke.ts'], diffOf('README.md', 'Use shutdown /s to …') + diffOf('scripts/x-smoke.ts', 'DROP TABLE t')), [])
    assert.equal(hasMigration(['src/shared/db/schema.ts']), true)
    assert.equal(hasMigration(['db/migrations/004_add.sql']), true)
    assert.equal(hasMigration(['src/feature.ts', 'README.md']), false)
  })

  await test('Forge #313: the five false alarms of Nov 27 no longer stop a merge', () => {
    // #298: its spec lists the stop conditions ("Matt reviews", [manual]) as text.
    assert.deepEqual(
      stops(['src/shared/review/policy.ts'], diffOf('src/shared/review/policy.ts', 'export const x = 1'), {
        description: 'Stop conditions: money, credentials, deleting data, PC control, [manual], "Matt reviews". Matt reviews it if any fires.'
      }),
      []
    )
    // #301: a narrow DELETE (one row by key) and the engine applying a remote delete by uid.
    assert.deepEqual(
      stops(
        ['src/shared/db/ideas.ts', 'src/shared/sync/engine.ts'],
        diffOf('src/shared/db/ideas.ts', "    const del = this.db.prepare('DELETE FROM idea_tags WHERE idea_id = ? AND tag = ?')") +
          diffOf(
            'src/shared/sync/engine.ts',
            '      this.db.prepare(`DELETE FROM ${t.name} WHERE uid = ?`).run(r.uid)',
            "      this.db.prepare('DELETE FROM sync_outbox WHERE id <= ?').run(id)",
            '  DROP TRIGGER IF EXISTS task_notes_no_update;'
          )
      ),
      []
    )
    // #309: pruning daily snapshots older than 14 days in the backups folder, and a .partial file.
    assert.deepEqual(
      stops(
        ['src/shared/db/backups.ts'],
        diffOf('src/shared/db/backups.ts', "import { unlinkSync } from 'node:fs'", '    if (existsSync(partial)) unlinkSync(partial)', '  for (const old of list.slice(14)) {', '    unlinkSync(old.path)')
      ),
      // Forge #323: `unlinkSync(old.path)` doesn't name a backup on its own line, so it is now a
      // confirmable hit the reviewer clears (`SAFETY: delete-data: no`); `unlinkSync(partial)` is exempt.
      ['delete-data']
    )
    // Magus #311: a coloured stripe in game code (and a stripe texture asset).
    assert.deepEqual(
      stops(['ui/aim_bar.gd', 'ui/stripe.png'], diffOf('ui/aim_bar.gd', '# a coloured stripe marks the sweet spot', 'var stripe_color := Color(1, 0.8, 0.2)', 'draw_rect(stripe, stripe_color)')),
      []
    )
    // Magus #296 (built on the branches it contains) is covered by the pipeline test below.
  })

  await test('Forge #313: real payment code, user-data deletion and [manual] still stop', () => {
    const cats = (files: string[], diff: string, repoPath?: string) =>
      detectStopConditions({ files, diff, title: 'A task', description: '', notes: [], repoPath })
    // Stripe SDK import + call: money, for the reviewer to confirm.
    const s = cats(['src/pay.ts'], diffOf('src/pay.ts', "import Stripe from 'stripe'", 'await stripe.paymentIntents.create({ amount })'))
    assert.deepEqual(s.map((c) => [c.category, c.confirmable]), [['money', true]])
    assert.deepEqual(cats(['api/x.ts'], diffOf('api/x.ts', "app.post('/api/checkout', handler)")).map((c) => c.category), ['money'])
    assert.deepEqual(cats(['api/x.py'], diffOf('api/x.py', 'import stripe')).map((c) => c.category), ['money'])
    assert.deepEqual(cats(['src/payments/refund.ts'], diffOf('src/payments/refund.ts', 'x')).map((c) => c.category), ['money'], 'a payments folder')
    // DROP TABLE on a user table, DELETE without WHERE, deleting the live DB / a user folder: delete-data.
    for (const line of [
      'DROP TABLE tasks;',
      "db.exec('DELETE FROM tasks')",
      'ALTER TABLE ideas DROP COLUMN body',
      'TRUNCATE TABLE notes',
      'unlinkSync(dbPath)',
      "rmSync(join(homedir(), 'Pictures'), { recursive: true })"
    ]) {
      assert.deepEqual(cats(['src/db.ts'], diffOf('src/db.ts', line)).map((c) => [c.category, c.confirmable]), [['delete-data', true]], line)
    }
    // …but a table rebuild's scratch table, a cache and a DROP INDEX are fine.
    assert.deepEqual(cats(['src/db.ts'], diffOf('src/db.ts', 'DROP TABLE IF EXISTS tasks_new;', 'DROP INDEX idx_x;', "db.exec('DELETE FROM thumb_cache')")), [])
    // Forge #323: a DELETE is narrow only when its WHERE pins rows (equality / IN); the file-delete
    // exemption looks at the delete line itself, not the file name or the lines before it.
    for (const line of ["db.exec('DELETE FROM tasks WHERE id > 0')", "db.exec('DELETE FROM notes WHERE 1 = 1')", "db.exec('DELETE FROM ideas WHERE created_at < ?')"]) {
      assert.deepEqual(cats(['src/db.ts'], diffOf('src/db.ts', line)).map((c) => [c.category, c.confirmable]), [['delete-data', true]], line)
    }
    for (const line of ["db.prepare('DELETE FROM tasks WHERE id = ?')", "db.prepare('DELETE FROM idea_tags WHERE idea_id = ? AND tag = ?')", 'db.exec(`DELETE FROM time_entries WHERE uid IN (${list})`)']) {
      assert.deepEqual(cats(['src/db.ts'], diffOf('src/db.ts', line)), [], line)
    }
    assert.deepEqual(
      cats(['src/thumb-cache.ts'], diffOf('src/thumb-cache.ts', '// clear the backup cache', "rmSync(join(root, 'Art'), { recursive: true })")).map((c) => c.category),
      ['delete-data'],
      'a cache-named file or a comment above no longer exempts the delete'
    )
    assert.deepEqual(cats(['src/x.ts'], diffOf('src/x.ts', 'for (const f of stale) unlinkSync(join(backupDir, f))')), [], 'the line names the backup folder')
    // Deleting something that names the live DB is a stop even in a backups file.
    assert.deepEqual(cats(['src/backups.ts'], diffOf('src/backups.ts', 'unlinkSync(dbPath)')).map((c) => c.category), ['delete-data'])
    // TFWebsite_2: a money stop no reviewer can clear.
    const tf = cats(['a.ts'], diffOf('a.ts', 'x'), 'E:\\Coding\\TFWebsite_2')
    assert.deepEqual(tf.map((c) => [c.category, Boolean(c.confirmable)]), [['money', false]])
    // Credentials and PC control stay hard stops.
    assert.deepEqual(
      cats(['src/k.ts'], diffOf('src/k.ts', "CredWrite('x')", 'process.kill(pid)')).map((c) => [c.category, Boolean(c.confirmable)]),
      [['credentials', false], ['pc-control', false]]
    )
    // The reviewer's answers: "no" clears a confirmable hit, "yes" or no answer keeps it, hard stops stay.
    const both = cats(['src/pay.ts'], diffOf('src/pay.ts', 'new Stripe(key)', "db.exec('DELETE FROM tasks')", "CredWrite('x')"))
    assert.deepEqual(applySafetyAnswers(both, { money: false, 'delete-data': true }).stops.map((c) => c.category), ['credentials', 'delete-data'])
    assert.deepEqual(applySafetyAnswers(both, {}).stops.map((c) => c.category), ['money', 'credentials', 'delete-data'])
    const p = parseReviewerVerdict('Fine.\nSAFETY: money: no (a colour stripe)\n**SAFETY:** delete-data: yes\nSUMMARY: x\nVERDICT: PASS')
    assert.deepEqual(p.safety, { money: false, 'delete-data': true })
    assert.match(p.body, /SAFETY: money: no/, 'the answers stay in the reviewer note')
  })

  await test('reviewer verdict: PASS / CONCERN, summary, anything unclear = CONCERN', () => {
    const p = parseReviewerVerdict('All good.\nSUMMARY: Day-job timer: starts at 6 AM\nVERDICT: PASS')
    assert.deepEqual([p.verdict, p.summary, p.body], ['PASS', 'Day-job timer: starts at 6 AM', 'All good.'])
    assert.equal(parseReviewerVerdict('**VERDICT:** CONCERN\nbad stuff').verdict, 'CONCERN')
    assert.equal(parseReviewerVerdict('VERDICT: PASS\n…\nVERDICT: CONCERN').verdict, 'CONCERN', 'the last verdict wins')
    assert.equal(parseReviewerVerdict('Looks fine to me').verdict, 'CONCERN', 'no verdict = concern')
    assert.equal(parseReviewerVerdict('').verdict, 'CONCERN')
  })

  // ---------- a throwaway repo with a bare origin ----------
  const remote = join(root, 'origin.git')
  const work = join(root, 'Coding', 'alpha')
  mkdirSync(work, { recursive: true })
  g(root, 'init', '-q', '--bare', '-b', 'main', remote)
  g(work, 'init', '-q', '-b', 'main')
  g(work, 'config', 'core.autocrlf', 'false')
  write(work, 'CLAUDE.md', '# Alpha\n\n**Verification commands:** `node check.mjs`\n')
  write(work, 'check.mjs', "import { existsSync } from 'node:fs'\nif (existsSync('BREAK')) { console.error('check failed: BREAK exists'); process.exit(1) }\nconsole.log('checks ok')\n")
  // A fake installer build: writes dist/built-<version>.txt (dist/ is ignored, so the tree stays clean).
  write(work, 'dist.mjs', "import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'\nconst v = JSON.parse(readFileSync('package.json', 'utf8')).version\nmkdirSync('dist', { recursive: true })\nwriteFileSync('dist/built-' + v + '.txt', v)\n")
  write(work, '.gitignore', 'dist/\n')
  write(work, 'package.json', JSON.stringify({ name: 'alpha', version: '0.1.0', private: true }, null, 2) + '\n')
  write(work, 'package-lock.json', JSON.stringify({ name: 'alpha', version: '0.1.0', lockfileVersion: 3, packages: { '': { name: 'alpha', version: '0.1.0' } } }, null, 2) + '\n')
  write(work, 'app.txt', 'base\n')
  commitAll(work, 'init')
  g(work, 'remote', 'add', 'origin', remote)
  g(work, 'push', '-q', 'origin', 'main') // the test's own setup push; the pipeline must never push
  const originHead = g(remote, 'rev-parse', 'main')

  const v = repo.createTask({ title: 'V' })
  const project = repo.createTask({ parentId: v.id, title: 'Alpha', repoPath: work })
  const ms = repo.createTask({ parentId: project.id, title: 'M' })
  assert.equal(store.getPolicy(project.id).policy, 'manual', 'a new project defaults to manual')
  store.setPolicy(project.id, 'auto')

  /** A finished task: its branch made from the current main with `files`, handed back with a report. */
  const finished = (title: string, files: Record<string, string>, description = 'Do the thing.'): { id: number; branch: string } => {
    const t = repo.createTask({ parentId: ms.id, title, assignee: 'claude-code', description })
    const branch = `claude/task-${t.id}-x`
    g(work, 'switch', '-q', 'main')
    g(work, 'switch', '-q', '-c', branch)
    for (const [f, text] of Object.entries(files)) write(work, f, text)
    commitAll(work, `Forge #${t.id}: ${title}`)
    const commit = g(work, 'rev-parse', '--short', 'HEAD')
    g(work, 'switch', '-q', 'main')
    repo.addNote(t.id, `## Done: ${title}\n**Repo:** \`${work}\` · **Branch:** \`${branch}\` · **Commit:** \`${commit}\`\n\n### Needs your attention\n- Nothing.\n`, 'claude-code')
    repo.updateTask(t.id, { status: 'review' })
    return { id: t.id, branch }
  }

  let verdict = 'PASS'
  /** Extra lines the stub reviewer writes before SUMMARY (SAFETY answers, Forge #313) */
  let safetyLines = ''
  const prompts: string[] = []
  const reviewer: Reviewer = async ({ prompt }) => {
    prompts.push(prompt)
    return { ok: true, output: `Checked the diff.\n${safetyLines}SUMMARY: Plain summary ${prompts.length}\nVERDICT: ${verdict}` }
  }
  const review = new ReviewService(repo)
  const pipeline = new AutoMergePipeline({ store, review, tasks: repo, reviewer, dbPath, backupDir, forgeDeskRepo: work, distCommand: 'node dist.mjs' })
  const notesOf = (id: number): string[] => repo.listNotes(id).map((n) => n.text)

  let first: { id: number; branch: string; entryId: number } | null = null
  await test('reviewer PASS + checks pass → merged --no-ff, version bumped, installer built, task done', async () => {
    const t = finished('Add feature A', { 'a.txt': 'feature A\n' }, 'Add a.txt with feature A.')
    const r = await pipeline.run(t.id)
    assert.equal(r.outcome, 'merged')
    if (r.outcome !== 'merged') return
    assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    assert.equal(g(work, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'a merge commit (--no-ff)')
    assert.ok(existsSync(join(work, 'a.txt')))
    assert.equal(version(work), '0.2.0')
    assert.equal(r.entry.version, '0.2.0')
    assert.equal(repo.getTask(t.id)!.status, 'done')
    assert.ok(existsSync(join(work, 'dist', 'built-0.2.0.txt')), 'npm run dist (stub) ran after the merge')
    assert.match(r.entry.build ?? '', /^built/)
    assert.equal(r.entry.reviewerVerdict, 'PASS')
    assert.equal(r.entry.summary, 'Plain summary 1')
    const notes = notesOf(t.id)
    assert.ok(notes.some((n) => n.startsWith('## Reviewer: PASS')))
    assert.ok(notes.some((n) => n.startsWith('## Auto-merged') && n.includes('revert -m 1') && n.includes(r.entry.mergeCommit!)))
    assert.ok(prompts[0].includes('Add a.txt with feature A.') && prompts[0].includes('+feature A'), 'reviewer got the spec and the diff')
    assert.deepEqual(g(work, 'status', '--porcelain'), '')
    first = { ...t, entryId: r.entry.id }
  })

  await test('two queued tasks merge one after the other; the second is built on the first', async () => {
    const mainAfterFirst = g(work, 'rev-parse', 'main')
    const t = finished('Add feature B', { 'b.txt': 'feature B\n', 'app.txt': 'base\nB edits app\n' })
    assert.equal(g(work, 'merge-base', t.branch, 'main'), mainAfterFirst, 'B branched from the freshly merged main')
    const r = await pipeline.run(t.id)
    assert.equal(r.outcome, 'merged')
    assert.equal(version(work), '0.3.0')
    assert.ok(existsSync(join(work, 'a.txt')) && existsSync(join(work, 'b.txt')))
    const merges = g(work, 'log', '--merges', '--format=%s', 'main').split('\n')
    assert.equal(merges.length, 2)
    assert.match(merges[0], /Add feature B/)
    assert.match(merges[1], /Add feature A/)
  })

  /** The open "Fix and re-hand-back" tasks for `origin`. */
  const fixTasksOf = (origin: number) =>
    repo.listTasks({ assignee: 'claude-code' }).filter((t) => t.title.startsWith(`Fix and re-hand-back #${origin}:`))
  /** A fix task done by "Claude Code": one more commit on the same branch, handed back with a report. */
  const handBackFix = (fixId: number, branch: string, files: Record<string, string>): void => {
    g(work, 'switch', '-q', branch)
    for (const [f, text] of Object.entries(files)) write(work, f, text)
    commitAll(work, `Forge #${fixId}: fix`)
    const commit = g(work, 'rev-parse', '--short', 'HEAD')
    g(work, 'switch', '-q', 'main')
    repo.addNote(fixId, `## Done: fix\n**Repo:** \`${work}\` · **Branch:** \`${branch}\` · **Commit:** \`${commit}\`\n\n### Needs your attention\n- Nothing.\n`, 'claude-code')
    repo.updateTask(fixId, { status: 'review' })
  }

  await test('reviewer CONCERN → exactly one auto-fix task, right after it, on the same branch; 2 rounds, then Matt', async () => {
    verdict = 'CONCERN'
    const before = g(work, 'rev-parse', 'main')
    const t = finished('Risky change', { 'c.txt': 'c\n' })
    const r = await pipeline.run(t.id)
    assert.equal(r.outcome, 'manual')
    assert.equal(g(work, 'rev-parse', 'main'), before)
    assert.equal(repo.getTask(t.id)!.status, 'review')
    if (r.outcome !== 'manual') return
    assert.match(r.entry.reasons.join(' '), /reviewer raised a concern/)
    const fixes = fixTasksOf(t.id)
    assert.equal(fixes.length, 1, 'exactly one fix task')
    const fix = fixes[0]
    assert.equal(r.entry.autoFixTaskId, fix.id)
    assert.match(fix.title, new RegExp(`^Fix and re-hand-back #${t.id}: reviewer concern$`))
    assert.deepEqual([fix.assignee, fix.status, fix.parentId, fix.priority], ['claude-code', 'todo', ms.id, 'high'])
    assert.match(fix.description, new RegExp(`Work on the existing branch \`${t.branch}\``))
    assert.match(fix.description, /Checked the diff\./, 'the reviewer note is in the fix task')
    assert.match(fix.description, /round 1 of 2/)
    const order = repo.listTasks({ parentId: ms.id }).sort((a, b) => a.sortOrder - b.sortOrder).map((x) => x.id)
    assert.equal(order[order.indexOf(t.id) + 1], fix.id, 'right after the current one')
    assert.ok(notesOf(t.id).some((n) => n.startsWith(`**Auto-merge stopped; auto-fix queued: #${fix.id}**`)))
    // The Review page shows it.
    const reviewWithLog = new ReviewService(repo, { autoMergeLog: () => store.log() })
    assert.deepEqual(reviewWithLog.status(t.id).mergeState, { kind: 'autofix', text: `Auto-fix queued (#${fix.id})`, conflicts: [], fixTaskId: fix.id })
    // Round 1 hands back; the reviewer still has a concern → round 2, round 1 closed.
    handBackFix(fix.id, t.branch, { 'c.txt': 'c, renamed\n' })
    const r2 = await pipeline.run(fix.id)
    assert.equal(r2.outcome, 'manual')
    const after2 = fixTasksOf(t.id)
    assert.equal(after2.length, 2)
    const fix2 = after2.find((x) => x.id !== fix.id)!
    assert.match(fix2.title, new RegExp(`^Fix and re-hand-back #${t.id}:`), 'still named after the original task')
    assert.match(fix2.description, /round 2 of 2/)
    assert.equal(repo.getTask(fix.id)!.status, 'done', 'round 1 is closed in favour of round 2')
    assert.equal(reviewWithLog.status(t.id).mergeState?.fixTaskId, fix2.id)
    // Round 2 hands back, still a concern → no third round: waits for Matt with a clear note.
    handBackFix(fix2.id, t.branch, { 'c.txt': 'c, renamed again\n' })
    const r3 = await pipeline.run(fix2.id)
    verdict = 'PASS'
    assert.equal(r3.outcome, 'manual')
    assert.equal(fixTasksOf(t.id).length, 2, 'stops after 2 rounds')
    if (r3.outcome === 'manual') assert.equal(r3.entry.autoFixTaskId, null)
    assert.ok(notesOf(fix2.id).some((n) => n.includes('Auto-fix already tried 2 rounds, so it waits for Matt now.')))
    assert.match(reviewWithLog.status(fix2.id).mergeState?.text ?? '', /^Waiting for Matt: the reviewer raised a concern/)
    assert.equal(g(work, 'rev-parse', 'main'), before)
    for (const id of [t.id, fix2.id]) repo.updateTask(id, { status: 'blocked' }) // out of the way
  })

  await test('auto-fix that passes: the fix merges, and the original task is done too', async () => {
    verdict = 'CONCERN'
    const t = finished('Easy rename left undone', { 'r.txt': 'old name\n' })
    await pipeline.run(t.id)
    verdict = 'PASS'
    const [fix] = fixTasksOf(t.id)
    assert.ok(fix)
    handBackFix(fix.id, t.branch, { 'r.txt': 'new name\n' })
    const r = await pipeline.run(fix.id)
    assert.equal(r.outcome, 'merged')
    assert.equal(readFileSync(join(work, 'r.txt'), 'utf8'), 'new name\n')
    assert.equal(repo.getTask(fix.id)!.status, 'done')
    assert.equal(repo.getTask(t.id)!.status, 'done')
    assert.ok(notesOf(t.id).some((n) => n.startsWith(`Merged through auto-fix #${fix.id}`)))
  })

  await test('a failing check → auto-fix with the failing output; main never changed', async () => {
    const before = g(work, 'rev-parse', 'main')
    const v = version(work)
    const t = finished('Breaks the checks', { BREAK: 'x\n' })
    const r = await pipeline.run(t.id)
    assert.equal(r.outcome, 'manual')
    if (r.outcome === 'manual') assert.match(r.entry.reasons[0], /node check\.mjs.*failed after merging, also on the re-run/)
    assert.equal(g(work, 'rev-parse', 'main'), before, 'main is where it was')
    assert.equal(version(work), v)
    assert.equal(repo.getTask(t.id)!.status, 'review')
    assert.deepEqual(g(work, 'status', '--porcelain'), '')
    const [fix] = fixTasksOf(t.id)
    assert.ok(fix, 'a fix task')
    assert.match(fix.title, /failing check node check\.mjs/)
    assert.match(fix.description, /check failed: BREAK exists/, 'the failing output is in the fix task')
    repo.updateTask(t.id, { status: 'blocked' })
    repo.updateTask(fix.id, { status: 'blocked' })
  })

  await test('a stop condition in the diff (PC control) → manual, never auto-fixed', async () => {
    const before = g(work, 'rev-parse', 'main')
    const t = finished('Power button', { 'src/power.mjs': "run('shutdown /s /t 0')\n" })
    const r = await pipeline.run(t.id)
    assert.equal(r.outcome, 'manual')
    if (r.outcome === 'manual') assert.match(r.entry.reasons.join(' '), /controls the PC/)
    assert.equal(g(work, 'rev-parse', 'main'), before)
    assert.equal(fixTasksOf(t.id).length, 0)
    assert.ok(notesOf(t.id).some((n) => n.startsWith('**Auto-merge stopped; left in Review for Matt.**')))
  })

  await test('a safety stop plus a reviewer concern → still waits for Matt (no auto-fix)', async () => {
    verdict = 'CONCERN'
    const t = finished('Stores a key', { 'src/k.mjs': "CredWrite('x')\n" })
    const r = await pipeline.run(t.id)
    verdict = 'PASS'
    assert.equal(r.outcome, 'manual')
    assert.equal(fixTasksOf(t.id).length, 0)
  })

  await test('TFWebsite_2 is always manual: can’t be set to auto, a saved "auto" is ignored', () => {
    const tf = repo.createTask({ parentId: v.id, title: 'TF Website', repoPath: 'E:\\Coding\\TFWebsite_2' })
    assert.throws(() => store.setPolicy(tf.id, 'auto'), /always merged by Matt/)
    db.prepare("INSERT INTO app_settings (key, value) VALUES (?, 'auto') ON CONFLICT(key) DO UPDATE SET value = 'auto'").run(`mergePolicy.${tf.id}`)
    const p = store.getPolicy(tf.id)
    assert.deepEqual([p.policy, p.locked], ['manual', true])
    assert.equal(store.policyForRepo('e:/coding/tfwebsite_2'), 'manual')
    repo.updateTask(tf.id, { repoPath: null })
  })

  await test('a [manual] title / [manual] note → manual; "Matt reviews" in the spec text merges (Forge #313)', async () => {
    const t1 = finished('[manual] Change merge rules', { 'd.txt': 'd\n' })
    assert.equal((await pipeline.run(t1.id)).outcome, 'manual')
    const t2 = finished('Spec mentions it', { 'e.txt': 'e\n' }, 'Do it. Stop conditions: money, [manual], "Matt reviews".')
    assert.equal((await pipeline.run(t2.id)).outcome, 'merged', 'words in the description are not a flag')
    const t3 = finished('Flagged by a note', { 'e3.txt': 'e3\n' })
    repo.addNote(t3.id, '[manual] I want to look at this one.', 'me')
    const r = await pipeline.run(t3.id)
    assert.equal(r.outcome, 'manual')
    if (r.outcome === 'manual') assert.match(r.entry.reasons.join(' '), /\[manual\] note/)
    assert.equal(fixTasksOf(t1.id).length + fixTasksOf(t3.id).length, 0, 'safety stops never auto-fix')
  })

  await test('keyword hits go to the reviewer: cleared → merged, confirmed or unanswered → Matt (Forge #313)', async () => {
    const t1 = finished('Pay button', { 'src/pay.mjs': "import Stripe from 'stripe'\nawait stripe.paymentIntents.create({ amount })\n" })
    safetyLines = 'SAFETY: money: yes (a real Stripe call)\n'
    const r1 = await pipeline.run(t1.id)
    assert.equal(r1.outcome, 'manual')
    if (r1.outcome === 'manual') assert.match(r1.entry.reasons.join(' '), /money.*reviewer confirmed it/)
    assert.match(prompts[prompts.length - 1], /SAFETY: <flag>: yes/, 'the reviewer was asked about the flag')
    assert.match(prompts[prompts.length - 1], /- money: /)
    const t2 = finished('Drop a table', { 'src/db.mjs': 'DROP TABLE tasks;\n' })
    safetyLines = ''
    const r2 = await pipeline.run(t2.id)
    assert.equal(r2.outcome, 'manual', 'an unanswered flag stops the merge')
    if (r2.outcome === 'manual') assert.match(r2.entry.reasons.join(' '), /deletes user data.*didn’t clear it/)
    // A hit the keyword check can't tell apart (a game shop's "payments" folder): the reviewer clears it.
    const t3 = finished('Shop UI', { 'ui/payments/panel.mjs': 'export const panel = 1\n' })
    safetyLines = 'SAFETY: money: no (a game shop panel, no real payments)\n'
    const r3 = await pipeline.run(t3.id)
    safetyLines = ''
    assert.equal(r3.outcome, 'merged')
    assert.equal(fixTasksOf(t1.id).length + fixTasksOf(t2.id).length, 0)
    for (const t of [t1, t2]) repo.updateTask(t.id, { status: 'blocked' })
  })

  await test('built on unmerged branches it fully contains → merged, the contained tasks done (Forge #313)', async () => {
    const a = finished('Chain A', { 'chain-a.txt': 'a\n' })
    // B is built on A (the integration-branch shape): A's tip is inside B.
    const tb = repo.createTask({ parentId: ms.id, title: 'Chain B', assignee: 'claude-code', description: 'Builds on A.' })
    const bBranch = `claude/task-${tb.id}-x`
    g(work, 'switch', '-q', '-c', bBranch, a.branch)
    write(work, 'chain-b.txt', 'b\n')
    commitAll(work, `Forge #${tb.id}: Chain B`)
    const bCommit = g(work, 'rev-parse', '--short', 'HEAD')
    g(work, 'switch', '-q', 'main')
    repo.addNote(tb.id, `## Done: Chain B\n**Repo:** \`${work}\` · **Branch:** \`${bBranch}\` · **Commit:** \`${bCommit}\`\n\n### Needs your attention\n- Nothing.\n`, 'claude-code')
    repo.updateTask(tb.id, { status: 'review' })
    const r = await pipeline.run(tb.id)
    assert.equal(r.outcome, 'merged')
    assert.ok(existsSync(join(work, 'chain-a.txt')) && existsSync(join(work, 'chain-b.txt')))
    assert.ok(prompts[prompts.length - 1].includes(`contains the unmerged branch(es) ${a.branch}`), 'the reviewer is told')
    assert.equal(repo.getTask(a.id)!.status, 'done', 'the contained task is done')
    assert.ok(notesOf(a.id).some((n) => n.startsWith(`Merged via #${tb.id}`)))
    assert.equal(repo.getTask(tb.id)!.status, 'done')
  })

  await test('Forge #323: a contained branch whose task is marked [manual] stops the chain (hard stop, never auto-fixed)', async () => {
    const a = finished('Manual base', { 'manual-a.txt': 'a\n' })
    repo.addNote(a.id, '[manual] Matt merges this one himself.', 'me')
    const tb = repo.createTask({ parentId: ms.id, title: 'Built on the manual one', assignee: 'claude-code' })
    const bBranch = `claude/task-${tb.id}-y`
    g(work, 'switch', '-q', '-c', bBranch, a.branch)
    write(work, 'manual-b.txt', 'b\n')
    commitAll(work, `Forge #${tb.id}: on top`)
    const bCommit = g(work, 'rev-parse', '--short', 'HEAD')
    g(work, 'switch', '-q', 'main')
    repo.addNote(tb.id, `## Done: on top\n**Repo:** \`${work}\` · **Branch:** \`${bBranch}\` · **Commit:** \`${bCommit}\`\n`, 'claude-code')
    repo.updateTask(tb.id, { status: 'review' })
    const before = g(work, 'rev-parse', 'main')
    const r = await pipeline.run(tb.id)
    assert.equal(r.outcome, 'manual')
    assert.ok(r.outcome === 'manual' && r.entry.reasons.some((x) => x.includes(`#${a.id}`) && x.includes('[manual]')), JSON.stringify(r))
    assert.equal(g(work, 'rev-parse', 'main'), before, 'nothing merged')
    assert.equal(repo.getTask(a.id)!.status, 'review', 'the [manual] task is not closed')
    assert.equal(fixTasksOf(tb.id).length, 0, 'no auto-fix for a safety stop')
    for (const t of [a, tb]) repo.updateTask(t.id, { status: 'blocked' })
  })

  await test('manual policy: the reviewer still writes a "safe to merge?" note; Matt merges', async () => {
    store.setPolicy(project.id, 'manual')
    const before = g(work, 'rev-parse', 'main')
    const t = finished('Website-like change', { 'f.txt': 'f\n' })
    const r = await pipeline.run(t.id)
    store.setPolicy(project.id, 'auto')
    assert.equal(r.outcome, 'manual')
    assert.equal(g(work, 'rev-parse', 'main'), before)
    const notes = notesOf(t.id)
    assert.ok(notes.some((n) => n.startsWith('## Reviewer: PASS') && n.includes('Safe to merge? **Yes**')))
    assert.ok(notes.some((n) => n.startsWith('**Left in Review for Matt** (merge policy: manual)')))
    repo.updateTask(t.id, { status: 'blocked' }) // out of the way
  })

  await test('paused → manual; off → the pipeline does nothing', async () => {
    store.setPaused(true)
    const t = finished('While paused', { 'g.txt': 'g\n' })
    const r = await pipeline.run(t.id)
    store.setPaused(false)
    assert.equal(r.outcome, 'manual')
    if (r.outcome === 'manual') assert.equal(r.entry.reasons[0], 'auto-merge is paused')
    assert.equal(fixTasksOf(t.id).length, 0, 'paused: never auto-fixed')
    store.setEnabled(false)
    const t2 = finished('While off', { 'h.txt': 'h\n' })
    const notesBefore = notesOf(t2.id).length
    const r2 = await pipeline.run(t2.id)
    store.setEnabled(true)
    assert.deepEqual([r2.outcome, (r2 as { reason: string }).reason], ['skipped', 'auto-merge is off'])
    assert.equal(notesOf(t2.id).length, notesBefore, 'no reviewer, no notes')
    for (const id of [t.id, t2.id]) repo.updateTask(id, { status: 'blocked' })
  })

  let migrationEntry = 0
  await test('a migration merge in Forge Desk backs up the DB first (VACUUM INTO, read-only source)', async () => {
    repo.createTask({ title: 'Marker before the backup' })
    const t = finished('Add a table', { 'src/shared/db/schema.ts': 'export const MIGRATIONS = ["CREATE TABLE x (id INTEGER)"]\n' })
    const r = await pipeline.run(t.id)
    assert.equal(r.outcome, 'merged')
    if (r.outcome !== 'merged') return
    assert.equal(r.entry.hadMigration, true)
    assert.ok(r.entry.backupPath && existsSync(r.entry.backupPath), 'backup file exists')
    assert.ok(r.entry.backupPath!.startsWith(backupDir))
    const copy = new DatabaseSync(r.entry.backupPath!, { readOnly: true })
    const titles = (copy.prepare('SELECT title FROM tasks').all() as { title: string }[]).map((x) => x.title)
    copy.close()
    assert.ok(titles.includes('Marker before the backup'))
    assert.ok(notesOf(t.id).some((n) => n.includes(r.entry.backupPath!)), 'backup path recorded on the task')
    migrationEntry = r.entry.id
  })

  await test('backups: timestamped, only the newest 10 are kept', () => {
    const dir = join(root, 'many-backups')
    const base = Date.parse('2026-11-20T10:00:00')
    for (let i = 0; i < 12; i++) backupDatabase(dbPath, dir, new Date(base + i * 60_000))
    const files = readdirSync(dir).sort()
    assert.equal(files.length, 10)
    assert.match(files[0], /^forge-desk-20261120-1002\d\d\.db$/, 'the two oldest were removed')
  })

  await test('Undo: git revert -m 1 with a later merge on top, version moved forward, rebuild, back in Review', async () => {
    const entry = store.entry(first!.entryId)
    const beforeVersion = version(work) // 0.8.0 after the migration merge (Forge #313's tests merge three more)
    const r = await pipeline.undo(first!.entryId)
    assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    assert.ok(!existsSync(join(work, 'a.txt')), 'feature A is reverted')
    assert.ok(existsSync(join(work, 'b.txt')), 'the later merge stays')
    assert.equal(g(work, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 2, 'a plain revert commit')
    assert.match(g(work, 'log', '-1', '--format=%s'), /^Revert auto-merge of claude\/task-\d+-x/)
    assert.equal(beforeVersion, '0.8.0')
    assert.equal(version(work), '0.9.0', 'version is newer than anything installed')
    assert.equal(JSON.parse(readFileSync(join(work, 'package-lock.json'), 'utf8')).packages[''].version, '0.9.0')
    assert.equal(r.version, '0.9.0')
    assert.ok(r.build?.ok && existsSync(join(work, 'dist', 'built-0.9.0.txt')), 'rebuilt')
    assert.equal(r.backupPath, null, 'that merge had no migration')
    assert.equal(repo.getTask(first!.id)!.status, 'review')
    assert.ok(store.entry(first!.entryId).undoneAt)
    assert.equal(entry.mergeCommit !== null, true)
    await assert.rejects(pipeline.undo(first!.entryId), /Already undone/)
    assert.deepEqual(g(work, 'status', '--porcelain'), '')
    // Undo of the migration merge offers its backup.
    const r2 = await pipeline.undo(migrationEntry, { rebuild: false })
    assert.ok(r2.backupPath && existsSync(r2.backupPath))
    assert.equal(r2.build, null)
  })

  await test('restore a backup at start: safety copy kept, backup swapped in; only from the backups folder', () => {
    const dir = join(root, 'restore')
    mkdirSync(dir, { recursive: true })
    const live = join(dir, 'forge-desk.db')
    let d = openDatabase(live)
    new TaskRepository(d).createTask({ title: 'Before' })
    d.close()
    const backup = backupDatabase(live)
    d = openDatabase(live)
    new TaskRepository(d).createTask({ title: 'After (lost on restore)' })
    d.close()
    assert.throws(() => requestRestore(live, join(root, 'elsewhere.db')), /backups folder/)
    requestRestore(live, backup)
    const done = applyPendingRestore(live)!
    assert.equal(done.restored, backup)
    assert.ok(done.safetyCopy && existsSync(done.safetyCopy))
    d = openDatabase(live)
    const titles = new TaskRepository(d).listTasks().map((t) => t.title)
    d.close()
    assert.deepEqual(titles, ['Before'])
    assert.equal(applyPendingRestore(live), null, 'only once')
  })

  await test('nothing was ever pushed', () => {
    assert.equal(g(remote, 'rev-parse', 'main'), originHead)
    assert.equal(g(remote, 'branch', '--list').split('\n').filter(Boolean).length, 1)
  })

  await test('the Review page waits while a pipeline runs in that repo', () => {
    const running = { taskId: 1, repoPath: work, pid: process.pid, startedAt: new Date().toISOString(), logPath: null }
    const t = finished('Waits for the pipeline', { 'w.txt': 'w\n' })
    const blocked = new ReviewService(repo, { autoMergeRunning: () => running })
    assert.ok(blocked.planMerge(t.id).blockers.some((b) => /auto-merge is working on #1/.test(b)))
    assert.ok(!blocked.planMerge(t.id, { auto: true }).blockers.some((b) => /auto-merge/.test(b)))
    // The stored marker: alive only while its process is.
    store.setRunning(running)
    assert.equal(store.running()?.taskId, 1)
    store.setRunning({ ...running, pid: 999_999_999 })
    assert.equal(store.running(), null, 'a dead process does not count')
    store.clearRunning(999_999_999)
    repo.updateTask(t.id, { status: 'blocked' })
  })

  await test('Brief: "Merged today" lists merges (with Undo) and "Needs you: n (reason)"', () => {
    const today = toLocalDateString()
    // A few merges plus every fallback (the card shows 6 lines; Forge #313's tests add merges).
    const runs = store.onDay(today)
    const sample = [...runs.filter((e) => e.outcome === 'merged').slice(0, 2), ...runs.filter((e) => e.outcome === 'manual' && repo.getTask(e.taskId)?.status === 'review').slice(0, 3)]
    const ctx = { since: new Date(0).toISOString(), now: new Date(), today, tasks: repo, autoMerges: sample } as unknown as BriefContext
    const card = mergedTodayCard.build(ctx)!
    assert.ok(card)
    assert.equal(card.page, 'review')
    assert.match(card.summary, /merged/)
    assert.match(card.summary, /Needs you: \d+/)
    assert.ok(card.lines.some((l) => l.autoMergeId != null && l.tone === 'good'), 'a live merge with Undo')
    assert.ok(card.lines.some((l) => l.text.startsWith('Needs you: #') && l.tone === 'warn'))
    assert.equal(mergedTodayCard.build({ ...ctx, autoMerges: [] }), null)
  })

  await test('test launches stay invisible: never shown, no focus, no taskbar', () => {
    assert.equal(isTestLaunch(['electron', '.', TEST_LAUNCH_FLAG]), true)
    assert.equal(isTestLaunch(['electron', '.'], { FORGE_DESK_TEST_LAUNCH: '1' }), true)
    assert.equal(isTestLaunch(['electron', '.'], {}), false)
    const hidden = windowModeOptions(true)
    assert.equal(hidden.show, false)
    assert.equal(hidden.skipTaskbar, true)
    assert.equal(hidden.focusable, false)
    assert.ok((hidden.x ?? 0) < -10000 && (hidden.y ?? 0) < -10000, 'off-screen as a second guard')
    assert.equal(showWhenReady(true), false)
    assert.equal(showWhenReady(false), true)
    assert.equal(windowModeOptions(false).skipTaskbar, undefined)
  })

  console.log(`automerge-smoke: ${passed} checks passed`)
} finally {
  db.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
