// AI asset library (Phase 3): scan roots, the media index, metadata and search.
// All asset business rules live here so the app and the MCP server behave identically.
//
// Rules:
//  - Asset files are READ-ONLY. Nothing here writes to an asset folder; metadata (tags, prompt,
//    tool, project, notes) lives only in Forge Desk's database.
//  - THE HARD BLOCK: a path with a segment named "Explicit" (any case) is never scanned, listed,
//    thumbnailed or indexed. Roots like that can't be added, the scanner never walks into them,
//    rows like that are purged, and reads never return them.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import {
  ASSET_KINDS,
  isBlockedAssetPath,
  type Asset,
  type AssetFolder,
  type AssetKind,
  type AssetMetaSource,
  type AssetRoot,
  type AssetScanResult,
  type AssetSearch,
  type AssetSearchResult,
  type UpdateAssetInput
} from './model.ts'
import { isValidDate, toLocalDateString } from './dates.ts'
import { pathKey, readImageSize, scanAssetRoots, type ScanOutput } from './asset-scan.ts'
import { PromptImporter } from './asset-import.ts'
import { TaskError } from './repository.ts'

/** Scanned by default (until the user changes the list). FORGE_DESK_ASSET_ROOTS (";"-separated) overrides. */
export function defaultAssetRoots(): string[] {
  const env = process.env.FORGE_DESK_ASSET_ROOTS
  if (env !== undefined) return env.split(';').map((s) => s.trim()).filter(Boolean)
  return ['E:\\Coding\\Art_Projects\\generated', 'E:\\Coding\\Art_Projects\\Together_Forge']
}

const SEEDED_KEY = 'asset_roots_seeded'
const MAX_LIMIT = 500

interface AssetRow {
  id: number
  path: string
  path_key: string
  root: string
  dir: string
  dir_key: string
  name: string
  ext: string
  kind: AssetKind
  size: number
  mtime_ms: number
  modified_at: string
  modified_date: string
  width: number | null
  height: number | null
  duration: number | null
  prompt: string
  prompt_source: AssetMetaSource | null
  imported_from: string | null
  tool: string
  project_id: number | null
  project_title?: string | null
  notes: string
  missing: number
  created_at: string
  updated_at: string
}

export function normalizeTag(t: string): string {
  return t.trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 64)
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => '\\' + c)
}

export class AssetRepository {
  private db: DatabaseSync
  private defaultRoots: string[]
  private importer = new PromptImporter()
  private scanning: Promise<AssetScanResult> | null = null

  constructor(db: DatabaseSync, opts: { defaultRoots?: string[] } = {}) {
    this.db = db
    this.defaultRoots = opts.defaultRoots ?? defaultAssetRoots()
  }

  // ---------- roots ----------

  /** Configured root paths (seeds the defaults the first time). */
  rootPaths(): string[] {
    this.seedRoots()
    return (this.db.prepare('SELECT path FROM asset_roots ORDER BY path').all() as { path: string }[])
      .map((r) => r.path)
      .filter((p) => !isBlockedAssetPath(p))
  }

  listRoots(): AssetRoot[] {
    const counts = new Map(
      (
        this.db.prepare('SELECT root, COUNT(*) AS n FROM assets WHERE missing = 0 GROUP BY root').all() as {
          root: string
          n: number
        }[]
      ).map((r) => [r.root, r.n])
    )
    return this.rootPaths().map((path) => ({ path, count: counts.get(path) ?? 0, exists: dirExists(path) }))
  }

  addRoot(path: string): AssetRoot[] {
    const p = (path ?? '').trim()
    if (!p || !isAbsolute(p)) throw new TaskError('Scan folder must be an absolute path')
    const abs = resolve(p)
    if (isBlockedAssetPath(abs)) {
      throw new TaskError('Folders named "Explicit" (and anything inside them) are never scanned')
    }
    this.seedRoots()
    const key = pathKey(abs)
    if (!this.rootPaths().some((r) => pathKey(r) === key)) {
      this.db.prepare('INSERT INTO asset_roots (path, created_at) VALUES (?, ?)').run(abs, new Date().toISOString())
    }
    return this.listRoots()
  }

