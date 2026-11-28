// Node-only: builds the Brief ("Since you were last here") from the repositories, and keeps the
// last-visit time in app_settings so the app and the MCP server share it.
import { AI_NEWS_BRIEF_CARDS, type AiNewsCard } from '../db/ai-news-model.ts'
import type { DatabaseSync } from 'node:sqlite'
import { addDays, toLocalDateString } from '../db/dates.ts'
import type { CalendarEvent, HotTopic, Idea, WeekTime } from '../db/model.ts'
import type { CountdownStatus } from '../db/countdown.ts'
import type { DayJobWeek } from '../db/day-job.ts'
import type { HealthToday } from '../db/health.ts'
import type { EmailList } from '../email/model.ts'
import type { MoneyCheck } from '../money/model.ts'
import type { TaskRepository } from '../db/repository.ts'
import type { WatchRepository } from '../db/watch-repository.ts'
import type { WebsiteTaskboard } from '../website/model.ts'
import type { AutoMergeEntry } from '../review/policy.ts'
import { BRIEF_CARDS, type BriefCardProvider, type BriefContext } from './cards.ts'
import { BRIEF_FIRST_VISIT_HOURS, BRIEF_LAST_SEEN_KEY, type Brief, type BriefCard } from './model.ts'

/** Anything that can hand over the (cached) website taskboard. */
export interface WebsiteSource {
  getTaskboard(opts?: { refresh?: boolean }): Promise<WebsiteTaskboard>
}

/** The other features' data, each optional (no source = no card). Structural, so tests can fake them. */
export interface CalendarSourceLike {
  /** Occurrences overlapping [from, to] (inclusive local dates), from the cached feeds */
  getEvents(from: string, to: string): CalendarEvent[]
}
export interface EmailSourceLike {
  getList(): Promise<EmailList>
}
export interface MoneySourceLike {
  /** null = not available here (e.g. the MCP server while Claude has no money access) */
  check(): Promise<MoneyCheck | null>
}
export interface CountdownSourceLike {
  getStatuses(today: string): CountdownStatus[]
}
export interface TimeSourceLike {
  getWeekTime(today: string): WeekTime
}
export interface DayJobSourceLike {
  /** This week's day job vs business split (null = no day-job item) */
  getWeek(today: string): DayJobWeek | null
}
export interface HealthSourceLike {
  getToday(now: Date): HealthToday
}
export interface IdeaSourceLike {
  counts(): { inbox: number }
  search(q: { limit?: number }): { ideas: Idea[] }
}

/** Auto-merge runs (Forge #207): the "Merged today" card. */
export interface AutoMergeSourceLike {
  /** Runs logged on a local date, newest first */
  onDay(day: string): AutoMergeEntry[]
}

/** Hot topics on the Watch List (Forge #200): shown at the top of the Brief. */
export interface HotTopicSourceLike {
  listHot(now: Date): HotTopic[]
}

export interface BriefServiceOptions {
  tasks: TaskRepository
  watch: WatchRepository
  /** Optional: no website card without it */
  website?: WebsiteSource | null
  calendar?: CalendarSourceLike | null
  email?: EmailSourceLike | null
  money?: MoneySourceLike | null
  countdowns?: CountdownSourceLike | null
  time?: TimeSourceLike | null
  ideas?: IdeaSourceLike | null
  dayJob?: DayJobSourceLike | null
  hotTopics?: HotTopicSourceLike | null
  health?: HealthSourceLike | null
  autoMerges?: AutoMergeSourceLike | null
  /** AI News (Forge #326): the Brief shows the top new cards */
  aiNews?: { top(n?: number): AiNewsCard[] } | null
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
      ...(await this.loadSources(today, now))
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
    let hotTopics: HotTopic[] = []
    try {
      hotTopics = this.opts.hotTopics?.listHot(now) ?? []
    } catch {
      /* the topics just don't show */
    }
    return { lastSeenAt, since, generatedAt: now.toISOString(), today, hotTopics, cards }
  }

  /**
   * Every optional source, loaded side by side. A source that fails (or, for the async ones, takes
   * longer than the timeout) just leaves its card out; it never holds up or breaks the Brief.
   */
  private async loadSources(today: string, now: Date): Promise<Omit<BriefContext, 'since' | 'now' | 'today' | 'tasks' | 'watch'>> {
    const o = this.opts
    const sync = <T>(fn: (() => T) | null): T | null => {
      if (!fn) return null
      try {
        return fn()
      } catch {
        return null
      }
    }
    const timed = (p: Promise<unknown> | null): Promise<unknown> => (p ? this.withTimeout(p) : Promise.resolve(null))
    const [website, email, money] = await Promise.all([
      this.loadWebsite(),
      timed(o.email ? o.email.getList() : null),
      timed(o.money ? o.money.check() : null)
    ])
    return {
      website,
      email: email as EmailList | null,
      money: money as MoneyCheck | null,
      calendarEvents: sync(o.calendar ? () => o.calendar!.getEvents(today, addDays(today, 1)) : null),
      countdowns: sync(o.countdowns ? () => o.countdowns!.getStatuses(today) : null),
      weekTime: sync(o.time ? () => o.time!.getWeekTime(today) : null),
      dayJob: sync(o.dayJob ? () => o.dayJob!.getWeek(today) : null),
      ideas: sync(o.ideas ? () => ({ inbox: o.ideas!.counts().inbox, newest: o.ideas!.search({ limit: 50 }).ideas }) : null),
      health: sync(o.health ? () => o.health!.getToday(now) : null),
      autoMerges: sync(o.autoMerges ? () => o.autoMerges!.onDay(today) : null),
      aiNews: sync(o.aiNews ? () => o.aiNews!.top(AI_NEWS_BRIEF_CARDS) : null)
    }
  }

  private async withTimeout<T>(p: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.opts.websiteTimeoutMs ?? 4000)
    })
    try {
      return await Promise.race([p.catch(() => null), timeout])
    } finally {
      clearTimeout(timer)
    }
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
