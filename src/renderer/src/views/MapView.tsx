import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LEVEL_LABELS, STATUS_LABELS, type TaskNode } from '@shared/db/model.ts'
import {
  MAP_LAYOUTS,
  MAP_LAYOUT_LABELS,
  branchBounds,
  buildMap,
  defaultMapCollapsed,
  edgePath,
  fitRect,
  visibleInRect,
  worldRect,
  zoomAt,
  type MapLayout,
  type MapModel,
  type MapNode,
  type MapViewport
} from '@shared/db/map.ts'
import { useForge } from '../store'
import { indexTree, loadPref, pct, savePref } from '../lib'
import { DetailPanel } from '../components/DetailPanel'
import { AssigneeFilterToggle, ProjectFilter } from '../components/ViewFilters'
import { DeadlineChip, PriorityDot } from '../components/Badges'
import { UpNextToggle } from '../components/UpNext'
import { downloadBlob, renderMapPng } from '../map-export'

interface Props {
  today: string
  selectedId: number | null
  onSelect: (id: number | null) => void
  /** "Add sub-item" from the detail panel: continue in the Tasks tree. */
  onAddChild: (id: number) => void
}

/** Below this zoom cards show only their title (cheaper to draw, readable when far out). */
const LOD_ZOOM = 0.45
/** Extra world units rendered around the screen so panning doesn't show cards popping in. */
const RENDER_MARGIN = 300

