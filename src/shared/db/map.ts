// Map page model (Forge #177): the task tree as cards on a pannable, zoomable canvas, connected
// parent → child. Pure module (types + functions over an already-loaded tree): safe to import from
// the renderer. Layout is a simple tidy tree: leaves are placed one after another along the
// "breadth" axis, each parent is centred over its children, and depth runs down (top-down tree) or
// right (left-to-right mind map).
import type { TaskNode } from './model.ts'

export const MAP_LAYOUTS = ['down', 'right'] as const
export type MapLayout = (typeof MAP_LAYOUTS)[number]

export const MAP_LAYOUT_LABELS: Record<MapLayout, string> = {
  down: 'Top-down tree',
  right: 'Mind map'
}

/** Card size in world units (CSS pixels at zoom 1). */
export const MAP_CARD_WIDTH = 220
export const MAP_CARD_HEIGHT = 96

/** Gaps between siblings and between levels, per layout. */
export const MAP_GAPS: Record<MapLayout, { sibling: number; level: number; root: number }> = {
  down: { sibling: 24, level: 64, root: 72 },
  right: { sibling: 14, level: 80, root: 48 }
}

export const MAP_MIN_ZOOM = 0.08
export const MAP_MAX_ZOOM = 2.5

export interface MapOptions {
  layout?: MapLayout
  /** Only this project (and its vision, as the root) — null/undefined = everything */
  projectId?: number | null
  /** Keep done items (shown faded). Off: done items are left out unless open items sit under them. */
  showDone?: boolean
  /** Items whose children are hidden */
  collapsed?: ReadonlySet<number>
  /** Up Next ids in order (index 0 = Now) */
  upNext?: readonly number[]
  /** Dim everything that isn't an Up Next item or on the path to one */
  upNextOnly?: boolean
}

export interface MapNode {
  id: number
  node: TaskNode
  parentId: number | null
  depth: number
  /** Top-left corner in world units */
  x: number
  y: number
  width: number
  height: number
  /** Children in the filtered tree (also when collapsed) */
  childCount: number
  /** Descendants hidden because this node is collapsed (0 when expanded) */
  hiddenCount: number
  collapsed: boolean
  /** Done, or only shown as context for its descendants */
  faded: boolean
  /** Position in Up Next (0 = Now), null when not in it */
  upNext: number | null
  /** Up Next items hidden inside this collapsed branch */
  upNextInside: number
  /** "Up Next only" is on and this node isn't an Up Next item or on the path to one */
  dim: boolean
}

export interface MapEdge {
  from: number
  to: number
  /** Start (parent side) and end (child side) points */
  x1: number
  y1: number
  x2: number
  y2: number
  dim: boolean
}

export interface MapRect {
  x: number
  y: number
  width: number
  height: number
}

export interface MapModel {
  layout: MapLayout
  /** In tree order (parents before children) */
  nodes: MapNode[]
  edges: MapEdge[]
  byId: Map<number, MapNode>
  /** Bounding box of every card (zero-size at 0,0 when empty) */
  bounds: MapRect
}

/** Pan/zoom: a world point p is drawn at (p.x * zoom + x, p.y * zoom + y) on screen. */
export interface MapViewport {
  x: number
  y: number
  zoom: number
}

/**
 * The tree the map draws: limited to one project (its vision kept as the root), and without done
 * items unless `showDone`. A done item with open items under it stays, faded, so the hierarchy holds.
 */
export function prepareMapTree(tree: TaskNode[], opts: Pick<MapOptions, 'projectId' | 'showDone'> = {}): TaskNode[] {
  const keepDone = !!opts.showDone
  const prune = (nodes: TaskNode[]): TaskNode[] => {
    const out: TaskNode[] = []
    for (const n of nodes) {
      const children = prune(n.children)
      if (!keepDone && n.status === 'done' && children.length === 0) continue
      out.push(children === n.children ? n : { ...n, children })
    }
    return out
  }
  let roots = tree
  if (opts.projectId != null) {
    const pid = opts.projectId
    const pick = (nodes: TaskNode[]): TaskNode[] => {
      const out: TaskNode[] = []
      for (const n of nodes) {
        if (n.id === pid) out.push(n)
        else if (n.level === 'vision') {
          const kids = pick(n.children)
          if (kids.length) out.push({ ...n, children: kids, isContext: n.isContext })
        }
      }
      return out
    }
    roots = pick(tree)
  }
  return prune(roots)
}

