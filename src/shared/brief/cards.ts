// The Brief's cards. Each card is a provider: given the context, it returns a card, or null when it
// has nothing to say (then the Brief leaves it out).
//
// Adding a card for a new feature:
//   1. Write a BriefCardProvider below (pure: read from the context, never write).
//   2. If it needs a new data source, add it to BriefContext and fill it in BriefService.getBrief().
//   3. Add it to BRIEF_CARDS (the order there is the order on the page).
//   4. Cover it in scripts/brief-smoke.ts.
// The page renders every card the same way (title, summary, lines, link to `page`), so the
// renderer needs no change unless the card links to a new page id.
import type { TaskRepository } from '../db/repository.ts'
import type { WatchRepository } from '../db/watch-repository.ts'
import { formatDuration, type CalendarEvent, type Idea, type Task, type WeekTime } from '../db/model.ts'
import type { CountdownStatus } from '../db/countdown.ts'
import { hoursText, type DayJobWeek } from '../db/day-job.ts'
import { mealLine, type HealthToday } from '../db/health.ts'
import { addDays } from '../db/dates.ts'
import { workTypeSummary } from '../db/recap.ts'
import type { EmailList } from '../email/model.ts'
import { formatCents, type MoneyCheck } from '../money/model.ts'
import type { ActivityKind, WebsiteTaskboard } from '../website/model.ts'
import type { AutoMergeEntry } from '../review/policy.ts'
import type { AiNewsCard } from '../db/ai-news-model.ts'
import { BRIEF_MAX_LINES, type BriefCard, type BriefLine } from './model.ts'

export interface BriefContext {
  /** Compare against this (ISO): things that happened after it are "new" */
  since: string
  now: Date
  /** Local date, YYYY-MM-DD */
  today: string
  tasks: TaskRepository
  watch: WatchRepository
  /** The website taskboard (cached copy), or null when it isn't available */
  website: WebsiteTaskboard | null
  // Optional sources (null/undefined = not available here; that card is then left out):
  /** Calendar occurrences for today and tomorrow */
  calendarEvents?: CalendarEvent[] | null
  /** The cached Gmail headers */
  email?: EmailList | null
  /** The Money check (null when Money isn't set up, or over MCP when Claude has no money access) */
  money?: MoneyCheck | null
  countdowns?: CountdownStatus[] | null
  /** Time tracked this week */
  weekTime?: WeekTime | null
  /** Idea Vault: Inbox count and the newest ideas */
  ideas?: { inbox: number; newest: Idea[] } | null
  /** Day job vs business this week, and entries the 11 PM cutoff stopped (Forge #198) */
  dayJob?: DayJobWeek | null
  /** Health autopilot: today's workout, meals, reminders */
  health?: HealthToday | null
  /** Today's auto-merge runs (Forge #207), newest first */
  autoMerges?: AutoMergeEntry[] | null
  /** AI News (Forge #326): the top new cards, newest first */
  aiNews?: AiNewsCard[] | null
}

export interface BriefCardProvider {
  id: string
  title: string
  build(ctx: BriefContext): Omit<BriefCard, 'id' | 'title'> | null
}

/** Build a card body: keeps the first BRIEF_MAX_LINES lines and counts the rest in `more`. */
function body(page: string, summary: string, lines: BriefLine[], extra: Partial<BriefCard> = {}): Omit<BriefCard, 'id' | 'title'> {
  return { page, summary, lines: lines.slice(0, BRIEF_MAX_LINES), more: Math.max(0, lines.length - BRIEF_MAX_LINES), ...extra }
}

const after = (iso: string | null | undefined, since: string): boolean =>
  Boolean(iso) && Date.parse(iso!) > Date.parse(since)

