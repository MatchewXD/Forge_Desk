// Test of the guarded Supabase CLI scripts (Forge #351, scripts/supabase-guard.ts + supabase-cli.ts),
// part of `npm run test:supabase`. A stub CLI (FORGE_DESK_SUPABASE_CMD) records every call; a temp
// "repo" holds the keys file, supabase/migrations and supabase/.temp/project-ref. Never runs the real
// CLI and never contacts Supabase. Covers: the Forge Desk ref from Mobile_Supabase_Keys.txt / .env.local
// (empty file, two different URLs), the togetherforge.net website's ref and FORGE_DESK_SUPABASE_FORBIDDEN_REFS
// refused, linking refused while linked elsewhere, the link verified afterwards, push refused unless linked
// to Forge Desk, push showing the migrations + a dry run before applying, --dry-run applying nothing,
// SUPABASE_* variables (project id, db url) stripped, the DB password from Credential Manager reaching
// the CLI only via its environment and never printed (Windows), and the read-only check query run on
// PGlite against the real migrations (all present / a missing function / RLS off).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { WindowsCredentialStore } from '../src/shared/db/watch-keystore.ts'
import {
  CHECK_SQL,
  assertLinkedToForgeDesk,
  assertSafeToLink,
  cliEnv,
  defaultGuardPaths,
  evaluateCheck,
  expectedObjects,
  expectedProjectRef,
  findProjectRef,
  parseQueryRows,
  refFromUrl
} from './supabase-guard.ts'

const FD = 'forgedeskforgedesk01'
const TF = 'togetherforgeprod001'
const REPO = resolve(import.meta.dirname, '..')
const root = mkdtempSync(join(tmpdir(), 'forge-sbguard-'))
let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const repo = join(root, 'repo')
mkdirSync(join(repo, 'supabase', 'migrations'), { recursive: true })
for (const f of readdirSync(join(REPO, 'supabase', 'migrations'))) copyFileSync(join(REPO, 'supabase', 'migrations', f), join(repo, 'supabase', 'migrations', f))
const keys = join(repo, 'Mobile_Supabase_Keys.txt')
const website = join(root, 'website-config.json')
const tempDir = join(repo, 'supabase', '.temp')
const setLinked = (ref: string | null): void => {
  rmSync(tempDir, { recursive: true, force: true })
  if (ref) {
    mkdirSync(tempDir, { recursive: true })
    writeFileSync(join(tempDir, 'project-ref'), ref)
  }
}