function countAll(n: TaskNode): number {
  return n.children.reduce((s, c) => s + 1 + countAll(c), 0)
}

/** Ids of every node on the path to an Up Next item (the items themselves included). */
function upNextPaths(roots: TaskNode[], ids: ReadonlySet<number>): Set<number> {
  const keep = new Set<number>()
  const walk = (n: TaskNode): boolean => {
    let hit = ids.has(n.id)
    for (const c of n.children) if (walk(c)) hit = true
    if (hit) keep.add(n.id)
    return hit
  }
  for (const r of roots) walk(r)
  return keep
}

/** Lay out a tree (already passed through prepareMapTree, or not: it is called here). */
export function buildMap(tree: TaskNode[], opts: MapOptions = {}): MapModel {
  const layout = opts.layout ?? 'down'
  const roots = prepareMapTree(tree, opts)
  const collapsed = opts.collapsed ?? new Set<number>()
  const upNextPos = new Map<number, number>()
  ;(opts.upNext ?? []).forEach((id, i) => upNextPos.set(id, i))
  const onPath = opts.upNextOnly ? upNextPaths(roots, new Set(upNextPos.keys())) : null

  const gaps = MAP_GAPS[layout]
  const W = MAP_CARD_WIDTH
  const H = MAP_CARD_HEIGHT
  const breadthSize = layout === 'down' ? W : H
  const depthStep = (layout === 'down' ? H : W) + gaps.level

  const nodes: MapNode[] = []
  const byId = new Map<number, MapNode>()
  let cursor = 0 // next free breadth position

  // Returns the breadth-axis centre of the placed node.
  const place = (n: TaskNode, parentId: number | null, depth: number): number => {
    const isCollapsed = collapsed.has(n.id) && n.children.length > 0
    let inside = 0
    if (isCollapsed) {
      const count = (c: TaskNode): void => {
        if (upNextPos.has(c.id)) inside++
        c.children.forEach(count)
      }
      n.children.forEach(count)
    }
    const mn: MapNode = {
      id: n.id,
      node: n,
      parentId,
      depth,
      x: 0,
      y: 0,
      width: W,
      height: H,
      childCount: n.children.length,
      hiddenCount: isCollapsed ? countAll(n) : 0,
      collapsed: isCollapsed,
      faded: n.status === 'done' || !!n.isContext,
      upNext: upNextPos.get(n.id) ?? null,
      upNextInside: inside,
      dim: onPath != null && !onPath.has(n.id)
    }
    nodes.push(mn)
    byId.set(n.id, mn)
    let centre: number
    if (isCollapsed || n.children.length === 0) {
      centre = cursor + breadthSize / 2
      cursor += breadthSize + gaps.sibling
    } else {
      const centres = n.children.map((c) => place(c, n.id, depth + 1))
      centre = (centres[0] + centres[centres.length - 1]) / 2
    }
    const b = centre - breadthSize / 2
    const d = depth * depthStep
    if (layout === 'down') {
      mn.x = b
      mn.y = d
    } else {
      mn.x = d
      mn.y = b
    }
    return centre
  }

  roots.forEach((r, i) => {
    if (i > 0) cursor += gaps.root - gaps.sibling
    place(r, null, 0)
  })

  const edges: MapEdge[] = []
  for (const mn of nodes) {
    if (mn.parentId == null) continue
    const p = byId.get(mn.parentId)!
    const e: MapEdge =
      layout === 'down'
        ? { from: p.id, to: mn.id, x1: p.x + W / 2, y1: p.y + H, x2: mn.x + W / 2, y2: mn.y, dim: mn.dim }
        : { from: p.id, to: mn.id, x1: p.x + W, y1: p.y + H / 2, x2: mn.x, y2: mn.y + H / 2, dim: mn.dim }
    edges.push(e)
  }

  return { layout, nodes, edges, byId, bounds: boundsOf(nodes) }
}

