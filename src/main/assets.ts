// Main-process side of the AI asset library: the forge-asset:// protocol (files + thumbnails),
// the thumbnail cache, the file watcher, and the asset IPC handlers.
//
// Read-only on asset folders: files are only ever read (served, probed by ffmpeg); thumbnails
// are written to %APPDATA%\ForgeDesk\thumbs. Every request re-checks the "Explicit" block.
import { BrowserWindow, dialog, nativeImage, net, protocol, shell } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import {
  isBlockedAssetPath,
  type Asset,
  type AssetRepository,
  type AssetSearch,
  type TaskRepository,
  type UpdateAssetInput
} from '../shared/db/index.ts'
import { CHANNELS } from '../preload/api'

export const ASSET_SCHEME = 'forge-asset'
const THUMB_WIDTH = 360

/** Must run before app 'ready'. */
export function registerAssetScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: ASSET_SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } }
  ])
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac'
}

type Handle = <A extends unknown[], T>(channel: string, fn: (...args: A) => T | Promise<T>) => void

export function setupAssets(opts: {
  assets: AssetRepository
  tasks: TaskRepository
  thumbsDir: string
  getWindow: () => BrowserWindow | null
  handle: Handle
}): void {
  const { assets, tasks, thumbsDir, getWindow, handle } = opts
  mkdirSync(thumbsDir, { recursive: true })
  const thumbs = new ThumbnailMaker(thumbsDir)

  const notify = (): void => getWindow()?.webContents.send(CHANNELS.assetsChanged)

  /** Look up an asset for serving: unknown, missing or blocked => null. */
  const servable = (id: number): Asset | null => {
    const a = Number.isInteger(id) ? assets.getAsset(id) : null
    if (!a || isBlockedAssetPath(a.path)) return null
    return a
  }

  protocol.handle(ASSET_SCHEME, async (request) => {
    try {
      const url = new URL(request.url)
      const id = Number(url.pathname.replace(/^\//, ''))
      const a = servable(id)
      if (!a) return new Response('Not found', { status: 404 })
      if (url.host === 'file') return serveFile(a.path, MIME[a.ext] ?? 'application/octet-stream', request)
      if (url.host === 'thumb') {
        const thumb = await thumbs.get(a)
        if (thumb === 'original') return serveFile(a.path, MIME[a.ext] ?? 'application/octet-stream', request)
        if (!thumb) return new Response('No thumbnail', { status: 404 })
        return net.fetch(pathToFileURL(thumb).toString())
      }
      return new Response('Not found', { status: 404 })
    } catch (err) {
      return new Response(String(err), { status: 500 })
    }
  })

  // ---- watcher: rescan (debounced) when anything changes under a root ----
  let watchers: FSWatcher[] = []
  let timer: NodeJS.Timeout | null = null
  const rescan = async (): Promise<void> => {
    const r = await assets.rescan()
    if (r.added || r.updated || r.removed || r.imported) notify()
  }
  const schedule = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      rescan().catch((err) => console.error('[assets] rescan failed', err))
    }, 1500)
  }
  const rewatch = (): void => {
    for (const w of watchers) w.close()
    watchers = []
    for (const root of assets.rootPaths()) {
      if (isBlockedAssetPath(root) || !existsSync(root)) continue
      try {
        const w = watch(root, { recursive: true }, (_event, filename) => {
          if (filename && isBlockedAssetPath(String(filename))) return // never react to blocked folders
          schedule()
        })
        w.on('error', () => w.close())
        watchers.push(w)
      } catch (err) {
        console.error('[assets] cannot watch', root, err)
      }
    }
  }
  rewatch()
  // Initial scan in the background (the Assets page rescans again when opened).
  setTimeout(() => void rescan().catch((err) => console.error('[assets] initial scan failed', err)), 500)

  handle(CHANNELS.assetsSearch, (q?: AssetSearch) => assets.search(q))
  handle(CHANNELS.assetsGet, (id: number) => assets.getAsset(id))
  handle(CHANNELS.assetsUpdate, (id: number, patch: UpdateAssetInput) => assets.updateAsset(id, patch))
  handle(CHANNELS.assetsSetMediaInfo, (id: number, info: { width?: number; height?: number; duration?: number }) =>
    assets.setMediaInfo(id, info)
  )
  handle(CHANNELS.assetsRescan, () => assets.rescan())
  handle(CHANNELS.assetsFolders, () => assets.listFolders())
  handle(CHANNELS.assetsTags, () => assets.listTags())
  handle(CHANNELS.assetsProjects, () =>
    tasks.listTasks({ level: 'project' }).map((t) => ({ id: t.id, title: t.title, status: t.status }))
  )
  handle(CHANNELS.assetsRoots, () => assets.listRoots())
  handle(CHANNELS.assetsAddRoot, async (path: string) => {
    const roots = assets.addRoot(path)
    rewatch()
    await rescan()
    return roots
  })
  handle(CHANNELS.assetsRemoveRoot, async (path: string) => {
    const roots = assets.removeRoot(path)
    rewatch()
    await rescan()
    return roots
  })
  handle(CHANNELS.assetsPickFolder, async () => {
    const win = getWindow()
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Add a scan folder' })
      : await dialog.showOpenDialog({ properties: ['openDirectory'], title: 'Add a scan folder' })
    return res.canceled || !res.filePaths[0] ? null : res.filePaths[0]
  })
  handle(CHANNELS.assetsShowInFolder, (id: number) => {
    const a = servable(id)
    if (!a) throw new Error(`Asset ${id} not found`)
    shell.showItemInFolder(a.path) // only selects it in Explorer; never opens or changes it
  })
  handle(CHANNELS.assetsFfmpeg, () => thumbs.hasFfmpeg())
}

