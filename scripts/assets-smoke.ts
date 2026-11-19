// Smoke test for the AI asset library (scanner, hard block, import, search, metadata), run in
// plain Node against a temp database and a temp folder tree:
//   npm run test:assets
// Never touches the real Art_Projects folders.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AssetRepository,
  TaskRepository,
  isBlockedAssetPath,
  openDatabase,
  readImageSize,
  scanAssetRoots,
  toLocalDateString
} from '../src/shared/db/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-assets-'))
let db: ReturnType<typeof openDatabase> | undefined

function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'ascii')
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b
}
function jpeg(w: number, h: number): Buffer {
  // SOI, an APP0 segment, then SOF0 with height/width.
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08,
    h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, ...new Array(40).fill(0)
  ])
}
function put(rel: string, data: Buffer | string): string {
  const p = join(dir, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, data)
  return p
}
/** Fingerprint of a folder tree: every path, size, mtime and content hash. */
function fingerprint(root: string): string {
  const out: string[] = []
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else {
        const st = statSync(p)
        out.push(`${p}|${st.size}|${st.mtimeMs}|${createHash('sha1').update(readFileSync(p)).digest('hex')}`)
      }
    }
  }
  walk(root)
  return out.sort().join('\n')
}

try {
  // ---- fixture tree ----
  const art = join(dir, 'Art')
  const gen = join(art, 'generated')
  const tf = join(art, 'Together_Forge')
  put('Art/generated/MXD/hero.png', png(640, 480))
  put('Art/generated/MXD/hero.txt', 'a hero in a suit, anime style')
  put('Art/generated/MXD/photo.JPG', jpeg(1024, 768))
  put('Art/generated/song.mp3', Buffer.from('ID3fake'))
  put('Art/generated/notes.md', 'not media')
  put('Art/Together_Forge/drafts/S05/S05_take1.png', png(1344, 1008))
  put('Art/Together_Forge/drafts/S05/S05_take1.mp4', Buffer.from('fakevideo'))
  put('Art/Together_Forge/drafts/F01/F01_v1.mp4', Buffer.from('fakevideo2'))
  put(
    'Art/Together_Forge/drafts/F01/F01_v1_job.json',
    JSON.stringify({ shot: 'F01', model: 'atlascloud:kling', prompt: 'warrior blows his horn', url: 'https://api.rfab.ai/x' })
  )
  put(
    'Art/Together_Forge/tools/shots_log.jsonl',
    [
      JSON.stringify({ shot: 'S05', file: 'drafts/S05/S05_take1.png', model: 'seegen:gpt', prompt: 'old prompt', url: 'https://api.rfab.ai/a' }),
      'not json',
      JSON.stringify({ shot: 'S05', file: 'drafts/S05/S05_take1.png', model: 'seegen:gpt', prompt: 'lone player in a dark room', url: 'https://api.rfab.ai/a' }),
      JSON.stringify({ shot: 'S05', file: 'drafts/S05/S05_take1.mp4', model: 'seedance', prompt: 'he blinks', url: 'https://api.rfab.ai/b' }),
      // A log line pointing into a blocked folder must never index anything.
      JSON.stringify({ shot: 'X', file: '../Explicit/secret.png', prompt: 'nope', url: 'https://api.rfab.ai/c' })
    ].join('\n')
  )
  put('Art/Together_Forge/.git/objects/x.png', png(1, 1)) // hidden folder: skipped
  put('Art/Together_Forge/node_modules/pkg/logo.png', png(1, 1)) // tooling: skipped
  // The hard block: every spelling of "Explicit", at any depth.
  put('Art/Explicit/secret.png', png(10, 10))
  put('Art/generated/explicit/secret2.png', png(10, 10))
  put('Art/Together_Forge/drafts/EXPLICIT/deep/secret3.mp4', Buffer.from('x'))
  put('Art/generated/Explicit/hero.txt', 'blocked sidecar')
  const before = fingerprint(art)

  // ---- isBlockedAssetPath ----
  assert.equal(isBlockedAssetPath('E:\\Coding\\Art_Projects\\Explicit'), true)
  assert.equal(isBlockedAssetPath('E:/Coding/Art_Projects/explicit/a/b.png'), true)
  assert.equal(isBlockedAssetPath('C:\\x\\EXPLICIT\\'), true)
  assert.equal(isBlockedAssetPath('E:\\Coding\\Art_Projects\\Explicit_ideas\\a.png'), false)
  assert.equal(isBlockedAssetPath('E:\\Coding\\Art_Projects\\generated\\inexplicit.png'), false)

  // ---- scanner alone: a parent root still never walks into Explicit ----
  const raw = await scanAssetRoots([art])
  assert.ok(raw.files.length > 0)
  for (const f of [...raw.files.map((x) => x.path), ...raw.sidecars.map((x) => x.path)]) {
    assert.equal(isBlockedAssetPath(f), false, `scanner returned a blocked path: ${f}`)
    assert.ok(!f.includes('.git') && !f.includes('node_modules'), f)
  }
  assert.equal(raw.files.length, 6)
  // A blocked root (or one inside a blocked folder) is skipped entirely.
  const blockedScan = await scanAssetRoots([join(art, 'Explicit'), join(art, 'generated', 'explicit')])
  assert.equal(blockedScan.files.length, 0)
  assert.equal(blockedScan.sidecars.length, 0)
  assert.equal(blockedScan.skippedRoots.length, 2)

  // ---- image headers ----
  assert.deepEqual(await readImageSize(join(gen, 'MXD/hero.png')), { width: 640, height: 480 })
  assert.deepEqual(await readImageSize(join(gen, 'MXD/photo.JPG')), { width: 1024, height: 768 })
  assert.equal(await readImageSize(join(art, 'Explicit/secret.png')), null) // never even opened

  // ---- repository: default roots seeded once ----
  db = openDatabase(join(dir, 'test.db'))
  const tasks = new TaskRepository(db)
  const assets = new AssetRepository(db, { defaultRoots: [gen, tf] })
  assert.deepEqual(assets.rootPaths(), [gen, tf].sort())
  assets.removeRoot(tf)
  assert.deepEqual(assets.rootPaths(), [gen])
  assert.deepEqual(new AssetRepository(db, { defaultRoots: [gen, tf] }).rootPaths(), [gen], 'defaults seed only once')
  assets.addRoot(tf)
  assets.addRoot(tf.toUpperCase()) // same folder, different case: no duplicate
  assert.equal(assets.rootPaths().length, 2)
  assert.throws(() => assets.addRoot('relative/path'), /absolute/)
  assert.throws(() => assets.addRoot(join(art, 'Explicit')), /Explicit/)
  assert.throws(() => assets.addRoot(join(art, 'EXPLICIT', 'sub')), /Explicit/)

  // ---- scan + import ----
  const r1 = await assets.rescan()
  assert.equal(r1.files, 6)
  assert.equal(r1.added, 6)
  const all = assets.search({ limit: 500 })
  assert.equal(all.total, 6)
  for (const a of all.assets) assert.equal(isBlockedAssetPath(a.path), false)
  const byName = (n: string) => {
    const a = all.assets.find((x) => x.name === n)
    assert.ok(a, `missing ${n}`)
    return a
  }
  const hero = byName('hero.png')
  assert.equal(hero.kind, 'image')
  assert.equal(hero.width, 640)
  assert.equal(hero.height, 480)
  assert.equal(hero.prompt, 'a hero in a suit, anime style') // same-stem .txt
  assert.equal(hero.promptSource, 'import')
  const s05 = byName('S05_take1.png')
  assert.equal(s05.prompt, 'lone player in a dark room') // last log line wins
  assert.equal(s05.tool, 'RFAB.ai (seegen:gpt)')
  assert.equal(byName('S05_take1.mp4').prompt, 'he blinks')
  assert.equal(byName('S05_take1.mp4').kind, 'video')
  assert.equal(byName('F01_v1.mp4').prompt, 'warrior blows his horn') // <stem>_job.json
  assert.equal(byName('song.mp3').kind, 'audio')
  assert.equal(byName('photo.JPG').width, 1024)

  // Rescan with nothing changed: no churn.
  const r2 = await assets.rescan()
  assert.deepEqual([r2.added, r2.updated, r2.removed, r2.imported], [0, 0, 0, 0])

  // A parent folder as a root still never indexes Explicit.
  assets.addRoot(art)
  await assets.rescan()
  const withParent = assets.search({ limit: 500 })
  assert.equal(withParent.total, 6, 'nested roots: each file once')
  for (const a of withParent.assets) assert.equal(isBlockedAssetPath(a.path), false)
  assert.equal(assets.search({ text: 'secret' }).total, 0)
  assert.equal(assets.search({ text: 'nope' }).total, 0)
  assert.equal(assets.listFolders().some((f) => isBlockedAssetPath(f.dir)), false)
  // The deepest root owns a file.
  assert.equal(assets.getAsset(hero.id)?.root, gen)
  assets.removeRoot(art)

  // A blocked row that somehow got into the DB is purged on the next scan and never returned.
  db.prepare(
    `INSERT INTO assets (path, path_key, root, dir, dir_key, name, ext, kind, size, mtime_ms, modified_at,
       modified_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'x.png', 'png', 'image', 1, 1, '', '', '', '')`
  ).run(join(gen, 'Explicit', 'x.png'), 'blocked-key', gen, join(gen, 'Explicit'), 'blocked-dir')
  const smuggled = (db.prepare("SELECT id FROM assets WHERE path_key = 'blocked-key'").get() as { id: number }).id
  assert.equal(assets.getAsset(smuggled), null)
  assert.throws(() => assets.updateAsset(smuggled, { notes: 'x' }), /not found/)
  await assets.rescan()
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM assets WHERE path_key = 'blocked-key'").get()?.n, 0)

  // ---- metadata ----
  const vision = tasks.createTask({ title: 'Together Forge' })
  const project = tasks.createTask({ parentId: vision.id, title: 'Music video' })
  const ms = tasks.createTask({ parentId: project.id, title: 'Phase 2' })
  let u = assets.updateAsset(hero.id, {
    tags: ['  Hero ', 'MXD', 'hero'],
    tool: 'RFAB.ai',
    projectId: project.id,
    notes: 'keeper for the poster'
  })
  assert.deepEqual(u.tags, ['hero', 'mxd'])
  assert.equal(u.projectTitle, 'Music video')
  u = assets.updateAsset(hero.id, { addTags: ['poster'], removeTags: ['MXD'] })
  assert.deepEqual(u.tags, ['hero', 'poster'])
  assert.throws(() => assets.updateAsset(hero.id, { projectId: ms.id }), /not a project/)
  assert.throws(() => assets.updateAsset(hero.id, { projectId: 9999 }), /not found/)
  assert.throws(() => assets.updateAsset(9999, { notes: 'x' }), /not found/)
  u = assets.updateAsset(hero.id, { prompt: 'my own prompt' })
  assert.equal(u.promptSource, 'manual')
  assert.equal(u.importedFrom, null)
  // An edited prompt is never overwritten by the importer.
  utimesSync(join(gen, 'MXD/hero.txt'), new Date(), new Date(Date.now() + 5000))
  await assets.rescan()
  assert.equal(assets.getAsset(hero.id)?.prompt, 'my own prompt')
  assert.deepEqual(assets.listTags(), [
    { tag: 'hero', count: 1 },
    { tag: 'poster', count: 1 }
  ])
  const v = assets.setMediaInfo(byName('S05_take1.mp4').id, { width: 1280, height: 720, duration: 5.04 })
  assert.equal(v.duration, 5.04)
  assert.equal(v.width, 1280)

  // ---- search and filter ----
  assert.equal(assets.search({ text: 'hero' }).total, 1) // name + tag
  assert.equal(assets.search({ text: 'poster keeper' }).total, 1) // all words must match (tag + notes)
  assert.equal(assets.search({ text: 'lone dark' }).total, 1) // prompt
  assert.equal(assets.search({ text: 'rfab' }).total, 4) // tool
  assert.equal(assets.search({ text: '100%' }).total, 0) // LIKE wildcards are literal
  assert.equal(assets.search({ kind: 'video' }).total, 2)
  assert.equal(assets.search({ kind: 'audio' }).total, 1)
  assert.equal(assets.search({ folder: join(tf, 'drafts') }).total, 3) // includes subfolders
  assert.equal(assets.search({ folder: join(tf, 'drafts', 'S05').toLowerCase() }).total, 2)
  assert.equal(assets.search({ folder: join(tf, 'draft') }).total, 0) // not a prefix of a name
  assert.equal(assets.search({ tag: 'POSTER' }).total, 1)
  assert.equal(assets.search({ projectId: project.id }).total, 1)
  assert.equal(assets.search({ projectId: null }).total, 5)
  const today = toLocalDateString()
  assert.equal(assets.search({ from: today, to: today }).total, 6)
  assert.equal(assets.search({ to: '2000-01-01' }).total, 0)
  assert.throws(() => assets.search({ from: 'yesterday' }), /Invalid date/)
  assert.equal(assets.search({ limit: 2 }).assets.length, 2)
  assert.equal(assets.search({ limit: 2, offset: 5 }).assets.length, 1)
  const names = assets.search({ sort: 'name' }).assets.map((a) => a.name)
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })))
  assert.ok(assets.listFolders().some((f) => f.dir === join(tf, 'drafts', 'S05') && f.count === 2))

  // ---- deleting a project unlinks its assets ----
  tasks.deleteTask(vision.id)
  assert.equal(assets.getAsset(hero.id)?.projectId, null)

  // ---- files that disappear are hidden but keep their metadata ----
  rmSync(join(gen, 'MXD', 'hero.png'))
  const r3 = await assets.rescan()
  assert.equal(r3.removed, 1)
  assert.equal(assets.search({ text: 'hero' }).total, 0)
  put('Art/generated/MXD/hero.png', png(640, 480))
  await assets.rescan()
  assert.deepEqual(assets.getAsset(hero.id)?.tags, ['hero', 'poster'])

  // Removing a root hides its assets.
  assets.removeRoot(tf)
  assert.equal(assets.search({ folder: tf }).total, 0)
  await assets.rescan()
  assert.equal(assets.search().total, 3)
  assert.ok(assets.listRoots().every((r) => r.exists))

  // ---- read-only: the asset folders are byte-for-byte unchanged (apart from our own fixture edits) ----
  rmSync(join(gen, 'MXD', 'hero.png'))
  writeFileSync(join(gen, 'MXD', 'hero.png'), png(640, 480))
  const after = fingerprint(art)
  const strip = (s: string) =>
    s
      .split('\n')
      .filter((l) => !l.includes('hero.png') && !l.includes('hero.txt'))
      .join('\n')
  assert.equal(strip(after), strip(before))
  assert.equal(after.split('\n').length, before.split('\n').length, 'no files created or removed in asset folders')

  console.log('assets smoke test: OK')
} finally {
  if (db?.isOpen) db.close()
  rmSync(dir, { recursive: true, force: true })
}
