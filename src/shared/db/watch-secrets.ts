// Private Watch List links (the Patreon RSS link carries an auth token, so it's a password).
// Kept only in watch-secrets.json next to the database (%APPDATA%\ForgeDesk by default; the
// folder of FORGE_DESK_DB when that's set), never in the DB, the repo, logs or MCP output.
// Node-only (node:fs). Only the Electron main process uses it; the MCP server never reads it.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Where the Watch List's private links are kept. */
export interface WatchSecretStore {
  getPatreonUrl(channelId: string): string | null
  setPatreonUrl(channelId: string, url: string): void
  deletePatreonUrl(channelId: string): void
}

interface SecretsFile {
  patreon?: Record<string, string>
}

/** %APPDATA%\ForgeDesk, or the folder of FORGE_DESK_DB. */
export function defaultSecretsDir(): string {
  const db = process.env.FORGE_DESK_DB
  if (db && db !== ':memory:') return dirname(db)
  return join(process.env.APPDATA ?? join(homedir(), '.config'), 'ForgeDesk')
}

/** watch-secrets.json (git-ignored). Written atomically, readable only by the user where the OS supports it. */
export class FileWatchSecrets implements WatchSecretStore {
  readonly path: string

  constructor(dir: string = defaultSecretsDir()) {
    this.path = join(dir, 'watch-secrets.json')
  }

  getPatreonUrl(channelId: string): string | null {
    return this.read().patreon?.[channelId] ?? null
  }

  setPatreonUrl(channelId: string, url: string): void {
    const data = this.read()
    data.patreon = { ...data.patreon, [channelId]: url }
    this.write(data)
  }

  deletePatreonUrl(channelId: string): void {
    const data = this.read()
    if (!data.patreon?.[channelId]) return
    delete data.patreon[channelId]
    this.write(data)
  }

  private read(): SecretsFile {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as SecretsFile) : {}
    } catch {
      return {}
    }
  }

  private write(data: SecretsFile): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const empty = !data.patreon || Object.keys(data.patreon).length === 0
    if (empty) {
      rmSync(this.path, { force: true })
      return
    }
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.path)
  }
}

/** In-memory store (tests, or a repository that should never touch the file). */
export class MemoryWatchSecrets implements WatchSecretStore {
  private map = new Map<string, string>()
  getPatreonUrl(channelId: string): string | null {
    return this.map.get(channelId) ?? null
  }
  setPatreonUrl(channelId: string, url: string): void {
    this.map.set(channelId, url)
  }
  deletePatreonUrl(channelId: string): void {
    this.map.delete(channelId)
  }
}
