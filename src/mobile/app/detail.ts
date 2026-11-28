// The phone's item detail and timer (Forge #307): pure helpers. No browser APIs and no rules of their
// own: the rules are the shared TaskRepository's / TimeRepository's (through DbHost); these only turn
// the detail form into a patch of what changed and format times for a small screen.
import { isValidDate } from '../../shared/db/dates.ts'
import { DAY_JOB_RUNNING_MESSAGE } from '../../shared/db/day-job.ts'
import { ASSIGNEE_LABELS, type Note, type Priority, type Status, type Task } from '../../shared/db/model.ts'
import type { ItemPatch } from '../db/host.ts'

/** The detail screen's editable fields, as the form holds them ('' = no deadline). */
export interface DetailForm {
  title: string
  description: string
  status: Status
  priority: Priority
  deadline: string
}

export function detailForm(t: Pick<Task, 'title' | 'description' | 'status' | 'priority' | 'deadline'>): DetailForm {
  return { title: t.title, description: t.description ?? '', status: t.status, priority: t.priority, deadline: t.deadline ?? '' }
}

/** Only the fields that changed; an empty patch means "nothing to save". */
export function detailPatch(
  before: Pick<Task, 'title' | 'description' | 'status' | 'priority' | 'deadline'>,
  form: DetailForm
): { ok: true; patch: ItemPatch } | { ok: false; error: string } {
  const title = form.title.trim()
  if (!title) return { ok: false, error: 'The title can’t be empty.' }
  const deadline = form.deadline.trim() || null
  if (deadline && !isValidDate(deadline)) return { ok: false, error: 'Pick a valid date.' }
  const patch: ItemPatch = {}
  if (title !== before.title) patch.title = title
  if (form.description !== (before.description ?? '')) patch.description = form.description
  if (form.status !== before.status) patch.status = form.status
  if (form.priority !== before.priority) patch.priority = form.priority
  if (deadline !== (before.deadline ?? null)) patch.deadline = deadline
  return { ok: true, patch }
}

export const isEmptyPatch = (p: ItemPatch): boolean => Object.keys(p).length === 0

/** Seconds since an ISO instant (never negative). */
export function elapsedSeconds(startedAt: string, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - Date.parse(startedAt)) / 1000))
}

/** The running clock: "0:07", "12:34", "1:02:03". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** Tracked time: "0m", "45m", "2h 05m". */
export function tracked(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds / 60))
  const h = Math.floor(total / 60)
  const m = total % 60
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`
}

/** Who wrote a note: "You" for Matt's own, else "Claude Code" / "Claude". */
export function noteAuthor(n: Pick<Note, 'author'>): string {
  return n.author === 'me' ? 'You' : ASSIGNEE_LABELS[n.author]
}

/** Starting another timer was refused because the day-job timer runs (Forge #198): ask first. */
export function isDayJobRefusal(message: string): boolean {
  return message.startsWith(DAY_JOB_RUNNING_MESSAGE)
}
