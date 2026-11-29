// "Download server copy" (Forge #309, docs/SYNC_PLAN.md section 10 item 4): a data-only dump of the
// linked Supabase project into the local backups folder, next to the daily snapshots:
//   npm run backup:server
// Needs the Supabase CLI logged in and linked (`npm run supabase:login`, `npm run supabase:link`; see
// CLAUDE.md › Supabase CLI). Runs `supabase db dump --linked --data-only -f backups/forge-desk-server-<date>.sql`
// with the pinned devDependency CLI, and (Forge #351) only when the repo is linked to Forge Desk's own
// project (scripts/supabase-guard.ts), never a togetherforge.net one. The Free plan has no downloadable
// backups, so this is the only point-in-time copy of the server side.
// FORGE_DESK_SUPABASE_CMD (a JSON array, e.g. ["node","stub.js"]) replaces the `supabase` program
// (tests); FORGE_DESK_SUPABASE_REPO moves the CLI workdir; FORGE_DESK_DB moves the backups folder with the database.
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { backupsDir, defaultDbPath, toLocalDateString } from '../src/shared/db/index.ts'
import { assertLinkedToForgeDesk, cliEnv, defaultGuardPaths } from './supabase-guard.ts'

const repo = resolve(process.env.FORGE_DESK_SUPABASE_REPO || join(import.meta.dirname, '..'))
let ref: string
try {
  ref = assertLinkedToForgeDesk(defaultGuardPaths(repo))
} catch (e) {
  console.error(`Server copy refused: ${(e as Error).message}`)
  process.exit(1)
}
const dir = backupsDir(defaultDbPath())
mkdirSync(dir, { recursive: true })
const file = join(dir, `forge-desk-server-${toLocalDateString()}.sql`)
const override = process.env.FORGE_DESK_SUPABASE_CMD
const [program, ...pre] = override
  ? (JSON.parse(override) as string[])
  : [process.execPath, join(import.meta.dirname, '..', 'node_modules', 'supabase', 'dist', 'supabase.js')]
const r = spawnSync(program, [...pre, 'db', 'dump', '--linked', '--data-only', '-f', file, '--workdir', repo], {
  cwd: repo,
  env: cliEnv(process.env, null),
  stdio: 'inherit',
  windowsHide: true
})
if (r.status !== 0) {
  console.error(`Server copy failed (${r.error?.message ?? `exit ${r.status}`}). Is the Supabase CLI logged in and linked? See CLAUDE.md › Supabase CLI.`)
  process.exit(1)
}
console.log(`Server copy of ${ref} saved: ${file}`)
