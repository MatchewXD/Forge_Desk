import { useMemo, useState } from 'react'
import {
  ASSIGNEES,
  ASSIGNEE_LABELS,
  LEVEL_LABELS,
  STATUS_LABELS,
  type Level
} from '@shared/db/model.ts'
import {
  BOARD_COLUMNS,
  BOARD_LEVELS,
  buildBoard,
  listBoardProjects,
  type BoardCard,
  type BoardColumn
} from '@shared/db/board.ts'
import { useForge } from '../store'
import { indexTree, loadPref, savePref } from '../lib'
import { DetailPanel } from '../components/DetailPanel'
import { DeadlineChip, LevelTag, PriorityDot, ProgressBar, RecurrenceTag } from '../components/Badges'

interface Props {
  today: string
  selectedId: number | null
  onSelect: (id: number | null) => void
  /** "Add sub-item" from the detail panel: continue in the Tasks tree. */
  onAddChild: (id: number) => void
}

type DropTarget = BoardColumn | 'done' | null

const DRAG_TYPE = 'application/x-forge-task'

export function BoardView(p: Props): React.JSX.Element {
  const forge = useForge()
  const { tree, assigneeFilter, setAssigneeFilter } = forge
  const index = useMemo(() => indexTree(tree), [tree])
  const selected = p.selectedId != null ? (index.get(p.selectedId)?.node ?? null) : null

  // Remembered per machine, like the assignee filter.
  const [projectId, setProjectIdState] = useState<number | null>(() => loadPref<number | null>('boardProject', null))
  const [levels, setLevelsState] = useState<Level[]>(() => loadPref<Level[]>('boardLevels', [...BOARD_LEVELS]))
  const setProjectId = (id: number | null): void => {
    setProjectIdState(id)
    savePref('boardProject', id)
  }
  const toggleLevel = (l: Level): void => {
    const next = levels.includes(l) ? levels.filter((x) => x !== l) : [...levels, l]
    setLevelsState(next)
    savePref('boardLevels', next)
  }

  const projects = useMemo(() => listBoardProjects(tree), [tree])
  const board = useMemo(() => buildBoard(tree, { projectId, levels }), [tree, projectId, levels])
  const total = BOARD_COLUMNS.reduce((s, c) => s + board[c].length, 0)
  const cardById = useMemo(() => {
    const m = new Map<number, BoardCard>()
    for (const c of BOARD_COLUMNS) for (const card of board[c]) m.set(card.node.id, card)
    return m
  }, [board])

  const [dragId, setDragId] = useState<number | null>(null)
  const [over, setOver] = useState<DropTarget>(null)

  const drop = (target: Exclude<DropTarget, null>, id: number): void => {
    setDragId(null)
    setOver(null)
    const card = cardById.get(id)
    if (!card) return
    const n = card.node
    if (target === 'done') {
      if (!n.recurrence && card.openDescendants > 0) {
        const ok = window.confirm(`Mark "${n.title}" and its ${card.openDescendants} open sub-item(s) as done?`)
        if (!ok) return
        void forge.complete(n, true)
      } else {
        void forge.complete(n)
      }
    } else if (n.status !== target) {
      void forge.updateTask(n.id, { status: target })
    }
  }

  const dropProps = (target: Exclude<DropTarget, null>) => ({
    onDragOver: (e: React.DragEvent) => {
      if (dragId == null) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      if (over !== target) setOver(target)
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === target ? null : o))
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault()
      const id = Number(e.dataTransfer.getData(DRAG_TYPE)) || dragId
      if (id) drop(target, id)
    }
  })

  const selectedProjectMissing = projectId != null && !projects.some((pr) => pr.id === projectId)

  return (
    <div className="view board-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Board</h1>
            <p className="muted">
              {total} open item{total === 1 ? '' : 's'} · drag a card to change its status
            </p>
          </div>
          <div className="toolbar board-toolbar">
            <select
              className="board-project"
              aria-label="Filter by project"
              value={projectId ?? ''}
              onChange={(e) => setProjectId(e.target.value ? Number(e.target.value) : null)}
            >
              <option value="">All projects</option>
              {projects.map((pr) => (
                <option key={pr.id} value={pr.id}>
                  {pr.visionTitle ? `${pr.visionTitle} › ${pr.title}` : pr.title}
                </option>
              ))}
              {selectedProjectMissing && <option value={projectId}>(project with no open items)</option>}
            </select>
            <div className="segmented" role="group" aria-label="Show levels">
              {BOARD_LEVELS.map((l) => (
                <button
                  key={l}
                  type="button"
                  aria-pressed={levels.includes(l)}
                  className={levels.includes(l) ? 'active' : ''}
                  onClick={() => toggleLevel(l)}
                >
                  {LEVEL_LABELS[l]}s
                </button>
              ))}
            </div>
            <div className="segmented" role="radiogroup" aria-label="Filter by assignee">
              {(['all', ...ASSIGNEES] as const).map((a) => (
                <button
                  key={a}
                  type="button"
                  role="radio"
                  aria-checked={assigneeFilter === a}
                  className={assigneeFilter === a ? 'active' : ''}
                  onClick={() => setAssigneeFilter(a)}
                >
                  {a === 'all' ? 'Everyone' : ASSIGNEE_LABELS[a]}
                </button>
              ))}
            </div>
          </div>
        </header>

        <div className={`board${dragId != null ? ' dragging' : ''}`}>
          {BOARD_COLUMNS.map((col) => (
            <section
              key={col}
              className={`board-col col-${col}${over === col ? ' drop-over' : ''}`}
              aria-label={STATUS_LABELS[col]}
              {...dropProps(col)}
            >
              <h2 className="board-col-title">
                {STATUS_LABELS[col]} <span className="count">{board[col].length}</span>
              </h2>
              <div className="board-cards">
                {board[col].map((card) => (
                  <Card
                    key={card.node.id}
                    card={card}
                    today={p.today}
                    selected={card.node.id === p.selectedId}
                    dragging={card.node.id === dragId}
                    onOpen={() => p.onSelect(card.node.id)}
                    onDragStart={(e) => {
                      e.dataTransfer.setData(DRAG_TYPE, String(card.node.id))
                      e.dataTransfer.effectAllowed = 'move'
                      setDragId(card.node.id)
                    }}
                    onDragEnd={() => {
                      setDragId(null)
                      setOver(null)
                    }}
                  />
                ))}
                {board[col].length === 0 && <div className="board-empty">No items</div>}
              </div>
            </section>
          ))}
          <section
            className={`board-col board-done${over === 'done' ? ' drop-over' : ''}`}
            aria-label="Done: drop a card here to complete it"
            {...dropProps('done')}
          >
            <h2 className="board-col-title">{STATUS_LABELS.done}</h2>
            <div className="board-done-zone">
              <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden>
                <path
                  d="M20 12a8 8 0 11-16 0 8 8 0 0116 0zM8.5 12.5l2.4 2.3 4.6-5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>Drop here to complete</span>
              <span className="muted">Finished items move to Completed</span>
            </div>
          </section>
        </div>
      </div>

      {selected && (
        <DetailPanel
          node={selected}
          index={index}
          onClose={() => p.onSelect(null)}
          onSelect={p.onSelect}
          onAddChild={p.onAddChild}
        />
      )}
    </div>
  )
}

