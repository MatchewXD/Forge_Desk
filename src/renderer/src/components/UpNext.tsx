import { useMemo, useState } from 'react'
import type { Task } from '@shared/db/model.ts'
import { UP_NEXT_VISIBLE, type UpNextItem } from '@shared/db/up-next.ts'
import { useForge } from '../store'
import { indexTree } from '../lib'
import { CheckButton, DeadlineChip, LevelTag } from './Badges'
import { TimerButton } from './Timer'

const StarIcon = (props: { filled: boolean }): React.JSX.Element => (
  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
    <path
      d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z"
      fill={props.filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinejoin="round"
    />
  </svg>
)

/**
 * "Add to Up Next" / "Remove from Up Next" toggle for rows, cards and the detail panel. Shows on
 * hover like the timer button, and stays visible while the item is in Up Next. Nothing for done items.
 */
export function UpNextToggle(props: { task: { id: number; title: string; status: string }; large?: boolean }): React.JSX.Element | null {
  const forge = useForge()
  if (props.task.status === 'done') return null
  const inList = forge.upNextIds.has(props.task.id)
  const pos = inList ? forge.upNext.findIndex((i) => i.id === props.task.id) : -1
  const title = inList ? `In Up Next${pos === 0 ? ' (Now)' : ` (#${pos + 1})`}: click to remove` : 'Add to Up Next (U)'
  return (
    <button
      type="button"
      className={`upnext-btn${inList ? ' active' : ''}${props.large ? ' large' : ''}`}
      title={title}
      aria-label={inList ? `Remove “${props.task.title}” from Up Next` : `Add “${props.task.title}” to Up Next`}
      aria-pressed={inList}
      draggable={false}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        void (inList ? forge.removeFromUpNext(props.task) : forge.addToUpNext(props.task))
      }}
    >
      <StarIcon filled={inList} />
      {props.large && <span>{inList ? (pos === 0 ? 'Now in Up Next' : `Up Next #${pos + 1}`) : 'Add to Up Next'}</span>}
    </button>
  )
}

/**
 * Complete an Up Next item like the tree's checkbox does: a parent with open sub-items asks before
 * cascading. Completing removes it from Up Next (rule in TaskRepository), so the next one becomes Now.
 */
export function useCompleteUpNext(): (t: Task) => void {
  const forge = useForge()
  const index = useMemo(() => indexTree(forge.tree), [forge.tree])
  return (t) => {
    const node = index.get(t.id)?.node
    const open = node ? node.leafCount - node.leafDone : 0
    if (!t.recurrence && node && node.children.length > 0 && open > 0) {
      if (!window.confirm(`Mark "${t.title}" and its ${open} open sub-item(s) as done?`)) return
      void forge.complete(t, true)
    } else {
      void forge.complete(t)
    }
  }
}

/**
 * The Up Next card at the top of the Brief and Today: Now (with one-click timer and done), then the
 * next few. Calm by default: UP_NEXT_VISIBLE items, "Show more" for the rest.
 */
export function UpNextCard(props: { today: string; onOpenTask: (id: number) => void; onOpenPage: () => void }): React.JSX.Element {
  const forge = useForge()
  const [showAll, setShowAll] = useState(false)
  const complete = useCompleteUpNext()
  const items = forge.upNext
  const [now, ...rest] = items
  const visibleRest = showAll ? rest : rest.slice(0, UP_NEXT_VISIBLE - 1)
  const hidden = rest.length - visibleRest.length
  return (
    <section className="upnext-card">
      <header className="upnext-card-head">
        <h2 className="section-title">
          Up Next <span className="count">{items.length}</span>
        </h2>
        <span className="spacer" />
        <button type="button" className="btn ghost small" onClick={props.onOpenPage} title="Reorder, plan and edit the list">
          {items.length ? 'Open ›' : 'Plan ›'}
        </button>
      </header>
      {!now ? (
        <p className="muted upnext-empty">
          Nothing picked yet. Choose a handful of things to do next (the ☆ on any row, or Plan) and just follow the list.
        </p>
      ) : (
        <>
          <div className="upnext-now" onClick={() => props.onOpenTask(now.id)} title="Open in Tasks">
            <span className="upnext-now-label">Now</span>
            <CheckButton checked={false} onToggle={() => complete(now)} title="Done: the next one becomes Now" />
            <div className="today-main">
              <div className="today-title">{now.title}</div>
              {now.path.length > 0 && <div className="today-path">{now.path.join(' › ')}</div>}
            </div>
            <DeadlineChip deadline={now.deadline} today={props.today} />
            <TimerButton task={now} large />
          </div>
          {visibleRest.map((t) => (
            <UpNextRow key={t.id} item={t} today={props.today} onOpen={props.onOpenTask} onComplete={complete} />
          ))}
          {rest.length > UP_NEXT_VISIBLE - 1 && (
            <button type="button" className="link-btn upnext-more" onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show less' : `Show ${hidden} more`}
            </button>
          )}
        </>
      )}
    </section>
  )
}

function UpNextRow(props: {
  item: UpNextItem
  today: string
  onOpen: (id: number) => void
  onComplete: (t: Task) => void
}): React.JSX.Element {
  const { item: t } = props
  const forge = useForge()
  return (
    <div className="today-row upnext-row" onClick={() => props.onOpen(t.id)} title="Open in Tasks">
      <span className="upnext-pos">{t.position + 1}</span>
      <CheckButton checked={false} onToggle={() => props.onComplete(t)} />
      <div className="today-main">
        <div className="today-title">{t.title}</div>
        {t.path.length > 0 && <div className="today-path">{t.path.join(' › ')}</div>}
      </div>
      <DeadlineChip deadline={t.deadline} today={props.today} />
      <LevelTag level={t.level} />
      <TimerButton task={t} />
      <button
        type="button"
        className="upnext-remove"
        title="Remove from Up Next"
        aria-label={`Remove “${t.title}” from Up Next`}
        onClick={(e) => {
          e.stopPropagation()
          void forge.removeFromUpNext(t)
        }}
      >
        ×
      </button>
    </div>
  )
}
