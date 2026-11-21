// Weekly recap model: everything completed in one week (Monday to Sunday), grouped by
// project › milestone, with counts, daily-minimum streaks and highlights, plus a Markdown export.
// Pure module (types + functions over an already-loaded tree): safe to import from the renderer.
import {
  LEVEL_LABELS,
  NO_WORK_TYPE,
  formatDuration,
  type Assignee,
  type Completion,
  type Level,
  type TaskNode,
  type TimeEntry,
  type WorkTypeRef,
  type WorkTypeTotal
} from './model.ts'
import { addDays, parseLocalDate, toLocalDateString } from './dates.ts'
import { startOfWeek } from './timeline.ts'

export interface RecapItem {
  id: number
  title: string
  level: Level
  assignee: Assignee
  /** ISO timestamp of the completion */
  completedAt: string
  /** Local calendar day of the completion (YYYY-MM-DD) */
  day: string
  /** Ancestors between the milestone and the item (e.g. the task of a micro-task), root first */
  path: string[]
  /** A logged occurrence of a recurring task (the task itself rolled forward and stays open) */
  recurring: boolean
}

export interface RecapMilestone {
  id: number
  title: string
  /** The milestone itself was finished this week */
  finished: boolean
  /** Completed tasks / micro-tasks under it, oldest first */
  items: RecapItem[]
}

export interface RecapProject {
  id: number
  title: string
  /** The vision it belongs to */
  vision: string | null
  /** The project itself was finished this week */
  finished: boolean
  /** Completions under this project (items + finished milestones + the project itself) */
  count: number
  milestones: RecapMilestone[]
}

/** A vision, project or milestone finished during the week. */
export interface RecapHighlight {
  id: number
  title: string
  level: Level
  day: string
  /** Ancestors below the vision, root first (e.g. the project of a milestone) */
  path: string[]
}

export interface RecapStreakDay {
  date: string
  done: number
  met: boolean
}

/** A daily-minimum goal's week. Days after today are left out of `days`. */
export interface RecapStreak {
  goalId: number
  title: string
  /** Ancestors below the vision, root first */
  path: string[]
  dailyMinimum: number
  days: RecapStreakDay[]
  daysMet: number
  doneThisWeek: number
  /** Days in a row the minimum was met, as of the week's last day (or today, for this week) */
  streak: number
}

/** Tracked time under one milestone (or logged directly on the project: `milestoneId` null). */
export interface RecapTimeMilestone {
  milestoneId: number | null
  /** The milestone's title, or "(project itself)" */
  title: string
  seconds: number
}

/** Tracked time under one project, or one group of time that has no project (Clockify, deleted). */
export interface RecapTimeProject {
  /** null = Clockify time kept as imported, or time on a deleted item */
  projectId: number | null
  title: string
  seconds: number
  /** Most time first; time logged on the project itself is a `milestoneId: null` row */
  milestones: RecapTimeMilestone[]
}

/** Time tracked in the week (entries count on the local day they started; a running timer up to now). */
export interface RecapTime {
  totalSeconds: number
  entryCount: number
  /** Most time first */
  projects: RecapTimeProject[]
  /** Per effective work type, most first (entries without one: "No work type") */
  byWorkType: WorkTypeTotal[]
}

/** A week's time entry; `workType` is the effective one (TimeRepository.listEntries fills it in). */
/**
 * itemId = the item the time counts for (the entry's own, else its category's linked item; defaults
 * to taskId); title = the label for time on no item ("Clockify: …", "(deleted item)").
 */
export type RecapTimeEntry = TimeEntry & { workType?: WorkTypeRef | null; itemId?: number | null; title?: string }

export interface WeeklyRecap {
  /** Monday (YYYY-MM-DD) */
  weekStart: string
  /** Sunday */
  weekEnd: string
  today: string
  isCurrentWeek: boolean
  /** Every completion in the week, recurring occurrences included */
  total: number
  /** Completions per level (recurring occurrences count as their level) */
  byLevel: Record<Level, number>
  /** How many of `total` are recurring occurrences */
  recurring: number
  /** Completions per day, Monday to Sunday */
  days: { date: string; count: number }[]
  /** In tree order; milestones in tree order; only those with something completed */
  projects: RecapProject[]
  /** Visions, projects and milestones finished this week, oldest first */
  highlights: RecapHighlight[]
  /** Daily-minimum goals that were active this week, in tree order */
  streaks: RecapStreak[]
  /** Time tracked in the week: total, per project and per milestone */
  time: RecapTime
}

const localDay = (iso: string): string => toLocalDateString(new Date(iso))

/**
 * Build the recap for the week containing `date` from the full tree (getTree(), view 'all') and
 * the completion log of recurring tasks. Days are local calendar days, as on the Today screen.
 * A done item counts on the day of its `completed_at`; reopening an item drops it.
 * `timeEntries` are the week's time entries (TimeRepository.listEntries({ from, to })); entries
 * that started outside the week are ignored.
 */
