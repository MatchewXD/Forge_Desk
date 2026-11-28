// The merge queue indicator (Forge #325): sidebar line while merges are queued / running; click opens
// the Review page (its "Merge queue" list has Cancel and the results).
import { useEffect, useState } from 'react'
import type { MergeQueueView } from '@shared/review/model.ts'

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
