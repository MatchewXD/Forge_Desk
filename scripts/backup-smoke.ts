// Test of the daily database snapshots and the server copy (Forge #309) against temp folders (no
// network, never the real database). Part of `npm run test:db`.
// Covers: one snapshot per day (VACUUM INTO: a complete, openable copy, made while another
// connection has the DB open), retention of the newest 14, other backups and the live DB never
// removed, listing, restoring a daily snapshot at start, and `npm run backup:server` with a stub CLI.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TaskRepository, openDatabase, toLocalDateString } from '../src/shared/db/index.ts'
import { DAILY_BACKUPS_KEPT, backupsDir, dailyBackupPath, listDailyBackups, takeDailySnapshot } from '../src/shared/db/backups.ts'
import { applyPendingRestore, requestRestore } from '../src/shared/review/automerge.ts'

const root = mkdtempSync(join(tmpdir(), 'forge-backup-'))
let passed = 0
const test = (name: string, fn: () => void): void => {
  fn()
  passed++
  console.log(`  ok  ${name}`)
}
const titles = (file: string): string[] => {
  const d = new DatabaseSync(file, { readOnly: true })
  try {
    return (d.prepare('SELECT title FROM tasks ORDER BY id').all() as { title: string }[]).map((r) => r.title)
  } finally {
    d.close()
  }
}

try {
  console.log('backup-smoke')
  const dbPath = join(root, 'ForgeDesk', 'forge-desk.db')
  const db = openDatabase(dbPath)
  new TaskRepository(db).createTask({ title: 'Before the snapshot' })

  test('a daily snapshot: a complete copy, taken while the app has the DB open; once a day', () => {
    const now = new Date(2026, 10, 27, 9, 0)
    const r = takeDailySnapshot(dbPath, { now })
    assert.equal(r.created, dailyBackupPath(dbPath, '2026-11-27'))
    assert.ok(r.created!.endsWith(join('backups', 'forge-desk-2026-11-27.db')))
    assert.deepEqual(titles(r.created!), ['Before the snapshot'])
    new TaskRepository(db).createTask({ title: 'Later the same day' })
    const again = takeDailySnapshot(dbPath, { now: new Date(2026, 10, 27, 23, 0) })
    assert.equal(again.created, null, 'one per day')
    assert.deepEqual(titles(r.created!), ['Before the snapshot'], 'the day’s snapshot is left alone')
    assert.ok(!readdirSync(backupsDir(dbPath)).some((f) => f.endsWith('.partial')))
  })

  test(`retention keeps the newest ${DAILY_BACKUPS_KEPT}; other backups and the live DB are never removed`, () => {
    const dir = backupsDir(dbPath)
    const others = ['forge-desk-20261120-101500.db', 'before-restore-20261121-080000.db', 'notes.txt']
    for (const f of others) writeFileSync(join(dir, f), 'x')
    for (let d = 1; d <= 20; d++) takeDailySnapshot(dbPath, { now: new Date(2026, 11, d, 8, 0) })
    const daily = listDailyBackups(dbPath)
    assert.equal(daily.length, DAILY_BACKUPS_KEPT)
    assert.equal(daily[0].day, '2026-12-20', 'newest first')
    assert.equal(daily.at(-1)!.day, '2026-12-07')
    assert.ok(daily.every((b) => b.bytes > 0))
    for (const f of others) assert.ok(existsSync(join(dir, f)), `${f} kept`)
    assert.ok(existsSync(dbPath), 'the live database is untouched')
    assert.equal(takeDailySnapshot(':memory:').created, null)
    assert.equal(takeDailySnapshot(join(root, 'missing.db')).created, null)
  })

  test('restore a daily snapshot at the next start: safety copy kept, snapshot swapped in', () => {
    const snap = listDailyBackups(dbPath)[0].path
    new TaskRepository(db).createTask({ title: 'Lost on restore' })
    db.close()
    requestRestore(dbPath, snap)
    const done = applyPendingRestore(dbPath)!
    assert.equal(done.restored, snap)
    assert.ok(done.safetyCopy && existsSync(done.safetyCopy))
    assert.ok(titles(done.safetyCopy!).includes('Lost on restore'), 'the replaced DB is kept')
    assert.ok(!titles(dbPath).includes('Lost on restore'))
    assert.throws(() => requestRestore(dbPath, join(root, 'elsewhere', 'forge-desk-2026-12-01.db')), /backups folder/)
  })

  test('npm run backup:server: refused unless linked to Forge Desk; supabase db dump --linked --data-only into the backups folder (stub CLI)', () => {
    const stub = join(root, 'supabase-stub.mjs')
    writeFileSync(
      stub,
      "import { writeFileSync } from 'node:fs'\nconst a = process.argv.slice(2)\nwriteFileSync(a[a.indexOf('-f') + 1], '-- dump ' + a.join(' '))\n"
    )
    // Forge #351: only against a repo linked to Forge Desk's own project.
    const sbRepo = join(root, 'sb-repo')
    mkdirSync(join(sbRepo, 'supabase', '.temp'), { recursive: true })
    writeFileSync(join(sbRepo, 'Mobile_Supabase_Keys.txt'), 'Project URL: https://forgedeskforgedesk01.supabase.co\n')
    const sbEnv = {
      ...process.env,
      FORGE_DESK_DB: dbPath,
      FORGE_DESK_SUPABASE_REPO: sbRepo,
      FORGE_DESK_WEBSITE_CONFIG: join(root, 'no-website-config.json'),
      FORGE_DESK_SUPABASE_CMD: JSON.stringify([process.execPath, stub])
    }
    assert.throws(
      () => execFileSync(process.execPath, [resolve(import.meta.dirname, 'server-backup.ts')], { stdio: 'pipe', env: sbEnv }),
      /Not linked yet/
    )
    writeFileSync(join(sbRepo, 'supabase', '.temp', 'project-ref'), 'togetherforgeprod0001')
    assert.throws(
      () => execFileSync(process.execPath, [resolve(import.meta.dirname, 'server-backup.ts')], { stdio: 'pipe', env: sbEnv }),
      /linked to project togetherforgeprod0001/
    )
    writeFileSync(join(sbRepo, 'supabase', '.temp', 'project-ref'), 'forgedeskforgedesk01')
    const out = execFileSync(process.execPath, [resolve(import.meta.dirname, 'server-backup.ts')], { encoding: 'utf8', env: sbEnv })
    const file = join(backupsDir(dbPath), `forge-desk-server-${toLocalDateString()}.sql`)
    assert.match(out, /Server copy of forgedeskforgedesk01 saved/)
    assert.ok(existsSync(file))
    const failing = join(root, 'fail.mjs')
    writeFileSync(failing, 'process.exit(3)\n')
    assert.throws(() =>
      execFileSync(process.execPath, [resolve(import.meta.dirname, 'server-backup.ts')], {
        stdio: 'pipe',
        env: { ...sbEnv, FORGE_DESK_SUPABASE_CMD: JSON.stringify([process.execPath, failing]) }
      })
    )
  })

  console.log(`backup-smoke: ${passed} passed`)
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