export function buildWeeklyRecap(
  tree: TaskNode[],
  completions: Completion[],
  date: string,
  today: string = toLocalDateString(),
  timeEntries: RecapTimeEntry[] = []
): WeeklyRecap {
  const weekStart = startOfWeek(date)
  const weekEnd = addDays(weekStart, 6)
  const inWeek = (day: string): boolean => day >= weekStart && day <= weekEnd

  // Index the tree: node, ancestors and tree order.
  const info = new Map<number, { node: TaskNode; ancestors: TaskNode[]; order: number }>()
  let order = 0
  const index = (nodes: TaskNode[], ancestors: TaskNode[]): void => {
    for (const n of nodes) {
      info.set(n.id, { node: n, ancestors, order: order++ })
      index(n.children, [...ancestors, n])
    }
  }
  index(tree, [])

  const byLevel = { vision: 0, project: 0, milestone: 0, task: 0, microtask: 0 } as Record<Level, number>
  const dayCounts = new Map<string, number>()
  const projects = new Map<number, RecapProject & { order: number; ms: Map<number, RecapMilestone & { order: number }> }>()
  const highlights: RecapHighlight[] = []
  let total = 0
  let recurring = 0

  const projectEntry = (p: TaskNode) => {
    let e = projects.get(p.id)
    if (!e) {
      const pi = info.get(p.id)!
      const vision = pi.ancestors.find((a) => a.level === 'vision')
      e = { id: p.id, title: p.title, vision: vision?.title ?? null, finished: false, count: 0, milestones: [], order: pi.order, ms: new Map() }
      projects.set(p.id, e)
    }
    return e
  }
  const milestoneEntry = (m: TaskNode) => {
    const proj = projectEntry(info.get(m.id)!.ancestors.find((a) => a.level === 'project')!)
    let e = proj.ms.get(m.id)
    if (!e) {
      e = { id: m.id, title: m.title, finished: false, items: [], order: info.get(m.id)!.order }
      proj.ms.set(m.id, e)
    }
    return { proj, ms: e }
  }

  const add = (n: TaskNode, completedAt: string, isRecurring: boolean): void => {
    const day = localDay(completedAt)
    if (!inWeek(day)) return
    const { ancestors } = info.get(n.id)!
    total++
    byLevel[n.level]++
    if (isRecurring) recurring++
    dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1)
    const path = ancestors.filter((a) => a.level !== 'vision').map((a) => a.title)
    if (n.level === 'vision' || n.level === 'project' || n.level === 'milestone') {
      highlights.push({ id: n.id, title: n.title, level: n.level, day, path })
      if (n.level === 'project') {
        const p = projectEntry(n)
        p.finished = true
        p.count++
      } else if (n.level === 'milestone') {
        const { proj, ms } = milestoneEntry(n)
        ms.finished = true
        proj.count++
      }
      return
    }
    const milestone = ancestors.find((a) => a.level === 'milestone')
    if (!milestone) return // can't happen with the strict hierarchy
    const { proj, ms } = milestoneEntry(milestone)
    proj.count++
    ms.items.push({
      id: n.id,
      title: n.title,
      level: n.level,
      assignee: n.assignee,
      completedAt,
      day,
      path: ancestors.slice(ancestors.indexOf(milestone) + 1).map((a) => a.title),
      recurring: isRecurring
    })
  }

  for (const { node } of info.values()) {
    if (node.status === 'done' && node.completedAt) add(node, node.completedAt, false)
  }
  for (const c of completions) {
    const i = info.get(c.taskId)
    if (i) add(i.node, c.completedAt, true)
  }

  const byTime = (a: { completedAt: string; id: number }, b: { completedAt: string; id: number }): number =>
    a.completedAt < b.completedAt ? -1 : a.completedAt > b.completedAt ? 1 : a.id - b.id
  const projectList: RecapProject[] = [...projects.values()]
    .sort((a, b) => a.order - b.order)
    .map(({ order: _o, ms, ...p }) => ({
      ...p,
      milestones: [...ms.values()]
        .sort((a, b) => a.order - b.order)
        .map(({ order: _m, ...m }) => ({ ...m, items: m.items.sort(byTime) }))
    }))
  highlights.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : info.get(a.id)!.order - info.get(b.id)!.order))

  const days: { date: string; count: number }[] = []
  for (let i = 0; i < 7; i++) {
    const d = addDays(weekStart, i)
    days.push({ date: d, count: dayCounts.get(d) ?? 0 })
  }

  return {
    weekStart,
    weekEnd,
    today,
    isCurrentWeek: today >= weekStart && today <= weekEnd,
    total,
    byLevel,
    recurring,
    days,
    projects: projectList,
    highlights,
    streaks: goalStreaks(tree, weekStart, weekEnd, today),
    time: weekTime(timeEntries.filter((e) => inWeek(localDay(e.startedAt))), info)
  }
}