export function MapView(p: Props): React.JSX.Element {
  const forge = useForge()
  const { projectFilter, assigneeFilter, version } = forge

  // Remembered per machine.
  const [layout, setLayoutState] = useState<MapLayout>(() => {
    const l = loadPref<string>('mapLayout', 'down')
    return (MAP_LAYOUTS as readonly string[]).includes(l) ? (l as MapLayout) : 'down'
  })
  const [showDone, setShowDoneState] = useState<boolean>(() => loadPref('mapShowDone', false))
  const [upNextOnly, setUpNextOnlyState] = useState<boolean>(() => loadPref('mapUpNextOnly', false))
  const [collapsed, setCollapsedState] = useState<Set<number>>(() => {
    const saved = loadPref<number[] | null>('mapCollapsed', null)
    return saved ? new Set(saved) : defaultMapCollapsed(forge.tree)
  })
  const setCollapsed = (next: Set<number>): void => {
    setCollapsedState(next)
    savePref('mapCollapsed', [...next])
  }

  // Done items aren't in the store's (active) tree, so "Show done" reads the full tree, live.
  const [fullTree, setFullTree] = useState<TaskNode[] | null>(null)
  useEffect(() => {
    if (!showDone) {
      setFullTree(null)
      return
    }
    let live = true
    window.forge
      .getTree({ view: 'all', assignee: assigneeFilter === 'all' ? undefined : assigneeFilter })
      .then((t) => live && setFullTree(t))
      .catch((e: unknown) => console.error('map tree load failed', e))
    return () => {
      live = false
    }
  }, [showDone, assigneeFilter, version])
  const tree = showDone && fullTree ? fullTree : forge.tree

  const index = useMemo(() => indexTree(tree), [tree])
  const selected = p.selectedId != null ? (index.get(p.selectedId)?.node ?? null) : null
  const upNextIds = useMemo(() => forge.upNext.map((i) => i.id), [forge.upNext])

  const map = useMemo(
    () => buildMap(tree, { layout, projectId: projectFilter, showDone, collapsed, upNext: upNextIds, upNextOnly }),
    [tree, layout, projectFilter, showDone, collapsed, upNextIds, upNextOnly]
  )

  // ---- viewport (pan / zoom), remembered per layout ----
  const stageRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [view, setViewState] = useState<MapViewport | null>(() => loadPref<MapViewport | null>(`mapView:${layout}`, null))
  const [animating, setAnimating] = useState(false)
  const viewRef = useRef(view)
  viewRef.current = view
  const setView = useCallback((v: MapViewport, animate = false): void => {
    setViewState(v)
    if (animate) {
      setAnimating(true)
      window.setTimeout(() => setAnimating(false), 260)
    }
  }, [])

  // Save the viewport a moment after it stops changing.
  useEffect(() => {
    if (!view) return
    const t = window.setTimeout(() => savePref(`mapView:${layout}`, view), 300)
    return () => window.clearTimeout(t)
  }, [view, layout])

  useLayoutEffect(() => {
    const el = stageRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    setSize({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])

  const fit = useCallback(
    (m: MapModel = map, animate = true): void => {
      if (size.w === 0) return
      setView(fitRect(m.bounds, size.w, size.h), animate)
    },
    [map, size, setView]
  )

  // First visit (or first time in this layout): fit everything.
  useEffect(() => {
    if (view == null && size.w > 0) fit(map, false)
  }, [view, size.w, map, fit])

  const setLayout = (l: MapLayout): void => {
    setLayoutState(l)
    savePref('mapLayout', l)
    setViewState(loadPref<MapViewport | null>(`mapView:${l}`, null))
  }
  const setShowDone = (v: boolean): void => {
    setShowDoneState(v)
    savePref('mapShowDone', v)
  }
  const setUpNextOnly = (v: boolean): void => {
    setUpNextOnlyState(v)
    savePref('mapUpNextOnly', v)
  }

  const toggleCollapsed = (id: number): void => {
    const next = new Set(collapsed)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setCollapsed(next)
  }

  /** Double-click: open the branch if it's folded, then fit it to the screen. */
  const zoomToBranch = (id: number): void => {
    let m = map
    if (collapsed.has(id)) {
      const next = new Set(collapsed)
      next.delete(id)
      setCollapsed(next)
      m = buildMap(tree, { layout, projectId: projectFilter, showDone, collapsed: next, upNext: upNextIds, upNextOnly })
    }
    const r = branchBounds(m, id)
    if (r && size.w > 0) setView(fitRect(r, size.w, size.h, 60, 1.5), true)
  }

  const zoomBy = (factor: number): void => {
    const v = viewRef.current
    if (v) setView(zoomAt(v, factor, size.w / 2, size.h / 2), true)
  }

  // Wheel zooms around the pointer (must be a non-passive listener to stop the page scrolling).
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const v = viewRef.current
      if (!v) return
      const rect = el.getBoundingClientRect()
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))
      setViewState(zoomAt(v, factor, e.clientX - rect.left, e.clientY - rect.top))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // Drag anywhere (cards too) to pan. A press that doesn't move is a click.
  const moved = useRef(false)
  const onPointerDown = (e: React.PointerEvent): void => {
    if (e.button !== 0 && e.button !== 1) return
    const start = viewRef.current
    if (!start) return
    const sx = e.clientX
    const sy = e.clientY
    moved.current = false
    const onMove = (ev: PointerEvent): void => {
      const dx = ev.clientX - sx
      const dy = ev.clientY - sy
      if (!moved.current && Math.hypot(dx, dy) < 4) return
      moved.current = true
      setViewState({ ...start, x: start.x + dx, y: start.y + dy })
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  // Keyboard: F = fit, + / - = zoom (not while typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const el = e.target as HTMLElement | null
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return
      if (e.key === 'f' || e.key === 'F') fit()
      else if (e.key === '+' || e.key === '=') zoomBy(1.25)
      else if (e.key === '-' || e.key === '_') zoomBy(0.8)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const [exporting, setExporting] = useState(false)
  const exportPng = async (): Promise<void> => {
    if (!view) return
    setExporting(true)
    try {
      const blob = await renderMapPng(map, view, size.w, size.h, p.today)
      downloadBlob(blob, `forge-desk-map-${p.today}.png`)
    } catch (e) {
      forge.notify({ kind: 'error', text: `Couldn't export the map: ${(e as Error).message}` })
    } finally {
      setExporting(false)
    }
  }

  const v = view ?? { x: 0, y: 0, zoom: 1 }
  const visible = useMemo(
    () => visibleInRect(map, worldRect(v, size.w, size.h), RENDER_MARGIN / Math.max(v.zoom, 0.2)),
    [map, v.x, v.y, v.zoom, size.w, size.h]
  )
  const lod = v.zoom < LOD_ZOOM
  const b = map.bounds

  return (
    <div className="view map-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Map</h1>
            <p className="muted">
              {map.nodes.length} item{map.nodes.length === 1 ? '' : 's'} on the map · drag to pan, scroll to zoom,
              double-click a card to zoom into its branch
            </p>
          </div>
          <div className="toolbar map-toolbar">
            <ProjectFilter />
            <AssigneeFilterToggle />
            <div className="segmented" role="radiogroup" aria-label="Layout">
              {MAP_LAYOUTS.map((l) => (
                <button
                  key={l}
                  type="button"
                  role="radio"
                  aria-checked={layout === l}
                  className={layout === l ? 'active' : ''}
                  onClick={() => setLayout(l)}
                >
                  {MAP_LAYOUT_LABELS[l]}
                </button>
              ))}
            </div>
            <div className="segmented" role="group" aria-label="Show">
              <button
                type="button"
                aria-pressed={showDone}
                className={showDone ? 'active' : ''}
                onClick={() => setShowDone(!showDone)}
                title="Show done items, faded"
              >
                Show done
              </button>
              <button
                type="button"
                aria-pressed={upNextOnly}
                className={upNextOnly ? 'active' : ''}
                onClick={() => setUpNextOnly(!upNextOnly)}
                title="Highlight Up Next items and the branches they sit in"
              >
                Up Next only
              </button>
            </div>
          </div>
        </header>

        <div
          ref={stageRef}
          className={`map-stage layout-${map.layout}${animating ? ' animating' : ''}`}
          onPointerDown={onPointerDown}
          onClick={(e) => {
            if (!moved.current && e.target === e.currentTarget) p.onSelect(null)
          }}
        >
          {map.nodes.length === 0 ? (
            <div className="map-empty">Nothing to show. Try another project, assignee or Show done.</div>
          ) : (
            <div
              className="map-world"
              style={{ transform: `translate(${v.x}px, ${v.y}px) scale(${v.zoom})` }}
            >
              <svg
                className="map-edges"
                style={{ left: b.x - 20, top: b.y - 20, width: b.width + 40, height: b.height + 40 }}
                viewBox={`${b.x - 20} ${b.y - 20} ${b.width + 40} ${b.height + 40}`}
                aria-hidden
              >
                {visible.edges.map((e) => (
                  <path key={`${e.from}-${e.to}`} d={edgePath(e, map.layout)} className={e.dim ? 'dim' : ''} />
                ))}
              </svg>
              {visible.nodes.map((n) => (
                <MapCard
                  key={n.id}
                  n={n}
                  today={p.today}
                  lod={lod}
                  selected={n.id === p.selectedId}
                  onOpen={() => {
                    if (!moved.current) p.onSelect(n.id)
                  }}
                  onToggle={() => toggleCollapsed(n.id)}
                  onZoom={() => zoomToBranch(n.id)}
                />
              ))}
            </div>
          )}

          <div className="map-controls" onPointerDown={(e) => e.stopPropagation()}>
            <button type="button" className="btn small" onClick={() => zoomBy(1.25)} title="Zoom in (+)">
              +
            </button>
            <button type="button" className="btn small" onClick={() => zoomBy(0.8)} title="Zoom out (−)">
              −
            </button>
            <span className="map-zoom">{Math.round(v.zoom * 100)}%</span>
            <button type="button" className="btn small" onClick={() => fit()} title="Fit to screen (F)">
              Fit
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => setCollapsed(new Set())}
              title="Expand every branch"
            >
              Expand all
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => setCollapsed(defaultMapCollapsed(tree))}
              title="Fold every milestone"
            >
              Collapse
            </button>
            <button
              type="button"
              className="btn small"
              disabled={exporting || map.nodes.length === 0}
              onClick={() => void exportPng()}
              title="Save the current view as a PNG image"
            >
              Export PNG
            </button>
          </div>

          {map.nodes.length > 0 && size.w > 0 && (
            <Minimap map={map} view={v} screenW={size.w} screenH={size.h} onCenter={(x, y) => setViewState({ ...v, x: size.w / 2 - x * v.zoom, y: size.h / 2 - y * v.zoom })} />
          )}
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

function ProgressRing({ progress }: { progress: number }): React.JSX.Element {
  const r = 9
  const c = 2 * Math.PI * r
  return (
    <span className="map-ring" title={`${pct(progress)} done`}>
      <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden>
        <circle cx="12" cy="12" r={r} className="track" />
        <circle
          cx="12"
          cy="12"
          r={r}
          className={`fill${progress >= 1 ? ' complete' : ''}`}
          strokeDasharray={`${c * progress} ${c}`}
          transform="rotate(-90 12 12)"
        />
      </svg>
      <span>{Math.round(progress * 100)}</span>
    </span>
  )
}

function MapCard(props: {
  n: MapNode
  today: string
  lod: boolean
  selected: boolean
  onOpen: () => void
  onToggle: () => void
  onZoom: () => void
}): React.JSX.Element {
  const { n } = props
  const t = n.node
  const cls = [
    'map-card',
    `status-edge-${t.status}`,
    props.selected ? 'selected' : '',
    n.faded ? 'faded' : '',
    n.dim ? 'dim' : '',
    n.upNext != null || n.upNextInside > 0 ? 'in-upnext' : '',
    props.lod ? 'lod' : ''
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div
      className={cls}
      style={{ left: n.x, top: n.y, width: n.width, height: n.height }}
      role="button"
      tabIndex={0}
      aria-label={`${LEVEL_LABELS[t.level]}: ${t.title}`}
      onClick={props.onOpen}
      onDoubleClick={(e) => {
        e.stopPropagation()
        props.onZoom()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          props.onOpen()
        }
      }}
    >
      {props.lod ? (
        <div className="map-card-lod-title">{t.title}</div>
      ) : (
        <>
          <div className="map-card-top">
            <span className={`map-level level-${t.level}`}>{LEVEL_LABELS[t.level]}</span>
            {n.upNext != null && (
              <span className="map-upnext" title={n.upNext === 0 ? 'Up Next: Now' : `Up Next #${n.upNext + 1}`}>
                ★ {n.upNext === 0 ? 'Now' : `#${n.upNext + 1}`}
              </span>
            )}
            {n.upNext == null && n.upNextInside > 0 && (
              <span className="map-upnext inside" title="Up Next items inside this folded branch">
                ★ {n.upNextInside} inside
              </span>
            )}
            <span className="spacer" />
            <PriorityDot priority={t.priority} />
            {!t.isContext && t.status !== 'done' && <UpNextToggle task={t} />}
          </div>
          <div className="map-card-title" title={t.title}>
            {t.title}
          </div>
          <div className="map-card-meta">
            <span className={`map-status status-${t.status}`}>{STATUS_LABELS[t.status]}</span>
            <DeadlineChip deadline={t.deadline} today={props.today} done={t.status === 'done'} />
            <span className="spacer" />
            {n.childCount > 0 && <ProgressRing progress={t.progress} />}
          </div>
        </>
      )}
      {n.childCount > 0 && (
        <button
          type="button"
          className={`map-toggle${n.collapsed ? ' collapsed' : ''}`}
          title={n.collapsed ? `Show ${n.hiddenCount} hidden item${n.hiddenCount === 1 ? '' : 's'}` : 'Collapse this branch'}
          aria-expanded={!n.collapsed}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            props.onToggle()
          }}
        >
          {n.collapsed ? `+${n.hiddenCount}` : '−'}
        </button>
      )}
    </div>
  )
}