function boundsOf(nodes: readonly MapNode[]): MapRect {
  if (nodes.length === 0) return { x: 0, y: 0, width: 0, height: 0 }
  let x1 = Infinity
  let y1 = Infinity
  let x2 = -Infinity
  let y2 = -Infinity
  for (const n of nodes) {
    x1 = Math.min(x1, n.x)
    y1 = Math.min(y1, n.y)
    x2 = Math.max(x2, n.x + n.width)
    y2 = Math.max(y2, n.y + n.height)
  }
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }
}

/** Bounding box of a node and everything drawn under it (for "zoom into this branch"). */
export function branchBounds(map: MapModel, id: number): MapRect | null {
  const root = map.byId.get(id)
  if (!root) return null
  const inBranch = new Set<number>([id])
  const picked: MapNode[] = [root]
  for (const n of map.nodes) {
    if (n.parentId != null && inBranch.has(n.parentId)) {
      inBranch.add(n.id)
      picked.push(n)
    }
  }
  return boundsOf(picked)
}

export function clampZoom(zoom: number): number {
  return Math.min(MAP_MAX_ZOOM, Math.max(MAP_MIN_ZOOM, zoom))
}

/** Viewport that fits `rect` into a screen of the given size with some padding (zoom capped at 1.2). */
export function fitRect(rect: MapRect, screenW: number, screenH: number, padding = 40, maxZoom = 1.2): MapViewport {
  if (rect.width <= 0 || rect.height <= 0 || screenW <= 0 || screenH <= 0) return { x: padding, y: padding, zoom: 1 }
  const zoom = clampZoom(
    Math.min(maxZoom, (screenW - padding * 2) / rect.width, (screenH - padding * 2) / rect.height)
  )
  return {
    zoom,
    x: (screenW - rect.width * zoom) / 2 - rect.x * zoom,
    y: (screenH - rect.height * zoom) / 2 - rect.y * zoom
  }
}

/** Zoom by `factor` keeping the screen point (px, py) still. */
export function zoomAt(v: MapViewport, factor: number, px: number, py: number): MapViewport {
  const zoom = clampZoom(v.zoom * factor)
  const k = zoom / v.zoom
  return { zoom, x: px - (px - v.x) * k, y: py - (py - v.y) * k }
}

/** The world rectangle a screen of the given size shows. */
export function worldRect(v: MapViewport, screenW: number, screenH: number): MapRect {
  return { x: -v.x / v.zoom, y: -v.y / v.zoom, width: screenW / v.zoom, height: screenH / v.zoom }
}

function overlaps(a: MapRect, b: MapRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/**
 * Only what's on screen (plus `margin` world units around it), so hundreds of items stay fast:
 * cards whose box overlaps the area, and edges whose bounding box does.
 */
export function visibleInRect(map: MapModel, area: MapRect, margin = 0): { nodes: MapNode[]; edges: MapEdge[] } {
  const r = { x: area.x - margin, y: area.y - margin, width: area.width + margin * 2, height: area.height + margin * 2 }
  const nodes = map.nodes.filter((n) => overlaps(r, n))
  const edges = map.edges.filter((e) =>
    overlaps(r, {
      x: Math.min(e.x1, e.x2),
      y: Math.min(e.y1, e.y2),
      width: Math.abs(e.x2 - e.x1) + 1,
      height: Math.abs(e.y2 - e.y1) + 1
    })
  )
  return { nodes, edges }
}

/** SVG path for an edge: a smooth S-curve leaving the parent and entering the child square-on. */
export function edgePath(e: MapEdge, layout: MapLayout): string {
  if (layout === 'down') {
    const my = (e.y1 + e.y2) / 2
    return `M${e.x1},${e.y1} C${e.x1},${my} ${e.x2},${my} ${e.x2},${e.y2}`
  }
  const mx = (e.x1 + e.x2) / 2
  return `M${e.x1},${e.y1} C${mx},${e.y1} ${mx},${e.y2} ${e.x2},${e.y2}`
}

/** Default collapsed set for a first visit: milestones folded, so the map opens on the big picture. */
export function defaultMapCollapsed(tree: TaskNode[]): Set<number> {
  const out = new Set<number>()
  const walk = (nodes: TaskNode[]): void => {
    for (const n of nodes) {
      if (n.level === 'milestone' && n.children.length) out.add(n.id)
      else walk(n.children)
    }
  }
  walk(tree)
  return out
}
