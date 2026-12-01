// The PC side of the phone's Watch later tab (Forge #361). Node-only.
//
// - tick(): heartbeat + claim the phone's "Mark watched" commands (watch_later_poll hands each out
//   once), run each through WatchRepository.watchLaterWatched (the PC's own Mark watched) and report
//   back (watch_later_command_update). A command runs at most once here too: its id is recorded before
//   it runs (app_settings `watchLaterRemote.state`).
// - Then the Watch later list, only the fields the phone needs (remoteWatchLaterItem), is published
//   (watch_later_publish) when it changed, after a command, or every 10 minutes.
import { createHash } from 'node:crypto'
import type { DbLike } from './db-like.ts'
import type { RpcClient } from '../sync/engine.ts'
import type { WatchRepository } from './watch-repository.ts'
import { remoteWatchLaterItem, type RemoteWatchLaterItem, type WatchLaterCommand } from './watch-later-remote-model.ts'

export const WATCH_LATER_REMOTE_STATE_KEY = 'watchLaterRemote.state'
/** Re-publish at least this often (also the PC's "still here" for the snapshot). */
export const WATCH_LATER_REMOTE_REFRESH_MS = 10 * 60_000
const HANDLED_KEPT = 300

export type WatchLaterRemoteConnect = () => Promise<{ client: RpcClient; workspace: string } | null>

export interface WatchLaterRemoteOptions {
  db: DbLike
  watch: Pick<WatchRepository, 'listWatchLater' | 'watchLaterWatched' | 'getVideo'>
  connect: WatchLaterRemoteConnect
  now?: () => Date
}

interface RemoteState {
  handled: string[]
  publishedHash: string | null
  publishedAt: string | null
}

export interface WatchLaterRemoteTick {
  connected: boolean
  claimed: number
  /** Results reported back this tick */
  reported: { commandId: string; status: 'done' | 'failed'; result: string }[]
  /** Videos marked watched this tick (the PC's window should refresh) */
  changed: number
  published: boolean
  error: string | null
}

export class WatchLaterRemote {
  private readonly o: Required<WatchLaterRemoteOptions>
  private running = false

  constructor(o: WatchLaterRemoteOptions) {
    this.o = { now: () => new Date(), ...o }
  }

  private state(): RemoteState {
    const row = this.o.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(WATCH_LATER_REMOTE_STATE_KEY) as { value: string } | undefined
    const empty: RemoteState = { handled: [], publishedHash: null, publishedAt: null }
    if (!row) return empty
    try {
      return { ...empty, ...(JSON.parse(row.value) as Partial<RemoteState>) }
    } catch {
      return empty
    }
  }

  private save(s: RemoteState): void {
    s.handled = s.handled.slice(-HANDLED_KEPT)
    this.o.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(WATCH_LATER_REMOTE_STATE_KEY, JSON.stringify(s))
  }

  /** The Watch later list as the phone sees it, in Matt's order. */
  snapshot(): RemoteWatchLaterItem[] {
    return this.o.watch.listWatchLater().map(remoteWatchLaterItem)
  }

  /** Run one command. */
  execute(cmd: Pick<WatchLaterCommand, 'kind' | 'video_id'>): { status: 'done' | 'failed'; result: string; changed: boolean } {
    if (cmd.kind !== 'watched') return { status: 'failed', result: `Unknown command ${String(cmd.kind)}`, changed: false }
    const onList = this.o.watch.listWatchLater().some((i) => i.video.videoId === cmd.video_id)
    if (!onList) {
      const v = this.o.watch.getVideo(cmd.video_id)
      if (v?.status === 'watched') return { status: 'done', result: 'Already watched on the PC.', changed: false }
      return { status: 'failed', result: 'That video isn’t on Watch later on the PC any more.', changed: false }
    }
    try {
      this.o.watch.watchLaterWatched(cmd.video_id, this.o.now())
      return { status: 'done', result: 'Marked watched on the PC.', changed: true }
    } catch (err) {
      return { status: 'failed', result: (err as Error).message.slice(0, 300), changed: false }
    }
  }

  private async rpc<T>(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await client.rpc(fn, args)
    if (error) throw new Error(`${fn}: ${error.message}`)
    return data as T
  }

  /** One round: heartbeat, claim + run commands, publish when needed. Never throws; one round at a time. */
  async tick(opts: { forcePublish?: boolean } = {}): Promise<WatchLaterRemoteTick> {
    const out: WatchLaterRemoteTick = { connected: false, claimed: 0, reported: [], changed: 0, published: false, error: null }
    if (this.running) return out
    this.running = true
    try {
      const conn = await this.o.connect()
      if (!conn) return out
      out.connected = true
      const { client, workspace: ws } = conn
      const claimed = await this.rpc<WatchLaterCommand[]>(client, 'watch_later_poll', { ws, lim: 20 })
      out.claimed = claimed.length
      let force = !!opts.forcePublish
      for (const cmd of claimed) {
        const s = this.state()
        let r: ReturnType<WatchLaterRemote['execute']>
        if (s.handled.includes(cmd.id)) {
          // Handed out again after the PC stopped mid-way: never run twice, but close it so the video
          // isn't stuck behind an open command (the phone can tap again).
          const still = this.o.watch.listWatchLater().some((i) => i.video.videoId === cmd.video_id)
          r = still ? { status: 'failed', result: 'Interrupted on the PC: tap Watched again.', changed: false } : this.execute(cmd)
        } else {
          s.handled.push(cmd.id)
          this.save(s)
          r = this.execute(cmd)
        }
        if (r.changed) out.changed++
        await this.rpc(client, 'watch_later_command_update', { ws, cmd_id: cmd.id, cmd_status: r.status, cmd_result: r.result })
        out.reported.push({ commandId: cmd.id, status: r.status, result: r.result })
        force = true
      }
      const items = this.snapshot()
      const hash = createHash('sha256').update(JSON.stringify(items)).digest('hex').slice(0, 32)
      const st = this.state()
      const age = st.publishedAt ? this.o.now().getTime() - Date.parse(st.publishedAt) : Infinity
      if (force || hash !== st.publishedHash || age >= WATCH_LATER_REMOTE_REFRESH_MS) {
        await this.rpc(client, 'watch_later_publish', { ws, items })
        this.save({ ...this.state(), publishedHash: hash, publishedAt: this.o.now().toISOString() })
        out.published = true
      }
      return out
    } catch (err) {
      out.error = (err as Error).message
      return out
    } finally {
      this.running = false
    }
  }
}
