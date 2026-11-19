import { useMemo } from 'react'
import { ASSIGNEES, ASSIGNEE_LABELS } from '@shared/db/model.ts'
import { listBoardProjects } from '@shared/db/board.ts'
import { useForge } from '../store'

/** Project dropdown shared by Board and Timeline (state lives in the store, so both stay in sync). */
export function ProjectFilter(): React.JSX.Element {
  const { tree, projectFilter, setProjectFilter } = useForge()
  const projects = useMemo(() => listBoardProjects(tree), [tree])
  const missing = projectFilter != null && !projects.some((pr) => pr.id === projectFilter)
  return (
    <select
      className="board-project"
      aria-label="Filter by project"
      value={projectFilter ?? ''}
      onChange={(e) => setProjectFilter(e.target.value ? Number(e.target.value) : null)}
    >
      <option value="">All projects</option>
      {projects.map((pr) => (
        <option key={pr.id} value={pr.id}>
          {pr.visionTitle ? `${pr.visionTitle} › ${pr.title}` : pr.title}
        </option>
      ))}
      {missing && <option value={projectFilter}>(project with no open items)</option>}
    </select>
  )
}

/** Everyone / Me / Claude Code / Claude, shared by every page that filters by assignee. */
export function AssigneeFilterToggle(): React.JSX.Element {
  const { assigneeFilter, setAssigneeFilter } = useForge()
  return (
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
  )
}