/** Claude Code: items it finished, handed back for review, or got blocked on since the last visit. */
export const claudeCodeCard: BriefCardProvider = {
  id: 'claude-code',
  title: 'Claude Code',
  build(ctx) {
    const mine = ctx.tasks.listTasks({ assignee: 'claude-code' })
    const finished = mine.filter((t) => t.status === 'done' && after(t.completedAt, ctx.since))
    const review = mine.filter((t) => t.status === 'review' && after(t.updatedAt, ctx.since))
    const blocked = mine.filter((t) => t.status === 'blocked' && after(t.updatedAt, ctx.since))
    if (!finished.length && !review.length && !blocked.length) return null
    const newest = (a: Task, b: Task): number => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt)
    const line = (t: Task, label: string, tone: BriefLine['tone']): BriefLine => ({
      text: `#${t.id} ${t.title}`,
      detail: label,
      tone,
      taskId: t.id
    })
    const parts = [
      finished.length ? `${finished.length} finished` : '',
      review.length ? `${review.length} waiting in review` : '',
      blocked.length ? `${blocked.length} blocked` : ''
    ].filter(Boolean)
    return body('tasks', parts.join(' · '), [
      ...blocked.sort(newest).map((t) => line(t, 'Blocked', 'danger')),
      ...review.sort(newest).map((t) => line(t, 'Waiting for review', 'warn')),
      ...finished.sort(newest).map((t) => line(t, 'Finished', 'good'))
    ])
  }
}

/**
 * Merged today (Forge #207): each auto-merge in plain language (with Undo and a link to the task,
 * where the reviewer note is), and the runs that fell back to manual review: "Needs you: 1 (reason)".
 */
export const mergedTodayCard: BriefCardProvider = {
  id: 'merged-today',
  title: 'Merged today',
  build(ctx) {
    const runs = ctx.autoMerges ?? []
    if (!runs.length) return null
    const merged = runs.filter((e) => e.outcome === 'merged')
    const live = merged.filter((e) => !e.undoneAt)
    // A task may fall back, be fixed and merge later: only fallbacks still waiting in Review count.
    const needs = runs.filter((e) => e.outcome === 'manual' && ctx.tasks.getTask(e.taskId)?.status === 'review')
    const seen = new Set<number>()
    const needsYou = needs.filter((e) => (seen.has(e.taskId) ? false : (seen.add(e.taskId), true)))
    if (!merged.length && !needsYou.length) return null
    const parts = [
      live.length ? `${live.length} merged` : '',
      merged.length > live.length ? `${merged.length - live.length} undone` : '',
      needsYou.length ? `Needs you: ${needsYou.length}${needsYou.length === 1 ? ` (${needsYou[0].reasons[0] ?? 'see the task'})` : ''}` : ''
    ].filter(Boolean)
    const lines: BriefLine[] = [
      ...merged.map((e) => ({
        text: e.summary || e.taskTitle,
        detail: `#${e.taskId} · ${e.projectTitle ?? ''} · reviewer ${e.reviewerVerdict ?? '?'}${e.version ? ` · v${e.version}` : ''}${e.undoneAt ? ' · undone' : ''}`,
        tone: e.undoneAt ? ('normal' as const) : ('good' as const),
        taskId: e.taskId,
        autoMergeId: e.undoneAt ? undefined : e.id
      })),
      ...needsYou.map((e) => ({
        text: `Needs you: #${e.taskId} ${e.taskTitle}`,
        detail: e.reasons.join('; ') || 'left in Review',
        tone: 'warn' as const,
        taskId: e.taskId
      }))
    ]
    return body('review', parts.join(' · '), lines)
  }
}

/** Today's goals: daily minimums ("Today's 5": 2 of 5 done) and items overdue / due today. */
export const todayCard: BriefCardProvider = {
  id: 'today',
  title: "Today's goals",
  build(ctx) {
    const view = ctx.tasks.getToday(ctx.today)
    const { goals, overdue, dueToday } = view
    if (!goals.length && !overdue.length && !dueToday.length) return null
    const lines: BriefLine[] = []
    for (const g of goals) {
      const done = Math.min(g.doneToday, g.dailyMinimum)
      lines.push({
        text: `Today's ${g.dailyMinimum}: ${g.goal.title}: ${done} of ${g.dailyMinimum} done`,
        detail: [g.streak > 0 ? `${g.streak}-day streak` : '', g.behind ? 'behind pace' : ''].filter(Boolean).join(' · ') || undefined,
        tone: g.metToday ? 'good' : g.behind ? 'warn' : 'normal',
        taskId: g.goal.id
      })
    }
    for (const t of overdue) lines.push({ text: t.title, detail: `Overdue (${t.deadline})`, tone: 'danger', taskId: t.id })
    for (const t of dueToday) lines.push({ text: t.title, detail: 'Due today', taskId: t.id })
    const met = goals.filter((g) => g.metToday).length
    const parts = [
      goals.length === 1
        ? `Today's ${goals[0].dailyMinimum}: ${Math.min(goals[0].doneToday, goals[0].dailyMinimum)} of ${goals[0].dailyMinimum} done`
        : goals.length
          ? `${met} of ${goals.length} daily minimums met`
          : '',
      overdue.length ? `${overdue.length} overdue` : '',
      dueToday.length ? `${dueToday.length} due today` : ''
    ].filter(Boolean)
    return body('today', parts.join(' · '), lines)
  }
}

