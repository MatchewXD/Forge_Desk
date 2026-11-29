// Test of the Review & Merge module (src/shared/review) against throwaway git repos and a temp DB:
//   npm run test:review
// Covers: report + CLAUDE.md parsing, listing items in Review, branch status (ahead/behind, files,
// unmerged branches it was built on), the merge plan, refusals (dirty tree, queue busy in the repo,
// branch moved), a clean merge (--no-ff, checks run, item done, follow-up commands), a conflict
// (aborted, everything as it was, "Ask Claude Code to resolve"), failing checks (+ undo), send back,
// mark done, the semver-minor version bump amended into each merge commit (Forge #175), and that
// nothing is ever pushed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { TaskRepository, openDatabase, type Note } from '../src/shared/db/index.ts'
import {
  ReviewService,
  addTaskWorktree,
  extractCommands,
  latestReport,
  runCommand,
  startedBranch,
  verificationCommands
} from '../src/shared/review/index.ts'
import { reportBlocks } from '../src/shared/review/report-blocks.ts'

// Commits made by the tests (and by the merges) need an identity that doesn't depend on the PC.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com'
})

const root = mkdtempSync(join(tmpdir(), 'forge-review-'))
const g = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
const write = (dir: string, file: string, text: string): void => writeFileSync(join(dir, file), text)
const commitAll = (dir: string, msg: string): void => {
  g(dir, 'add', '-A')
  g(dir, 'commit', '-q', '-m', msg)
}

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const note = (id: number, text: string): Note => ({ id, taskId: 1, createdAt: '2026-11-19T10:00:00.000Z', author: 'claude-code', text })
const report = (title: string, branch: string, commit: string, attention = '- Nothing.'): string =>
  `## Done: ${title}\n**Repo:** \`x\` · **Branch:** \`${branch}\` · **Commit:** \`${commit}\`\n\n### What was built\n- stuff\n\n### How to test\n1. \`git switch ${branch}\`\n\n### Needs your attention\n${attention}\n`

const db = openDatabase(join(root, 'review.db'))
const repo = new TaskRepository(db)
const review = new ReviewService(repo)

