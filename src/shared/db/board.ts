// Kanban board model: which items appear as cards, in which column, in what order.
// Pure module (types + functions over an already-loaded tree): safe to import from the renderer.
import { PRIORITIES, type Level, type Status, type TaskNode } from './model.ts'

/** Board columns, left to right. Done items are not shown (they live in the Completed archive). */
export const BOARD_COLUMNS = ['todo', 'in_progress', 'review', 'blocked'] as const
export type BoardColumn = (typeof BOARD_COLUMNS)[number]

/** Levels that can appear as cards (visions and projects are containers, not work items). */
export const BOARD_LEVELS = ['milestone', 'task', 'microtask'] as const satisfies readonly Level[]
export type BoardLevel = (typeof BOARD_LEVELS)[number]

export interface BoardCard {
  node: TaskNode
  /** Ancestor titles below the vision, root first (e.g. Project › Milestone) */
  path: string[]
  /** The project this card sits under, if any */
  projectId: number | null
  /** True when the item has sub-items in the full tree (show a progress bar) */
  hasChildren: boolean
  /** Open sub-items in the full tree (completing the card cascades to these) */
  openDescendants: number
}

export interface BoardOptions {
  /** Only cards under this project (null/undefined = all projects) */
  projectId?: number | null
  /** Levels to show (default: all board levels) */
  levels?: readonly Level[]
}

export interface BoardProject {
  id: number
  title: string
  visionTitle: string | null
}

export type Board = Record<BoardColumn, BoardCard[]>

/**
 * Whether a node has children in the full tree. Works on pruned (filtered) trees too, because
 * leafCount/leafDone are computed before pruning: a leaf always has leafCount 1 and leafDone 0
 * unless it is itself done.
 */
export function hasSubItems(n: TaskNode): boolean {
  return n.children.length > 0 || n.leafCount > 1 || (n.leafDone > 0 && n.status !== 'done')
}

/** Higher priority first, then earliest deadline (none last), then sort order, then id. */
export function compareBoardCards(a: TaskNode, b: TaskNode): number {
  const pa = PRIORITIES.indexOf(a.priority)
  const pb = PRIORITIES.indexOf(b.priority)
  if (pa !== pb) return pb - pa
  if (a.deadline !== b.deadline) {
    if (a.deadline == null) return 1
    if (b.deadline == null) return -1
    return a.deadline < b.deadline ? -1 : 1
  }
  return a.sortOrder - b.sortOrder || a.id - b.id
}

export function isBoardColumn(status: Status): status is BoardColumn {
  return (BOARD_COLUMNS as readonly Status[]).includes(status)
}

/**
 * Group an active tree (getTree({ view: 'active', assignee? })) into board columns.
 * Context nodes (shown only to keep the hierarchy) and done items never become cards.
 */
export function buildBoard(tree: TaskNode[], opts: BoardOptions = {}): Board {
  const levels = opts.levels ?? BOARD_LEVELS
  const board: Board = { todo: [], in_progress: [], review: [], blocked: [] }
  const walk = (nodes: TaskNode[], ancestors: TaskNode[], projectId: number | null): void => {
    for (const n of nodes) {
      const pid = n.level === 'project' ? n.id : projectId
      const inProject = opts.projectId == null || pid === opts.projectId
      if (inProject && !n.isContext && isBoardColumn(n.status) && levels.includes(n.level)) {
        const sub = hasSubItems(n)
        board[n.status].push({
          node: n,
          path: ancestors.filter((a) => a.level !== 'vision').map((a) => a.title),
          projectId: pid,
          hasChildren: sub,
          openDescendants: sub ? n.leafCount - n.leafDone : 0
        })
      }
      walk(n.children, [...ancestors, n], pid)
    }
  }
  walk(tree, [], null)
  for (const col of BOARD_COLUMNS) board[col].sort((a, b) => compareBoardCards(a.node, b.node))
  return board
}

/** Projects in a tree (in tree order), for the board's project filter. */
export function listBoardProjects(tree: TaskNode[]): BoardProject[] {
  const out: BoardProject[] = []
  const walk = (nodes: TaskNode[], vision: TaskNode | null): void => {
    for (const n of nodes) {
      if (n.level === 'project') out.push({ id: n.id, title: n.title, visionTitle: vision?.title ?? null })
      else walk(n.children, n.level === 'vision' ? n : vision)
    }
  }
  walk(tree, null)
  return out
}
