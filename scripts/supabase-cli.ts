// Guarded Supabase CLI for Forge Desk's own project (Forge #351). Claude Code runs these itself;
// they refuse to touch any project but Forge Desk's (see scripts/supabase-guard.ts):
//   npm run supabase:status            expected ref, linked ref, logged in?, DB password stored?, migrations
//   npm run supabase:login             `supabase login` (opens the browser; Matt clicks Allow). Without a
//                                      terminal (an agent) it opens its own console window for it.
//   npm run supabase:password          store the database password in Windows Credential Manager
//                                      ("ForgeDesk/SupabaseDbPassword"), typed hidden or piped on stdin
//   npm run supabase:link              `supabase link --project-ref <Forge Desk ref>`
//   npm run supabase:push [-- --dry-run]  show the local + remote migrations and what would be applied,
//                                      then `supabase db push --linked --yes`, then the check below
//   npm run supabase:check             read-only: every table / RLS flag / function the migrations
//                                      create exists on the linked project (`supabase db query --linked`)
// The CLI is the pinned `supabase` devDependency (node_modules/supabase). The DB password, when stored,
// reaches the CLI only as SUPABASE_DB_PASSWORD in its environment; it and the access token are never
// printed. Test hooks: FORGE_DESK_SUPABASE_CMD (a JSON array replacing the CLI), FORGE_DESK_SUPABASE_REPO
// (the workdir, whose .env.local names the project), FORGE_DESK_WEBSITE_CONFIG, FORGE_DESK_SUPABASE_CRED_TARGET.
import { spawn, spawnSync, type SpawnSyncOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { WindowsCredentialStore } from '../src/shared/db/watch-keystore.ts'
import {
  CHECK_SQL,
  SupabaseGuardError,
  assertLinkedToForgeDesk,
  assertSafeToLink,
  cliEnv,
  defaultGuardPaths,
  evaluateCheck,
  expectedObjects,
  expectedProjectRef,
  linkedRef,
  localMigrations,
  looksLoggedIn,
  parseQueryRows
} from './supabase-guard.ts'

const repo = resolve(process.env.FORGE_DESK_SUPABASE_REPO || join(import.meta.dirname, '..'))
const paths = defaultGuardPaths(repo)
const credTarget = process.env.FORGE_DESK_SUPABASE_CRED_TARGET || 'ForgeDesk/SupabaseDbPassword'
const cliJs = join(import.meta.dirname, '..', 'node_modules', 'supabase', 'dist', 'supabase.js')

function cliCommand(): [string, string[]] {
  const override = process.env.FORGE_DESK_SUPABASE_CMD
  if (override) {
    const [p, ...pre] = JSON.parse(override) as string[]
    return [p, pre]
  }
  if (!existsSync(cliJs)) throw new SupabaseGuardError('The Supabase CLI is not installed. Run `npm install` (it is a devDependency).')
  return [process.execPath, [cliJs]]
}

async function storedPassword(): Promise<string | null> {
  if (process.platform !== 'win32') return null
  try {
    return await new WindowsCredentialStore(credTarget, 'Forge Desk Supabase database password').get()
  } catch {
    return null
  }
}

function credentialList(): string {
  if (process.platform !== 'win32') return ''
  const r = spawnSync('cmdkey', ['/list'], { encoding: 'utf8', windowsHide: true })
  // Only target names are matched; cmdkey never prints secrets.
  return r.stdout ?? ''
}

/** Runs the CLI in the Forge Desk workdir with the filtered environment. */
function run(args: string[], env: NodeJS.ProcessEnv, opts: SpawnSyncOptions = {}): { status: number; stdout: string } {
  const [program, pre] = cliCommand()
  const r = spawnSync(program, [...pre, ...args, '--workdir', repo], {
    cwd: repo,
    env,
    stdio: 'inherit',
    windowsHide: true,
    encoding: 'utf8',
    ...opts
  })
  if (r.error) throw new SupabaseGuardError(`Couldn't run the Supabase CLI: ${r.error.message}`)
  return { status: r.status ?? 1, stdout: typeof r.stdout === 'string' ? r.stdout : '' }
}

function requireLogin(env: NodeJS.ProcessEnv): void {
  if (!looksLoggedIn(env, credentialList()))
    throw new SupabaseGuardError('The Supabase CLI is not logged in. Run `npm run supabase:login` (a browser window opens; click Allow).')
}

async function check(env: NodeJS.ProcessEnv): Promise<boolean> {
  const ref = assertLinkedToForgeDesk(paths)
  console.log(`Checking project ${ref} (read-only query)…`)
  const r = run(['db', 'query', '--linked', '--output-format', 'json', CHECK_SQL], env, { stdio: ['ignore', 'pipe', 'inherit'] })
  if (r.status !== 0) throw new SupabaseGuardError(`The check query failed (exit ${r.status}).`)
  const rows = parseQueryRows(r.stdout)
  const expected = expectedObjects(repo)
  const problems = evaluateCheck(expected, rows)
  if (problems.length) {
    console.error(`Check FAILED on ${ref}:\n  - ${problems.join('\n  - ')}`)
    return false
  }
  console.log(`Check passed on ${ref}: ${expected.tables.length} tables (all with row level security) and ${expected.functions.length} functions present.`)
  return true
}

async function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin
  if (!stdin.isTTY) {
    let data = ''
    for await (const chunk of stdin) data += chunk
    return data.replace(/\r?\n$/, '')
  }
  process.stdout.write(prompt)
  stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')
  return new Promise((done, fail) => {
    let value = ''
    const onData = (s: string): void => {
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', onData)
          process.stdout.write('\n')
          return done(value)
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false)
          return fail(new SupabaseGuardError('Cancelled.'))
        }
        if (ch === '\u0008' || ch === '\u007f') value = value.slice(0, -1)
        else value += ch
      }
    }
    stdin.on('data', onData)
  })
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2)
  const password = cmd === 'link' || cmd === 'push' ? await storedPassword() : null
  const env = cliEnv(process.env, password)

  switch (cmd) {
    case 'status': {
      let expected: string
      try {
        const e = expectedProjectRef(paths)
        expected = `${e.ref} (from ${e.source})`
      } catch (e) {
        expected = `unknown: ${(e as Error).message}`
      }
      console.log(`Forge Desk project:  ${expected}`)
      console.log(`Linked project:      ${linkedRef(repo) ?? 'not linked'}`)
      console.log(`CLI logged in:       ${looksLoggedIn(env, credentialList()) ? 'yes' : 'no'}`)
      console.log(`DB password stored:  ${(await storedPassword()) ? 'yes' : 'no'} (Credential Manager "${credTarget}")`)
      console.log(`Local migrations:    ${localMigrations(repo).join(', ') || 'none'}`)
      return 0
    }
    case 'login': {
      if (looksLoggedIn(env, credentialList()) && !rest.includes('--force')) {
        console.log('The Supabase CLI is already logged in (pass --force to log in again).')
        return 0
      }
      const [program, pre] = cliCommand()
      if (!process.stdin.isTTY && process.platform === 'win32' && !process.env.FORGE_DESK_SUPABASE_CMD) {
        // No terminal (Claude Code): `supabase login` needs one, so give it its own console window.
        const quoted = [program, ...pre, 'login'].map((a) => `"${a}"`).join(' ')
        spawn('cmd.exe', ['/d', '/s', '/c', `start "Forge Desk - Supabase login" ${quoted}`], {
          env,
          detached: true,
          stdio: 'ignore',
          windowsVerbatimArguments: true
        }).unref()
        console.log('Opened a "Forge Desk - Supabase login" window; a browser tab asks to allow the Supabase CLI. Click Allow.')
        return 0
      }
      return run(['login'], env).status
    }
    case 'password': {
      if (process.platform !== 'win32') throw new SupabaseGuardError('Credential Manager is Windows only.')
      const value = await readHidden('Forge_Desk_Mobile_App database password (hidden): ')
      if (!value) throw new SupabaseGuardError('Nothing stored: the password was empty.')
      await new WindowsCredentialStore(credTarget, 'Forge Desk Supabase database password').set(value)
      console.log(`Stored in Windows Credential Manager as "${credTarget}".`)
      return 0
    }
    case 'link': {
      const ref = assertSafeToLink(paths)
      requireLogin(env)
      console.log(`Linking ${repo} to Forge Desk's Supabase project ${ref}${password ? ' (DB password from Credential Manager)' : ''}…`)
      const r = run(['link', '--project-ref', ref], env)
      if (r.status !== 0) throw new SupabaseGuardError(`supabase link failed (exit ${r.status}).`)
      if (linkedRef(repo) !== ref) throw new SupabaseGuardError(`After linking, supabase/.temp/project-ref is ${linkedRef(repo) ?? 'missing'}, not ${ref}. Not continuing.`)
      console.log(`Linked to ${ref}.`)
      return 0
    }
    case 'push': {
      const ref = assertLinkedToForgeDesk(paths)
      requireLogin(env)
      const dryOnly = rest.includes('--dry-run')
      console.log(`Project ${ref}. Local migrations (supabase/migrations):\n  ${localMigrations(repo).join('\n  ') || '(none)'}`)
      console.log('\nLocal vs remote migration history:')
      if (run(['migration', 'list', '--linked'], env).status !== 0) throw new SupabaseGuardError('supabase migration list failed.')
      console.log('\nTo be applied (dry run):')
      if (run(['db', 'push', '--linked', '--dry-run'], env).status !== 0) throw new SupabaseGuardError('supabase db push --dry-run failed.')
      if (dryOnly) return 0
      // Re-check right before writing: nothing may have relinked the repo meanwhile.
      assertLinkedToForgeDesk(paths)
      console.log(`\nApplying to ${ref}…`)
      if (run(['db', 'push', '--linked', '--yes'], env).status !== 0) throw new SupabaseGuardError('supabase db push failed.')
      return (await check(env)) ? 0 : 1
    }
    case 'check':
      requireLogin(env)
      return (await check(env)) ? 0 : 1
    default:
      console.error('Usage: node scripts/supabase-cli.ts <status|login|password|link|push [--dry-run]|check>')
      return 2
  }
}

try {
  process.exitCode = await main()
} catch (e) {
  console.error(e instanceof SupabaseGuardError ? `Refused / failed: ${e.message}` : e)
  process.exitCode = 1
}
