// Test of the version / "new version available" module (src/shared/update, Forge #175):
//   npm run test:update
// Covers: semver parsing, comparing and the minor bump; rewriting package.json / package-lock.json
// (indent, CRLF, BOM kept); UpdateService against a throwaway "checkout" repo: disabled in dev,
// newer / same / older than the installed version, read from the base branch whatever is checked
// out, refusals (wrong branch, uncommitted changes, no node_modules), and a rebuild that streams its
// output and finds the installer (a fake `dist` script stands in for electron-builder).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CRASH_LOG_FILE,
  CRASH_LOG_MAX_CHARS,
  RECOVERY_WINDOW_MS,
  crashLogLine,
  scrubCrashText,
  shouldAutoReload,
  UpdateService,
  bumpMinor,
  compareVersions,
  installerFileName,
  isNewer,
  packageVersion,
  parseSemver,
  planVersionBump,
  withVersion
} from '../src/shared/update/index.ts'

Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com'
})

const root = mkdtempSync(join(tmpdir(), 'forge-update-'))
const g = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

try {
  console.log('update-smoke')

  await test('semver: parse, compare, isNewer, bumpMinor', () => {
    assert.deepEqual(parseSemver('1.2.3'), { major: 1, minor: 2, patch: 3, pre: '' })
    assert.deepEqual(parseSemver('v2.0.0-beta.1+build.5'), { major: 2, minor: 0, patch: 0, pre: 'beta.1' })
    assert.equal(parseSemver('1.2'), null)
    assert.equal(parseSemver(''), null)
    assert.equal(compareVersions('0.2.0', '0.1.0'), 1)
    assert.equal(compareVersions('0.10.0', '0.9.9'), 1, 'numeric, not text')
    assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
    assert.equal(compareVersions('1.0.0-beta', '1.0.0'), -1, 'a release beats its pre-release')
    assert.equal(compareVersions('junk', '0.0.1'), -1)
    assert.ok(isNewer('0.2.0', '0.1.0'))
    assert.ok(!isNewer('0.1.0', '0.1.0'))
    assert.ok(!isNewer('0.1.0', '0.2.0'))
    assert.ok(!isNewer('junk', '0.1.0'))
    assert.equal(bumpMinor('0.1.0'), '0.2.0')
    assert.equal(bumpMinor('1.4.2'), '1.5.0')
    assert.equal(bumpMinor('2.0.0-beta.1'), '2.1.0')
    assert.equal(bumpMinor('nope'), null)
    assert.equal(installerFileName('0.2.0'), 'Forge-Desk-Setup-0.2.0.exe')
  })

  await test('crash recovery (Forge #334): reload at most once a minute; the crash log holds no secrets', () => {
    const t0 = 1_000_000
    assert.equal(shouldAutoReload([], t0), true)
    assert.equal(shouldAutoReload([t0], t0 + RECOVERY_WINDOW_MS - 1), false, 'not twice within a minute')
    assert.equal(shouldAutoReload([t0], t0 + RECOVERY_WINDOW_MS), true)
    const scrubbed = scrubCrashText(
      'key sk-ant-api03-abcdefgh, sb_secret_zzzz, Bearer eyJhbGciOi.payload.sig, eyJabc.def.ghi, ' +
        'https://calendar.google.com/x/basic.ics?pvttoken=abc and token=hunter2 topic=forge-desk-secret'
    )
    for (const bad of ['abcdefgh', 'zzzz', 'payload', 'def.ghi', 'pvttoken', 'hunter2', 'forge-desk-secret']) {
      assert.ok(!scrubbed.includes(bad), `${bad} removed: ${scrubbed}`)
    }
    assert.match(scrubbed, /https:\/\/calendar\.google\.com\/x\/basic\.ics\?…/)
    const line = JSON.parse(crashLogLine({ kind: 'page-error', page: 'review', message: 'x'.repeat(10_000), stack: 'at A' }, new Date('2026-11-27T21:00:00Z')))
    assert.deepEqual([line.at, line.kind, line.page, line.stack], ['2026-11-27T21:00:00.000Z', 'page-error', 'review', 'at A'])
    assert.equal(line.message.length, CRASH_LOG_MAX_CHARS, 'cut to size')
    assert.equal(CRASH_LOG_FILE, 'logs/crash.log')
  })

  await test('package.json / lock rewriting keeps the format', () => {
    assert.equal(packageVersion('{"version":"0.3.1"}'), '0.3.1')
    assert.equal(packageVersion('﻿{"version":"0.3.1"}'), '0.3.1')
    assert.equal(packageVersion('{"version":"x"}'), null)
    assert.equal(packageVersion('not json'), null)
    assert.equal(withVersion('{\n  "name": "a",\n  "version": "0.1.0"\n}\n', '0.2.0'), '{\n  "name": "a",\n  "version": "0.2.0"\n}\n')
    assert.equal(withVersion('{\r\n\t"version": "0.1.0"\r\n}\r\n', '0.2.0'), '{\r\n\t"version": "0.2.0"\r\n}\r\n')
    assert.equal(withVersion('﻿{\n    "version": "0.1.0"\n}', '0.2.0'), '﻿{\n    "version": "0.2.0"\n}')
    const lock = JSON.parse(
      withVersion('{"version":"0.1.0","packages":{"":{"version":"0.1.0"},"node_modules/x":{"version":"9.9.9"}}}', '0.2.0', true)
    )
    assert.equal(lock.version, '0.2.0')
    assert.equal(lock.packages[''].version, '0.2.0')
    assert.equal(lock.packages['node_modules/x'].version, '9.9.9', 'dependencies untouched')
    assert.deepEqual(planVersionBump('{"version":"0.9.0"}', false), { from: '0.9.0', to: '0.10.0', files: ['package.json'] })
    assert.equal(planVersionBump('{"name":"no-version"}', true), null)
    assert.equal(planVersionBump(null, true), null)
  })

  // ---------- a throwaway "Forge Desk checkout" ----------
  const checkout = join(root, 'Forge_Desk')
  mkdirSync(checkout, { recursive: true })
  const pkg = (version: string): string =>
    JSON.stringify({ name: 'forge-desk', version, scripts: { dist: 'node fake-dist.mjs' } }, null, 2) + '\n'
  g(checkout, 'init', '-q', '-b', 'main')
  writeFileSync(join(checkout, 'package.json'), pkg('0.2.0'))
  // Stands in for `npm run build && electron-builder --win`: prints progress, writes the installer.
  writeFileSync(
    join(checkout, 'fake-dist.mjs'),
    "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'\n" +
      "const v = JSON.parse(readFileSync('package.json', 'utf8')).version\n" +
      "if (process.env.FAKE_DIST_FAIL) { console.error('electron-builder exploded'); process.exit(3) }\n" +
      "console.log('building renderer…'); console.error('  • packaging')\n" +
      "mkdirSync('dist', { recursive: true }); writeFileSync(`dist/Forge-Desk-Setup-${v}.exe`, 'MZ')\n"
  )
  writeFileSync(join(checkout, '.gitignore'), 'dist/\nnode_modules/\n')
  mkdirSync(join(checkout, 'node_modules'))
  g(checkout, 'add', '-A')
  g(checkout, 'commit', '-q', '-m', 'init')

  await test('status: disabled in a dev run, missing checkout is an error (never throws)', () => {
    const dev = new UpdateService({ installedVersion: '0.1.0', checkoutPath: checkout, enabled: false }).status()
    assert.equal(dev.enabled, false)
    assert.equal(dev.available, false)
    assert.equal(dev.checkoutVersion, null)
    const missing = new UpdateService({ installedVersion: '0.1.0', checkoutPath: join(root, 'nope') }).status()
    assert.match(missing.error ?? '', /doesn’t exist/)
    assert.equal(missing.available, false)
  })

  await test('status: newer / same / older than the installed app', () => {
    const s = new UpdateService({ installedVersion: '0.1.0', checkoutPath: checkout }).status()
    assert.equal(s.error, null)
    assert.equal(s.baseBranch, 'main')
    assert.equal(s.checkoutVersion, '0.2.0')
    assert.equal(s.available, true)
    assert.deepEqual(s.blockers, [])
    assert.equal(new UpdateService({ installedVersion: '0.2.0', checkoutPath: checkout }).status().available, false)
    assert.equal(new UpdateService({ installedVersion: '0.3.0', checkoutPath: checkout }).status().available, false)
  })

  await test('status: reads the base branch, not whatever is checked out; refuses to build off it', async () => {
    g(checkout, 'switch', '-q', '-c', 'claude/task-1-x')
    writeFileSync(join(checkout, 'package.json'), pkg('0.9.0'))
    g(checkout, 'commit', '-q', '-am', 'branch bumps')
    const svc = new UpdateService({ installedVersion: '0.1.0', checkoutPath: checkout })
    const s = svc.status()
    assert.equal(s.checkoutVersion, '0.2.0', 'main’s version, not the task branch’s')
    assert.match(s.blockers.join(' '), /is on claude\/task-1-x, not main/)
    const r = await svc.build()
    assert.equal(r.ok, false)
    assert.match(r.message, /Switch it to main first/)
    g(checkout, 'switch', '-q', 'main')
  })

  await test('refused: uncommitted changes, no node_modules', async () => {
    const svc = new UpdateService({ installedVersion: '0.1.0', checkoutPath: checkout })
    writeFileSync(join(checkout, 'scratch.txt'), 'x')
    assert.match(svc.status().blockers.join(' '), /uncommitted changes \(scratch\.txt\)/)
    assert.equal((await svc.build()).ok, false)
    rmSync(join(checkout, 'scratch.txt'))
    rmSync(join(checkout, 'node_modules'), { recursive: true })
    assert.match(svc.status().blockers.join(' '), /no node_modules/)
    mkdirSync(join(checkout, 'node_modules'))
    assert.deepEqual(svc.status().blockers, [])
  })

  await test('build: runs npm run dist in the checkout, streams output, finds the installer', async () => {
    const svc = new UpdateService({ installedVersion: '0.1.0', checkoutPath: checkout })
    let out = ''
    const pending = svc.build((c) => (out += c))
    assert.equal(svc.status().building, true)
    assert.match((await svc.build()).message, /already running/)
    const r = await pending
    assert.equal(r.ok, true, `${r.message}\n${out}`)
    assert.equal(r.installer, join(checkout, 'dist', 'Forge-Desk-Setup-0.2.0.exe'))
    assert.match(out, /^> npm run dist/)
    assert.match(out, /building renderer/)
    assert.match(out, /packaging/, 'stderr is streamed too')
    assert.equal(svc.status().building, false)
    assert.equal(g(checkout, 'status', '--porcelain'), '', 'the build leaves the checkout clean (dist/ is ignored)')
  })

  await test('build: a failing build reports the exit code and installs nothing', async () => {
    process.env.FAKE_DIST_FAIL = '1'
    try {
      let out = ''
      const r = await new UpdateService({ installedVersion: '0.1.0', checkoutPath: checkout }).build((c) => (out += c))
      assert.equal(r.ok, false)
      assert.equal(r.installer, null)
      assert.equal(r.exitCode, 3)
      assert.match(r.message, /failed \(exit 3\)/)
      assert.match(out, /electron-builder exploded/)
    } finally {
      delete process.env.FAKE_DIST_FAIL
    }
  })

  await test('build: disabled in a dev run', async () => {
    const r = await new UpdateService({ installedVersion: '0.1.0', checkoutPath: checkout, enabled: false }).build()
    assert.equal(r.ok, false)
    assert.match(r.message, /installed app/)
  })

  console.log(`update-smoke: ${passed} passed`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
