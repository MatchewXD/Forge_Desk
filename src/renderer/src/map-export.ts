// "Export PNG" for the Map page: draws the current view (what's on screen) onto a canvas with the
// 2D API, so no DOM-to-image library is needed. Colours come from the page's CSS variables.
import { LEVEL_LABELS, STATUS_LABELS, type Status } from '@shared/db/model.ts'
import { edgePath, visibleInRect, worldRect, type MapModel, type MapViewport } from '@shared/db/map.ts'
import { toLocalDateString } from '@shared/db/dates.ts'
import { deadlineInfo } from './lib'

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return v || fallback
}

const STATUS_VARS: Record<Status, [string, string]> = {
  todo: ['--text-2', '#a9afbd'],
  in_progress: ['--info', '#5b9cf0'],
  review: ['--lvl-vision', '#b07cf0'],
  blocked: ['--danger', '#ef5d5d'],
  done: ['--success', '#3fbf7f']
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

/** Up to `maxLines` lines of `text` that fit `width`, the last one cut with an ellipsis. */
function wrap(ctx: CanvasRenderingContext2D, text: string, width: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean)
  const lines: string[] = []
  let i = 0
  while (i < words.length && lines.length < maxLines) {
    let line = words[i++]
    while (i < words.length && ctx.measureText(`${line} ${words[i]}`).width <= width) line += ` ${words[i++]}`
    lines.push(line)
  }
  const last = lines.length - 1
  if (last >= 0 && (i < words.length || ctx.measureText(lines[last]).width > width)) {
    let l = lines[last]
    while (l && ctx.measureText(`${l}…`).width > width) l = l.slice(0, -1)
    lines[last] = `${l.trimEnd()}…`
  }
  return lines
}

/** Render the visible part of the map at device resolution and return it as a PNG blob. */
export async function renderMapPng(
  map: MapModel,
  view: MapViewport,
  screenW: number,
  screenH: number,
  today = toLocalDateString()
): Promise<Blob> {
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(screenW * dpr)
  canvas.height = Math.round(screenH * dpr)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas is not available')

  const bg = cssVar('--bg', '#0f1115')
  const surface = cssVar('--surface', '#161920')
  const border = cssVar('--border-strong', '#343a48')
  const text = cssVar('--text', '#e6e8ee')
  const muted = cssVar('--muted', '#727a8c')
  const accent = cssVar('--accent', '#f08a3c')
  const danger = cssVar('--danger', '#ef5d5d')
  const font = cssVar('--font', 'Segoe UI, sans-serif')

  ctx.scale(dpr, dpr)
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, screenW, screenH)
  ctx.translate(view.x, view.y)
  ctx.scale(view.zoom, view.zoom)

  const { nodes, edges } = visibleInRect(map, worldRect(view, screenW, screenH), 40)

  ctx.lineWidth = 1.5 / Math.max(view.zoom, 0.5)
  for (const e of edges) {
    ctx.globalAlpha = e.dim ? 0.25 : 1
    ctx.strokeStyle = border
    ctx.stroke(new Path2D(edgePath(e, map.layout)))
  }

  for (const n of nodes) {
    const t = n.node
    ctx.globalAlpha = n.dim ? 0.3 : n.faded ? 0.55 : 1
    const [sv, sf] = STATUS_VARS[t.status]
    const statusColor = cssVar(sv, sf)
    const levelColor = cssVar(`--lvl-${t.level}`, muted)

    roundRect(ctx, n.x, n.y, n.width, n.height, 8)
    ctx.fillStyle = surface
    ctx.fill()
    ctx.strokeStyle = n.upNext != null ? accent : border
    ctx.lineWidth = n.upNext != null ? 2 : 1
    ctx.stroke()
    // Status stripe on the left edge
    ctx.save()
    roundRect(ctx, n.x, n.y, n.width, n.height, 8)
    ctx.clip()
    ctx.fillStyle = statusColor
    ctx.fillRect(n.x, n.y, 4, n.height)
    ctx.restore()

    ctx.textBaseline = 'top'
    ctx.font = `600 10px ${font}`
    ctx.fillStyle = levelColor
    ctx.fillText(LEVEL_LABELS[t.level].toUpperCase(), n.x + 14, n.y + 10)
    if (n.upNext != null) {
      ctx.fillStyle = accent
      ctx.textAlign = 'right'
      ctx.fillText(n.upNext === 0 ? '★ NOW' : `★ #${n.upNext + 1}`, n.x + n.width - 12, n.y + 10)
      ctx.textAlign = 'left'
    }

    ctx.font = `600 13px ${font}`
    ctx.fillStyle = text
    wrap(ctx, t.title, n.width - 28, 2).forEach((line, i) => ctx.fillText(line, n.x + 14, n.y + 28 + i * 17))

    ctx.font = `11px ${font}`
    ctx.fillStyle = statusColor
    ctx.fillText(STATUS_LABELS[t.status], n.x + 14, n.y + n.height - 20)
    let right = n.x + n.width - 12
    if (n.childCount > 0) {
      const pct = `${Math.round(t.progress * 100)}%`
      ctx.fillStyle = muted
      ctx.textAlign = 'right'
      ctx.fillText(n.collapsed ? `${pct} · +${n.hiddenCount}` : pct, right, n.y + n.height - 20)
      right -= ctx.measureText(n.collapsed ? `${pct} · +${n.hiddenCount}` : pct).width + 10
      ctx.textAlign = 'left'
    }
    if (t.deadline) {
      const d = deadlineInfo(t.deadline, today, t.status === 'done')
      ctx.fillStyle = d.tone === 'overdue' ? danger : muted
      ctx.textAlign = 'right'
      ctx.fillText(d.label, right, n.y + n.height - 20)
      ctx.textAlign = 'left'
    }
  }
  ctx.globalAlpha = 1

  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not create the PNG'))), 'image/png')
  )
}

/** Save a blob through the browser's download flow (Electron shows a Save dialog). */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