const MINI_W = 200
const MINI_H = 140

function Minimap(props: {
  map: MapModel
  view: MapViewport
  screenW: number
  screenH: number
  onCenter: (worldX: number, worldY: number) => void
}): React.JSX.Element {
  const { map } = props
  const pad = 40
  const bx = map.bounds.x - pad
  const by = map.bounds.y - pad
  const bw = map.bounds.width + pad * 2
  const bh = map.bounds.height + pad * 2
  const scale = Math.min(MINI_W / bw, MINI_H / bh)
  const w = bw * scale
  const h = bh * scale
  const vr = worldRect(props.view, props.screenW, props.screenH)
  const svgRef = useRef<SVGSVGElement>(null)

  const centerAt = (clientX: number, clientY: number): void => {
    const r = svgRef.current?.getBoundingClientRect()
    if (!r) return
    props.onCenter(bx + (clientX - r.left) / scale, by + (clientY - r.top) / scale)
  }

  return (
    <div className="map-minimap" onPointerDown={(e) => e.stopPropagation()}>
      <svg
        ref={svgRef}
        width={w}
        height={h}
        viewBox={`${bx} ${by} ${bw} ${bh}`}
        onPointerDown={(e) => {
          centerAt(e.clientX, e.clientY)
          const move = (ev: PointerEvent): void => centerAt(ev.clientX, ev.clientY)
          const up = (): void => {
            window.removeEventListener('pointermove', move)
            window.removeEventListener('pointerup', up)
          }
          window.addEventListener('pointermove', move)
          window.addEventListener('pointerup', up)
        }}
      >
        {map.nodes.map((n) => (
          <rect
            key={n.id}
            x={n.x}
            y={n.y}
            width={n.width}
            height={n.height}
            rx={10}
            className={`mini-node level-${n.node.level}${n.dim ? ' dim' : ''}${n.upNext != null ? ' upnext' : ''}`}
          />
        ))}
        <rect
          x={vr.x}
          y={vr.y}
          width={vr.width}
          height={vr.height}
          className="mini-viewport"
          strokeWidth={2 / scale}
        />
      </svg>
    </div>
  )
}
