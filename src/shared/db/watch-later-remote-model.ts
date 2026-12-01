// The phone's Watch later tab (Forge #361): what the PC publishes and the phone's commands, plus the
// pure helpers both sides use. No Node or browser imports (phone- and renderer-safe).
//
// The Watch List itself stays on the PC (it is not a sync mirror table). The PC publishes only the
// fields the phone's list needs; "Mark watched" on the phone is a command the PC runs.
import type { WatchLaterItem } from './model.ts'

/** One item on the phone's Watch later list: only what the list shows and opens. */
export interface RemoteWatchLaterItem {
  /** YouTube id, or `patreon:<guid>` */
  videoId: string
  source: 'youtube' | 'patreon'
  title: string
  channel: string
  /** Known once the video was summarized; null otherwise */
  durationSeconds: number | null
  /** i.ytimg.com thumbnails only (the phone's CSP allows nothing else); null otherwise */
  thumbnailUrl: string | null
  /** The YouTube watch URL, or the Patreon post */
  url: string
  savedAt: string
}

export type WatchLaterCommandStatus = 'queued' | 'accepted' | 'done' | 'failed' | 'expired'

/** A watch_later_commands row */
export interface WatchLaterCommand {
  id: string
  workspace_id: string
  video_id: string
  kind: 'watched'
  status: WatchLaterCommandStatus
  result: string | null
  created_at: string
  updated_at: string
}

/** Thumbnails the phone may load (img-src in src/mobile/deploy.ts). */
export const WATCH_THUMB_ORIGIN = 'https://i.ytimg.com'

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/

/** The phone's item for a saved video: only the fields it needs. */
export function remoteWatchLaterItem(it: WatchLaterItem): RemoteWatchLaterItem {
  const v = it.video
  const youtube = v.source !== 'patreon'
  const thumb = v.thumbnailUrl && v.thumbnailUrl.startsWith(`${WATCH_THUMB_ORIGIN}/`) ? v.thumbnailUrl : null
  return {
    videoId: v.videoId,
    source: youtube ? 'youtube' : 'patreon',
    title: v.title,
    channel: v.channelTitle,
    durationSeconds: v.summary?.durationSeconds ?? null,
    thumbnailUrl: thumb ?? (youtube && YOUTUBE_ID.test(v.videoId) ? `${WATCH_THUMB_ORIGIN}/vi/${v.videoId}/mqdefault.jpg` : null),
    url: youtube && YOUTUBE_ID.test(v.videoId) ? `https://www.youtube.com/watch?v=${v.videoId}` : safeHttps(v.url),
    savedAt: it.savedAt
  }
}

function safeHttps(url: string): string {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' ? u.href : ''
  } catch {
    return ''
  }
}

/** "12:05", "1:02:03"; '' when unknown. */
export function durationLabel(sec: number | null): string {
  if (sec == null || !(sec > 0)) return ''
  const s = Math.round(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}

/**
 * The list the phone shows: the snapshot in Matt's order, minus videos with a "Mark watched" that is
 * on its way or done (so a tap takes it off at once, before the PC republishes). A failed or expired
 * command puts it back.
 */
export function visibleWatchLater(items: readonly RemoteWatchLaterItem[], commands: readonly WatchLaterCommand[]): RemoteWatchLaterItem[] {
  const gone = new Set(commands.filter((c) => c.status === 'queued' || c.status === 'accepted' || c.status === 'done').map((c) => c.video_id))
  return items.filter((i) => !gone.has(i.videoId))
}

/** Commands that failed or expired recently (newest first), so the phone can say why a video came back. */
export function failedWatchLater(commands: readonly WatchLaterCommand[], now: number, withinMs = 24 * 3600_000): WatchLaterCommand[] {
  return commands
    .filter((c) => (c.status === 'failed' || c.status === 'expired') && now - Date.parse(c.updated_at) <= withinMs)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
}

/** Commands still waiting for the PC. */
export function pendingWatchLater(commands: readonly WatchLaterCommand[]): WatchLaterCommand[] {
  return commands.filter((c) => c.status === 'queued' || c.status === 'accepted')
}