/** Sum the week's entries per project › milestone (time on a micro-task counts for its milestone). */
function weekTime(entries: RecapTimeEntry[], info: Map<number, { node: TaskNode; ancestors: TaskNode[] }>): RecapTime {
  const projects = new Map<string, RecapTimeProject & { ms: Map<number | null, RecapTimeMilestone> }>()
  let total = 0
  for (const e of entries) {
    total += e.seconds
    const itemId = e.itemId !== undefined ? e.itemId : e.taskId
    const i = itemId !== null ? info.get(itemId) : undefined
    const chain = i ? [...i.ancestors, i.node] : []
    const project = chain.find((n) => n.level === 'project')
    const milestone = chain.find((n) => n.level === 'milestone')
    const title = project ? project.title : (e.title ?? (e.importProject ? 'Clockify: ' + e.importProject : '(deleted item)'))
    const key = project ? `p${project.id}` : title
    let p = projects.get(key)
    if (!p) {
      p = { projectId: project?.id ?? null, title, seconds: 0, milestones: [], ms: new Map() }
      projects.set(key, p)
    }
    p.seconds += e.seconds
    if (!project) continue
    const mid = milestone?.id ?? null
    let m = p.ms.get(mid)
    if (!m) {
      m = { milestoneId: mid, title: milestone ? milestone.title : '(project itself)', seconds: 0 }
      p.ms.set(mid, m)
    }
    m.seconds += e.seconds
  }
  const most = (a: { seconds: number; title: string }, b: { seconds: number; title: string }): number =>
    b.seconds - a.seconds || a.title.localeCompare(b.title)
  const types = new Map<number | null, WorkTypeTotal>()
  for (const e of entries) {
    const wt = e.workType ?? null
    let t = types.get(wt?.id ?? null)
    if (!t) {
      t = wt
        ? { workTypeId: wt.id, name: wt.name, color: wt.color, seconds: 0 }
        : { workTypeId: null, name: NO_WORK_TYPE, color: '#5b5d66', seconds: 0 }
      types.set(wt?.id ?? null, t)
    }
    t.seconds += e.seconds
  }
  return {
    totalSeconds: total,
    entryCount: entries.length,
    projects: [...projects.values()]
      .map(({ ms, ...p }) => ({ ...p, milestones: [...ms.values()].sort(most) }))
      .sort(most),
    byWorkType: [...types.values()].sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name))
  }
}

/** "Video editing 8h 00m, Website development 3h 15m" (most first; empty when nothing was tracked). */
export function workTypeSummary(totals: { name: string; seconds: number }[], limit = 4): string {
  const shown = totals.filter((t) => t.seconds > 0)
  const parts = shown.slice(0, limit).map((t) => `${t.name} ${formatDuration(t.seconds)}`)
  if (shown.length > limit) parts.push(`${shown.length - limit} more`)
  return parts.join(', ')
}

/**
 * Daily-minimum goals for the week, using the same leaf rules as the Today screen
 * (TaskRepository.goalStatus): leaves under the goal, recurring items skipped, a day counts when
 * at least N leaves were completed on it. A goal is listed if it was open during the week or
 * something under it was completed in the week.
 */