function Card(props: {
  card: BoardCard
  today: string
  selected: boolean
  dragging: boolean
  onOpen: () => void
  onDragStart: (e: React.DragEvent) => void
  onDragEnd: () => void
}): React.JSX.Element {
  const { node: n, path, hasChildren } = props.card
  return (
    <div
      className={`board-card${props.selected ? ' selected' : ''}${props.dragging ? ' is-dragging' : ''}`}
      draggable
      role="button"
      tabIndex={0}
      onClick={props.onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          props.onOpen()
        }
      }}
      onDragStart={props.onDragStart}
      onDragEnd={props.onDragEnd}
    >
      <div className="board-card-top">
        <LevelTag level={n.level} />
        <RecurrenceTag recurrence={n.recurrence} compact />
        <span className="spacer" />
        <PriorityDot priority={n.priority} />
      </div>
      <div className="board-card-title">{n.title}</div>
      {path.length > 0 && (
        <div className="board-card-path" title={path.join(' › ')}>
          {path.join(' › ')}
        </div>
      )}
      {hasChildren && <ProgressBar progress={n.progress} />}
      <div className="board-card-meta">
        <span className={`assignee-tag assignee-${n.assignee}`} title={`Assigned to ${ASSIGNEE_LABELS[n.assignee]}`}>
          {ASSIGNEE_LABELS[n.assignee]}
        </span>
        <span className="spacer" />
        <DeadlineChip deadline={n.deadline} today={props.today} />
      </div>
    </div>
  )
}