/** Watch List: videos that showed up since the last visit and are still unwatched. */
export const watchCard: BriefCardProvider = {
  id: 'watch',
  title: 'Watch List',
  build(ctx) {
    const { unwatched, toRead } = ctx.watch.getWatchList()
    const fresh = unwatched.filter((v) => after(v.firstSeenAt, ctx.since))
    // Summaries waiting on the Read list (Summarize channels, Forge #166)
    const freshRead = toRead.filter((v) => after(v.firstSeenAt, ctx.since))
    if (!fresh.length && !freshRead.length) return null
    const parts = [
      fresh.length ? `${fresh.length} new · ${unwatched.length} unwatched` : '',
      freshRead.length ? `${freshRead.length} new to read` : ''
    ].filter(Boolean)
    return body('watch', parts.join(' · '), [
      ...fresh.map((v) => ({ text: v.title, detail: v.channelTitle, url: v.url })),
      ...freshRead.map((v) => ({
        text: v.title,
        detail: v.summary?.tldr ? `${v.channelTitle} · ${v.summary.tldr}` : `${v.channelTitle} · summary`,
        url: v.url
      }))
    ])
  }
}

const KIND_LABEL: Record<ActivityKind, string> = {
  claimed: 'claimed',
  submitted: 'submitted',
  completed: 'completed',
  returned: 'returned'
}

/** Website: new volunteer activity (claims, submissions, completions) on the public taskboard. */
export const websiteCard: BriefCardProvider = {
  id: 'website',
  title: 'Website',
  build(ctx) {
    const recent = ctx.website?.data?.recent ?? []
    const fresh = recent.filter((a) => after(a.at, ctx.since))
    if (!fresh.length) return null
    const counts = new Map<ActivityKind, number>()
    for (const a of fresh) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1)
    const order: ActivityKind[] = ['completed', 'submitted', 'claimed', 'returned']
    const summary = order
      .filter((k) => counts.get(k))
      .map((k) => `${counts.get(k)} ${KIND_LABEL[k]}`)
      .join(' · ')
    return body(
      'website',
      summary + (ctx.website?.offline ? ' (offline copy)' : ''),
      fresh.map((a) => ({
        text: `${a.user ?? 'Someone'} ${KIND_LABEL[a.kind]} “${a.taskTitle}”`,
        detail: a.project ?? undefined,
        tone: a.kind === 'completed' ? 'good' : a.kind === 'returned' ? 'warn' : 'normal'
      }))
    )
  }
}

