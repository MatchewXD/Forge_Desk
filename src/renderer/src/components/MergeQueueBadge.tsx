// The merge queue indicator (Forge #325): sidebar line while merges are queued / running; click opens
// the Review page (its "Merge queue" list has Cancel and the results).
import { useEffect, useState } from 'react'
import { mergeFinishedNotice, mergeQueueFinishedSince, type MergeQueueView } from '@shared/review/model.ts'
import { useForge } from '../store'

/**
 * Which finished merges this window has toasted about (Forge #339). Shared by the Merge dialog (which
 * watches the entries it adds, or announces one that finished at once) and the sidebar badge (which
 * announces the rest when they finish, on any page).
 */
export const mergeNotices = { seenActive: new Set<number>(), watched: new Set<number>(), announced: new Set<number>() }

/** The merge queue, refreshed whenever the main process says it changed. */
export function useMergeQueue(): MergeQueueView | null {
  const [view, setView] = useState<MergeQueueView | null>(null)
  useEffect(() => {
    let live = true
    const load = (): void => {
      window.forge.review
        .queue()
        .then((v) => live && setView(v))
        .catch(() => undefined)
    }
    load()
    const off = window.forge.review.onQueueChanged(load)
    const t = setInterval(load, 15_000)
    return () => {
      live = false
      off()
      clearInterval(t)
    }
  }, [])
  return view
}

export function MergeQueueBadge(props: { onOpen: () => void }): React.JSX.Element | null {
  const q = useMergeQueue()
  const forge = useForge()
  // Forge #339: when a Review-page merge finishes (merged or stopped), say so, whatever page is open.
  useEffect(() => {
    if (!q) return
    for (const e of mergeQueueFinishedSince(q.entries, mergeNotices)) {
      const n = mergeFinishedNotice(e)
      if (n) forge.notify({ ...n, action: { label: 'Show', run: props.onOpen } })
    }
  }, [q])
  if (!q || q.active === 0) return null
  const running = q.entries.filter((e) => e.status === 'running')
  const waiting = q.entries.filter((e) => e.status === 'queued').length
  const now = running.map((e) => `#${e.taskId}`).join(', ')
  const label = running.length ? `Merging ${now}${waiting ? ` · ${waiting} queued` : ''}` : `${waiting} merge${waiting === 1 ? '' : 's'} queued`
  const detail = q.entries
    .filter((e) => e.status === 'running' || e.status === 'queued')
    .map((e) => `#${e.taskId} ${e.taskTitle}: ${e.status === 'running' ? (e.step ?? 'merging') : 'waiting'}`)
    .join('\n')
  return (
    <button type="button" className="queue-badge merge-queue-badge tone-busy" title={detail} onClick={props.onOpen} aria-label={`${label}. Open the merge queue`}>
      <span className="queue-dot" aria-hidden />
      <span className="queue-label">{label}</span>
    </button>
  )
}
