// Idea Vault: ideas that aren't tasks yet. All rules live here so the app and the MCP server
// (add_idea / list_ideas / update_idea) behave identically.
//
// Rules:
//  - New ideas land in the Inbox (inbox = 1) unless the caller says otherwise. Sorting one
//    (fileIdea) sets its project / tags / status and takes it out of the Inbox; Undo puts it back.
//  - project_id must be a project-level item (ON DELETE SET NULL if that project is deleted).
//  - "Turn into task" creates a task under a milestone, notes the idea on the task, and links the
//    idea to it (task_id, ON DELETE SET NULL). An idea links to at most one live task.
//  - Images are stored in the database (BLOBs), PNG / JPEG / GIF / WebP only, size-limited.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import {
  IDEA_IMAGE_MAX_BYTES,
  IDEA_IMAGE_MAX_COUNT,
  IDEA_IMAGE_TYPES,
  IDEA_STATUSES,
  ASSIGNEES,
  type Assignee,
  type CreateIdeaInput,
  type Idea,
  type IdeaImage,
  type IdeaQuery,
  type IdeaSearchResult,
  type IdeaSortUndo,
  type IdeaStatus,
  type IdeaToTaskInput,
  type Status,
  type Task,
  type UpdateIdeaInput
} from './model.ts'
import { TaskError, type TaskRepository } from './repository.ts'
import { normalizeTag } from './assets.ts'

const MAX_LIMIT = 500
const MAX_TITLE = 300

interface IdeaRow {
  id: number
  title: string
  body: string
  status: IdeaStatus
  project_id: number | null
  project_title: string | null
  inbox: number
  task_id: number | null
  task_title: string | null
  task_status: Status | null
  added_by: Assignee
  image_count: number
  created_at: string
  updated_at: string
}

interface ImageRow {
  id: number
  idea_id: number
  name: string
  mime: string
  data: Uint8Array
  created_at: string
}

const SELECT = `SELECT i.*, p.title AS project_title, t.title AS task_title, t.status AS task_status,
    (SELECT COUNT(*) FROM idea_images m WHERE m.idea_id = i.id) AS image_count
  FROM ideas i
  LEFT JOIN tasks p ON p.id = i.project_id
  LEFT JOIN tasks t ON t.id = i.task_id`

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => '\\' + c)
}

function cleanTitle(t: unknown): string {
  const title = String(t ?? '').trim().replace(/\s+/g, ' ')
  if (!title) throw new TaskError('Title is required')
  return title.slice(0, MAX_TITLE)
}

function checkStatus(s: unknown): IdeaStatus {
  if (!(IDEA_STATUSES as readonly string[]).includes(String(s))) {
    throw new TaskError(`Invalid idea status: ${String(s)} (use ${IDEA_STATUSES.join(', ')})`)
  }
  return s as IdeaStatus
}

function cleanTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map(normalizeTag).filter(Boolean))].sort()
}

/** Parse a data: URL (base64) into its type and bytes. */
export function parseImageDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } {
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]*)$/.exec(dataUrl)
  if (!m) throw new TaskError('Not an image (expected a base64 data: URL)')
  return { mime: m[1].toLowerCase(), bytes: new Uint8Array(Buffer.from(m[2], 'base64')) }
}

export class IdeaRepository {
  private db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  // ---------- reads ----------

  getIdea(id: number): Idea | null {
    const r = this.db.prepare(`${SELECT} WHERE i.id = ?`).get(id) as unknown as IdeaRow | undefined
    return r ? this.withTags([r])[0] : null
  }