/** Serve a file with HTTP Range support, so video/audio can seek. */
function serveFile(path: string, type: string, request: Request): Response {
  const size = statSync(path).size
  const range = request.headers.get('range')
  const m = range && /bytes=(\d*)-(\d*)/.exec(range)
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2])
    let end = m[1] && m[2] ? Number(m[2]) : size - 1
    start = Math.max(0, start)
    end = Math.min(size - 1, end)
    if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
    const stream = Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream
    return new Response(stream, {
      status: 206,
      headers: {
        'Content-Type': type,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes'
      }
    })
  }
  const stream = Readable.toWeb(createReadStream(path)) as ReadableStream
  return new Response(stream, {
    headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' }
  })
}

/**
 * Thumbnail cache in %APPDATA%\ForgeDesk\thumbs, keyed by path + size + mtime (so an edited file
 * gets a new thumbnail). Images: ffmpeg if installed, else Electron's nativeImage, else the original
 * file. Video: ffmpeg if installed, else none (the UI shows a placeholder). Audio: none.
 */
class ThumbnailMaker {
  private dir: string
  private ffmpeg: Promise<string | null> | null = null
  private pending = new Map<string, Promise<string | 'original' | null>>()
  private failed = new Set<string>()
  private running = 0
  private queue: (() => void)[] = []

  constructor(dir: string) {
    this.dir = dir
  }

  hasFfmpeg(): Promise<boolean> {
    return this.findFfmpeg().then(Boolean)
  }

  private findFfmpeg(): Promise<string | null> {
    if (!this.ffmpeg) {
      const bin = process.env.FFMPEG_PATH || 'ffmpeg'
      this.ffmpeg = new Promise((res) =>
        execFile(bin, ['-version'], { windowsHide: true, timeout: 10000 }, (err) => res(err ? null : bin))
      )
    }
    return this.ffmpeg
  }

  async get(a: Asset): Promise<string | 'original' | null> {
    if (a.kind === 'audio' || isBlockedAssetPath(a.path)) return null
    const key = createHash('sha1').update(`${a.path.toLowerCase()}|${a.size}|${a.modifiedAt}|${THUMB_WIDTH}`).digest('hex')
    const out = join(this.dir, `${key}.jpg`)
    if (existsSync(out)) return out
    if (this.failed.has(key)) return a.kind === 'image' ? 'original' : null
    let p = this.pending.get(key)
    if (!p) {
      p = this.limit(() => this.make(a, out)).then((ok) => {
        this.pending.delete(key)
        if (ok) return out
        this.failed.add(key)
        return a.kind === 'image' ? 'original' : null
      })
      this.pending.set(key, p)
    }
    return p
  }

  private async make(a: Asset, out: string): Promise<boolean> {
    const tmp = `${out}.${process.pid}.tmp.jpg`
    const ffmpeg = await this.findFfmpeg()
    if (ffmpeg) {
      const scale = `scale='min(${THUMB_WIDTH},iw)':-2`
      const tries =
        a.kind === 'video'
          ? [
              ['-ss', '1', '-i', a.path],
              ['-i', a.path]
            ]
          : [['-i', a.path]]
      for (const input of tries) {
        const ok = await run(ffmpeg, ['-v', 'error', '-y', ...input, '-frames:v', '1', '-vf', scale, '-q:v', '5', tmp])
        if (ok && existsSync(tmp) && statSync(tmp).size > 0) {
          renameSync(tmp, out)
          return true
        }
      }
    }
    if (a.kind !== 'image') return false
    try {
      const img = nativeImage.createFromPath(a.path)
      if (img.isEmpty()) return false
      const resized = img.getSize().width > THUMB_WIDTH ? img.resize({ width: THUMB_WIDTH, quality: 'good' }) : img
      writeFileSync(tmp, resized.toJPEG(82))
      renameSync(tmp, out)
      return true
    } catch {
      return false
    }
  }

  private limit<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.running++
        fn()
          .then(resolve, reject)
          .finally(() => {
            this.running--
            this.queue.shift()?.()
          })
      }
      if (this.running < 3) start()
      else this.queue.push(start)
    })
  }
}

function run(bin: string, args: string[]): Promise<boolean> {
  return new Promise((res) =>
    execFile(bin, args, { windowsHide: true, timeout: 30000 }, (err) => res(!err))
  )
}