/** "09:05" -> "9:05 AM" */
function clock(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

/** Calendar: today's and tomorrow's events (read-only Google Calendar feeds). */
export const calendarCard: BriefCardProvider = {
  id: 'calendar',
  title: 'Calendar',
  build(ctx) {
    const events = ctx.calendarEvents
    if (!events?.length) return null
    const tomorrow = addDays(ctx.today, 1)
    const on = (day: string): CalendarEvent[] => events.filter((e) => e.startDate <= day && e.endDate >= day)
    const today = on(ctx.today)
    const next = on(tomorrow)
    if (!today.length && !next.length) return null
    const line = (e: CalendarEvent, label: string): BriefLine => ({
      text: `${e.allDay || !e.startTime ? 'All day' : clock(e.startTime)} ${e.title}`,
      detail: [label, e.location].filter(Boolean).join(' · ')
    })
    return body('today', `${today.length} today · ${next.length} tomorrow`, [
      ...today.map((e) => line(e, 'Today')),
      ...next.map((e) => line(e, 'Tomorrow'))
    ])
  }
}

/** Email: unread mail in Gmail's Primary tab, newest first (from the local cache). */
export const emailCard: BriefCardProvider = {
  id: 'email',
  title: 'Email',
  build(ctx) {
    const mail = ctx.email
    if (!mail?.configured) return null
    const unread = mail.categories.find((c) => c.category === 'primary')?.unread ?? 0
    if (unread === 0) return null
    const msgs = mail.messages.filter((m) => m.unread && m.categories.includes('primary'))
    return body(
      'email',
      `${unread} unread in Primary${mail.offline ? ' (offline copy)' : ''}`,
      msgs.map((m) => ({ text: m.subject || '(no subject)', detail: m.fromName || m.fromAddress })),
      { more: Math.max(0, unread - Math.min(msgs.length, BRIEF_MAX_LINES)) }
    )
  }
}

/** Money: spending this week and transactions to sort. The app blurs it when "Hide amounts" is on. */
export const moneyCard: BriefCardProvider = {
  id: 'money',
  title: 'Money',
  build(ctx) {
    const m = ctx.money
    if (!m?.available) return null
    if (m.spentThisWeekCents === 0 && m.uncategorized === 0 && !m.lastError) return null
    const lines: BriefLine[] = [{ text: `Spent this week: ${formatCents(m.spentThisWeekCents)}` }]
    if (m.uncategorized > 0) {
      lines.push({ text: `${m.uncategorized} transaction${m.uncategorized === 1 ? '' : 's'} to sort`, tone: 'warn' })
    }
    if (m.lastError) lines.push({ text: 'SimpleFIN problem — see Money', tone: 'danger' })
    const summary = [`${formatCents(m.spentThisWeekCents)} this week`, m.uncategorized ? `${m.uncategorized} to sort` : '']
      .filter(Boolean)
      .join(' · ')
    return body('money', summary, lines, { sensitive: true })
  }
}

/** Countdowns (Go Public, …): readiness and days left. */
export const countdownCard: BriefCardProvider = {
  id: 'countdown',
  title: 'Countdown',
  build(ctx) {
    const list = ctx.countdowns
    if (!list?.length) return null
    const left = (c: CountdownStatus): string =>
      c.daysLeft == null
        ? 'No date yet'
        : c.daysLeft >= 0
          ? `${c.daysLeft} day${c.daysLeft === 1 ? '' : 's'} left`
          : `${-c.daysLeft} day${c.daysLeft === -1 ? '' : 's'} past the date`
    const first = list[0]
    return body(
      'countdown',
      `${first.title}: ${first.percent}% ready${first.daysLeft != null ? ` · ${left(first)}` : ''}`,
      list.map((c) => ({
        text: `${c.title}: ${c.percent}% ready`,
        detail: `${c.partsDone} of ${c.parts.length} parts done · ${left(c)}`,
        tone: c.complete ? 'good' : c.daysLeft != null && c.daysLeft < 0 ? 'danger' : 'normal'
      }))
    )
  }
}

/** Time tracked this week (Monday to today), per project. */
export const timeCard: BriefCardProvider = {
  id: 'time',
  title: 'Time this week',
  build(ctx) {
    const w = ctx.weekTime
    if (!w || w.totalSeconds <= 0) return null
    // "12h 30m this week · 2h 00m today. Video editing 8h 00m, Website development 3h 15m"
    const types = (w.byWorkType ?? []).some((t) => t.workTypeId !== null) ? workTypeSummary(w.byWorkType) : ''
    return body(
      'time',
      `${formatDuration(w.totalSeconds)} this week · ${formatDuration(w.todaySeconds)} today` + (types ? `. ${types}` : ''),
      w.byProject.map((p) => ({ text: p.title, detail: formatDuration(p.seconds) }))
    )
  }
}

const isoClock = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const weekday = (iso: string): string => new Date(iso).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })

/**
 * Day job (Forge #198): "Day job this week: 46 h · Together Forge: 18 h", the running day-job timer,
 * and entries the 11 PM cutoff stopped (their end time is a guess until Matt fixes it).
 */
export const dayJobCard: BriefCardProvider = {
  id: 'day-job',
  title: 'Day job',
  build(ctx) {
    const d = ctx.dayJob
    if (!d) return null
    if (d.dayJobSeconds <= 0 && !d.running && d.flags.length === 0) return null
    const lines: BriefLine[] = d.flags.map((f) => ({
      text: `Stopped automatically at ${isoClock(f.endedAt)} on ${weekday(f.startedAt)}: check the end time`,
      detail:
        f.reason === 'activity'
          ? `last PC activity before the cutoff · ${formatDuration(f.seconds)} · fix it in Time › Detailed`
          : `no PC activity known, so the cutoff time · ${formatDuration(f.seconds)} · fix it in Time › Detailed`,
      tone: 'danger'
    }))
    if (d.running && d.runningSince) {
      lines.push({ text: `Running since ${isoClock(d.runningSince)}`, detail: "Stop it with “I'm back at my desk”" })
    }
    const biz = d.businessTitle ?? 'Business'
    return body('time', `${d.itemTitle} this week: ${hoursText(d.dayJobSeconds)} · ${biz}: ${hoursText(d.businessSeconds)}`, lines)
  }
}

