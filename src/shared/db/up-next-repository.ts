import type { DatabaseSync } from 'node:sqlite'
import type { Task, TaskWithPath } from './model.ts'
import { TaskError, TaskRepository } from './repository.ts'
import { toLocalDateString } from './dates.ts'
import { buildUpNextSuggestions, type UpNextItem, type UpNextList, type UpNextSuggestion } from './up-next.ts'

interface UpNextRow {
  task_id: number
  position: number
  added_at: string
}

/**
 * Up Next (Forge #176): the short, ordered list of items to work on next; position 0 is "Now".
 * All rules live here so the app and the MCP server behave the same:
 * - Any level can be added; done items can't (and completing an item removes it: TaskRepository
 *   deletes its row when it becomes done, so the next one becomes Now).
 * - An item is in the list at most once; adding one that is already there moves it.
 * - Positions are always 0..n-1 after a write. Deleting an item drops it (ON DELETE CASCADE).
 */
export class UpNextRepository {
  private readonly db: DatabaseSync
  private readonly tasks: TaskRepository

  constructor(db: DatabaseSync) {
    this.db = db
    this.tasks = new TaskRepository(db)
  }

  /** The list, in order (Now first), with each item's path. Done items are skipped. */
  get(): UpNextList {
    const rows = this.db.prepare('SELECT * FROM up_next ORDER BY position, added_at').all() as unknown as UpNextRow[]
    if (rows.length === 0) return { items: [] }
    const withPath = this.pathResolver()
    const items: UpNextItem[] = []
    for (const r of rows) {
      const t = withPath.get(r.task_id)
      if (!t || t.status === 'done') continue
      items.push({ ...t, position: items.length, addedAt: r.added_at })
    }
    return { items }
  }

  /** Replace the whole list with `ids` in this order (the renderer's drag-reorder, MCP set_up_next). */
  set(ids: number[]): UpNextList {
    const seen = new Set<number>()
    for (const id of ids) {
      if (!Number.isInteger(id)) throw new TaskError(`Invalid task id ${id}`)
      if (seen.has(id)) throw new TaskError(`Task ${id} is in the list twice`)
      seen.add(id)
      this.requireOpen(id)
    }
    const now = new Date().toISOString()
    this.tx(() => {
      const added = new Map(
        (this.db.prepare('SELECT task_id, added_at FROM up_next').all() as unknown as UpNextRow[]).map((r) => [r.task_id, r.added_at])
      )
      this.db.exec('DELETE FROM up_next')
      const ins = this.db.prepare('INSERT INTO up_next (task_id, position, added_at) VALUES (?, ?, ?)')
      ids.forEach((id, i) => ins.run(id, i, added.get(id) ?? now))
    })
    return this.get()
  }

  /**
   * Add an item at `position` (0 = Now; default the end). If it's already in the list it moves there.
   */
  add(id: number, position?: number): UpNextList {
    this.requireOpen(id)
    if (position !== undefined && (!Number.isInteger(position) || position < 0)) {
      throw new TaskError('Position must be a whole number, 0 or more (0 = Now)')
    }
    const ids = this.get().items.map((i) => i.id).filter((x) => x !== id)
    const at = position === undefined ? ids.length : Math.min(position, ids.length)
    ids.splice(at, 0, id)
    return this.set(ids)
  }

  /** Take an item off the list (no-op if it isn't on it). */
  remove(id: number): UpNextList {
    this.tx(() => {
      this.db.prepare('DELETE FROM up_next WHERE task_id = ?').run(id)
      this.renumber()
    })
    return this.get()
  }

  /** Is the item on the list? */
  has(id: number): boolean {
    return this.db.prepare('SELECT 1 FROM up_next WHERE task_id = ?').get(id) !== undefined
  }

  /**
   * Planning helper: candidates to tick into Up Next (in progress, overdue, due today, today's
   * daily-minimum items, due soon, Claude Code items in review). Never changes the list.
   */
  suggestions(today: string = toLocalDateString()): UpNextSuggestion[] {
    const all = [...this.pathResolver().values()]
    const inList = new Set(this.get().items.map((i) => i.id))
    return buildUpNextSuggestions(all, this.tasks.getToday(today), inList)
  }

  // ---------- helpers ----------

  private renumber(): void {
    const ids = (this.db.prepare('SELECT task_id FROM up_next ORDER BY position, added_at').all() as unknown as UpNextRow[]).map(
      (r) => r.task_id
    )
    const upd = this.db.prepare('UPDATE up_next SET position = ? WHERE task_id = ?')
    ids.forEach((id, i) => upd.run(i, id))
  }

  private pathResolver(): Map<number, TaskWithPath> {
    const all = this.tasks.listTasks()
    const byId = new Map<number, Task>(all.map((t) => [t.id, t]))
    const out = new Map<number, TaskWithPath>()
    for (const t of all) {
      const path: string[] = []
      let p = t.parentId != null ? byId.get(t.parentId) : undefined
      while (p) {
        path.unshift(p.title)
        p = p.parentId != null ? byId.get(p.parentId) : undefined
      }
      out.set(t.id, { ...t, path })
    }
    return out
  }

  private requireOpen(id: number): Task {
    const t = this.tasks.getTask(id)
    if (!t) throw new TaskError(`Task ${id} not found`)
    if (t.status === 'done') throw new TaskError(`“${t.title}” is already done, so it can't go in Up Next`)
    return t
  }

  private tx(fn: () => void): void {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
}
