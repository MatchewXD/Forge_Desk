// Read-only filesystem side of the AI asset library: walking scan roots and reading image sizes.
// Node-only (node:fs). Nothing here ever writes, renames or deletes in an asset folder.
//
// THE HARD BLOCK lives here and in AssetRepository: a path with a segment named "Explicit"
// (any case) is never descended into, listed, stat'ed or returned — even when it, or a folder
// above it, is configured as a root.
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { assetKindOf, isBlockedAssetPath, type AssetKind } from './model.ts'

export interface ScannedFile {
  path: string
  root: string
  dir: string
  name: string
  ext: string
  kind: AssetKind
  size: number
  mtimeMs: number
}

/** A possible prompt sidecar / log (.json, .jsonl, .txt) seen while scanning. Not read here. */
export interface SidecarFile {
  path: string
  dir: string
  name: string
  size: number
  mtimeMs: number
}

export interface ScanOutput {
  files: ScannedFile[]
  sidecars: SidecarFile[]
  /** Roots that were skipped: missing, not a folder, or blocked */
  skippedRoots: string[]
}

/** Folders never worth walking (tooling, caches). Hidden folders (".x") are skipped too. */
const SKIP_DIRS = new Set(['node_modules', '__pycache__'])
const SIDECAR_EXTS = new Set(['.json', '.jsonl', '.txt'])
const SIDECAR_MAX_BYTES = 8 * 1024 * 1024

/** Case/slash-insensitive identity of a path (Windows paths are case-insensitive). */
export function pathKey(p: string): string {
  return resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Walk the roots and return every image/video/audio file plus candidate sidecars.
 * Roots are walked most-specific first, so a file under nested roots belongs to the deepest one.
 */
export async function scanAssetRoots(roots: string[]): Promise<ScanOutput> {
  const files: ScannedFile[] = []
  const sidecars: SidecarFile[] = []
  const skippedRoots: string[] = []
  const seen = new Set<string>()
  const ordered = [...roots].sort((a, b) => b.length - a.length)

  for (const root of ordered) {
    const abs = resolve(root)
    if (isBlockedAssetPath(abs)) {
      skippedRoots.push(root)
      continue
    }
    // A root reached through a link must not resolve into a blocked folder either.
    let real: string
    try {
      real = await realpath(abs)
      if (isBlockedAssetPath(real) || !(await stat(real)).isDirectory()) {
        skippedRoots.push(root)
        continue
      }
    } catch {
      skippedRoots.push(root)
      continue
    }

    const queue: string[] = [abs]
    while (queue.length) {
      const dir = queue.pop() as string
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        continue // unreadable folder: skip it, never fail the whole scan
      }
      const statJobs: Promise<void>[] = []
      for (const e of entries) {
        // Checked before anything else touches the entry: blocked names are never descended
        // into, stat'ed or listed.
        if (isBlockedAssetPath(e.name)) continue
        const full = join(dir, e.name)
        if (e.isDirectory()) {
          // Symlinks/junctions report isDirectory() false here, so links are never followed.
          if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
          queue.push(full)
          continue
        }
        if (!e.isFile()) continue
        const ext = extname(e.name)
        const kind = assetKindOf(ext)
        const isSidecar = !kind && SIDECAR_EXTS.has(ext.toLowerCase())
        if (!kind && !isSidecar) continue
        statJobs.push(
          stat(full).then(
            (st) => {
              if (isBlockedAssetPath(full)) return // belt and braces
              if (kind) {
                const key = pathKey(full)
                if (seen.has(key)) return
                seen.add(key)
                files.push({
                  path: full,
                  root: abs,
                  dir,
                  name: e.name,
                  ext: ext.slice(1).toLowerCase(),
                  kind,
                  size: st.size,
                  mtimeMs: Math.floor(st.mtimeMs)
                })
              } else if (st.size <= SIDECAR_MAX_BYTES) {
                sidecars.push({ path: full, dir, name: e.name, size: st.size, mtimeMs: Math.floor(st.mtimeMs) })
              }
            },
            () => undefined // vanished between readdir and stat
          )
        )
      }
      await Promise.all(statJobs)
    }
  }
  return { files, sidecars, skippedRoots }
}

/** Width/height of an image from its header (PNG, JPEG, GIF, WebP, BMP), or null. Read-only. */
export async function readImageSize(path: string): Promise<{ width: number; height: number } | null> {
  if (isBlockedAssetPath(path)) return null
  let fh
  try {
    fh = await open(path, 'r')
    const head = Buffer.alloc(64)
    const { bytesRead } = await fh.read(head, 0, 64, 0)
    if (bytesRead < 24) return null
    // PNG
    if (head.readUInt32BE(0) === 0x89504e47) {
      return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
    }
    // GIF
    if (head.toString('ascii', 0, 3) === 'GIF') {
      return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) }
    }
    // BMP
    if (head.toString('ascii', 0, 2) === 'BM') {
      return { width: head.readInt32LE(18), height: Math.abs(head.readInt32LE(22)) }
    }
    // WebP
    if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = head.toString('ascii', 12, 16)
      if (chunk === 'VP8X') {
        return { width: 1 + head.readUIntLE(24, 3), height: 1 + head.readUIntLE(27, 3) }
      }
      if (chunk === 'VP8L') {
        const b = head.readUInt32LE(21)
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }
      }
      if (chunk === 'VP8 ') {
        return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff }
      }
      return null
    }
    // JPEG: walk the segments to the first SOFn marker.
    if (head[0] === 0xff && head[1] === 0xd8) {
      let pos = 2
      const seg = Buffer.alloc(9)
      for (let i = 0; i < 512; i++) {
        const r = await fh.read(seg, 0, 9, pos)
        if (r.bytesRead < 4 || seg[0] !== 0xff) return null
        const marker = seg[1]
        if (marker === 0xff) {
          pos += 1 // fill byte
          continue
        }
        const len = seg.readUInt16BE(2)
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
        if (isSof) {
          if (r.bytesRead < 9) return null
          return { width: seg.readUInt16BE(7), height: seg.readUInt16BE(5) }
        }
        pos += 2 + len
      }
      return null
    }
    return null
  } catch {
    return null
  } finally {
    await fh?.close()
  }
}
