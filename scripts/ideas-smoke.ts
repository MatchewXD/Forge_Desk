// Idea Vault smoke test, in plain Node against a temp database:
//   npm run test:ideas
// Covers IdeaRepository (create / search / filters / tags / Inbox sorting + undo / images /
// turn into task) and the Markdown parser used to render idea bodies.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  IDEA_IMAGE_MAX_BYTES,
  IdeaRepository,
  TaskRepository,
  markdownToPlain,
  openDatabase,
  parseImageDataUrl,
  parseInline,
  parseMarkdown
} from '../src/shared/db/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-ideas-'))
const db = openDatabase(join(dir, 'test.db'))
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 3))

try {
  const tasks = new TaskRepository(db)
  const ideas = new IdeaRepository(db)

  const vision = tasks.createTask({ title: 'Together Forge' })
  const tether = tasks.createTask({ title: 'Tether', parentId: vision.id })
  const desk = tasks.createTask({ title: 'Forge Desk', parentId: vision.id })
  const ms = tasks.createTask({ title: 'Prototype', parentId: tether.id })
  const task = tasks.createTask({ title: 'Some task', parentId: ms.id })

  // ---------- create ----------
  const a = ideas.createIdea({ title: '  Grappling   hook  ', body: 'Swing **between** rooftops', tags: ['Mechanic', ' mechanic ', 'Movement'] })
  assert.equal(a.title, 'Grappling hook')
  assert.equal(a.status, 'raw')
  assert.equal(a.inbox, true, 'new ideas land in the Inbox')
  assert.equal(a.addedBy, 'me')
  assert.deepEqual(a.tags, ['mechanic', 'movement'], 'tags are normalized, deduped and sorted')
  assert.equal(a.projectId, null)
  assert.equal(a.imageCount, 0)
  await tick()
  const b = ideas.createIdea({ title: 'Hive Mind co-op mode', tags: ['multiplayer'], addedBy: 'claude' })
  assert.equal(b.addedBy, 'claude')
  await tick()
  const c = ideas.createIdea({
    title: 'Ideas page',
    body: 'A vault for ideas',
    projectId: desk.id,
    status: 'exploring',
    inbox: false
  })
  assert.equal(c.projectTitle, 'Forge Desk')
  assert.equal(c.inbox, false)

  assert.throws(() => ideas.createIdea({ title: '   ' }), /Title is required/)
  assert.throws(() => ideas.createIdea({ title: 'x', projectId: ms.id }), /is a milestone, not a project/)
  assert.throws(() => ideas.createIdea({ title: 'x', projectId: 9999 }), /not found/)
  assert.throws(() => ideas.createIdea({ title: 'x', status: 'nope' as never }), /Invalid idea status/)
  assert.throws(() => ideas.createIdea({ title: 'x', addedBy: 'bob' as never }), /Invalid author/)

  // ---------- search / filters ----------
  assert.deepEqual(ideas.search().ideas.map((i) => i.title), ['Ideas page', 'Hive Mind co-op mode', 'Grappling hook'], 'newest first')
  assert.equal(ideas.search().total, 3)
  assert.deepEqual(ideas.search({ text: 'rooftops' }).ideas.map((i) => i.id), [a.id], 'text matches body')
  assert.deepEqual(ideas.search({ text: 'MULTI' }).ideas.map((i) => i.id), [b.id], 'text matches tags, any case')
  assert.deepEqual(ideas.search({ text: 'hook grappling' }).ideas.map((i) => i.id), [a.id], 'every word must match')
  assert.equal(ideas.search({ text: '100%' }).total, 0, 'LIKE wildcards are escaped')
  assert.deepEqual(ideas.search({ tag: 'Movement' }).ideas.map((i) => i.id), [a.id])
  assert.deepEqual(ideas.search({ projectId: desk.id }).ideas.map((i) => i.id), [c.id])
  assert.deepEqual(ideas.search({ projectId: null }).ideas.map((i) => i.id), [b.id, a.id])
  assert.deepEqual(ideas.search({ status: 'exploring' }).ideas.map((i) => i.id), [c.id])
  assert.deepEqual(ideas.search({ status: ['raw', 'exploring'] }).total, 3)
  assert.deepEqual(ideas.search({ inbox: true }).ideas.map((i) => i.id), [b.id, a.id])
  assert.deepEqual(ideas.search({ inbox: false }).ideas.map((i) => i.id), [c.id])
  assert.deepEqual(ideas.search({ limit: 1, offset: 1 }).ideas.map((i) => i.id), [b.id])
  assert.equal(ideas.search({ limit: 1 }).total, 3, 'total ignores the page size')
  assert.throws(() => ideas.search({ status: 'bad' as never }), /Invalid idea status/)

  assert.deepEqual(ideas.counts(), { total: 3, inbox: 2 })
  assert.deepEqual(ideas.listTags(), [
    { tag: 'mechanic', count: 1 },
    { tag: 'movement', count: 1 },
    { tag: 'multiplayer', count: 1 }
  ])

  // ---------- update ----------
  let u = ideas.updateIdea(a.id, { addTags: ['Physics'], removeTags: ['movement'], status: 'exploring' })
  assert.deepEqual(u.tags, ['mechanic', 'physics'])
  assert.equal(u.status, 'exploring')
  u = ideas.updateIdea(a.id, { tags: [] })
  assert.deepEqual(u.tags, [])
  u = ideas.updateIdea(a.id, { title: 'Grapple', body: 'new body', projectId: tether.id })
  assert.deepEqual([u.title, u.body, u.projectTitle], ['Grapple', 'new body', 'Tether'])
  assert.equal(ideas.updateIdea(a.id, { projectId: null }).projectId, null)
  assert.throws(() => ideas.updateIdea(a.id, { title: '' }), /Title is required/)
  assert.throws(() => ideas.updateIdea(a.id, { projectId: task.id }), /not a project/)
  assert.throws(() => ideas.updateIdea(9999, { title: 'x' }), /Idea 9999 not found/)

  // ---------- Inbox sorting ----------
  assert.deepEqual(ideas.inboxQueue().map((i) => i.id), [a.id, b.id], 'Inbox is oldest first')
  const filed = ideas.fileIdea(b.id, { projectId: tether.id, tags: ['co-op', 'Multiplayer'], status: 'approved' })
  assert.equal(filed.idea.inbox, false)
  assert.equal(filed.idea.projectId, tether.id)
  assert.deepEqual(filed.idea.tags, ['co-op', 'multiplayer'])
  assert.equal(filed.idea.status, 'approved')
  assert.deepEqual(filed.undo, { ideaId: b.id, projectId: null, status: 'raw', tags: ['multiplayer'], inbox: true })
  assert.deepEqual(ideas.inboxQueue().map((i) => i.id), [a.id])
  const undone = ideas.undoSort(filed.undo)
  assert.deepEqual([undone.inbox, undone.projectId, undone.status, undone.tags], [true, null, 'raw', ['multiplayer']])
  assert.deepEqual(ideas.inboxQueue().map((i) => i.id), [a.id, b.id])
  // filing without a status keeps it
  assert.equal(ideas.fileIdea(b.id, { projectId: null, tags: [] }).idea.status, 'raw')

  // ---------- images ----------
  const png = 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')
  const img = ideas.addImage(a.id, 'sketch.png', png)
  assert.equal(img.mime, 'image/png')
  assert.equal(img.size, 8)
  assert.equal(img.dataUrl, png)
  assert.equal(ideas.getIdea(a.id)!.imageCount, 1)
  assert.deepEqual(ideas.listImages(a.id).map((i) => i.name), ['sketch.png'])
  assert.throws(() => ideas.addImage(a.id, 'x.svg', 'data:image/svg+xml;base64,PHN2Zz4='), /Unsupported image type/)
  assert.throws(() => ideas.addImage(a.id, 'x', 'https://example.com/x.png'), /data: URL/)
  assert.throws(() => ideas.addImage(a.id, 'x', 'data:image/png;base64,'), /empty/)
  const big = 'data:image/png;base64,' + Buffer.alloc(IDEA_IMAGE_MAX_BYTES + 1).toString('base64')
  assert.throws(() => ideas.addImage(a.id, 'big.png', big), /too large/)
  assert.deepEqual(parseImageDataUrl('data:IMAGE/JPEG;base64,AAAA').mime, 'image/jpeg')
  ideas.removeImage(img.id)
  assert.equal(ideas.getIdea(a.id)!.imageCount, 0)
  assert.throws(() => ideas.removeImage(img.id), /not found/)

  // ---------- turn into task ----------
  ideas.updateIdea(a.id, { tags: ['mechanic'], body: '- swing\n- climb' })
  assert.throws(() => ideas.turnIntoTask(tasks, a.id, { milestoneId: tether.id }), /is a project; pick a milestone/)
  assert.throws(() => ideas.turnIntoTask(tasks, a.id, { milestoneId: 9999 }), /not found/)
  const made = ideas.turnIntoTask(tasks, a.id, { milestoneId: ms.id, priority: 'high' }, 'claude')
  assert.equal(made.task.parentId, ms.id)
  assert.equal(made.task.level, 'task')
  assert.equal(made.task.title, 'Grapple')
  assert.equal(made.task.description, '- swing\n- climb')
  assert.equal(made.task.priority, 'high')
  assert.equal(made.idea.taskId, made.task.id)
  assert.equal(made.idea.taskTitle, 'Grapple')
  assert.equal(made.idea.taskStatus, 'todo')
  assert.equal(made.idea.status, 'approved')
  assert.equal(made.idea.inbox, false)
  const notes = tasks.listNotes(made.task.id)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].author, 'claude')
  assert.match(notes[0].text, new RegExp(`Idea Vault idea #${a.id} .*Tags: mechanic\\.`))
  assert.throws(() => ideas.turnIntoTask(tasks, a.id, { milestoneId: ms.id }), /already task/)
  // a custom title
  const made2 = ideas.turnIntoTask(tasks, c.id, { milestoneId: ms.id, title: 'Build the vault' })
  assert.equal(made2.task.title, 'Build the vault')
  // deleting the task unlinks the idea (it can be turned into a task again)
  tasks.deleteTask(made.task.id)
  assert.equal(ideas.getIdea(a.id)!.taskId, null)
  assert.equal(ideas.turnIntoTask(tasks, a.id, { milestoneId: ms.id }).idea.taskId !== null, true)
  // a failure part-way leaves nothing behind
  const before = tasks.listTasks().length
  db.exec(`CREATE TEMP TRIGGER fail_link BEFORE UPDATE OF task_id ON ideas BEGIN SELECT RAISE(ABORT, 'boom'); END`)
  assert.throws(() => ideas.turnIntoTask(tasks, b.id, { milestoneId: ms.id }), /boom/)
  db.exec('DROP TRIGGER fail_link')
  assert.equal(tasks.listTasks().length, before, 'the task is rolled back with the link')

  // deleting a project unlinks its ideas; deleting an idea removes its tags and images
  ideas.updateIdea(b.id, { projectId: desk.id })
  tasks.deleteTask(desk.id)
  assert.equal(ideas.getIdea(b.id)!.projectId, null)
  ideas.addImage(b.id, 'x.png', png)
  ideas.deleteIdea(b.id)
  assert.equal(ideas.getIdea(b.id), null)
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM idea_images').get() as { n: number }).n, 0)
  assert.equal(ideas.listTags().some((t) => t.tag === 'multiplayer'), false)
  assert.throws(() => ideas.deleteIdea(b.id), /not found/)
  // undo of an idea whose project was deleted falls back to no project
  const d = ideas.createIdea({ title: 'D', projectId: tether.id })
  const f = ideas.fileIdea(d.id, { projectId: null, tags: [] })
  tasks.deleteTask(tether.id)
  assert.equal(ideas.undoSort(f.undo).projectId, null)

  // ---------- Markdown ----------
  assert.deepEqual(parseInline('a **b** *c* `d`'), [
    { t: 'text', v: 'a ' },
    { t: 'strong', c: [{ t: 'text', v: 'b' }] },
    { t: 'text', v: ' ' },
    { t: 'em', c: [{ t: 'text', v: 'c' }] },
    { t: 'text', v: ' ' },
    { t: 'code', v: 'd' }
  ])
  assert.deepEqual(parseInline('snake_case_name stays'), [{ t: 'text', v: 'snake_case_name stays' }])
  assert.deepEqual(parseInline('2 * 3 * 4'), [{ t: 'text', v: '2 * 3 * 4' }])
  assert.deepEqual(parseInline('[site](https://x.dev)'), [{ t: 'link', href: 'https://x.dev', c: [{ t: 'text', v: 'site' }] }])
  assert.deepEqual(parseInline('[bad](javascript:alert(1))').some((n) => n.t === 'link'), false, 'only http(s) links')
  assert.deepEqual(parseInline('see https://a.b/c.'), [
    { t: 'text', v: 'see ' },
    { t: 'link', href: 'https://a.b/c', c: [{ t: 'text', v: 'https://a.b/c' }] },
    { t: 'text', v: '.' }
  ])
  assert.deepEqual(parseInline('\\*not em\\*'), [{ t: 'text', v: '*not em*' }])
  assert.deepEqual(parseInline('<b>raw</b>'), [{ t: 'text', v: '<b>raw</b>' }], 'HTML stays text')

  const md = parseMarkdown('# Title\n\nline one\nline two\n\n- a\n- b\n  more\n\n3. x\n4. y\n\n> quoted\n\n```\ncode **x**\n```\n\n---\n#### small')
  assert.deepEqual(
    md.map((b) => b.t),
    ['h', 'p', 'ul', 'ol', 'quote', 'code', 'hr', 'h']
  )
  assert.deepEqual(md[1], { t: 'p', c: [{ t: 'text', v: 'line one' }, { t: 'br' }, { t: 'text', v: 'line two' }] })
  assert.equal(md[2].t === 'ul' && md[2].items.length, 2)
  assert.equal(md[3].t === 'ol' && md[3].start, 3)
  assert.deepEqual(md[5], { t: 'code', v: 'code **x**' })
  assert.equal(md[7].t === 'h' && md[7].level, 3, 'deep headings are capped at 3')
  assert.equal(markdownToPlain('# Hi\n\n**bold** and [link](https://x.y)\n\n- one\n- two'), 'Hi bold and link one · two')
  assert.deepEqual(parseMarkdown(''), [])

  console.log('ideas-smoke: all checks passed')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
