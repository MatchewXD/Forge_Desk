import type { DatabaseSync } from 'node:sqlite'
import type { TaskNode } from './model.ts'
import { isValidDate, toLocalDateString } from './dates.ts'
import {
  COUNTDOWN_LEVELS,
  buildCountdownStatus,
  type Countdown,
  type CountdownStatus,
  type CreateCountdownInput,
  type UpdateCountdownInput
} from './countdown.ts'
import { TaskError, type TaskRepository } from './repository.ts'

interface CountdownRow {
  id: number
  title: string
  root_id: number
  target_date: string | null
  sort_order: number
  created_at: string
  updated_at: string
}

function toCountdown(r: CountdownRow): Countdown {
  return {
    id: r.id,
    title: r.title,
    rootId: r.root_id,
    targetDate: r.target_date,
    sortOrder: r.sort_order,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }
}

/**
 * Countdowns: reads/writes and rules. Progress comes from TaskRepository.getTree (the full tree),
 * so a countdown shows the same numbers as the Tasks page.
 */
export class CountdownRepository {
  private readonly db: DatabaseSync
  private readonly tasks: TaskRepository

  constructor(db: DatabaseSync, tasks: TaskRepository) {
    this.db = db
    this.tasks = tasks
  }

  list(): Countdown[] {
    const rows = this.db.prepare('SELECT * FROM countdowns ORDER BY sort_order, id').all() as unknown as CountdownRow[]
    return rows.map(toCountdown)
  }

  get(id: number): Countdown | null {
    const row = this.db.prepare('SELECT * FROM countdowns WHERE id = ?').get(id) as CountdownRow | undefined
    return row ? toCountdown(row) : null
  }

  /** Every countdown with its readiness, per-part breakdown, next items and days left. */
  getStatuses(today: string = toLocalDateString()): CountdownStatus[] {
    const countdowns = this.list()
    if (countdowns.length === 0) return []
    const byId = new Map<number, TaskNode>()
    const index = (nodes: TaskNode[]): void => {
      for (const n of nodes) {
        byId.set(n.id, n)
        index(n.children)
      }
    }
    index(this.tasks.getTree())
    const out: CountdownStatus[] = []
    for (const c of countdowns) {
      const root = byId.get(c.rootId)
      if (root) out.push(buildCountdownStatus(c, root, today))
    }
    return out
  }

  getStatus(id: number, today: string = toLocalDateString()): CountdownStatus {
    const s = this.getStatuses(today).find((c) => c.id === id)
    if (!s) throw new TaskError(`Countdown ${id} not found`)
    return s
  }

  create(input: CreateCountdownInput): Countdown {
    const root = this.checkRoot(input.rootId)
    const title = (input.title ?? root.title).trim()
    if (!title) throw new TaskError('Countdown title cannot be empty')
    const targetDate = checkDate(input.targetDate ?? null)
    const now = new Date().toISOString()
    const { next } = this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM countdowns').get() as {
      next: number
    }
    const res = this.db
      .prepare(
        `INSERT INTO countdowns (title, root_id, target_date, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(title, root.id, targetDate, next, now, now)
    return this.get(Number(res.lastInsertRowid))!
  }

  update(id: number, patch: UpdateCountdownInput): Countdown {
    const cur = this.get(id)
    if (!cur) throw new TaskError(`Countdown ${id} not found`)
    const rootId = patch.rootId !== undefined ? this.checkRoot(patch.rootId).id : cur.rootId
    const title = patch.title !== undefined ? patch.title.trim() : cur.title
    if (!title) throw new TaskError('Countdown title cannot be empty')
    const targetDate = patch.targetDate !== undefined ? checkDate(patch.targetDate) : cur.targetDate
    this.db
      .prepare('UPDATE countdowns SET title = ?, root_id = ?, target_date = ?, updated_at = ? WHERE id = ?')
      .run(title, rootId, targetDate, new Date().toISOString(), id)
    return this.get(id)!
  }

  delete(id: number): void {
    const res = this.db.prepare('DELETE FROM countdowns WHERE id = ?').run(id)
    if (res.changes === 0) throw new TaskError(`Countdown ${id} not found`)
  }

  private checkRoot(rootId: number): { id: number; title: string } {
    const t = this.tasks.getTask(rootId)
    if (!t) throw new TaskError(`Task ${rootId} not found`)
    if (!COUNTDOWN_LEVELS.includes(t.level)) {
      throw new TaskError(`A countdown can track a vision, project, milestone or task, not a ${t.level}`)
    }
    return t
  }
}

function checkDate(d: string | null): string | null {
  if (d === null || d === '') return null
  if (!isValidDate(d)) throw new TaskError(`Invalid target date "${d}" (expected YYYY-MM-DD)`)
  return d
}