const ADDED_BY: Record<Idea['addedBy'], string> = { me: 'You', claude: 'Claude', 'claude-code': 'Claude Code' }

/** Idea Vault: ideas saved since the last visit, and how many wait in the Inbox. */
export const ideasCard: BriefCardProvider = {
  id: 'ideas',
  title: 'Idea Vault',
  build(ctx) {
    const v = ctx.ideas
    if (!v) return null
    const fresh = v.newest.filter((i) => after(i.createdAt, ctx.since))
    if (!fresh.length && v.inbox === 0) return null
    const parts = [fresh.length ? `${fresh.length} new` : '', v.inbox ? `${v.inbox} in the Inbox` : ''].filter(Boolean)
    return body(
      'ideas',
      parts.join(' · '),
      fresh.map((i) => ({ text: i.title, detail: `Added by ${ADDED_BY[i.addedBy]}` }))
    )
  }
}

/** Health autopilot (Forge #202): "Today: Gym, Heavy A" or "Rest day", plus "Eat now" at meal times. */
export const healthCard: BriefCardProvider = {
  id: 'health',
  title: 'Health',
  build(ctx) {
    const h = ctx.health
    if (!h) return null
    const w = h.workout
    const gym =
      w.kind === 'gym' && w.routine
        ? `Gym: ${w.routine.name} (${w.routine.focus})`
        : w.kind === 'done'
          ? `Gym done: ${w.routine?.name ?? 'workout'}`
          : w.kind === 'skipped'
            ? 'Gym skipped today'
            : 'Rest day'
    const eat = h.eatNow ? `Eat now: ${mealLine(h.eatNow).replace(/^[^:]+: /, '')}` : ''
    const lines: BriefLine[] = []
    if (h.eatNow) lines.push({ text: `Eat now: ${mealLine(h.eatNow)}`, tone: 'warn' })
    if (w.kind === 'gym') {
      lines.push({ text: w.title, detail: w.exercises.map((e) => e.name).join(', ') })
    } else if (w.next) {
      lines.push({ text: `Next gym: ${w.next.routineName} (${w.next.focus})`, detail: w.next.day })
    }
    if (h.nextMeal && !h.eatNow) lines.push({ text: `Next meal ${h.nextMeal.time}: ${mealLine(h.nextMeal)}` })
    for (const r of h.reminders) lines.push({ text: r, tone: /under target/.test(r) ? 'warn' : 'normal' })
    if (h.weight.trend != null) lines.push({ text: `Weight ${h.weight.trend.toFixed(1)} lb → ${h.weight.goal} lb`, detail: h.weight.summary })
    return body('health', [gym, eat].filter(Boolean).join(' · '), lines, h.weight.recent.length > 1 ? { spark: h.weight.recent } : {})
  }
}

/** Every card, in page order. */
/** AI News (Forge #326): the top 3 new story cards, each with its "why it matters" line. */
export const aiNewsCard: BriefCardProvider = {
  id: 'ai-news',
  title: 'AI News',
  build(ctx) {
    const cards = ctx.aiNews
    if (!cards?.length) return null
    return body(
      'news',
      `${cards.length} new stor${cards.length === 1 ? 'y' : 'ies'}`,
      cards.map((c) => ({
        text: c.title,
        detail: c.whyItMatters ?? `${c.sources.length} source${c.sources.length === 1 ? '' : 's'}: ${c.sources[0]?.outlet ?? ''}`,
        url: c.sources[0]?.url
      }))
    )
  }
}

export const BRIEF_CARDS: BriefCardProvider[] = [
  mergedTodayCard,
  claudeCodeCard,
  todayCard,
  healthCard,
  calendarCard,
  emailCard,
  watchCard,
  aiNewsCard,
  websiteCard,
  moneyCard,
  countdownCard,
  timeCard,
  dayJobCard,
  ideasCard
]