// Stub CLI: logs argv + a few env facts; `link` writes .temp/project-ref (STUB_LINK_AS overrides it);
// `db query` prints JSON rows from STUB_ROWS.
const log = join(root, 'calls.jsonl')
const stub = join(root, 'stub.mjs')
writeFileSync(
  stub,
  `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const a = process.argv.slice(2)
const wd = a[a.indexOf('--workdir') + 1]
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ a, projectId: process.env.SUPABASE_PROJECT_ID ?? null, dbUrl: process.env.SUPABASE_DB_URL ?? null, pw: process.env.SUPABASE_DB_PASSWORD ?? null }) + '\\n')
if (a[0] === 'link') { mkdirSync(join(wd, 'supabase', '.temp'), { recursive: true }); writeFileSync(join(wd, 'supabase', '.temp', 'project-ref'), process.env.STUB_LINK_AS || a[a.indexOf('--project-ref') + 1]) }
if (a[0] === 'db' && a[1] === 'query') process.stdout.write(process.env.STUB_ROWS || '[]')
`
)
const credTarget = `ForgeDesk/Test-SupabaseDb-${process.pid}`
const baseEnv = {
  ...process.env,
  FORGE_DESK_SUPABASE_REPO: repo,
  FORGE_DESK_WEBSITE_CONFIG: website,
  FORGE_DESK_SUPABASE_CMD: JSON.stringify([process.execPath, stub]),
  FORGE_DESK_SUPABASE_CRED_TARGET: credTarget,
  SUPABASE_ACCESS_TOKEN: 'sbp_test_token',
  SUPABASE_PROJECT_ID: TF,
  SUPABASE_DB_URL: 'postgresql://elsewhere'
}
const cli = (args: string[], env: Record<string, string> = {}): { status: number; out: string } => {
  const r = spawnSync(process.execPath, [join(import.meta.dirname, 'supabase-cli.ts'), ...args], {
    encoding: 'utf8',
    env: { ...baseEnv, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  return { status: r.status ?? 1, out: `${r.stdout}${r.stderr}` }
}
const calls = (): { a: string[]; projectId: string | null; dbUrl: string | null; pw: string | null }[] => {
  try {
    return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}
const resetCalls = (): void => rmSync(log, { force: true })

try {
  const paths = defaultGuardPaths(repo, { FORGE_DESK_WEBSITE_CONFIG: website })

  await test('project ref from a Project URL / a keys file; two different URLs refused', () => {
    assert.equal(refFromUrl(`https://${FD}.supabase.co`), FD)
    assert.equal(refFromUrl(`https://${FD}.supabase.co/`), FD)
    assert.equal(refFromUrl('https://short.supabase.co'), null)
    assert.equal(refFromUrl(`http://${FD}.supabase.co`), null)
    assert.equal(findProjectRef(`URL: https://${FD}.supabase.co\nkey: sb_publishable_x\nagain https://${FD}.supabase.co/rest/v1`), FD)
    assert.equal(findProjectRef('nothing here'), null)
    assert.throws(() => findProjectRef(`https://${FD}.supabase.co https://${TF}.supabase.co`), /More than one/)
  })

  await test('expected ref: keys file, else .env.local VITE_SUPABASE_URL, else a clear error (empty file named)', () => {
    writeFileSync(keys, '')
    assert.throws(() => expectedProjectRef(paths), /is empty/)
    rmSync(keys)
    assert.throws(() => expectedProjectRef(paths), /is missing/)
    writeFileSync(join(repo, '.env.local'), `VITE_SUPABASE_URL=https://${FD}.supabase.co\nVITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_x\n`)
    assert.deepEqual(expectedProjectRef(paths), { ref: FD, source: join(repo, '.env.local') })
    rmSync(join(repo, '.env.local'))
    writeFileSync(keys, `Project URL\nhttps://${FD}.supabase.co\nPublishable key\nsb_publishable_secretish\n`)
    assert.deepEqual(expectedProjectRef(paths), { ref: FD, source: keys })
  })

  await test('the togetherforge.net website project and FORGE_DESK_SUPABASE_FORBIDDEN_REFS are refused', () => {
    writeFileSync(website, JSON.stringify({ url: `https://${FD}.supabase.co`, anonKey: 'x' }))
    assert.throws(() => assertSafeToLink(paths), /togetherforge\.net project/)
    writeFileSync(website, JSON.stringify({ url: `https://${TF}.supabase.co`, anonKey: 'x' }))
    assert.equal(assertSafeToLink(paths), FD)
    assert.throws(() => assertSafeToLink(paths, { FORGE_DESK_SUPABASE_FORBIDDEN_REFS: `aaaaaaaaaaaaaaaaaaaa, ${FD}` }), /forbidden/)
  })

  await test('linked elsewhere → link and push refused; not linked → push refused', () => {
    setLinked(TF)
    assert.throws(() => assertSafeToLink(paths), /linked to project togetherforgeprod001/)
    assert.throws(() => assertLinkedToForgeDesk(paths), /linked to project togetherforgeprod001/)
    setLinked(null)
    assert.throws(() => assertLinkedToForgeDesk(paths), /Not linked yet/)
    setLinked(FD)
    assert.equal(assertLinkedToForgeDesk(paths), FD)
  })

  await test('CLI env: SUPABASE_* stripped except the access token; the password only when given', () => {
    const e = cliEnv({ PATH: 'p', SUPABASE_PROJECT_ID: TF, SUPABASE_DB_URL: 'x', supabase_db_password: 'old', SUPABASE_ACCESS_TOKEN: 't' }, null)
    assert.deepEqual(e, { PATH: 'p', SUPABASE_ACCESS_TOKEN: 't' })
    assert.equal(cliEnv({}, 'pw').SUPABASE_DB_PASSWORD, 'pw')
  })

  await test('npm run supabase:link: refused while linked elsewhere (CLI never called); links Forge Desk and verifies it', () => {
    setLinked(TF)
    resetCalls()
    let r = cli(['link'])
    assert.equal(r.status, 1)
    assert.match(r.out, /Refused.*linked to project togetherforgeprod001/)
    assert.equal(calls().length, 0)
    setLinked(null)
    r = cli(['link'])
    assert.equal(r.status, 0, r.out)
    const c = calls()
    assert.equal(c.length, 1)
    assert.deepEqual(c[0].a, ['link', '--project-ref', FD, '--workdir', repo])
    assert.equal(c[0].projectId, null)
    assert.equal(c[0].dbUrl, null)
    assert.equal(readFileSync(join(tempDir, 'project-ref'), 'utf8'), FD)
    // A CLI that linked somewhere else anyway is caught.
    setLinked(null)
    r = cli(['link'], { STUB_LINK_AS: TF })
    assert.equal(r.status, 1)
    assert.match(r.out, /not forgedeskforgedesk01/)
    // Not logged in → refused before calling the CLI.
    setLinked(null)
    resetCalls()
    r = cli(['link'], { SUPABASE_ACCESS_TOKEN: '', USERPROFILE: root })
    if (process.platform !== 'win32' || !/Supabase CLI/i.test(execFileSync('cmdkey', ['/list'], { encoding: 'utf8' }))) {
      assert.equal(r.status, 1)
      assert.match(r.out, /not logged in/)
      assert.equal(calls().length, 0)
    }
  })

  const rows = JSON.stringify([
    ...expectedObjects(repo).tables.map((name) => ({ kind: 'table', name, rls: true })),
    ...expectedObjects(repo).functions.map((name) => ({ kind: 'function', name, rls: null }))
  ])

  await test('npm run supabase:push: refused unless linked to Forge Desk; migrations + dry run shown before applying; then the check', () => {
    setLinked(null)
    resetCalls()
    let r = cli(['push'])
    assert.equal(r.status, 1)
    assert.match(r.out, /Not linked yet/)
    setLinked(TF)
    r = cli(['push'])
    assert.equal(r.status, 1)
    assert.equal(calls().length, 0)
    setLinked(FD)
    r = cli(['push', '--dry-run'])
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /20261127000001_sync_schema\.sql/)
    assert.deepEqual(
      calls().map((c) => c.a.slice(0, -2).join(' ')),
      ['migration list --linked', 'db push --linked --dry-run']
    )
    resetCalls()
    r = cli(['push'], { STUB_ROWS: rows })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(
      calls().map((c) => c.a.slice(0, 3).join(' ')),
      ['migration list --linked', 'db push --linked', 'db push --linked', 'db query --linked']
    )
    assert.deepEqual(calls()[1].a.slice(0, 4), ['db', 'push', '--linked', '--dry-run'])
    assert.deepEqual(calls()[2].a.slice(0, 4), ['db', 'push', '--linked', '--yes'])
    assert.ok(calls().every((c) => c.a.at(-1) === repo && c.projectId === null && c.dbUrl === null))
    assert.match(r.out, /Check passed on forgedeskforgedesk01/)
    assert.doesNotMatch(r.out, /sb_publishable_secretish|sbp_test_token/)
    // A failing check fails the push.
    r = cli(['push'], { STUB_ROWS: '[]' })
    assert.equal(r.status, 1)
    assert.match(r.out, /Check FAILED/)
  })

  if (process.platform === 'win32') {
    await test('the DB password from Credential Manager reaches the CLI only via its environment, never printed (Windows)', async () => {
      const store = new WindowsCredentialStore(credTarget, 'Forge Desk test')
      const pw = `pw-${process.pid}-Zq9`
      try {
        await store.set(pw)
        setLinked(null)
        resetCalls()
        const r = cli(['link'])
        assert.equal(r.status, 0, r.out)
        assert.equal(calls()[0].pw, pw)
        assert.ok(!calls()[0].a.includes(pw))
        assert.ok(!r.out.includes(pw))
        const s = cli(['status'])
        assert.match(s.out, /DB password stored:\s+yes/)
        assert.match(s.out, /Linked project:\s+forgedeskforgedesk01/)
        assert.ok(!s.out.includes(pw) && !s.out.includes('sb_publishable_secretish'))
      } finally {
        await store.delete()
      }
    })
  }

  await test('the read-only check query on PGlite with the real migrations: all present / a missing function / RLS off', async () => {
    const pg = new PGlite()
    await pg.exec(`
      create role anon nologin;
      create role authenticated nologin;
      create schema auth;
      create function auth.uid() returns uuid language sql stable as
        $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to anon, authenticated;
      grant execute on function auth.uid() to anon, authenticated;
    `)
    for (const f of readdirSync(join(repo, 'supabase', 'migrations')).sort()) await pg.exec(readFileSync(join(repo, 'supabase', 'migrations', f), 'utf8'))
    const q = async (): Promise<string[]> => evaluateCheck(expectedObjects(repo), parseQueryRows(JSON.stringify((await pg.query(CHECK_SQL)).rows)))
    const expected = expectedObjects(repo)
    assert.ok(expected.tables.includes('tasks') && expected.tables.includes('workspaces') && expected.functions.includes('sync_push'))
    assert.deepEqual(await q(), [])
    await pg.exec('alter table public.ideas disable row level security; drop function public.sync_pull(uuid, bigint, integer);')
    assert.deepEqual(await q(), ['table public.ideas has row level security off', 'function public.sync_pull() missing'])
    // Output wrapped in an object (another CLI output shape) still parses.
    assert.equal(parseQueryRows(`{"rows":[{"kind":"table","name":"tasks","rls":"t"}]}`)[0].rls, true)
    await pg.close()
  })

  console.log(`supabase-guard-smoke: ${passed} passed`)
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
