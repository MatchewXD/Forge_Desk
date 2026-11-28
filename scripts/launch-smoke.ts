// Launch check of the BUILT app (Forge #207): `npm run test:launch` (after `npm run build`).
// Starts out/ with `--test-launch` on a temp copy of the real database (VACUUM INTO, read-only
// source; a fresh DB if there is none), opens every page and fails on any console error. The window
// is never shown, never focused and never on the taskbar (see src/shared/update/launch.ts), so the
// check never pops up in front of Matt's work. Background jobs (feeds, email, money, update checks,
// timers) don't run in a test launch, and it uses its own userData folder.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultDbPath } from '../src/shared/db/index.ts'
import { TEST_LAUNCH_FLAG, TEST_LAUNCH_RESULT_PREFIX, type TestLaunchResult } from '../src/shared/update/launch.ts'

const repoRoot = resolve(import.meta.dirname, '..')
if (!existsSync(join(repoRoot, 'out', 'main', 'index.js'))) {
  console.error('launch-smoke: out/ is missing; run `npm run build` first')
  process.exit(1)
}
const electron = createRequire(import.meta.url)('electron') as unknown as string
const dir = mkdtempSync(join(tmpdir(), 'forge-launch-'))
const tempDb = join(dir, 'forge-desk.db')
const realDb = defaultDbPath()
try {
  if (realDb !== ':memory:' && existsSync(realDb)) {
    const src = new DatabaseSync(realDb, { readOnly: true })
    try {
      src.exec(`VACUUM INTO '${tempDb.replace(/'/g, "''")}'`)
    } finally {
      src.close()
    }
  }
  // Never the dev server, never Electron-as-Node.
  const { ELECTRON_RENDERER_URL: _url, ELECTRON_RUN_AS_NODE: _node, ...inherited } = process.env
  const env: NodeJS.ProcessEnv = { ...inherited, FORGE_DESK_DB: tempDb, FORGE_DESK_TEST_LAUNCH: '1' }
  const output = await new Promise<string>((done, fail) => {
    let out = ''
    const child = spawn(electron, ['.', TEST_LAUNCH_FLAG], { cwd: repoRoot, env, windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      fail(new Error(`test launch timed out\n${out}`))
    }, 240_000)
    child.stdout.on('data', (c: Buffer) => (out += c.toString()))
    child.stderr.on('data', (c: Buffer) => (out += c.toString()))
    child.on('error', fail)
    child.on('close', () => {
      clearTimeout(timer)
      done(out)
    })
  })
  const line = output.split(/\r?\n/).find((l) => l.startsWith(TEST_LAUNCH_RESULT_PREFIX))
  assert.ok(line, `no result from the test launch:\n${output.slice(-4000)}`)
  const result = JSON.parse(line.slice(TEST_LAUNCH_RESULT_PREFIX.length)) as TestLaunchResult
  const problems = [
    ...result.errors,
    ...result.pages.flatMap((p) => [...p.errors.map((e) => `${p.page}: ${e}`), ...(p.visible ? [`${p.page}: window was visible`] : [])]),
    ...(result.everVisible ? ['the window was shown'] : []),
    ...(result.everFocused ? ['the window took focus'] : [])
  ]
  assert.ok(result.pages.length >= 10, `only ${result.pages.length} pages opened`)
  // Forge #334: a broken page shows "Something went wrong on this page"; the app keeps working.
  assert.deepEqual(result.boundary, { shown: true, sidebar: true, cleared: true }, 'error boundary')
  assert.deepEqual(problems, [], 'console errors or a visible window during the test launch')
  assert.equal(result.ok, true)
  // Forge #224: the Tasks page opens with only the visions showing, with fresh prefs and with a
  // remembered assignee filter + saved expand state (how Matt's installed app looked).
  const starts = result.tasksStart ?? []
  assert.deepEqual(starts.map((t) => t.scenario), ['fresh', 'saved-filter'], 'Tasks start check did not run')
  for (const t of starts) assert.equal(t.deeperRows, 0, `Tasks page opened expanded (${t.scenario})`)
  console.log(`launch-smoke: ${result.pages.length} pages opened invisibly with no console errors (${existsSync(realDb) ? 'copy of the real DB' : 'fresh DB'})`)
  console.log(`launch-smoke: Tasks page starts collapsed: ${starts.map((t) => `${t.scenario} ${t.visionRows} vision rows, ${t.deeperRows} below`).join('; ')}`)
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
