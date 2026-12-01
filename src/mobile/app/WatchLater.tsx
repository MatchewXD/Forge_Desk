// The phone's Watch later tab (Forge #361): the PC's Watch later list (title, channel, length,
// thumbnail) from Supabase (watch-later.ts). Tapping a video opens it (a YouTube link goes to the YouTube
// app on Android); "Watched" sends a command that Forge Desk on the PC runs with its own Mark watched.
import { useCallback, useEffect, useState } from 'react'
import { newCommandId } from '../../shared/review/remote-model.ts'
import { durationLabel, failedWatchLater, pendingWatchLater, visibleWatchLater, type RemoteWatchLaterItem } from '../../shared/db/watch-later-remote-model.ts'
import { pcStatus, workspaceId, type ReviewServer } from './review.ts'
import { WATCH_LATER_POLL_MS, loadWatchLater, openUrl, savedLabel, sendWatched, type WatchLaterState } from './watch-later.ts'
import { isNative, openExternal } from './native-bridge.ts'

export interface WatchLaterProps {
  server: ReviewServer
  toast: (text: string) => void
}

export function WatchLaterScreen({ server, toast }: WatchLaterProps): React.JSX.Element {
  const [state, setState] = useState<WatchLaterState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  // Taps sent from this screen, before the next read shows their command
  const [sent, setSent] = useState<Set<string>>(() => new Set())
  const reload = useCallback(async () => {
    try {
      setState(await loadWatchLater(server))
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setNow(Date.now())
    }
  }, [server])
  useEffect(() => {
    void reload()
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void reload()
    }, WATCH_LATER_POLL_MS)
    const vis = () => document.visibilityState === 'visible' && void reload()
    document.addEventListener('visibilitychange', vis)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', vis)
    }
  }, [reload])

  const watched = async (item: RemoteWatchLaterItem) => {
    setSent((s) => new Set(s).add(item.videoId))
    const id = newCommandId()
    try {
      const ws = await workspaceId(server)
      // One retry with the same id after a dropped connection: still one command.
      await sendWatched(server, ws, item.videoId, id).catch(() => sendWatched(server, ws, item.videoId, id))
      toast('Marked watched. The PC takes it off the list.')
      await reload()
    } catch (err) {
      toast((err as Error).message)
    } finally {
      setSent((s) => {
        const n = new Set(s)
        n.delete(item.videoId)
        return n
      })
    }
  }

  const pc = pcStatus(state?.pcSeenAt ?? null, now)
  const items = state ? visibleWatchLater(state.items, state.commands).filter((i) => !sent.has(i.videoId)) : []
  const waiting = state ? pendingWatchLater(state.commands).length : 0
  const failed = state ? failedWatchLater(state.commands, now) : []
  return (
    <div className="screen">
      <div className="screen-head">
        <h2>Watch later</h2>
        <span className={`chip ${pc.online ? 'ok' : 'warn'}`}>{pc.online ? 'PC online' : 'PC offline?'}</span>
      </div>
      {!pc.online && state && <p className="banner warn">{pc.label}</p>}
      {error && <p className="error">{error}</p>}
      {!state && !error && <p className="muted">Loading…</p>}
      {waiting > 0 && (
        <p className="cmd wait">
          {waiting} marked watched here, waiting for the PC{pc.online ? '…' : ' (Forge Desk must be running)'}
        </p>
      )}
      {failed.map((c) => (
        <p key={c.id} className="cmd bad">
          Not marked watched: {c.result ?? c.status}
        </p>
      ))}
      {state && items.length === 0 && <p className="empty">Nothing saved for later. Use Watch later on the PC’s Watch List.</p>}
      {items.length > 0 && (
        <ul className="list">
          {items.map((it) => (
            <WatchLaterRow key={it.videoId} item={it} onWatched={() => void watched(it)} />
          ))}
        </ul>
      )}
      {state?.publishedAt && <p className="muted small">Updated by the PC {new Date(state.publishedAt).toLocaleString()}</p>}
    </div>
  )
}

function WatchLaterRow({ item, onWatched }: { item: RemoteWatchLaterItem; onWatched: () => void }): React.JSX.Element {
  const url = openUrl(item)
  const length = durationLabel(item.durationSeconds)
  const open = (e: React.MouseEvent) => {
    // Inside the Android app, leave the WebView so Android hands the link to the YouTube app.
    if (url && isNative()) {
      e.preventDefault()
      openExternal(url)
    }
  }
  const body = (
    <>
      <span className="wl-thumb">
        {item.thumbnailUrl ? <img src={item.thumbnailUrl} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <span className="wl-thumb-none">{item.source === 'patreon' ? 'Patreon' : '▶'}</span>}
        {length && <span className="wl-length">{length}</span>}
      </span>
      <span className="wl-text">
        <span className="item-title">{item.title}</span>
        <span className="item-meta">
          <span>{item.channel}</span>
          {item.source === 'patreon' && <span className="tag">Patreon</span>}
          <span>{savedLabel(item.savedAt)}</span>
        </span>
      </span>
    </>
  )
  return (
    <li className="item wl-item">
      {url ? (
        <a className="item-body wl-body" href={url} target="_blank" rel="noopener noreferrer" onClick={open}>
          {body}
        </a>
      ) : (
        <div className="item-body wl-body">{body}</div>
      )}
      <button className="small" onClick={onWatched} aria-label={`Mark ${item.title} watched`}>
        Watched
      </button>
    </li>
  )
}