  /** Search and filter; newest first. */
  search(q: IdeaQuery = {}): IdeaSearchResult {
    const where: string[] = []
    const args: SQLInputValue[] = []
    for (const word of (q.text ?? '').trim().split(/\s+/).filter(Boolean)) {
      const like = `%${escapeLike(word)}%`
      where.push(
        `(i.title LIKE ? ESCAPE '\\' OR i.body LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM idea_tags g WHERE g.idea_id = i.id AND g.tag LIKE ? ESCAPE '\\'))`
      )
      args.push(like, like, like)
    }
    if (q.tag) {
      where.push('EXISTS (SELECT 1 FROM idea_tags g WHERE g.idea_id = i.id AND g.tag = ?)')
      args.push(normalizeTag(q.tag))
    }
    if (q.projectId === null) where.push('i.project_id IS NULL')
    else if (q.projectId !== undefined) {
      where.push('i.project_id = ?')
      args.push(q.projectId)
    }
    if (q.status !== undefined) {
      const list = (Array.isArray(q.status) ? q.status : [q.status]).map(checkStatus)
      if (list.length) {
        where.push(`i.status IN (${list.map(() => '?').join(', ')})`)
        args.push(...list)
      }
    }
    if (q.inbox !== undefined) {
      where.push('i.inbox = ?')
      args.push(q.inbox ? 1 : 0)
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(q.limit ?? MAX_LIMIT)))
    const offset = Math.max(0, Math.floor(q.offset ?? 0))
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM ideas i ${w}`).get(...args) as { n: number }).n
    const rows = this.db
      .prepare(`${SELECT} ${w} ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as unknown as IdeaRow[]
    return { total, ideas: this.withTags(rows) }
  }

  /** The Inbox in sorting order: oldest first. */
  inboxQueue(): Idea[] {
    const rows = this.db
      .prepare(`${SELECT} WHERE i.inbox = 1 ORDER BY i.created_at ASC, i.id ASC`)
      .all() as unknown as IdeaRow[]
    return this.withTags(rows)
  }

  counts(): { total: number; inbox: number } {
    const r = this.db
      .prepare('SELECT COUNT(*) AS total, COALESCE(SUM(inbox), 0) AS inbox FROM ideas')
      .get() as { total: number; inbox: number }
    return { total: r.total, inbox: r.inbox }
  }

  /** Every tag in use, most used first. */
  listTags(): { tag: string; count: number }[] {
    const rows = this.db
      .prepare('SELECT tag, COUNT(*) AS count FROM idea_tags GROUP BY tag ORDER BY count DESC, tag')
      .all() as unknown as { tag: string; count: number }[]
    return rows.map((r) => ({ tag: r.tag, count: r.count }))
  }

  listImages(ideaId: number): IdeaImage[] {
    this.requireIdea(ideaId)
    const rows = this.db
      .prepare('SELECT * FROM idea_images WHERE idea_id = ? ORDER BY id')
      .all(ideaId) as unknown as ImageRow[]
    return rows.map((r) => ({
      id: r.id,
      ideaId: r.idea_id,
      name: r.name,
      mime: r.mime,
      size: r.data.byteLength,
      createdAt: r.created_at,
      dataUrl: `data:${r.mime};base64,${Buffer.from(r.data).toString('base64')}`
    }))
  }

  // ---------- writes ----------

  createIdea(input: CreateIdeaInput): Idea {
    const title = cleanTitle(input.title)
    const status = checkStatus(input.status ?? 'raw')
    const addedBy = input.addedBy ?? 'me'
    if (!(ASSIGNEES as readonly string[]).includes(addedBy)) throw new TaskError(`Invalid author: ${addedBy}`)
    const projectId = input.projectId ?? null
    if (projectId !== null) this.checkProject(projectId)
    const now = new Date().toISOString()
    return this.tx(() => {
      const r = this.db
        .prepare(
          `INSERT INTO ideas (title, body, status, project_id, inbox, added_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(title, String(input.body ?? ''), status, projectId, input.inbox === false ? 0 : 1, addedBy, now, now)
      const id = Number(r.lastInsertRowid)
      this.setTags(id, cleanTags(input.tags ?? []))
      return this.requireIdea(id)
    })
  }

  /** Patch fields. Only the fields given change. */
  updateIdea(id: number, patch: UpdateIdeaInput): Idea {
    const idea = this.requireIdea(id)
    const sets: string[] = []
    const args: SQLInputValue[] = []
    if (patch.title !== undefined) {
      sets.push('title = ?')
      args.push(cleanTitle(patch.title))
    }
    if (patch.body !== undefined) {
      sets.push('body = ?')
      args.push(String(patch.body))
    }
    if (patch.status !== undefined) {
      sets.push('status = ?')
      args.push(checkStatus(patch.status))
    }
    if (patch.projectId !== undefined) {
      if (patch.projectId !== null) this.checkProject(patch.projectId)
      sets.push('project_id = ?')
      args.push(patch.projectId)
    }
    if (patch.inbox !== undefined) {
      sets.push('inbox = ?')
      args.push(patch.inbox ? 1 : 0)
    }
    const tagsChanged = patch.tags !== undefined || patch.addTags !== undefined || patch.removeTags !== undefined
    return this.tx(() => {
      if (tagsChanged) {
        const tags = new Set(patch.tags !== undefined ? cleanTags(patch.tags) : idea.tags)
        for (const t of patch.addTags ?? []) tags.add(normalizeTag(t))
        for (const t of patch.removeTags ?? []) tags.delete(normalizeTag(t))
        this.setTags(id, cleanTags([...tags]))
      }
      if (sets.length || tagsChanged) {
        sets.push('updated_at = ?')
        args.push(new Date().toISOString(), id)
        this.db.prepare(`UPDATE ideas SET ${sets.join(', ')} WHERE id = ?`).run(...args)
      }
      return this.requireIdea(id)
    })
  }

  /**
   * Sort an idea out of the Inbox: set its project and tags (and optionally status) and file it.
   * Returns the updated idea and what it looked like before, for undoSort().
   */
  fileIdea(
    id: number,
    choice: { projectId: number | null; tags: string[]; status?: IdeaStatus }
  ): { idea: Idea; undo: IdeaSortUndo } {
    const before = this.requireIdea(id)
    const undo: IdeaSortUndo = {
      ideaId: id,
      projectId: before.projectId,
      status: before.status,
      tags: before.tags,
      inbox: before.inbox
    }
    const idea = this.updateIdea(id, {
      projectId: choice.projectId,
      tags: choice.tags,
      status: choice.status,
      inbox: false
    })
    return { idea, undo }
  }

  /** Undo fileIdea(): restore the project, status, tags and Inbox flag. */
  undoSort(undo: IdeaSortUndo): Idea {
    const exists = this.getIdea(undo.ideaId)
    if (!exists) throw new TaskError(`Idea ${undo.ideaId} not found`)
    const projectId =
      undo.projectId !== null && this.isProject(undo.projectId) ? undo.projectId : null // project may be gone
    return this.updateIdea(undo.ideaId, {
      projectId,
      status: undo.status,
      tags: undo.tags,
      inbox: undo.inbox
    })
  }

  deleteIdea(id: number): void {
    this.requireIdea(id)
    this.db.prepare('DELETE FROM ideas WHERE id = ?').run(id)
  }

  /** Add an image (PNG / JPEG / GIF / WebP, at most IDEA_IMAGE_MAX_BYTES) given as a base64 data: URL. */
  addImage(ideaId: number, name: string, dataUrl: string): IdeaImage {
    this.requireIdea(ideaId)
    const { mime, bytes } = parseImageDataUrl(dataUrl)
    if (!(IDEA_IMAGE_TYPES as readonly string[]).includes(mime)) {
      throw new TaskError(`Unsupported image type ${mime} (use PNG, JPEG, GIF or WebP)`)
    }
    if (!bytes.byteLength) throw new TaskError('The image is empty')
    if (bytes.byteLength > IDEA_IMAGE_MAX_BYTES) {
      throw new TaskError(`Image is too large (max ${Math.round(IDEA_IMAGE_MAX_BYTES / 1024 / 1024)} MB)`)
    }
    const count = (this.db.prepare('SELECT COUNT(*) AS n FROM idea_images WHERE idea_id = ?').get(ideaId) as { n: number }).n
    if (count >= IDEA_IMAGE_MAX_COUNT) throw new TaskError(`An idea can hold at most ${IDEA_IMAGE_MAX_COUNT} images`)
    const now = new Date().toISOString()
    const id = this.tx(() => {
      const r = this.db
        .prepare('INSERT INTO idea_images (idea_id, name, mime, data, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(ideaId, String(name || 'image').trim().slice(0, 200) || 'image', mime, bytes, now)
      this.db.prepare('UPDATE ideas SET updated_at = ? WHERE id = ?').run(now, ideaId)
      return Number(r.lastInsertRowid)
    })
    return this.listImages(ideaId).find((i) => i.id === id)!
  }

  removeImage(imageId: number): void {
    const r = this.db.prepare('SELECT idea_id FROM idea_images WHERE id = ?').get(imageId) as { idea_id: number } | undefined
    if (!r) throw new TaskError(`Image ${imageId} not found`)
    this.tx(() => {
      this.db.prepare('DELETE FROM idea_images WHERE id = ?').run(imageId)
      this.db.prepare('UPDATE ideas SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), r.idea_id)
    })
  }

  /**
   * "Turn into task": create a task under a milestone from the idea (title, markdown body as the
   * description), add a note on the task pointing back at the idea, link the idea to the task, mark
   * it Approved and take it out of the Inbox. Refused if the idea already has a live task.
   */
  turnIntoTask(
    tasks: TaskRepository,
    ideaId: number,
    input: IdeaToTaskInput,
    author: Assignee = 'me'
  ): { idea: Idea; task: Task } {
    const idea = this.requireIdea(ideaId)
    if (idea.taskId !== null) throw new TaskError(`Idea ${ideaId} is already task ${idea.taskId} (“${idea.taskTitle}”)`)
    const milestone = tasks.getTask(input.milestoneId)
    if (!milestone) throw new TaskError(`Task ${input.milestoneId} not found`)
    if (milestone.level !== 'milestone') {
      throw new TaskError(`Item ${input.milestoneId} is a ${milestone.level}; pick a milestone for the new task`)
    }
    return this.tx(() => {
      const task = tasks.createTask({
        parentId: milestone.id,
        level: 'task',
        title: input.title?.trim() || idea.title,
        description: idea.body,
        priority: input.priority,
        assignee: input.assignee
      })
      const tagLine = idea.tags.length ? ` Tags: ${idea.tags.join(', ')}.` : ''
      tasks.addNote(task.id, `Created from Idea Vault idea #${idea.id} (“${idea.title}”).${tagLine}`, author)
      this.db
        .prepare(`UPDATE ideas SET task_id = ?, status = 'approved', inbox = 0, updated_at = ? WHERE id = ?`)
        .run(task.id, new Date().toISOString(), ideaId)
      return { idea: this.requireIdea(ideaId), task: tasks.getTask(task.id)! }
    })
  }

  // ---------- helpers ----------

  private requireIdea(id: number): Idea {
    const idea = this.getIdea(id)
    if (!idea) throw new TaskError(`Idea ${id} not found`)
    return idea
  }

  private isProject(id: number): boolean {
    const t = this.db.prepare('SELECT level FROM tasks WHERE id = ?').get(id) as { level: string } | undefined
    return t?.level === 'project'
  }

  private checkProject(id: number): void {
    const t = this.db.prepare('SELECT level FROM tasks WHERE id = ?').get(id) as { level: string } | undefined
    if (!t) throw new TaskError(`Task ${id} not found`)
    if (t.level !== 'project') throw new TaskError(`Item ${id} is a ${t.level}, not a project`)
  }

  /**
   * Make the idea's tags exactly `tags`, touching only the ones that change (Forge #301): unchanged
   * tags keep their row (and sync identity), so another device's concurrent edit can't bring back a
   * tag removed here.
   */
  private setTags(id: number, tags: string[]): void {
    const want = new Set(tags)
    const have = (this.db.prepare('SELECT tag FROM idea_tags WHERE idea_id = ?').all(id) as { tag: string }[]).map((r) => r.tag)
    const del = this.db.prepare('DELETE FROM idea_tags WHERE idea_id = ? AND tag = ?')
    for (const t of have) if (!want.has(t)) del.run(id, t)
    const ins = this.db.prepare('INSERT OR IGNORE INTO idea_tags (idea_id, tag) VALUES (?, ?)')
    for (const t of want) if (!have.includes(t)) ins.run(id, t)
  }

  private withTags(rows: IdeaRow[]): Idea[] {
    if (!rows.length) return []
    const tagRows = this.db
      .prepare(
        `SELECT idea_id, tag FROM idea_tags WHERE idea_id IN (${rows.map(() => '?').join(', ')}) ORDER BY tag`
      )
      .all(...rows.map((r) => r.id)) as unknown as { idea_id: number; tag: string }[]
    const byIdea = new Map<number, string[]>()
    for (const t of tagRows) {
      const list = byIdea.get(t.idea_id) ?? []
      list.push(t.tag)
      byIdea.set(t.idea_id, list)
    }
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      body: r.body,
      status: r.status,
      projectId: r.project_id,
      projectTitle: r.project_title,
      inbox: r.inbox === 1,
      taskId: r.task_id,
      taskTitle: r.task_title,
      taskStatus: r.task_status,
      addedBy: r.added_by,
      tags: byIdea.get(r.id) ?? [],
      imageCount: r.image_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }))
  }

  private tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
}
