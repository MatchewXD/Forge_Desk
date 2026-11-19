// Auto-import of prompts that generation scripts already saved next to their output.
// Read-only: sidecars are read, never changed. Formats found in E:\Coding\Art_Projects:
//
//  - JSONL logs (Together_Forge/tools/shots_log.jsonl, written by the RFAB scripts): one JSON
//    object per line with `file` (relative to the project folder) + `prompt` (+ `model`).
//  - JSON job files (e.g. drafts/F01/F01_kling_v1_job.json): an object with `prompt`, and `file`
//    or the same base name as the media file (`<stem>.json` / `<stem>_job.json`).
//  - Plain-text prompts: `<stem>.txt` next to `<stem>.png`.
//
// Only files the index already contains can receive a prompt, so a sidecar can never pull a
// blocked ("Explicit") path into the library.
import { readFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import type { SidecarFile } from './asset-scan.ts'
import { pathKey } from './asset-scan.ts'

export interface ImportedPrompt {
  prompt: string
  tool: string
  source: string
}

const MAX_PROMPT = 20000
/** How many folders above a log a relative `file` may be resolved against. */
const LOG_LEVELS_UP = 3

interface CacheEntry {
  stamp: string
  /** media key -> prompt, as resolved last time (only valid while the media set is unchanged) */
  hits: [string, ImportedPrompt][]
  mediaStamp: number
}

/**
 * Reads sidecars and resolves which media file each prompt belongs to. Keeps a per-sidecar cache
 * (path + size + mtime) so repeated scans don't re-read unchanged logs.
 */
export class PromptImporter {
  private cache = new Map<string, CacheEntry>()

  async collect(
    sidecars: SidecarFile[],
    /** pathKey -> path of every indexed (non-blocked) media file */
    media: Map<string, string>,
    /** changes whenever the set of media files changes */
    mediaStamp: number
  ): Promise<Map<string, ImportedPrompt>> {
    // stem index: "<dir key>/<stem>" -> media keys
    let stems: Map<string, string[]> | null = null
    const stemIndex = (): Map<string, string[]> => {
      if (stems) return stems
      stems = new Map()
      for (const [key, p] of media) {
        const s = pathKey(join(dirname(p), stripExt(baseName(p))))
        const list = stems.get(s)
        if (list) list.push(key)
        else stems.set(s, [key])
      }
      return stems
    }

    const out = new Map<string, ImportedPrompt>()
    // Logs first, then per-file sidecars, so a sidecar right next to a file wins over a log.
    const ordered = [...sidecars].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path))
    for (const sc of ordered) {
      const stamp = `${sc.size}:${sc.mtimeMs}`
      const cached = this.cache.get(sc.path)
      let hits: [string, ImportedPrompt][]
      if (cached && cached.stamp === stamp && cached.mediaStamp === mediaStamp) {
        hits = cached.hits
      } else {
        hits = await this.read(sc, media, stemIndex)
        this.cache.set(sc.path, { stamp, hits, mediaStamp })
      }
      for (const [k, v] of hits) out.set(k, v)
    }
    return out
  }

  private async read(
    sc: SidecarFile,
    media: Map<string, string>,
    stemIndex: () => Map<string, string[]>
  ): Promise<[string, ImportedPrompt][]> {
    const ext = extname(sc.name).toLowerCase()
    if (ext === '.txt') {
      const targets = stemIndex().get(pathKey(join(sc.dir, stripExt(sc.name))))
      if (!targets) return [] // most .txt files aren't prompts; only same-stem ones count
      const text = (await safeRead(sc.path)).trim()
      if (!text) return []
      return targets.map((k) => [k, { prompt: clip(text), tool: '', source: sc.path }])
    }

    const raw = await safeRead(sc.path)
    if (!raw) return []
    const hits: [string, ImportedPrompt][] = []
    const add = (obj: unknown, fallbackStem: string | null): void => {
      if (!obj || typeof obj !== 'object') return
      const o = obj as Record<string, unknown>
      if (typeof o.prompt !== 'string' || !o.prompt.trim()) return
      const keys: string[] = []
      if (typeof o.file === 'string' && o.file) {
        const k = resolveRelative(sc.dir, o.file, media)
        if (k) keys.push(k)
      } else if (fallbackStem) {
        keys.push(...(stemIndex().get(pathKey(join(sc.dir, fallbackStem))) ?? []))
      }
      if (!keys.length) return
      const value = { prompt: clip(o.prompt.trim()), tool: toolOf(o), source: sc.path }
      for (const k of keys) hits.push([k, value])
    }

    if (ext === '.jsonl') {
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          add(JSON.parse(line), null)
        } catch {
          /* skip a malformed line */
        }
      }
    } else {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return []
      }
      const stem = stripExt(sc.name).replace(/_job$/i, '')
      if (Array.isArray(parsed)) for (const item of parsed) add(item, null)
      else add(parsed, stem)
    }
    return hits
  }
}

function rank(s: SidecarFile): number {
  const e = extname(s.name).toLowerCase()
  return e === '.jsonl' ? 0 : e === '.json' ? 1 : 2
}

/** Resolve a log's relative `file` against the log's folder and a few folders above it. */
function resolveRelative(dir: string, file: string, media: Map<string, string>): string | null {
  if (isAbsolute(file)) {
    const k = pathKey(file)
    return media.has(k) ? k : null
  }
  let base = dir
  for (let i = 0; i <= LOG_LEVELS_UP; i++) {
    const k = pathKey(resolve(base, file))
    if (media.has(k)) return k
    const up = dirname(base)
    if (up === base) break
    base = up
  }
  return null
}

function toolOf(o: Record<string, unknown>): string {
  const model = typeof o.model === 'string' ? o.model : ''
  const isRfab = JSON.stringify(o).toLowerCase().includes('rfab')
  if (isRfab) return model ? `RFAB.ai (${model})` : 'RFAB.ai'
  return typeof o.tool === 'string' ? o.tool : model
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() ?? p
}
function stripExt(name: string): string {
  const e = extname(name)
  return e ? name.slice(0, -e.length) : name
}
function clip(s: string): string {
  return s.length > MAX_PROMPT ? s.slice(0, MAX_PROMPT) : s
}
async function safeRead(p: string): Promise<string> {
  try {
    return await readFile(p, 'utf8')
  } catch {
    return ''
  }
}