try {
  console.log('review-smoke')

  // ---------- pure parsing ----------
  await test('report parsing: branch, commit, attention, follow-ups', () => {
    const r = latestReport([
      note(1, 'Started by Claude Code on branch `claude/task-1-x` in `E:/r`.'),
      note(
        2,
        report(
          'X',
          'claude/task-1-x',
          'abc1234',
          '- Run `npm run install:commands` after merging, then restart.\n- Decided to keep `src/a.ts` as is.\n  (continued line)\n- Never `git push` from here'
        )
      )
    ])!
    assert.equal(r.branch, 'claude/task-1-x')
    assert.equal(r.commit, 'abc1234')
    assert.equal(r.repo, 'x')
    assert.equal(r.attention.length, 3)
    assert.match(r.attention[1], /continued line/)
    assert.deepEqual(r.followUps, ['npm run install:commands'])
    assert.equal(latestReport([note(1, report('X', 'b', 'c'))])!.attention.length, 0, '"Nothing." is not a point')
    assert.equal(latestReport([note(1, 'just a note')]), null)
    // Forge #327: the reviewer's note is never the hand-back report, even when it says "**Branch:** …".
    {
      const r2 = latestReport([note(1, report('Fix', 'claude/task-9-x', 'abc1234')), note(2, '## Reviewer: PASS\n- **Branch:** it is main plus the fix.')])
      assert.equal(r2?.branch, 'claude/task-9-x')
      assert.equal(r2?.noteId, 1)
    }
    assert.equal(startedBranch([note(1, 'Started by Claude Code on branch `claude/task-9-y` in `E:/r`.')]), 'claude/task-9-y')
    assert.deepEqual(extractCommands('`git push origin main` `node x.mjs` `src/file.ts` `npx foo`'), ['node x.mjs', 'npx foo'])
  })

  await test('report Markdown blocks: never hangs (Forge #335), lists / tables / headings / code', () => {
    // Magus #319's shape: a table inside a list item, then a list item indented 4 spaces.
    const text = [
      '### What was built',
      '- **New word family.**',
      '  - **Manere** is Linger.',
      '    - It leaves a hazard:',
      '',
      '      | Element | Hazard |',
      '      | --- | --- |',
      '      | Fire | burning ground |',
      '',
      '    - Earth is refused.',
      '1. `git switch x`',
      '```',
      'code',
      '```',
      'A paragraph.'
    ].join('\n')
    const blocks = reportBlocks(text)
    assert.deepEqual(blocks.map((b) => b.kind), ['heading', 'list', 'table', 'list', 'code', 'para'])
    assert.ok(blocks.some((b) => b.kind === 'list' && b.items.includes('`git switch x`')))
    assert.ok(blocks.some((b) => b.kind === 'list' && b.items.includes('Earth is refused.')), 'the deep item is shown')
    assert.ok(blocks.some((b) => b.kind === 'table' && b.text.includes('| Fire | burning ground |')))
    // Any mix of list / table / blank / indented lines finishes (each step consumes a line).
    const parts = ['- a', '    - b', '        - c', '| x |', '  text', '', '1. one', '```', '# h', 'plain']
    let seed = 7
    for (let n = 0; n < 2000; n++) {
      const doc: string[] = []
      for (let j = 0; j < 12; j++) {
        seed = (seed * 1103515245 + 12345) % 2147483648
        doc.push(parts[seed % parts.length])
      }
      const out = reportBlocks(doc.join('\n'))
      assert.ok(out.length <= doc.length, 'at most one block per line')
    }
  })

  await test('CLAUDE.md verification commands', () => {
    assert.deepEqual(
      verificationCommands('# R\n\n**Verification commands:** `npm run typecheck`, `npm test`\n\n## Commands\n- `npm run lint` — lint\n'),
      ['npm run typecheck', 'npm test']
    )
    assert.deepEqual(
      verificationCommands(
        '# R\n## Commands\n- `npm run dev` — dev\n- `npm run build` — build\n- `npm run test:db` — tests\n- `npm run install:commands` — install\n- `npm run dist` — installer\n## Other\n- `npm run lint`'
      ),
      ['npm run build', 'npm run test:db']
    )
    assert.deepEqual(verificationCommands('# nothing here'), [])
    // This repo's own CLAUDE.md names its checks explicitly.
    const own = verificationCommands(readFileSync(resolve(import.meta.dirname, '..', 'CLAUDE.md'), 'utf8'))
    for (const c of ['npm run typecheck', 'npm run test:db', 'npm run test:review', 'npm run build']) assert.ok(own.includes(c), c)
  })

  await test('CLAUDE.md verification commands: subfolder repos, label lines, lists (Forge #250)', async () => {
    // Hive Mind Domination's shape: package.json lives in website/; a table row mentions "the
    // verification command" for the bare `npm run build`, but the **Verification:** label line has
    // the real command, which must be kept whole (and the dev server it mentions dropped).
    const hmd = [
      '# HMD',
      '## Commands',
      'All website commands run from `website/`:',
      '| Command | What it does |',
      '|---|---|',
      '| `npm run dev` | Dev server. |',
      '| `npm run build` | `next build` to `out/`. **This is the verification command.** |',
      '',
      '**Verification:** `cd website && npm run build` must pass. Also check the page in `npm run dev` or `npx serve out`.'
    ].join('\n')
    assert.deepEqual(verificationCommands(hmd), ['cd website && npm run build'])
    // TFWebsite_2's shape: a label line with the commands in a numbered list below it; other
    // tooling further down is not a check.
    const tfw = [
      '## Commands',
      '- `npm run dev` — dev',
      '',
      '**Verification commands** (the CI job, run all three):',
      '',
      '1. `npm run lint`',
      '2. `npx vitest run`',
      '3. `npm run build`',
      '',
      'Other repo tooling (not part of verification):',
      '',
      '- `node scripts/staging-load-check.mjs`: staging only'
    ].join('\n')
    assert.deepEqual(verificationCommands(tfw), ['npm run lint', 'npx vitest run', 'npm run build'])
    // A "## Verification commands" heading with a bulleted list in its section.
    assert.deepEqual(
      verificationCommands('# R\n## Verification commands\nRun these:\n\n- `npm test` — unit\n- `npm run test:e2e`\n## Other\n- `npm run x`'),
      ['npm test', 'npm run test:e2e']
    )
    // A heading with only a code block and prose (Art Projects): no list, so nothing is guessed.
    assert.deepEqual(
      verificationCommands('## Verification commands\n\nNo build. Run from `tools/lyrics/`:\n\n```\npython -m unittest -v x\n```\n'),
      []
    )
    // The command really runs in the subfolder: `npm run build` at a root without package.json
    // fails (ENOENT, the exit 4294963238 seen in auto-merge), `cd website && npm run build` passes.
    const sub = join(root, 'Coding', 'hmd-like')
    mkdirSync(join(sub, 'website'), { recursive: true })
    write(join(sub, 'website'), 'package.json', JSON.stringify({ name: 'w', version: '1.0.0', scripts: { build: 'node -e "require(\'fs\').writeFileSync(\'built.txt\', \'ok\')"' } }))
    const atRoot = await runCommand('npm run build', sub)
    assert.equal(atRoot.ok, false)
    const inWebsite = await runCommand(verificationCommands(hmd)[0], sub)
    assert.equal(inWebsite.ok, true, inWebsite.output)
    assert.ok(existsSync(join(sub, 'website', 'built.txt')))
  })

  // ---------- a throwaway repo with a bare "origin" ----------
  const remote = join(root, 'origin.git')
  const work = join(root, 'Coding', 'alpha')
  mkdirSync(work, { recursive: true })
  g(root, 'init', '-q', '--bare', '-b', 'main', remote)
  g(work, 'init', '-q', '-b', 'main')
  g(work, 'config', 'core.autocrlf', 'false')
  write(work, 'CLAUDE.md', '# Alpha\n\n**Verification commands:** `node check.mjs`\n')
  write(
    work,
    'check.mjs',
    "import { existsSync } from 'node:fs'\nif (existsSync('BREAK')) { console.error('check failed: BREAK exists'); process.exit(1) }\nconsole.log('checks ok')\n"
  )
  write(work, 'followup.mjs', "import { writeFileSync } from 'node:fs'\nwriteFileSync('followup-ran.txt', 'yes')\n")
  write(work, '.gitignore', 'followup-ran.txt\n')
  write(work, 'shared.txt', 'line 1\n')
  write(work, 'package.json', '{\n  "name": "alpha",\n  "version": "0.1.0",\n  "private": true\n}\n')
  write(
    work,
    'package-lock.json',
    '{\n  "name": "alpha",\n  "version": "0.1.0",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "alpha",\n      "version": "0.1.0"\n    }\n  }\n}\n'
  )
  commitAll(work, 'init')
  const versions = (): string[] => {
    const lock = JSON.parse(readFileSync(join(work, 'package-lock.json'), 'utf8'))
    return [JSON.parse(readFileSync(join(work, 'package.json'), 'utf8')).version, lock.version, lock.packages[''].version]
  }
  g(work, 'remote', 'add', 'origin', remote)
  g(work, 'push', '-q', 'origin', 'main')
  g(work, 'fetch', '-q', 'origin')
  g(work, 'remote', 'set-head', 'origin', 'main')
  const remoteMain = (): string => g(remote, 'rev-parse', 'main')
  const remoteBefore = remoteMain()

  /** A task branch off `from` with one commit writing `file`. */
  const branch = (name: string, from: string, file: string, text: string): string => {
    g(work, 'switch', '-q', '-c', name, from)
    write(work, file, text)
    commitAll(work, `work on ${name}`)
    const hash = g(work, 'rev-parse', '--short', 'HEAD')
    g(work, 'switch', '-q', 'main')
    return hash
  }
  const hA = branch('claude/task-a', 'main', 'a.txt', 'A\n')
  const hB = branch('claude/task-b', 'claude/task-a', 'b.txt', 'B\n') // built on A
  const hC = branch('claude/task-c', 'main', 'shared.txt', 'line 1 from C\n') // will conflict
  const hD = branch('claude/task-d', 'main', 'BREAK', 'x\n') // breaks the checks
  const hE = branch('claude/task-e', 'main', 'e.txt', 'E\n')
  // main moves on: conflicts with C
  write(work, 'shared.txt', 'line 1 from main\n')
  commitAll(work, 'main changes shared.txt')

  const vision = repo.createTask({ title: 'V' })
  const project = repo.createTask({ parentId: vision.id, title: 'Alpha', repoPath: work })
  const ms = repo.createTask({ parentId: project.id, title: 'Milestone' })
  const inReview = (title: string, b: string, hash: string, attention?: string) => {
    const t = repo.createTask({ parentId: ms.id, title, assignee: 'claude-code' })
    repo.addNote(t.id, `Started by Claude Code on branch \`${b}\` in \`${work}\`.`, 'claude-code')
    repo.addNote(t.id, report(title, b, hash, attention), 'claude-code')
    return repo.updateTask(t.id, { status: 'review' })
  }
  const tA = inReview('Task A', 'claude/task-a', hA)
  const tB = inReview('Task B', 'claude/task-b', hB)
  const tC = inReview('Task C', 'claude/task-c', hC)
  const tD = inReview('Task D', 'claude/task-d', hD)
  const tE = inReview('Task E', 'claude/task-e', hE, '- Run `node followup.mjs` once merged.')
  const tSend = inReview('Task send back', 'claude/none', 'fffffff')
  repo.createTask({ parentId: ms.id, title: 'Not in review' })

  await test('listItems: items in Review, newest first, with project, path, repo and branch', () => {
    const items = review.listItems()
    assert.deepEqual(
      items.map((i) => i.task.id),
      [tSend.id, tE.id, tD.id, tC.id, tB.id, tA.id]
    )
    const e = items.find((i) => i.task.id === tE.id)!
    assert.equal(e.project?.id, project.id)
    assert.deepEqual(e.path, ['Milestone'])
    assert.equal(e.repoPath, work)
    assert.equal(e.branch, 'claude/task-e')
    assert.deepEqual(e.report?.followUps, ['node followup.mjs'])
  })

  await test('status: base from origin/HEAD, ahead/behind, files, unmerged branch it was built on', () => {
    const b = review.status(tB.id)
    assert.equal(b.error, null)
    assert.equal(b.baseBranch, 'main')
    assert.equal(b.ahead, 2)
    assert.equal(b.behind, 1)
    assert.deepEqual(b.files.map((f) => `${f.status} ${f.path}`).sort(), ['A a.txt', 'A b.txt'])
    assert.deepEqual(b.dependsOn, ['claude/task-a'])
    assert.deepEqual(b.verification, ['node check.mjs'])
    assert.deepEqual(review.status(tA.id).dependsOn, [])
    assert.match(review.status(tSend.id).error ?? '', /doesn’t exist/)
    const d = review.diff(tA.id)
    assert.match(d.diff, /\+A/)
    assert.equal(d.truncated, false)
  })

  await test('plan: exact steps (in the merge worktree), dependency warning, no blockers', () => {
    const p = review.planMerge(tB.id)
    assert.deepEqual(p.blockers, [])
    assert.equal(p.tip, hB)
    assert.equal(p.worktree, join(work, '.worktrees', 'forge-merge'))
    assert.equal(p.steps.length, 7, 'worktree + merge + version bump (3 lines) + one check + move main')
    assert.match(p.steps[0], /merge worktree .*forge-merge, detached at main; the repo folder isn’t touched/)
    assert.match(p.steps[1], /^git -C .*forge-merge.* merge --no-ff --no-edit -m "Merge claude\/task-b \(Forge #\d+: Task B\)" claude\/task-b$/)
    assert.deepEqual(p.versionBump, { from: '0.1.0', to: '0.2.0', files: ['package.json', 'package-lock.json'] })
    assert.match(p.steps[2], /bump version 0\.1\.0 → 0\.2\.0 in package\.json, package-lock\.json/)
    assert.match(p.steps[3], / add -- package\.json package-lock\.json$/)
    assert.match(p.steps[4], / commit --amend --no-edit$/)
    assert.equal(p.steps[5], `cd "${p.worktree}" && node check.mjs`)
    assert.match(p.steps[6], /move main to the merge commit/)
    assert.ok(p.warnings.some((w) => w.includes('claude/task-a') && w.includes(`#${tA.id}`)))
    assert.ok(!p.steps.some((s) => /\bpush\b/.test(s)))
  })

  await test('merge state: ready / conflicts in (read-only merge-tree)', () => {
    assert.deepEqual(review.status(tE.id).mergeState, { kind: 'ready', text: 'Ready to merge', conflicts: [], fixTaskId: null })
    const c = review.status(tC.id).mergeState!
    assert.equal(c.kind, 'conflicts')
    assert.equal(c.text, 'Conflicts in: shared.txt')
    assert.ok(review.planMerge(tC.id).warnings.some((w) => w.includes('Conflicts in: shared.txt')))
    assert.equal(g(work, 'status', '--porcelain'), '', 'predicting conflicts touches nothing')
  })

  await test('refused only when the branch moved: a dirty repo folder or a busy queue no longer block', async () => {
    const head = g(work, 'rev-parse', 'HEAD')
    write(work, 'scratch.txt', 'dirty\n')
    repo.queueStart(1)
    repo.queueBegin(tE.id)
    const p = review.planMerge(tA.id)
    assert.deepEqual(p.blockers, [], 'merging works while the queue runs and the folder is dirty')
    assert.match(review.queueBusy(work) ?? '', /working on/)
    repo.queueEnd(tE.id)
    repo.queueStop('test')
    rmSync(join(work, 'scratch.txt'))

    const r = await review.merge(tA.id, 'deadbee')
    assert.equal(r.outcome, 'refused')
    assert.match(r.message, /moved/)
    assert.equal(g(work, 'rev-parse', 'HEAD'), head, 'nothing touched')
  })

  await test('conflict: merge aborted in the worktree, main and the repo folder untouched; ask Claude Code to resolve', async () => {
    g(work, 'switch', '-q', 'claude/task-e') // start somewhere other than main
    const mainBefore = g(work, 'rev-parse', 'main')
    const plan = review.planMerge(tC.id)
    assert.ok(!plan.steps.some((st) => / switch /.test(st)), 'never switches branches in the repo folder')
    const r = await review.merge(tC.id, plan.tip)
    assert.equal(r.outcome, 'conflict')
    assert.deepEqual(r.conflicts, ['shared.txt'])
    assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'claude/task-e')
    assert.equal(g(work, 'rev-parse', 'main'), mainBefore)
    assert.equal(g(work, 'status', '--porcelain'), '')
    assert.ok(!existsSync(join(work, '.git', 'MERGE_HEAD')))
    assert.equal(g(plan.worktree, 'status', '--porcelain'), '', 'the merge worktree is left clean')
    assert.equal(repo.getTask(tC.id)!.status, 'review')
    const fix = review.requestConflictFix(tC.id, r.conflicts)
    assert.equal(fix.assignee, 'claude-code')
    assert.equal(fix.status, 'todo')
    assert.equal(fix.parentId, ms.id)
    assert.match(fix.description, /claude\/task-c/)
    assert.match(fix.description, /shared\.txt/)
    assert.match(fix.description, /don't push/i)
    assert.ok(repo.listNotes(tC.id).some((n) => n.text.includes(`#${fix.id}`)))
    g(work, 'switch', '-q', 'main')
  })

  await test('merge works while another branch is checked out with uncommitted changes (the queue busy in the folder)', async () => {
    const t = inReview('Task F', 'claude/task-f', branch('claude/task-f', 'main', 'f.txt', 'F\n'))
    g(work, 'switch', '-q', '-c', 'claude/task-busy')
    write(work, 'wip.txt', 'half done\n')
    write(work, 'shared.txt', 'line 1 from main\nqueue is editing this\n')
    repo.queueStart(1)
    repo.queueBegin(tSend.id)
    const mainBefore = g(work, 'rev-parse', 'main')
    const r = await review.merge(t.id, '')
    repo.queueEnd(tSend.id)
    repo.queueStop('test')
    assert.equal(r.outcome, 'merged', r.message)
    assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'claude/task-busy', 'the folder stays on its branch')
    assert.equal(readFileSync(join(work, 'wip.txt'), 'utf8'), 'half done\n')
    assert.match(readFileSync(join(work, 'shared.txt'), 'utf8'), /queue is editing this/)
    assert.equal(g(work, 'rev-parse', 'main^1'), mainBefore, 'main moved to the merge commit')
    assert.equal(g(work, 'show', 'main:f.txt'), 'F')
    assert.equal(r.version, '0.2.0')
    // Put the folder back on main (stash the queue's work away).
    rmSync(join(work, 'wip.txt'))
    g(work, 'checkout', '-q', '--', 'shared.txt')
    g(work, 'switch', '-q', 'main')
    assert.equal(g(work, 'status', '--porcelain'), '')
    assert.deepEqual(versions(), ['0.2.0', '0.2.0', '0.2.0'])
  })

  await test('merge: --no-ff on main, checks run, item done with a note, follow-up only after asking', async () => {
    const r = await review.merge(tE.id, hE)
    assert.equal(r.outcome, 'merged', r.message)
    const check = r.runs.filter((x) => x.command === 'node check.mjs')
    assert.equal(check.length, 1)
    assert.match(check[0].output, /checks ok/)
    assert.match(r.runs.at(-1)!.command, /move main to/)
    assert.equal(g(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    assert.equal(g(work, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'a merge commit')
    assert.equal(r.mergeCommit, g(work, 'rev-parse', '--short', 'HEAD'))
    // The minor bump is amended into the merge commit itself, formatting kept.
    assert.equal(r.version, '0.3.0')
    assert.deepEqual(versions(), ['0.3.0', '0.3.0', '0.3.0'])
    assert.equal(readFileSync(join(work, 'package.json'), 'utf8'), '{\n  "name": "alpha",\n  "version": "0.3.0",\n  "private": true\n}\n')
    assert.deepEqual(g(work, 'diff', '--name-only', 'HEAD^1', 'HEAD').split('\n').sort(), ['e.txt', 'package-lock.json', 'package.json'])
    assert.equal(g(work, 'status', '--porcelain'), '')
    assert.match(r.message, /Version bumped to 0\.3\.0/)
    assert.match(repo.listNotes(tE.id).at(-1)!.text, /Version bumped to 0\.3\.0/)
    assert.equal(repo.getTask(tE.id)!.status, 'done')
    assert.ok(repo.listNotes(tE.id).at(-1)!.text.includes(r.mergeCommit!))
    assert.deepEqual(r.followUps, ['node followup.mjs'])
    assert.ok(!existsSync(join(work, 'followup-ran.txt')), 'follow-ups are not run by the merge')
    await assert.rejects(review.runFollowUp(tE.id, 'node -e "1"'), /Only commands listed/)
    const run = await review.runFollowUp(tE.id, 'node followup.mjs')
    assert.ok(run.ok)
    assert.ok(existsSync(join(work, 'followup-ran.txt')))
  })

  await test('checks fail (also on the re-run): main is never changed, item stays in Review with a note', async () => {
    const before = g(work, 'rev-parse', 'HEAD')
    const r = await review.merge(tD.id, hD)
    assert.equal(r.outcome, 'verify-failed')
    const checks = r.runs.filter((x) => x.command === 'node check.mjs')
    assert.equal(checks.length, 2, 'a failing check is run once more')
    assert.equal(checks[1].retry, true)
    assert.match(checks[1].output, /BREAK exists/)
    assert.equal(r.mergeCommit, null)
    assert.deepEqual(r.flaky, [])
    assert.equal(repo.getTask(tD.id)!.status, 'review')
    assert.match(repo.listNotes(tD.id).at(-1)!.text, /failed twice.*was \*\*not\*\* changed/s)
    assert.equal(g(work, 'rev-parse', 'HEAD'), before)
    assert.equal(g(work, 'status', '--porcelain'), '')
    assert.deepEqual(versions(), ['0.3.0', '0.3.0', '0.3.0'], 'no bump on main either')
  })

  await test('a flaky check (fails once, passes on the re-run): merged, "flaky check" note, one low-priority fix task', async () => {
    // check.mjs fails the first time it sees FLAKY (and leaves a marker), then passes.
    const flakyCheck =
      "import { existsSync, writeFileSync } from 'node:fs'\n" +
      "if (existsSync('BREAK')) { console.error('check failed: BREAK exists'); process.exit(1) }\n" +
      "if (existsSync('FLAKY') && !existsSync('flaky-seen.txt')) { writeFileSync('flaky-seen.txt', '1'); console.error('flaked'); process.exit(1) }\n" +
      "console.log('checks ok')\n"
    write(work, 'check.mjs', flakyCheck)
    write(work, '.gitignore', 'followup-ran.txt\nflaky-seen.txt\n')
    commitAll(work, 'flaky-capable check')
    const t = inReview('Task G', 'claude/task-g', branch('claude/task-g', 'main', 'FLAKY', 'x\n'))
    const r = await review.merge(t.id, '')
    assert.equal(r.outcome, 'merged', r.message)
    assert.deepEqual(r.flaky, ['node check.mjs'])
    assert.match(r.message, /Flaky: node check\.mjs/)
    assert.ok(repo.listNotes(t.id).some((n) => n.text.startsWith('flaky check: `node check.mjs`')))
    const fixes = repo.listTasks({ assignee: 'claude-code' }).filter((x) => x.title === 'Make the flaky check deterministic: node check.mjs')
    assert.equal(fixes.length, 1)
    assert.equal(fixes[0].priority, 'low')
    assert.equal(fixes[0].parentId, ms.id)
  })

  await test('dependent branches: merging A first clears B’s warning', async () => {
    assert.equal((await review.merge(tA.id, hA)).outcome, 'merged')
    assert.deepEqual(review.status(tB.id).dependsOn, [])
    assert.equal(review.planMerge(tB.id).warnings.some((w) => w.includes('claude/task-a')), false)
    // Forge #350: B is checked out in a task worktree inside the repo; merging removes it + the branch
    const wtB = addTaskWorktree(work, 'claude/task-b').path
    assert.equal(wtB, join(work, '.worktrees', 'task-b'))
    assert.equal(g(work, 'status', '--porcelain'), '', '.worktrees/ is ignored (info/exclude)')
    assert.equal((await review.merge(tB.id, hB)).outcome, 'merged')
    assert.ok(!existsSync(wtB), 'the merged branch’s worktree is removed')
    assert.match(repo.listNotes(tB.id).at(-1)!.text, /^After the merge: Removed worktree .*task-b.*Deleted merged branch `claude\/task-b`/)
    assert.deepEqual(versions(), ['0.6.0', '0.6.0', '0.6.0'], 'one minor bump per merge')
    // Forge #350: a merged branch is deleted after its merge, so it can't be merged twice
    assert.equal(g(work, 'branch', '--list', 'claude/task-a', 'claude/task-b'), '')
    const again = review.planMerge(tA.id)
    assert.match(again.blockers.join(' '), /doesn’t exist/)
  })

  await test('send back and mark done', () => {
    assert.throws(() => review.sendBack(tSend.id, '  '), /needs changing/)
    const t = review.sendBack(tSend.id, 'Please also handle the empty case.')
    assert.equal(t.status, 'todo')
    assert.equal(repo.listNotes(tSend.id).at(-1)!.author, 'me')
    const d = review.markDone(tC.id)
    assert.equal(d.status, 'done')
    assert.match(repo.listNotes(tC.id).at(-1)!.text, /without merging/)
    assert.deepEqual(review.listItems().map((i) => i.task.id), [tD.id])
  })

  await test('no package.json version: no bump planned', () => {
    assert.equal(review.versionBump(work, 'no-such-branch'), null)
  })

  await test('Forge #353: a Vite/vitest project with setupFiles passes its checks in the merge worktree (not under .git/)', async () => {
    // Vite refuses files under `.git/` (server.fs.deny), and vitest's jsdom tests load their
    // setupFiles through Vite's client environment, so TFWebsite_2's merges in `.git/forge-merge`
    // failed with "Cannot find module '/src/setupTests.js'". The check below does exactly that load.
    const app = join(root, 'Coding', 'viteapp')
    mkdirSync(join(app, 'src'), { recursive: true })
    g(app, 'init', '-q', '-b', 'main')
    g(app, 'config', 'core.autocrlf', 'false')
    write(app, '.gitignore', 'node_modules/\n')
    write(app, 'CLAUDE.md', '# Vite app\n\n**Verification commands:** `node vite-check.mjs`\n')
    write(app, 'vite.config.mjs', "export default { test: { environment: 'jsdom', setupFiles: ['./src/setupTests.js'] } }\n")
    write(join(app, 'src'), 'setupTests.js', 'globalThis.setupRan = true\n')
    write(
      app,
      'vite-check.mjs',
      [
        "import { createServer } from 'vite'",
        "import config from './vite.config.mjs'",
        "const server = await createServer({ root: process.cwd(), configFile: false, logLevel: 'silent', server: { middlewareMode: true, hmr: false, ws: false } })",
        'try {',
        "  for (const f of config.test.setupFiles) await server.environments.client.fetchModule('/' + f.replace(/^\\.\\//, ''))",
        "  console.log('setupFiles loaded')",
        '} catch (e) {',
        '  console.error(e.message)',
        '  process.exitCode = 1',
        '} finally {',
        '  await server.close()',
        '}',
        ''
      ].join('\n')
    )
    commitAll(app, 'init')
    // The repo's node_modules = Forge Desk's (it has vite); the merge worktree links it in.
    symlinkSync(resolve(import.meta.dirname, '..', 'node_modules'), join(app, 'node_modules'), 'junction')
    // A merge worktree left at the old place (.git/forge-merge) by an older Forge Desk.
    const legacy = join(app, '.git', 'forge-merge')
    g(app, 'worktree', 'add', '--detach', '-q', legacy, 'main')
    symlinkSync(join(app, 'node_modules'), join(legacy, 'node_modules'), 'junction')
    const there = await runCommand('node vite-check.mjs', legacy)
    assert.equal(there.ok, false, 'under .git/ Vite refuses the setup file (the bug this guards against)')
    assert.match(there.output, /setupTests\.js/)

    g(app, 'switch', '-q', '-c', 'claude/task-v')
    write(join(app, 'src'), 'app.js', 'export const x = 1\n')
    commitAll(app, 'work on claude/task-v')
    const hV = g(app, 'rev-parse', '--short', 'HEAD')
    g(app, 'switch', '-q', 'main')
    const vp = repo.createTask({ parentId: vision.id, title: 'Vite app', repoPath: app })
    const vms = repo.createTask({ parentId: vp.id, title: 'M' })
    const t = repo.createTask({ parentId: vms.id, title: 'Task V', assignee: 'claude-code' })
    repo.addNote(t.id, `Started by Claude Code on branch \`claude/task-v\` in \`${app}\`.`, 'claude-code')
    repo.addNote(t.id, report('Task V', 'claude/task-v', hV), 'claude-code')
    repo.updateTask(t.id, { status: 'review' })

    const plan = review.planMerge(t.id)
    assert.equal(plan.worktree, join(app, '.worktrees', 'forge-merge'))
    assert.ok(!/[\\/]\.git[\\/]/.test(plan.worktree), 'the merge worktree is not under .git/')
    const r = await review.merge(t.id, plan.tip)
    assert.equal(r.outcome, 'merged', `${r.message}\n${r.runs.map((x) => `${x.command}\n${x.output}`).join('\n')}`)
    const check = r.runs.find((x) => x.command === 'node vite-check.mjs')!
    assert.ok(check.ok)
    assert.match(check.output, /setupFiles loaded/)
    assert.equal(g(app, 'show', 'main:src/app.js'), 'export const x = 1')
    // The old worktree was clean, so it was removed (its junction unlinked first) and the new one is used.
    const wts = g(app, 'worktree', 'list', '--porcelain').replace(/\\/g, '/').toLowerCase()
    assert.ok(!wts.includes('.git/forge-merge'), 'the old merge worktree is gone')
    assert.ok(wts.includes('.worktrees/forge-merge'))
    assert.ok(!existsSync(legacy))
    assert.ok(existsSync(join(app, 'node_modules', 'vite', 'package.json')), 'the junction’s target survives')
    assert.equal(g(app, 'status', '--porcelain'), '', '.worktrees/ is ignored in the repo folder')
    // Unlink the junctions before the temp folder is deleted.
    for (const p of [join(plan.worktree, 'node_modules'), join(app, 'node_modules')]) if (existsSync(p)) rmdirSync(p)
  })

  await test('nothing was pushed', () => {
    assert.equal(remoteMain(), remoteBefore)
  })

  console.log(`review-smoke: ${passed} passed`)
} finally {
  db.close()
  rmSync(root, { recursive: true, force: true })
}
