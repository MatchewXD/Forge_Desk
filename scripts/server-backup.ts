// "Download server copy" (Forge #309, docs/SYNC_PLAN.md section 10 item 4): a data-only dump of the
// linked Supabase project into the local backups folder, next to the daily snapshots:
//   npm run backup:server
// Needs the Supabase CLI, `supabase login` and `supabase link --project-ref <ref>` (CLAUDE.md, Sync
// setup). Runs `supabase db dump --linked --data-only -f backups/forge-desk-server-<date>.sql`. The
// Free plan has no downloadable backups, so this is the only point-in-time copy of the server side.
// FORGE_DESK_SUPABASE_CMD (a JSON array, e.g. ["node","stub.js"]) replaces the `supabase` program
// (tests); FORGE_DESK_DB moves the backups folder with the database.
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { backupsDir, defaultDbPath, toLocalDateString } from '../src/shared/db/index.ts'

const dir = backupsDir(defaultDbPath())
mkdirSync(dir, { recursive: true })
const file = join(dir, `forge-desk-server-${toLocalDateString()}.sql`)
const override = process.env.FORGE_DESK_SUPABASE_CMD
const [program, ...pre] = override ? (JSON.parse(override) as string[]) : ['supabase']
const r = spawnSync(program, [...pre, 'db', 'dump', '--linked', '--data-only', '-f', file], {
  cwd: resolve(import.meta.dirname, '..'),
  stdio: 'inherit',
  shell: !override && process.platform === 'win32',
  windowsHide: true
})
if (r.status !== 0) {
  console.error(`Server copy failed (${r.error?.message ?? `exit ${r.status}`}). Is the Supabase CLI installed, logged in and linked? See CLAUDE.md › Backups.`)
  process.exit(1)
}
console.log(`Server copy saved: ${file}`)
