// "Start all lanes" (Forge #310): one Windows Terminal tab per work-queue lane, each running
//   claude --remote-control "<project> lane" --permission-mode acceptEdits "/work-queue <hours> <project>"
// in the session folder (default E:\Coding, which contains every linked repo).
//
//   npm run lanes -- "Magus Ascendant" "Forge Desk" [--hours 16] [--dir E:\Coding] [--dry-run]
//
// Each lane is a project title, repo folder or repo path (resolved like `/work-queue <lane>`). A lane
// whose runner is already alive is skipped. With no lanes named it starts the main lane only.
// --dry-run prints the commands as JSON and starts nothing (test:queue uses it). Every lane uses
// Claude usage at the same time: more lanes = the plan's limits are reached sooner.
import { spawn } from 'node:child_process'
import { QUEUE_MAX_HOURS, TaskRepository, defaultDbPath, openDatabase } from '../src/shared/db/index.ts'

const args = process.argv.slice(2)
const valueFlags = new Set(['--hours', '--dir'])
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const names = args.filter((a, i) => !a.startsWith('--') && !valueFlags.has(args[i - 1] ?? ''))
const hours = Number(flag('hours') ?? QUEUE_MAX_HOURS)
const dir = flag('dir') ?? 'E:\\Coding'
const dryRun = args.includes('--dry-run')

interface LaneLaunch {
  lane: string | null
  project: string | null
  skipped?: string
  command?: string[]
}

const db = openDatabase(defaultDbPath())
try {
  if (!(hours > 0 && hours <= QUEUE_MAX_HOURS)) throw new Error(`--hours must be more than 0 and at most ${QUEUE_MAX_HOURS}`)
  const repo = new TaskRepository(db)
  const launches: LaneLaunch[] = []
  for (const name of names.length ? names : [null]) {
    const project = name == null ? null : repo.resolveQueueLane(name)
    const status = repo.getQueueStatus(new Date(), project?.id ?? null)
    const label = project ? project.title : 'Work queue'
    if (status.alive) {
      launches.push({ lane: name, project: project?.title ?? null, skipped: `${label} is already running` })
      continue
    }
    const prompt = project ? `/work-queue ${hours} ${project.title}` : `/work-queue ${hours}`
    const session = project ? `${project.title} lane` : 'Work queue'
    const command = ['wt', '-w', '0', 'new-tab', '--title', session, '-d', dir, 'claude', '--remote-control', session, '--permission-mode', 'acceptEdits', prompt]
    launches.push({ lane: name, project: project?.title ?? null, command })
  }
  if (!dryRun) {
    for (const l of launches) {
      if (!l.command) continue
      const [program, ...rest] = l.command
      spawn(program, rest, { detached: true, stdio: 'ignore', windowsHide: false }).unref()
    }
  }
  console.log(JSON.stringify({ event: dryRun ? 'dry-run' : 'started', hours, dir, launches }))
} catch (err) {
  console.log(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
  process.exitCode = 1
} finally {
  db.close()
}