  removeRoot(path: string): AssetRoot[] {
    this.seedRoots()
    const key = pathKey(path)
    const del = this.db.prepare('DELETE FROM asset_roots WHERE path = ?')
    const all = this.db.prepare('SELECT path FROM asset_roots').all() as { path: string }[]
    for (const r of all) if (pathKey(r.path) === key) del.run(r.path)
    return this.listRoots()
  }

  private seedRoots(): void {
    const seeded = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SEEDED_KEY)
    if (seeded) return
    this.tx(() => {
      if (this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SEEDED_KEY)) return
      const now = new Date().toISOString()
      const ins = this.db.prepare('INSERT OR IGNORE INTO asset_roots (path, created_at) VALUES (?, ?)')
      for (const r of this.defaultRoots) {
        if (isAbsolute(r) && !isBlockedAssetPath(r)) ins.run(resolve(r), now)
      }
      this.db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(SEEDED_KEY, now)
    })
  }

  // ---------- scanning ----------

  /** Walk every root and bring the index up to date. Concurrent calls share one scan. */
  rescan(): Promise<AssetScanResult> {
    if (!this.scanning) {
      this.scanning = this.doRescan().finally(() => {
        this.scanning = null
      })
    }
    return this.scanning
  }

  private async doRescan(): Promise<AssetScanResult> {
    const started = Date.now()
    const roots = this.rootPaths()
    const scan = await scanAssetRoots(roots)
    const prev = new Map(
      (this.db.prepare('SELECT path_key, size, mtime_ms, kind, width FROM assets').all() as {
        path_key: string
        size: number
        mtime_ms: number
        kind: AssetKind
        width: number | null
      }[]).map((r) => [r.path_key, r])
    )

    // Image sizes for new/changed images only (header reads, a few at a time).
    const sizes = new Map<string, { width: number; height: number } | null>()
    const todo = scan.files.filter((f) => {
      if (f.kind !== 'image') return false
      const p = prev.get(pathKey(f.path))
      return !p || p.size !== f.size || p.mtime_ms !== f.mtimeMs || p.width == null
    })
    for (let i = 0; i < todo.length; i += 16) {
      const batch = todo.slice(i, i + 16)
      const res = await Promise.all(batch.map((f) => readImageSize(f.path)))
      batch.forEach((f, j) => sizes.set(pathKey(f.path), res[j]))
    }

    const counts = this.applyScan(scan, sizes)

    const media = new Map(scan.files.map((f) => [pathKey(f.path), f.path]))
    const prompts = await this.importer.collect(scan.sidecars, media, mediaStamp(scan))
    const imported = this.applyImports(prompts)

    return { roots: roots.length, files: scan.files.length, ...counts, imported, ms: Date.now() - started }
  }

  /** Write a scan into the index in one transaction. Exposed for tests. */
  applyScan(
    scan: ScanOutput,
    sizes: Map<string, { width: number; height: number } | null> = new Map()
  ): { added: number; updated: number; removed: number } {
    const now = new Date().toISOString()
    let added = 0
    let updated = 0
    let removed = 0
    this.tx(() => {
      // Purge anything blocked that could ever have got in. Never keep it, even as "missing".
      const all = this.db.prepare('SELECT id, path, path_key, size, mtime_ms, missing FROM assets').all() as {
        id: number
        path: string
        path_key: string
        size: number
        mtime_ms: number
        missing: number
      }[]
      const del = this.db.prepare('DELETE FROM assets WHERE id = ?')
      const existing = new Map<string, (typeof all)[number]>()
      for (const r of all) {
        if (isBlockedAssetPath(r.path)) del.run(r.id)
        else existing.set(r.path_key, r)
      }

      const ins = this.db.prepare(
        `INSERT INTO assets (path, path_key, root, dir, dir_key, name, ext, kind, size, mtime_ms,
           modified_at, modified_date, width, height, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      const upd = this.db.prepare(
        `UPDATE assets SET path = ?, root = ?, dir = ?, dir_key = ?, name = ?, size = ?, mtime_ms = ?,
           modified_at = ?, modified_date = ?, width = ?, height = ?, duration = ?, missing = 0, updated_at = ?
         WHERE id = ?`
      )
      const touch = this.db.prepare(
        'UPDATE assets SET path = ?, root = ?, dir = ?, dir_key = ?, name = ?, missing = 0, updated_at = ? WHERE id = ?'
      )
      const keepSize = this.db.prepare('SELECT width, height, duration, root, missing, path FROM assets WHERE id = ?')
      const seen = new Set<string>()
      for (const f of scan.files) {
        if (isBlockedAssetPath(f.path)) continue
        const key = pathKey(f.path)
        seen.add(key)
        const mod = new Date(f.mtimeMs)
        const size = sizes.get(key)
        const prev = existing.get(key)
        if (!prev) {
          ins.run(
            f.path, key, f.root, f.dir, pathKey(f.dir), f.name, f.ext, f.kind, f.size, f.mtimeMs,
            mod.toISOString(), toLocalDateString(mod), size?.width ?? null, size?.height ?? null, now, now
          )
          added++
        } else if (prev.size !== f.size || prev.mtime_ms !== f.mtimeMs || prev.missing || sizes.has(key)) {
          const old = keepSize.get(prev.id) as { width: number | null; height: number | null; duration: number | null }
          const changed = prev.size !== f.size || prev.mtime_ms !== f.mtimeMs
          upd.run(
            f.path, f.root, f.dir, pathKey(f.dir), f.name, f.size, f.mtimeMs, mod.toISOString(), toLocalDateString(mod),
            size ? size.width : changed ? null : old.width,
            size ? size.height : changed ? null : old.height,
            changed ? null : old.duration,
            now, prev.id
          )
          if (changed || prev.missing) updated++
        } else {
          const cur = keepSize.get(prev.id) as { root: string; path: string }
          if (cur.root !== f.root || cur.path !== f.path) touch.run(f.path, f.root, f.dir, pathKey(f.dir), f.name, now, prev.id)
        }
      }
      // Gone from disk (or its root was removed): keep the row and its metadata, hidden as missing.
      const miss = this.db.prepare('UPDATE assets SET missing = 1, updated_at = ? WHERE id = ?')
      for (const [key, r] of existing) {
        if (!seen.has(key) && !r.missing) {
          miss.run(now, r.id)
          removed++
        }
      }
    })
    return { added, updated, removed }
  }

  /** Fill prompts from sidecars/logs. Never overwrites a prompt typed in Forge Desk. */
  private applyImports(prompts: Map<string, { prompt: string; tool: string; source: string }>): number {
    if (!prompts.size) return 0
    let n = 0
    const now = new Date().toISOString()
    this.tx(() => {
      const get = this.db.prepare(
        'SELECT id, prompt, tool, prompt_source, imported_from FROM assets WHERE path_key = ? AND missing = 0'
      )
      const set = this.db.prepare(
        `UPDATE assets SET prompt = ?, prompt_source = 'import', imported_from = ?, tool = ?, updated_at = ? WHERE id = ?`
      )
      for (const [key, p] of prompts) {
        const r = get.get(key) as
          | { id: number; prompt: string; tool: string; prompt_source: AssetMetaSource | null; imported_from: string | null }
          | undefined
        if (!r || r.prompt_source === 'manual') continue
        if (r.prompt_source === null && r.prompt) continue
        const tool = r.tool || p.tool
        if (r.prompt === p.prompt && r.imported_from === p.source && r.tool === tool) continue
        set.run(p.prompt, p.source, tool, now, r.id)
        n++
      }
    })
    return n
  }

  // ---------- reads ----------

  getAsset(id: number): Asset | null {
    const r = this.db
      .prepare(
        `SELECT a.*, t.title AS project_title FROM assets a LEFT JOIN tasks t ON t.id = a.project_id WHERE a.id = ?`
      )
      .get(id) as AssetRow | undefined
    if (!r || isBlockedAssetPath(r.path)) return null
    return this.withTags([r])[0]
  }

  search(q: AssetSearch = {}): AssetSearchResult {
    const where: string[] = ['a.missing = 0', 'a.root IN (SELECT path FROM asset_roots)']
    const args: SQLInputValue[] = []
    for (const word of (q.text ?? '').trim().split(/\s+/).filter(Boolean)) {
      const like = `%${escapeLike(word)}%`
      where.push(
        `(a.name LIKE ? ESCAPE '\\' OR a.dir LIKE ? ESCAPE '\\' OR a.prompt LIKE ? ESCAPE '\\'
          OR a.notes LIKE ? ESCAPE '\\' OR a.tool LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM asset_tags g WHERE g.asset_id = a.id AND g.tag LIKE ? ESCAPE '\\'))`
      )
      args.push(like, like, like, like, like, like)
    }
    if (q.kind !== undefined) {
      if (!(ASSET_KINDS as readonly string[]).includes(q.kind)) throw new TaskError(`Invalid asset type: ${q.kind}`)
      where.push('a.kind = ?')
      args.push(q.kind)
    }
    if (q.folder) {
      const k = pathKey(q.folder)
      where.push('(a.dir_key = ? OR substr(a.dir_key, 1, ?) = ?)')
      args.push(k, k.length + 1, k + '/')
    }
    if (q.tag) {
      where.push('EXISTS (SELECT 1 FROM asset_tags g WHERE g.asset_id = a.id AND g.tag = ?)')
      args.push(normalizeTag(q.tag))
    }
    if (q.projectId === null) where.push('a.project_id IS NULL')
    else if (q.projectId !== undefined) {
      where.push('a.project_id = ?')
      args.push(q.projectId)
    }
    for (const [d, op] of [
      [q.from, '>='],
      [q.to, '<=']
    ] as const) {
      if (!d) continue
      if (!isValidDate(d)) throw new TaskError(`Invalid date: ${d} (use YYYY-MM-DD)`)
      where.push(`a.modified_date ${op} ?`)
      args.push(d)
    }
    const order =
      q.sort === 'oldest' ? 'a.mtime_ms ASC, a.id ASC' : q.sort === 'name' ? 'a.name COLLATE NOCASE ASC, a.id ASC' : 'a.mtime_ms DESC, a.id DESC'
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(q.limit ?? 100)))
    const offset = Math.max(0, Math.floor(q.offset ?? 0))
    const w = where.join(' AND ')
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM assets a WHERE ${w}`).get(...args) as { n: number }).n
    const rows = this.db
      .prepare(
        `SELECT a.*, t.title AS project_title FROM assets a LEFT JOIN tasks t ON t.id = a.project_id
         WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`
      )
      .all(...args, limit, offset) as unknown as AssetRow[]
    return { total, assets: this.withTags(rows.filter((r) => !isBlockedAssetPath(r.path))) }
  }

  /** Every tag in use (on visible assets), most used first. */
  listTags(): { tag: string; count: number }[] {
    const rows = this.db
      .prepare(
        `SELECT g.tag AS tag, COUNT(*) AS count FROM asset_tags g JOIN assets a ON a.id = g.asset_id
         WHERE a.missing = 0 AND a.root IN (SELECT path FROM asset_roots) GROUP BY g.tag ORDER BY count DESC, g.tag`
      )
      .all() as unknown as { tag: string; count: number }[]
    return rows.map((r) => ({ tag: r.tag, count: r.count }))
  }

  /** Folders that directly contain visible assets. */
  listFolders(): AssetFolder[] {
    return (
      this.db
        .prepare(
          `SELECT dir, root, COUNT(*) AS count FROM assets
           WHERE missing = 0 AND root IN (SELECT path FROM asset_roots) GROUP BY dir_key ORDER BY dir_key`
        )
        .all() as unknown as AssetFolder[]
    )
      .filter((f) => !isBlockedAssetPath(f.dir))
      .map((f) => ({ dir: f.dir, root: f.root, count: f.count }))
  }

  // ---------- writes (metadata only, in the DB) ----------

  updateAsset(id: number, patch: UpdateAssetInput): Asset {
    const asset = this.requireAsset(id)
    const now = new Date().toISOString()
    this.tx(() => {
      const sets: string[] = []
      const args: SQLInputValue[] = []
      if (patch.prompt !== undefined) {
        const prompt = String(patch.prompt).trim()
        sets.push('prompt = ?', 'prompt_source = ?', 'imported_from = NULL')
        args.push(prompt, 'manual')
      }
      if (patch.tool !== undefined) {
        sets.push('tool = ?')
        args.push(String(patch.tool).trim().slice(0, 200))
      }
      if (patch.notes !== undefined) {
        sets.push('notes = ?')
        args.push(String(patch.notes))
      }
      if (patch.projectId !== undefined) {
        if (patch.projectId !== null) {
          const t = this.db.prepare('SELECT level FROM tasks WHERE id = ?').get(patch.projectId) as
            | { level: string }
            | undefined
          if (!t) throw new TaskError(`Task ${patch.projectId} not found`)
          if (t.level !== 'project') throw new TaskError(`Item ${patch.projectId} is a ${t.level}, not a project`)
        }
        sets.push('project_id = ?')
        args.push(patch.projectId)
      }
      if (sets.length) {
        sets.push('updated_at = ?')
        args.push(now, id)
        this.db.prepare(`UPDATE assets SET ${sets.join(', ')} WHERE id = ?`).run(...args)
      }

      if (patch.tags !== undefined || patch.addTags !== undefined || patch.removeTags !== undefined) {
        let tags = new Set(patch.tags !== undefined ? patch.tags.map(normalizeTag) : asset.tags)
        for (const t of patch.addTags ?? []) tags.add(normalizeTag(t))
        for (const t of patch.removeTags ?? []) tags.delete(normalizeTag(t))
        tags = new Set([...tags].filter(Boolean))
        this.db.prepare('DELETE FROM asset_tags WHERE asset_id = ?').run(id)
        const ins = this.db.prepare('INSERT INTO asset_tags (asset_id, tag) VALUES (?, ?)')
        for (const t of tags) ins.run(id, t)
        this.db.prepare('UPDATE assets SET updated_at = ? WHERE id = ?').run(now, id)
      }
    })
    return this.requireAsset(id)
  }

  /** Store dimensions/duration learned elsewhere (e.g. when the app plays a video). */
  setMediaInfo(id: number, info: { width?: number | null; height?: number | null; duration?: number | null }): Asset {
    this.requireAsset(id)
    const num = (v: number | null | undefined): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
    this.db
      .prepare(
        `UPDATE assets SET width = COALESCE(?, width), height = COALESCE(?, height),
           duration = COALESCE(?, duration) WHERE id = ?`
      )
      .run(
        num(info.width) === null ? null : Math.round(num(info.width) as number),
        num(info.height) === null ? null : Math.round(num(info.height) as number),
        num(info.duration),
        id
      )
    return this.requireAsset(id)
  }

  private requireAsset(id: number): Asset {
    const a = this.getAsset(id)
    if (!a) throw new TaskError(`Asset ${id} not found`)
    return a
  }

  private withTags(rows: AssetRow[]): Asset[] {
    const tags = new Map<number, string[]>()
    if (rows.length) {
      const ids = rows.map((r) => r.id)
      const tagRows = this.db
        .prepare(`SELECT asset_id, tag FROM asset_tags WHERE asset_id IN (${ids.map(() => '?').join(',')}) ORDER BY tag`)
        .all(...ids) as { asset_id: number; tag: string }[]
      for (const t of tagRows) {
        const list = tags.get(t.asset_id)
        if (list) list.push(t.tag)
        else tags.set(t.asset_id, [t.tag])
      }
    }
    return rows.map((r) => ({
      id: r.id,
      path: r.path,
      root: r.root,
      dir: r.dir,
      name: r.name,
      ext: r.ext,
      kind: r.kind,
      size: r.size,
      modifiedAt: r.modified_at,
      width: r.width,
      height: r.height,
      duration: r.duration,
      tags: tags.get(r.id) ?? [],
      prompt: r.prompt,
      tool: r.tool,
      projectId: r.project_id,
      projectTitle: r.project_title ?? null,
      notes: r.notes,
      promptSource: r.prompt_source,
      importedFrom: r.imported_from,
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

function mediaStamp(scan: ScanOutput): number {
  // Cheap fingerprint of the media set; a change invalidates cached sidecar resolutions.
  // Order-independent (scan order varies with async stat timing).
  let h = scan.files.length
  for (const f of scan.files) {
    let x = 0
    for (let i = 0; i < f.path.length; i++) x = (x * 31 + f.path.charCodeAt(i)) | 0
    h = (h + x) | 0
  }
  return h
}

function dirExists(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}
