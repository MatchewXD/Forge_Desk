// Countdowns (Forge #163): migration 11 + Go Public seed, CountdownRepository rules, the computed
// status (readiness, per-milestone breakdown, next items, days left) and the celebration rule.
// Plain Node against temp databases:
//   npm run test:countdown
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  CountdownRepository,
  SCHEMA_VERSION,
  TaskRepository,
  addDays,
  celebrationsFor,
  countdownLabel,
  openDatabase,
  toLocalDateString
} from '../src/shared/db/index.ts'
import { migrationSql } from '../src/shared/db/schema.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-countdown-'))
const today = toLocalDateString()

try {
  // ---------- migration 11 seeds a countdown for an existing "Go Public" project ----------
  {
    const p = join(dir, 'upgrade.db')
    const raw = new DatabaseSync(p)
    for (let n = 1; n <= 8; n++) raw.exec(migrationSql(n))
    raw.exec('PRAGMA user_version = 8')
    raw.exec(`INSERT INTO tasks (id, level, title, created_at, updated_at) VALUES (1, 'vision', 'Together Forge', 'x', 'x')`)
    raw.exec(`INSERT INTO tasks (id, parent_id, level, title, created_at, updated_at) VALUES (6, 1, 'project', 'Go Public', 'x', 'x')`)
    raw.close()
    for (let open = 0; open < 2; open++) {
      const d = openDatabase(p)
      try {
        assert.equal((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION)
        const cds = new CountdownRepository(d, new TaskRepository(d)).list()
        assert.deepEqual(
          cds.map((c) => [c.title, c.rootId, c.targetDate]),
          [['Go Public', 6, null]],
          'seeded exactly once'
        )
      } finally {
        d.close()
      }
    }
  }

  // A fresh DB has no Go Public project, so nothing is seeded.
  const db = openDatabase(join(dir, 'test.db'))
  const repo = new TaskRepository(db)
  const cd = new CountdownRepository(db, repo)
  assert.deepEqual(cd.list(), [])
  assert.deepEqual(cd.getStatuses(today), [])

  // ---------- a project with milestones ----------
  const vision = repo.createTask({ title: 'Studio' })
  const project = repo.createTask({ parentId: vision.id, title: 'Go Public' })
  const msDone = repo.createTask({ parentId: project.id, title: 'Business setup' })
  const a1 = repo.createTask({ parentId: msDone.id, title: 'Register' })
  const a2 = repo.createTask({ parentId: msDone.id, title: 'Bank' })
  repo.completeTask(a1.id)
  repo.completeTask(a2.id) // milestone left open, but all its items are done -> counts as done
  const msVideo = repo.createTask({ parentId: project.id, title: 'YouTube marketing' })
  const video = repo.createTask({ parentId: msVideo.id, title: 'Music video', status: 'in_progress' })
  const clips = repo.createTask({ parentId: video.id, title: 'Clips', priority: 'low' })
  const thumb = repo.createTask({ parentId: video.id, title: 'Thumbnail', priority: 'medium' })
  const plan = repo.createTask({ parentId: msVideo.id, title: 'Plan releases', priority: 'urgent', deadline: addDays(today, 2) })
  const asap = repo.createTask({ parentId: msVideo.id, title: 'Urgent no date', priority: 'urgent' })
  const editing = repo.createTask({ parentId: msVideo.id, title: 'Editing', priority: 'low', status: 'in_progress' })
  const msLaunch = repo.createTask({ parentId: project.id, title: 'Launch day' }) // empty milestone = one open leaf

  // Rules
  assert.throws(() => cd.create({ rootId: 9999 }), /not found/)
  assert.throws(() => cd.create({ rootId: thumb.id }), /not a microtask/)
  assert.throws(() => cd.create({ rootId: project.id, targetDate: '2026-02-30' }), /Invalid target date/)
  assert.throws(() => cd.create({ rootId: project.id, title: '   ' }), /cannot be empty/)

  const c = cd.create({ rootId: project.id })
  assert.equal(c.title, 'Go Public', 'title defaults to the item title')
  assert.equal(c.targetDate, null)

  let s = cd.getStatus(c.id, today)
  const [tree] = repo.getTree({ rootId: project.id })
  assert.equal(s.progress, tree.progress, 'same number as the Tasks tree')
  assert.equal(s.percent, Math.floor(tree.progress * 100))
  assert.equal(s.complete, false)
  assert.equal(s.daysLeft, null)
  assert.equal(countdownLabel(s.daysLeft), 'No date yet')
  assert.deepEqual(
    s.parts.map((p) => [p.title, p.done]),
    [
      ['Business setup', true],
      ['YouTube marketing', false],
      ['Launch day', false]
    ]
  )
  assert.equal(s.partsDone, 1)
  assert.equal(s.leafCount, 2 + 2 + 3 + 1)
  assert.equal(s.leafDone, 2)
  // Next up: in progress first, then priority, then deadline (none last), then tree order.
  assert.deepEqual(
    s.nextItems.map((t) => t.title),
    ['Editing', 'Plan releases', 'Urgent no date', 'Thumbnail', 'Launch day']
  )
  assert.deepEqual(s.nextItems.find((t) => t.id === thumb.id)!.path, ['YouTube marketing', 'Music video'])
  assert.ok(!s.nextItems.some((t) => t.id === clips.id), 'limited to 5')
  void asap
  void plan
  void editing

  // Target date + days left
  cd.update(c.id, { targetDate: addDays(today, 12) })
  s = cd.getStatus(c.id, today)
  assert.equal(s.daysLeft, 12)
  assert.equal(countdownLabel(12), '12 days left')
  assert.equal(countdownLabel(1), 'Tomorrow')
  assert.equal(countdownLabel(0), 'Today!')
  assert.equal(countdownLabel(-1), '1 day past')
  assert.equal(countdownLabel(-3), '3 days past')
  assert.equal(cd.getStatus(c.id, addDays(today, 15)).daysLeft, -3)
  assert.equal(cd.update(c.id, { targetDate: null }).targetDate, null, 'null clears the date')
  assert.equal(cd.update(c.id, { title: 'Launch!' }).title, 'Launch!')
  assert.throws(() => cd.update(c.id, { title: '' }), /cannot be empty/)
  assert.throws(() => cd.update(999, { title: 'x' }), /not found/)

  // ---------- celebrations ----------
  const first = celebrationsFor(null, s)
  assert.deepEqual([first.parts, first.complete], [[], false], 'first sight celebrates nothing')
  assert.deepEqual(first.memory, { done: [msDone.id], complete: false })
  // Finish the launch-day milestone: it (and only it) is new.
  repo.completeTask(msLaunch.id)
  s = cd.getStatus(c.id, today)
  let cel = celebrationsFor(first.memory, s)
  assert.deepEqual(cel.parts.map((p) => p.title), ['Launch day'])
  assert.equal(cel.complete, false)
  assert.deepEqual(celebrationsFor(cel.memory, s).parts, [], 'not celebrated twice')
  // Finish everything: big celebration, percent hits exactly 100.
  repo.completeTask(project.id, { cascade: true })
  s = cd.getStatus(c.id, today)
  assert.equal(s.complete, true)
  assert.equal(s.percent, 100)
  assert.deepEqual(s.nextItems, [])
  cel = celebrationsFor(cel.memory, s)
  assert.equal(cel.complete, true)
  assert.deepEqual(cel.parts.map((p) => p.title), ['YouTube marketing'])
  assert.equal(celebrationsFor(cel.memory, s).complete, false)

  // Almost done is never shown as 100%.
  {
    const p2 = repo.createTask({ parentId: vision.id, title: 'Tether demo' })
    const ms = repo.createTask({ parentId: p2.id, title: 'Build' })
    for (let i = 0; i < 300; i++) repo.createTask({ parentId: ms.id, title: `Step ${i}` })
    const last = repo.createTask({ parentId: ms.id, title: 'Last step' })
    for (const t of repo.listTasks({ parentId: ms.id })) if (t.id !== last.id) repo.completeTask(t.id)
    const c2 = cd.create({ rootId: p2.id, title: 'Tether demo', targetDate: addDays(today, 30) })
    const s2 = cd.getStatus(c2.id, today)
    assert.ok(s2.progress > 0.99 && s2.progress < 1)
    assert.equal(s2.percent, 99)
    assert.deepEqual(cd.list().map((x) => x.title), ['Launch!', 'Tether demo'], 'several countdowns, in order')
    // A milestone can be tracked too; its parts are its tasks.
    const c3 = cd.create({ rootId: ms.id })
    assert.equal(cd.getStatus(c3.id).parts.length, 301)
    cd.delete(c3.id)
    assert.throws(() => cd.delete(c3.id), /not found/)
    // Deleting the tracked item deletes its countdown.
    repo.deleteTask(p2.id)
    assert.deepEqual(cd.list().map((x) => x.title), ['Launch!'])
  }

  db.close()
  console.log('countdown-smoke: all checks passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
