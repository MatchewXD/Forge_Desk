// Node-only: builds the Brief ("Since you were last here") from the repositories, and keeps the
// last-visit time in app_settings so the app and the MCP server share it.
import type { DatabaseSync } from 'node:sqlite'
import { toLocalDateString } from '../db/dates.ts'
import type { TaskRepository } from '../db/repository.ts'
import type { WatchRepository } from '../db/watch-repository.ts'
import type { WebsiteTaskboard } from '../website/model.ts'
import { BRIEF_CARDS, type BriefCardProvider, type BriefContext } from './cards.ts'
import { BRIEF_FIRST_VISIT_HOURS, BRIEF_LAST_SEEN_KEY, type Brief, type BriefCard } from './model.ts'

/** Anything that can hand over the (cached) website taskboard. */
export interface WebsiteSource {
  getTaskboard(opts?: { refresh?: boolean }): Promise<WebsiteTaskboard>
}

export interface BriefServiceOptions {
  tasks: TaskRepository
  watch: WatchRepository
  /** Optional: no website card without it */
  website?: WebsiteSource | null
  /** Cards to build (default BRIEF_CARDS) */
  providers?: BriefCardProvider[]
  /** Don't hold the Brief up longer than this for the website (default 4 s); its card is skipped instead */
  websiteTimeoutMs?: number
}

export interface GetBriefOptions {
  /**
   * The visit to compare against. undefined = the stored last visit. The app passes the value it
   * got when the page opened, so the cards don't empty out while it's on screen.
   */
  lastSeenAt?: string | null
  now?: Date
  /** Local date (default: today) */
  today?: string
}

export class BriefService {
  private db: DatabaseSync
  private opts: BriefServiceOptions

  constructor(db: DatabaseSync, opts: BriefServiceOptions) {
    this.db = db
    this.opts = opts
  }

  /** When the Brief was last viewed (or marked seen), or null if never. */
  getLastSeen(): string | null {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(BRIEF_LAST_SEEN_KEY) as
      | { value: string }
      | undefined
    return row?.value ?? null
  }

  /** Record a visit ("Mark all seen", or opening the Brief page). Returns the stored time. */
  markSeen(at: Date = new Date()): string {
    const iso = at.toISOString()
    this.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(BRIEF_LAST_SEEN_KEY, iso)
    return iso
  }

  async getBrief(opts: GetBriefOptions = {}): Promise<Brief> {
    const now = opts.now ?? new Date()
    const lastSeenAt = opts.lastSeenAt === undefined ? this.getLastSeen() : opts.lastSeenAt
    const since = lastSeenAt ?? new Date(now.getTime() - BRIEF_FIRST_VISIT_HOURS * 3_600_000).toISOString()
    const today = opts.today ?? toLocalDateString(now)
    const ctx: BriefContext = {
      since,
      now,
      today,
      tasks: this.opts.tasks,
      watch: this.opts.watch,
      website: await this.loadWebsite()
    }
    const cards: BriefCard[] = []
    for (const p of this.opts.providers ?? BRIEF_CARDS) {
      try {
        const card = p.build(ctx)
        if (card) cards.push({ id: p.id, title: p.title, ...card })
      } catch (err) {
        cards.push({
          id: p.id,
          title: p.title,
          page: 'brief',
          summary: 'Couldn’t load',
          lines: [{ text: err instanceof Error ? err.message : String(err), tone: 'danger' }],
          more: 0
        })
      }
    }
    return { lastSeenAt, since, generatedAt: now.toISOString(), today, cards }
  }

  private async loadWebsite(): Promise<WebsiteTaskboard | null> {
    const source = this.opts.website
    if (!source) return null
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.opts.websiteTimeoutMs ?? 4000)
    })
    try {
      return await Promise.race([source.getTaskboard().catch(() => null), timeout])
    } finally {
      clearTimeout(timer)
    }
  }
}
