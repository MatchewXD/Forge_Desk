// Up Next: a short, ordered list of items Matt picked to work on next (Forge #176). The first one is
// "Now". Pure module (types + helpers): safe to import from the renderer. The table lives in SQLite
// (`up_next`, migration 18) and its rules in UpNextRepository (up-next-repository.ts).
import type { Level, TaskNode, TaskWithPath, TodayView } from './model.ts'
import { addDays } from './dates.ts'

/** How many Up Next items the cards show before "Show more". */
export const UP_NEXT_VISIBLE = 5
/** "Due soon" for the planning helper: due within this many days after today. */
export const UP_NEXT_DUE_SOON_DAYS = 3
/** Levels the planning helper suggests as "in progress" (visions/projects are always in progress). */
export const UP_NEXT_SUGGEST_LEVELS: readonly Level[] = ['milestone', 'task', 'microtask']

export interface UpNextItem extends TaskWithPath {
  /** 0 = Now */
  position: number
  addedAt: string
}

export interface UpNextList {
  /** Ordered; items[0] is Now. Done items never appear (completing one removes it). */
  items: UpNextItem[]
}

export const UP_NEXT_REASONS = ['in_progress', 'overdue', 'due_today', 'todays_goal', 'due_soon', 'review'] as const
export type UpNextReason = (typeof UP_NEXT_REASONS)[number]

export const UP_NEXT_REASON_LABELS: Record<UpNextReason, string> = {
  in_progress: 'In progress',
  overdue: 'Overdue',
  due_today: 'Due today',
  todays_goal: "Today's minimum",
  due_soon: 'Due soon',
  review: 'Claude Code finished: needs review'
}

export interface UpNextSuggestion {
  task: TaskWithPath
  /** Why it is suggested, most pressing first (one item can have several reasons) */
  reasons: UpNextReason[]
}

/**
 * Candidates for the planning helper ("Plan"), most pressing first: items in progress (milestones,
 * tasks, micro-tasks, not Claude Code's own), overdue, due today, today's daily-minimum items, due in
 * the next UP_NEXT_DUE_SOON_DAYS days, and Claude Code items waiting in review. Done items and items
 * already in Up Next are left out; an item with several reasons appears once, under its first one.
 * Suggestions only: nothing is added until Matt picks it.
 */
export function buildUpNextSuggestions(
  all: TaskWithPath[],
  todayView: TodayView,
  exclude: ReadonlySet<number>
): UpNextSuggestion[] {
  const soon = addDays(todayView.today, UP_NEXT_DUE_SOON_DAYS)
  const byId = new Map<number, UpNextSuggestion>()
  const order: number[] = []
  const add = (t: TaskWithPath, reason: UpNextReason): void => {
    if (t.status === 'done' || exclude.has(t.id)) return
    const s = byId.get(t.id)
    if (s) {
      if (!s.reasons.includes(reason)) s.reasons.push(reason)
      return
    }
    byId.set(t.id, { task: t, reasons: [reason] })
    order.push(t.id)
  }
  for (const t of all) {
    if (t.status === 'in_progress' && t.assignee !== 'claude-code' && UP_NEXT_SUGGEST_LEVELS.includes(t.level)) {
      add(t, 'in_progress')
    }
  }
  for (const t of todayView.overdue) add(t, 'overdue')
  for (const t of todayView.dueToday) add(t, 'due_today')
  const byIdAll = new Map(all.map((t) => [t.id, t]))
  for (const g of todayView.goals) {
    for (const item of g.todayItems) {
      const full = byIdAll.get(item.id)
      if (full) add(full, 'todays_goal')
    }
  }
  for (const t of todayView.upcoming) if (t.deadline && t.deadline <= soon) add(t, 'due_soon')
  for (const t of all) if (t.status === 'review' && t.assignee === 'claude-code') add(t, 'review')
  const rank = (s: UpNextSuggestion): number => UP_NEXT_REASONS.indexOf(s.reasons[0])
  return order
    .map((id) => byId.get(id)!)
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i)
    .map(({ s }) => s)
}

/**
 * Tasks page "Focus": the ids to keep so only branches containing an Up Next item show (the items,
 * their ancestors and everything under them). Empty when none of the ids are in the tree.
 */
export function upNextBranchIds(roots: TaskNode[], ids: Iterable<number>): Set<number> {
  const wanted = new Set(ids)
  const keep = new Set<number>()
  const addSubtree = (n: TaskNode): void => {
    keep.add(n.id)
    for (const c of n.children) addSubtree(c)
  }
  const walk = (n: TaskNode, path: number[]): void => {
    if (wanted.has(n.id)) {
      for (const a of path) keep.add(a)
      addSubtree(n)
      return
    }
    for (const c of n.children) walk(c, [...path, n.id])
  }
  for (const r of roots) walk(r, [])
  return keep
}

/** Prune a tree to the ids in `keep` (parents of kept nodes must be in `keep` too). */
export function filterTree(roots: TaskNode[], keep: ReadonlySet<number>): TaskNode[] {
  return roots
    .filter((n) => keep.has(n.id))
    .map((n) => ({ ...n, children: filterTree(n.children, keep) }))
}

/** Setting "Tasks page starts collapsed" (Forge #208): on unless the user turned it off. */
export const TASKS_START_COLLAPSED_DEFAULT = true

/**
 * The Tasks tree's expanded set when the app starts (Forge #208). With "starts collapsed" on, every
 * branch is closed (only visions show) and the saved expand state is ignored; off, the expand state
 * remembered from the last session (`forge:expanded`, Forge #176) is used as before.
 */
export function initialTasksExpanded(startCollapsed: boolean, saved: unknown): Set<number> {
  if (startCollapsed || !Array.isArray(saved)) return new Set()
  return new Set(saved.filter((x): x is number => typeof x === 'number'))
}

/**
 * Whether the first load should open visions + projects because nothing is expanded yet: only for a
 * first run with "starts collapsed" off (with it on, an all-collapsed tree is exactly what's wanted).
 */
export function shouldAutoExpandFirstRun(startCollapsed: boolean, expandedCount: number): boolean {
  return !startCollapsed && expandedCount === 0
}

/**
 * Forge #224: should the Tasks tree open every filtered branch? Only when the user actually picks a
 * different assignee filter while the Tasks page is open. The filter is remembered across restarts
 * (`forge:assigneeFilter`), so `previous` is the filter the page mounted with: a remembered "Me" /
 * "Claude" filter on start (or on coming back to the page) must not expand anything, or "starts
 * collapsed" (#208) is undone straight away.
 */
export function shouldExpandForFilterChange(previous: string, next: string): boolean {
  return next !== 'all' && previous !== next
}

/**
 * "Collapse all to milestones":the expanded set that opens visions and projects (so milestones are
 * visible) and closes everything below.
 */
export function expandedToMilestones(roots: TaskNode[]): Set<number> {
  const out = new Set<number>()
  const walk = (n: TaskNode): void => {
    if ((n.level === 'vision' || n.level === 'project') && n.children.length) {
      out.add(n.id)
      for (const c of n.children) walk(c)
    }
  }
  for (const r of roots) walk(r)
  return out
}