function goalStreaks(tree: TaskNode[], weekStart: string, weekEnd: string, today: string): RecapStreak[] {
  const out: RecapStreak[] = []
  const lastDay = weekEnd < today ? weekEnd : today
  const visit = (n: TaskNode, ancestors: TaskNode[]): void => {
    if (n.dailyMinimum) {
      const goal = n
      const min = n.dailyMinimum
      const doneOn = new Map<string, number>()
      const walk = (x: TaskNode): void => {
        if (x.recurrence) return
        if (x.children.length === 0) {
          if (x !== goal && x.status === 'done' && x.completedAt) {
            const d = localDay(x.completedAt)
            doneOn.set(d, (doneOn.get(d) ?? 0) + 1)
          }
          return
        }
        for (const c of x.children) walk(c)
      }
      walk(goal)

      const days: RecapStreakDay[] = []
      let doneThisWeek = 0
      for (let d = weekStart; d <= lastDay; d = addDays(d, 1)) {
        const done = doneOn.get(d) ?? 0
        doneThisWeek += done
        days.push({ date: d, done, met: done >= min })
      }
      const createdDay = localDay(goal.createdAt)
      const finishedDay = goal.status === 'done' && goal.completedAt ? localDay(goal.completedAt) : null
      const activeInWeek = createdDay <= weekEnd && (finishedDay == null || finishedDay >= weekStart)
      if (days.length > 0 && (doneThisWeek > 0 || activeInWeek)) {
        // Like Today: the current day isn't over, so an unmet today doesn't break the streak yet.
        let start = lastDay
        if ((doneOn.get(start) ?? 0) < min && start === today) start = addDays(start, -1)
        let streak = 0
        for (let d = start; (doneOn.get(d) ?? 0) >= min; d = addDays(d, -1)) streak++
        out.push({
          goalId: goal.id,
          title: goal.title,
          path: ancestors.filter((a) => a.level !== 'vision').map((a) => a.title),
          dailyMinimum: min,
          days,
          daysMet: days.filter((d) => d.met).length,
          doneThisWeek,
          streak
        })
      }
    }
    for (const c of n.children) visit(c, [...ancestors, n])
  }
  for (const r of tree) visit(r, [])
  return out
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "Mon 16 Nov" (locale-independent, so the export reads the same everywhere). */
export function recapDayLabel(date: string): string {
  const d = parseLocalDate(date)
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`
}

/** "16–22 Nov 2026", "30 Nov – 6 Dec 2026", "29 Dec 2025 – 4 Jan 2026" */
export function recapWeekLabel(weekStart: string): string {
  const a = parseLocalDate(weekStart)
  const b = parseLocalDate(addDays(weekStart, 6))
  if (a.getFullYear() !== b.getFullYear())
    return `${a.getDate()} ${MONTHS[a.getMonth()]} ${a.getFullYear()} – ${b.getDate()} ${MONTHS[b.getMonth()]} ${b.getFullYear()}`
  if (a.getMonth() !== b.getMonth())
    return `${a.getDate()} ${MONTHS[a.getMonth()]} – ${b.getDate()} ${MONTHS[b.getMonth()]} ${b.getFullYear()}`
  return `${a.getDate()}–${b.getDate()} ${MONTHS[b.getMonth()]} ${b.getFullYear()}`
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** Markdown version of the recap (the "Copy as text" button), meant to seed a devlog. */
export function recapToMarkdown(r: WeeklyRecap): string {
  const lines: string[] = [`# Week of ${recapWeekLabel(r.weekStart)}`, '']
  const time = r.time
  const timeLines = (): void => {
    if (time.entryCount === 0) return
    lines.push('## Time tracked', '', `**${formatDuration(time.totalSeconds)}** in total.`, '')
    if (time.byWorkType.some((t) => t.workTypeId !== null)) {
      lines.push(`By work type: ${workTypeSummary(time.byWorkType, 99)}.`, '')
    }
    for (const p of time.projects) {
      lines.push(`- **${p.title}**: ${formatDuration(p.seconds)}`)
      for (const m of p.milestones) lines.push(`  - ${m.title}: ${formatDuration(m.seconds)}`)
    }
    lines.push('')
  }
  if (r.total === 0) {
    lines.push('Nothing completed this week.', '')
    timeLines()
    return lines.join('\n').replace(/\n+$/, '') + '\n'
  }
  const parts = (['task', 'microtask', 'milestone', 'project', 'vision'] as Level[])
    .filter((l) => r.byLevel[l] > 0)
    .map((l) => plural(r.byLevel[l], LEVEL_LABELS[l].toLowerCase()))
  let summary = `**${plural(r.total, 'item')} completed** (${parts.join(', ')})`
  if (r.recurring > 0) summary += `, including ${plural(r.recurring, 'recurring check-in')}`
  lines.push(summary + '.', '')

  if (r.highlights.length > 0) {
    lines.push('## Highlights', '')
    for (const h of r.highlights) {
      const where = h.path.length > 0 ? ` (${h.path.join(' › ')})` : ''
      lines.push(`- Finished ${LEVEL_LABELS[h.level].toLowerCase()} **${h.title}**${where} on ${recapDayLabel(h.day)}`)
    }
    lines.push('')
  }

  if (r.streaks.length > 0) {
    lines.push('## Daily minimums', '')
    for (const s of r.streaks) {
      lines.push(
        `- **${s.title}** (${s.dailyMinimum}/day): met ${s.daysMet} of ${plural(s.days.length, 'day')}, ` +
          `${s.doneThisWeek} done, streak ${plural(s.streak, 'day')}`
      )
    }
    lines.push('')
  }

  timeLines()

  for (const p of r.projects) {
    lines.push(`## ${p.title}${p.finished ? ' (finished)' : ''}`, '')
    for (const m of p.milestones) {
      lines.push(`### ${m.title}${m.finished ? ' (finished)' : ''}`, '')
      if (m.items.length === 0) lines.push('- Milestone finished')
      for (const it of m.items) {
        const title = [...it.path, it.title].join(' › ')
        lines.push(`- ${title}${it.recurring ? ' (recurring)' : ''}`)
      }
      lines.push('')
    }
  }
  return lines.join('\n').replace(/\n+$/, '') + '\n'
}
