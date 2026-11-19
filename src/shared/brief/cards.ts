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
import type { Task } from '../db/model.ts'
import type { ActivityKind, WebsiteTaskboard } from '../website/model.ts'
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
    const { unwatched } = ctx.watch.getWatchList()
    const fresh = unwatched.filter((v) => after(v.firstSeenAt, ctx.since))
    if (!fresh.length) return null
    return body(
      'watch',
      `${fresh.length} new · ${unwatched.length} unwatched`,
      fresh.map((v) => ({ text: v.title, detail: v.channelTitle, url: v.url }))
    )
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

/**
 * Every card, in page order. Calendar, Email, Money and the Go Public countdown get a provider
 * here once those features exist on this branch (see the header comment for how).
 */
export const BRIEF_CARDS: BriefCardProvider[] = [claudeCodeCard, todayCard, watchCard, websiteCard]

