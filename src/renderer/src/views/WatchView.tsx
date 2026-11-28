import { useEffect, useState } from 'react'
import type { HotTopicSettings, HotTopicStats, WatchChannel, WatchChannelMode, WatchLaterItem, WatchVideo } from '@shared/db/model.ts'
import type { YoutubePlaylistStatus } from '@shared/db/youtube-playlist-model.ts'
import { DEFAULT_WATCH_BACKFILL_HOURS, SUMMARY_MODELS, dropReorder, WATCH_BACKFILL_MAX_HOURS, WATCH_CHECK_INTERVAL_MINUTES } from '@shared/db/model.ts'
import { useForge } from '../store'
import { loadPref, savePref } from '../lib'

function publishedLabel(iso: string): string {
  const d = new Date(iso)
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' })
  })
}

function durationLabel(sec: number | null): string {
  if (!sec) return ''
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = String(sec % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

function usd(n: number): string {
  return n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(4)}`
}

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/** Watch List: new videos from followed YouTube channels, until marked watched. */
export function WatchView(): React.JSX.Element {
  const { watch, watchChecking, checkWatchFeeds } = useForge()
  const [panel, setPanel] = useState<'none' | 'channels' | 'summaries'>('none')
  const [tab, setTabState] = useState<'watch' | 'read' | 'later'>(() => loadPref<'watch' | 'read' | 'later'>('watchTab', 'watch'))
  const setTab = (t: 'watch' | 'read' | 'later'): void => {
    setTabState(t)
    savePref('watchTab', t)
  }
  if (!watch) return <div className="view" />
  const summarizing = watch.channels.some((c) => c.mode === 'summarize')
  const hasRead = summarizing || watch.toRead.length > 0 || watch.recentlyRead.length > 0
  // Forge #328: the Watch later tab is always there (its YouTube settings live in it).
  const showTabs = true
  const current = tab === 'read' && !hasRead ? 'watch' : tab
  const togglePanel = (p: 'channels' | 'summaries'): void => setPanel((cur) => (cur === p ? 'none' : p))

  const failing = watch.channels.filter((c) => c.lastError)
  const patreonFailing = watch.channels.filter((c) => c.hasPatreon && c.patreonLastError)
  const lastChecked = watch.channels
    .map((c) => c.lastCheckedAt)
    .filter((x): x is string => Boolean(x))
    .sort()
    .at(-1)

  return (
    <div className="view watch-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Watch List</h1>
            <p className="muted">
              New videos from {watch.channels.length} channel{watch.channels.length === 1 ? '' : 's'}
              {lastChecked ? ` · checked ${timeLabel(lastChecked)}` : ''}
            </p>
          </div>
          <div className="toolbar">
            <button
              type="button"
              className="btn"
              disabled={watchChecking}
              onClick={() => void checkWatchFeeds()}
              title={`Also checks on start and every ${WATCH_CHECK_INTERVAL_MINUTES} minutes`}
            >
              {watchChecking ? 'Checking…' : 'Check now'}
            </button>
            <button
              type="button"
              className={`btn${panel === 'summaries' ? ' primary' : ''}`}
              onClick={() => togglePanel('summaries')}
              aria-expanded={panel === 'summaries'}
              title="Anthropic API key, model and monthly spending cap for summaries"
            >
              Summaries
            </button>
            <button
              type="button"
              className={`btn${panel === 'channels' ? ' primary' : ''}`}
              onClick={() => togglePanel('channels')}
              aria-expanded={panel === 'channels'}
            >
              Channels
            </button>
          </div>
        </header>

        <div className="today-scroll watch-scroll">
          {failing.length > 0 && (
            <div className="watch-warning" role="status">
              Couldn't check {failing.map((c) => c.title).join(', ')}: {failing[0].lastError} The list shows what was
              found before; it'll try again automatically.
            </div>
          )}

          {patreonFailing.length > 0 && (
            <div className="watch-warning" role="status">
              Couldn't check Patreon for {patreonFailing.map((c) => c.title).join(', ')}:{' '}
              {patreonFailing[0].patreonLastError}
            </div>
          )}

          {summarizing && <SummarizerBanner />}

          {panel === 'channels' && <ChannelSettings channels={watch.channels} backfillHours={watch.backfillHours} />}
          {panel === 'summaries' && <SummarySettings />}

          {showTabs && (
            <div className="watch-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={current === 'watch'}
                className={`watch-tab${current === 'watch' ? ' active' : ''}`}
                onClick={() => setTab('watch')}
              >
                Watch <span className="count">{watch.unwatched.length}</span>
              </button>
              {hasRead && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={current === 'read'}
                  className={`watch-tab${current === 'read' ? ' active' : ''}`}
                  onClick={() => setTab('read')}
                >
                  Read <span className="count">{watch.toRead.length}</span>
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={current === 'later'}
                className={`watch-tab${current === 'later' ? ' active' : ''}`}
                onClick={() => setTab('later')}
              >
                Watch later <span className="count">{watch.watchLater.length}</span>
              </button>
            </div>
          )}

          {current === 'later' ? (
            <WatchLaterTab items={watch.watchLater} />
          ) : current === 'read' ? (
            <>
              {watch.toRead.length === 0 ? (
                <div className="empty">
                  <h2>Nothing to read</h2>
                  <p className="muted">
                    {summarizing
                      ? 'Summaries of new videos from Summarize channels will show up here.'
                      : 'Set a channel to Summarize under Channels, and its new videos will be summarized here.'}
                  </p>
                </div>
              ) : (
                <ul className="watch-list">
                  {watch.toRead.map((v) => (
                    <SummaryCard key={v.videoId} video={v} />
                  ))}
                </ul>
              )}
              {watch.recentlyRead.length > 0 && <RecentlyWatched videos={watch.recentlyRead} label="Recently read" />}
            </>
          ) : watch.unwatched.length === 0 ? (
            <div className="empty">
              <h2>{watch.channels.length === 0 ? 'No channels yet' : 'All caught up'}</h2>
              <p className="muted">
                {watch.channels.length === 0
                  ? 'Add a YouTube channel under Channels. Its recent videos, and new ones as they come out, will show up here.'
                  : 'New videos will show up here until you mark them watched.'}
              </p>
            </div>
          ) : (
            <section className="today-section">
              <h2 className="section-title">
                Unwatched <span className="count">{watch.unwatched.length}</span>
              </h2>
              <ul className="watch-list">
                {watch.unwatched.map((v) => (
                  <VideoCard key={v.videoId} video={v} showChannel={watch.channels.length > 1} />
                ))}
              </ul>
            </section>
          )}

          {current === 'watch' && watch.recentlyWatched.length > 0 && (
            <RecentlyWatched videos={watch.recentlyWatched} label="Recently watched" />
          )}
        </div>
      </div>
    </div>
  )
}

function VideoCard(props: { video: WatchVideo; showChannel: boolean }): React.JSX.Element {
  const { markWatched, notify } = useForge()
  const [expanded, setExpanded] = useState(false)
  const v = props.video
  const long = v.description.length > 220 || v.description.split('\n').length > 3
  const patreon = v.source === 'patreon'
  const openTitle = patreon ? 'Open the Patreon post in your browser' : 'Open on YouTube'
  return (
    <li className={`watch-card${patreon ? ' patreon' : ''}`}>
      <a className="watch-thumb" href={v.url} target="_blank" rel="noreferrer" title={openTitle}>
        {v.thumbnailUrl ? <img src={v.thumbnailUrl} alt="" loading="lazy" /> : <span className="watch-thumb-empty" />}
        {v.isShort && <span className="watch-short">Short</span>}
        {patreon && <span className="watch-short watch-badge-patreon">Patreon</span>}
      </a>
      <div className="watch-body">
        <a className="watch-title" href={v.url} target="_blank" rel="noreferrer" title={openTitle}>
          {v.title}
        </a>
        <div className="watch-meta muted">
          {patreon && <span className="watch-badge-patreon inline">Patreon{v.media === 'audio' ? ' · audio' : ''}</span>}
          {props.showChannel && <span>{v.channelTitle} · </span>}
          <span>{publishedLabel(v.publishedAt)}</span>
        </div>
        {v.twin && !patreon && (
          <div className="watch-twin">
            <span className="watch-preferred">Watch here (supports YouTube)</span>
            <span className="muted">
              {' '}
              · maybe also on Patreon:{' '}
              <a href={v.twin.url} target="_blank" rel="noreferrer">
                {v.twin.title}
              </a>
            </span>
          </div>
        )}
        {v.twin && patreon && (
          <div className="watch-twin muted">
            Maybe the same show as{' '}
            <a href={v.twin.url} target="_blank" rel="noreferrer">
              {v.twin.title}
            </a>{' '}
            on YouTube. Watch it there to support the channel.
          </div>
        )}
        {v.summary?.status === 'no_transcript' && (
          <div className="watch-note muted">No transcript available, so no summary: watch it.</div>
        )}
        {v.summary?.status === 'done' && v.summary.tldr && <p className="watch-tldr">{v.summary.tldr}</p>}
        {v.description && (
          <>
            <p className={`watch-desc${expanded ? ' expanded' : ''}`}>{v.description}</p>
            {long && (
              <button type="button" className="link-btn" onClick={() => setExpanded((e) => !e)}>
                {expanded ? 'Show less' : 'Show more'}
              </button>
            )}
          </>
        )}
      </div>
      <div className="watch-actions">
        <button type="button" className="btn" onClick={() => void markWatched(v)} title="Remove from the list">
          Mark watched
        </button>
        <button
          type="button"
          className="btn ghost"
          title="Save it for later: off this list, onto Watch later (and your YouTube playlist, if connected)"
          onClick={() =>
            void window.forge.watchLater
              .save(v.videoId)
              .then((item) =>
                notify({
                  kind: item.youtube === 'failed' ? 'error' : 'info',
                  text:
                    item.youtube === 'failed'
                      ? `Saved to Watch later. Not added to YouTube: ${item.youtubeError}`
                      : item.youtube === 'added'
                        ? 'Saved to Watch later and your YouTube playlist.'
                        : 'Saved to Watch later.'
                })
              )
              .catch((e) => notify({ kind: 'error', text: cleanError(e) }))
          }
        >
          Watch later
        </button>
      </div>
    </li>
  )
}

function cleanError(e: unknown): string {
  return (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

/**
 * Watch later (Forge #328): saved videos in Matt's order (drag to reorder), each with Mark watched and
 * Remove, the YouTube playlist result ("Not added to YouTube: …" + Retry), and the YouTube settings.
 */
function WatchLaterTab(props: { items: WatchLaterItem[] }): React.JSX.Element {
  const { notify } = useForge()
  const [order, setOrder] = useState<string[] | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const ids = props.items.map((i) => i.video.videoId)
  const shown = order && order.length === ids.length && order.every((id) => ids.includes(id)) ? order : ids
  const byId = new Map(props.items.map((i) => [i.video.videoId, i]))
  const act = (fn: () => Promise<unknown>, done?: string): void =>
    void fn()
      .then(() => done && notify({ kind: 'info', text: done }))
      .catch((e) => notify({ kind: 'error', text: cleanError(e) }))
  // Dropping on an item puts the dragged one in its place: below it when dragging down, above it when
  // dragging up (so an item can move down one place, or to the very end).
  const move = (from: string, to: string): void => {
    const next = dropReorder(shown, from, to)
    setOrder(next)
    act(() => window.forge.watchLater.reorder(next))
  }
  return (
    <>
      {props.items.length === 0 ? (
        <div className="empty">
          <h2>Nothing saved for later</h2>
          <p className="muted">Use Watch later on a video to save it here (and onto your YouTube playlist, once connected below).</p>
        </div>
      ) : (
        <ol className="watch-later-list">
          {shown.map((id, n) => {
            const it = byId.get(id)
            if (!it) return null
            const v = it.video
            return (
              <li
                key={id}
                className={`watch-later-item${dragging === id ? ' dragging' : ''}`}
                draggable
                onDragStart={() => setDragging(id)}
                onDragEnd={() => setDragging(null)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => dragging && dragging !== id && move(dragging, id)}
              >
                <span className="watch-later-pos muted">{n + 1}</span>
                <div className="watch-later-body">
                  <a href={v.url} target="_blank" rel="noreferrer" className="watch-title">
                    {v.title}
                  </a>
                  <div className="watch-meta muted small">
                    {v.source === 'patreon' ? 'Patreon' : 'YouTube'} · {v.channelTitle}
                    {v.summary?.durationSeconds ? ` · ${durationLabel(v.summary.durationSeconds)}` : ''} · saved {publishedLabel(it.savedAt)}
                    {it.youtube === 'added' && ' · on your YouTube playlist'}
                  </div>
                  {it.youtube === 'failed' && (
                    <div className="watch-later-yt-error small">
                      Not added to YouTube: {it.youtubeError}{' '}
                      <button type="button" className="link-btn" onClick={() => act(() => window.forge.watchLater.retry(id), 'Tried again.')}>
                        Retry
                      </button>
                    </div>
                  )}
                </div>
                <div className="watch-actions">
                  <button type="button" className="btn" onClick={() => act(() => window.forge.watchLater.watched(id))}>
                    Mark watched
                  </button>
                  <button type="button" className="btn ghost" title="Off Watch later (not marked watched)" onClick={() => act(() => window.forge.watchLater.remove(id))}>
                    Remove
                  </button>
                </div>
              </li>
            )
          })}
        </ol>
      )}
      <YoutubePlaylistSettings />
    </>
  )
}

/** "Connect YouTube" (Forge #328): Matt's own OAuth client, the sign-in, the playlist to add to. */
function YoutubePlaylistSettings(): React.JSX.Element {
  const { notify } = useForge()
  const [st, setSt] = useState<YoutubePlaylistStatus | null>(null)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [lists, setLists] = useState<{ id: string; title: string }[] | null>(null)
  const [busy, setBusy] = useState(false)
  const reload = (): void => void window.forge.watchLater.youtubeStatus().then(setSt).catch(() => undefined)
  useEffect(reload, [])
  const act = async (fn: () => Promise<YoutubePlaylistStatus | void>, done?: string): Promise<void> => {
    setBusy(true)
    try {
      const r = await fn()
      if (r) setSt(r)
      if (done) notify({ kind: 'info', text: done })
    } catch (e) {
      notify({ kind: 'error', text: cleanError(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="today-section settings-section watch-later-youtube">
      <h2 className="section-title">YouTube playlist (optional)</h2>
      <p className="muted small">
        Watch later on a YouTube video can also add it to one of your YouTube playlists (Patreon stays here only). Forge Desk only adds
        videos; it never removes anything from your playlists. The one-time setup is in the README (“Watch later: YouTube playlist”).
      </p>
      {st && !st.configured && (
        <div className="calendar-form">
          <label className="field">
            <span>OAuth client ID (Desktop app)</span>
            <input className="add-input" value={clientId} spellCheck={false} placeholder="….apps.googleusercontent.com" onChange={(e) => setClientId(e.target.value)} />
          </label>
          <label className="field">
            <span>Client secret</span>
            <input className="add-input" type="password" autoComplete="off" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />
          </label>
          <div className="calendar-actions">
            <button
              type="button"
              className="btn primary"
              disabled={busy || !clientId.trim() || !clientSecret.trim()}
              onClick={() =>
                void act(async () => {
                  const r = await window.forge.watchLater.youtubeSaveClient(clientId, clientSecret)
                  setClientSecret('')
                  return r
                }, 'Saved (in Windows Credential Manager). Now connect YouTube.')
              }
            >
              Save
            </button>
          </div>
        </div>
      )}
      {st?.configured && !st.connected && (
        <div className="calendar-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={() => void act(() => window.forge.watchLater.youtubeConnect(), 'YouTube connected.')}>
            {busy ? 'Waiting for the browser…' : 'Connect YouTube'}
          </button>
          <button type="button" className="btn ghost" disabled={busy} onClick={() => void act(() => window.forge.watchLater.youtubeDisconnect())}>
            Forget the client
          </button>
        </div>
      )}
      {st?.connected && (
        <div className="calendar-form">
          <p className="small">
            Connected. Saved YouTube videos go to: <strong>{st.playlist ? st.playlist.title : 'no playlist picked yet'}</strong>
          </p>
          <div className="calendar-actions">
            {lists ? (
              <select
                className="add-input"
                value={st.playlist?.id ?? ''}
                onChange={(e) => {
                  const p = lists.find((l) => l.id === e.target.value)
                  if (p) void act(() => window.forge.watchLater.youtubeSetPlaylist(p))
                }}
              >
                <option value="" disabled>
                  Pick a playlist…
                </option>
                {lists.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.title}
                  </option>
                ))}
              </select>
            ) : (
              <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => setLists(await window.forge.watchLater.youtubePlaylists()))}>
                Choose playlist…
              </button>
            )}
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Disconnect YouTube? Nothing changes on YouTube; Watch later keeps working here.')) {
                  void act(() => window.forge.watchLater.youtubeDisconnect())
                }
              }}
            >
              Disconnect
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

function RecentlyWatched(props: { videos: WatchVideo[]; label: string }): React.JSX.Element {
  const { markUnwatched } = useForge()
  const [open, setOpen] = useState(false)
  return (
    <section className="today-section watch-recent">
      <h2 className="section-title">
        <button type="button" className="link-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? '▾' : '▸'} {props.label}
        </button>
        <span className="count">{props.videos.length}</span>
      </h2>
      {open && (
        <ul className="watch-recent-list">
          {props.videos.map((v) => (
            <li key={v.videoId}>
              <a href={v.url} target="_blank" rel="noreferrer" className="watch-recent-title">
                {v.title}
              </a>
              <span className="muted">{v.watchedAt ? timeLabel(v.watchedAt) : ''}</span>
              <button type="button" className="btn ghost" onClick={() => void markUnwatched(v)}>
                Undo
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function ChannelSettings(props: { channels: WatchChannel[]; backfillHours: number }): React.JSX.Element {
  const {
    addWatchChannel,
    removeWatchChannel,
    setWatchHideShorts,
    removeWatchPatreon,
    setWatchChannelMode,
    pullWatchRecent,
    setWatchBackfillHours
  } = useForge()
  const [input, setInput] = useState('')
  const [hideShorts, setHideShorts] = useState(true)
  const [busy, setBusy] = useState(false)
  const [pulling, setPulling] = useState<string | null>(null)
  const [hours, setHours] = useState(String(props.backfillHours))
  useEffect(() => setHours(String(props.backfillHours)), [props.backfillHours])

  const pull = async (channelId: string): Promise<void> => {
    if (pulling) return
    setPulling(channelId)
    try {
      await pullWatchRecent(channelId)
    } finally {
      setPulling(null)
    }
  }

  const saveHours = (): void => {
    const n = Number(hours)
    if (hours.trim() === '' || n === props.backfillHours) return setHours(String(props.backfillHours))
    void setWatchBackfillHours(n).then((ok) => {
      if (!ok) setHours(String(props.backfillHours))
    })
  }

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!input.trim() || busy) return
    setBusy(true)
    try {
      if (await addWatchChannel(input.trim(), hideShorts)) setInput('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="watch-settings">
      <h2 className="section-title">Channels</h2>
      <ul className="watch-channel-list">
        {props.channels.map((c) => (
          <li key={c.channelId}>
            <div className="watch-channel-main">
              <a href={c.url} target="_blank" rel="noreferrer">
                {c.title}
              </a>
              <span className="muted">
                {c.lastError
                  ? `Last check failed${c.lastCheckedAt ? ` · last OK ${timeLabel(c.lastCheckedAt)}` : ''}`
                  : c.lastCheckedAt
                    ? `Checked ${timeLabel(c.lastCheckedAt)}`
                    : 'Not checked yet'}
              </span>
            </div>
            <label className="watch-check" title="Watch: new videos go on the Watch List. Summarize: Claude summarizes them for the Read list.">
              <select
                value={c.mode}
                onChange={(e) => void setWatchChannelMode(c.channelId, e.target.value as WatchChannelMode)}
                aria-label={`Mode for ${c.title}`}
              >
                <option value="watch">Watch</option>
                <option value="summarize">Summarize</option>
              </select>
            </label>
            <label className="watch-check">
              <input
                type="checkbox"
                checked={c.hideShorts}
                onChange={(e) => void setWatchHideShorts(c.channelId, e.target.checked)}
              />
              Hide Shorts
            </label>
            <button
              type="button"
              className="btn ghost"
              disabled={pulling !== null}
              title={`Put ${c.title}'s videos from the last ${props.backfillHours || DEFAULT_WATCH_BACKFILL_HOURS} hours on the list (ones already listed or watched are skipped)`}
              onClick={() => void pull(c.channelId)}
            >
              {pulling === c.channelId ? 'Pulling…' : 'Pull recent videos'}
            </button>
            <button
              type="button"
              className="btn ghost danger"
              onClick={() => {
                if (window.confirm(`Stop following ${c.title}? Its new videos leave the Watch List; watched ones stay in Recently watched.`)) {
                  void removeWatchChannel(c.channelId)
                }
              }}
            >
              Remove
            </button>
            <div className="watch-patreon">
              {c.hasPatreon ? (
                <>
                  <span className="watch-badge-patreon inline">Patreon</span>
                  <span className="muted">
                    {c.patreonLastError
                      ? `Last check failed${c.patreonLastCheckedAt ? ` · last OK ${timeLabel(c.patreonLastCheckedAt)}` : ''}`
                      : c.patreonLastCheckedAt
                        ? `Linked · checked ${timeLabel(c.patreonLastCheckedAt)}`
                        : 'Linked'}
                  </span>
                  <PatreonLinkForm channel={c} replace />
                  <button
                    type="button"
                    className="btn ghost danger"
                    onClick={() => {
                      if (window.confirm(`Unlink Patreon from ${c.title}? Its Patreon episodes leave the Watch List.`)) {
                        void removeWatchPatreon(c.channelId)
                      }
                    }}
                  >
                    Unlink
                  </button>
                </>
              ) : (
                <PatreonLinkForm channel={c} />
              )}
            </div>
          </li>
        ))}
      </ul>
      <form className="watch-add" onSubmit={(e) => void submit(e)}>
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Channel URL or @handle, e.g. youtube.com/@SimoneandMalcolm"
          aria-label="Channel URL or handle"
          disabled={busy}
        />
        <label className="watch-check">
          <input type="checkbox" checked={hideShorts} onChange={(e) => setHideShorts(e.target.checked)} />
          Hide Shorts
        </label>
        <button type="submit" className="btn primary" disabled={busy || !input.trim()}>
          {busy ? 'Adding…' : 'Add channel'}
        </button>
      </form>
      <label className="watch-check watch-backfill-hours">
        Recent videos on add:
        <input
          type="number"
          min={0}
          max={WATCH_BACKFILL_MAX_HOURS}
          step={1}
          value={hours}
          onChange={(e) => setHours(e.target.value)}
          onBlur={saveHours}
          onKeyDown={(e) => {
            if (e.key === 'Enter') saveHours()
          }}
          aria-label="Hours of recent videos a new channel brings along"
        />
        hours
      </label>
      <p className="muted watch-hint">
        A new channel brings along its videos from the last {props.backfillHours} hours
        {props.backfillHours === 0 ? ' (none: it starts empty)' : ''}; after that, videos show up as they come out.{' '}
        <b>Pull recent videos</b> adds a followed channel's recent ones it missed. <b>Summarize</b> channels get a Claude summary of each new
        video (from its YouTube captions) on the Read list instead; set up the API key under Summaries.
      </p>
    </section>
  )
}

/**
 * Paste the private Patreon RSS link (Patreon > Membership > Get RSS link). It's a password, so
 * the field is masked and the link is never shown again; it's stored only on this PC.
 */
function PatreonLinkForm(props: { channel: WatchChannel; replace?: boolean }): React.JSX.Element {
  const { setWatchPatreon } = useForge()
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)

  if (!open) {
    return (
      <button type="button" className="btn ghost" onClick={() => setOpen(true)}>
        {props.replace ? 'Replace link' : 'Add Patreon RSS link'}
      </button>
    )
  }

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!url.trim() || busy) return
    setBusy(true)
    try {
      if (await setWatchPatreon(props.channel.channelId, url.trim())) {
        setUrl('')
        setOpen(false)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="watch-add watch-patreon-form" onSubmit={(e) => void submit(e)}>
      <input
        type="password"
        autoComplete="off"
        spellCheck={false}
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder="Paste your Patreon RSS link (Patreon › Membership › Get RSS link)"
        aria-label={`Patreon RSS link for ${props.channel.title}`}
        disabled={busy}
      />
      <button type="submit" className="btn primary" disabled={busy || !url.trim()}>
        {busy ? 'Checking…' : 'Save'}
      </button>
      <button
        type="button"
        className="btn ghost"
        disabled={busy}
        onClick={() => {
          setUrl('')
          setOpen(false)
        }}
      >
        Cancel
      </button>
      <p className="muted watch-hint">
        The link works like a password: it&apos;s kept only on this PC (in the app&apos;s data folder) and never shown
        again. Episodes that are also on YouTube show as YouTube; only Patreon-only ones get a Patreon card.
        {props.replace ? '' : ' Only episodes posted after you link it show up.'}
      </p>
    </form>
  )
}

/** Read list card: the summary of a video from a Summarize channel (or its pending / failed state). */
function SummaryCard(props: { video: WatchVideo }): React.JSX.Element {
  const { markRead, retryWatchSummary, summarizer } = useForge()
  const v = props.video
  const s = v.summary
  const length = durationLabel(s?.durationSeconds ?? null)
  const working = summarizer?.running && summarizer.currentTitle === v.title
  return (
    <li className="watch-card summary-card">
      <a className="watch-thumb" href={v.url} target="_blank" rel="noreferrer" title="Watch on YouTube">
        {v.thumbnailUrl ? <img src={v.thumbnailUrl} alt="" loading="lazy" /> : <span className="watch-thumb-empty" />}
        {length && <span className="watch-short">{length}</span>}
      </a>
      <div className="watch-body">
        <a className="watch-title" href={v.url} target="_blank" rel="noreferrer" title="Watch on YouTube">
          {v.title}
        </a>
        <div className="watch-meta muted">
          <span>{v.channelTitle}</span> · <span>{publishedLabel(v.publishedAt)}</span>
          {length && <span> · {length}</span>}
        </div>
        {s?.status === 'done' ? (
          <>
            <p className="watch-tldr">{s.tldr}</p>
            {s.keyPoints.length > 0 && (
              <ul className="summary-points">
                {s.keyPoints.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
            )}
            {s.moments.length > 0 && (
              <div className="summary-moments">
                <div className="summary-label muted">Notable moments</div>
                <ul>
                  {s.moments.map((m) => (
                    <li key={`${m.seconds}-${m.label}`}>
                      <a href={m.url} target="_blank" rel="noreferrer" title="Open the video at this point">
                        {durationLabel(m.seconds) || '0:00'}
                      </a>{' '}
                      {m.label}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        ) : s?.status === 'failed' ? (
          <div className="watch-note">
            Couldn&apos;t summarize this video{s.lastError ? `: ${s.lastError}` : '.'}{' '}
            <button type="button" className="link-btn" onClick={() => void retryWatchSummary(v)}>
              Try again
            </button>
          </div>
        ) : (
          <div className="watch-note muted">
            {working
              ? 'Summarizing…'
              : s?.lastError
                ? `Summary pending. Last try: ${s.lastError}${s.nextAttemptAt ? ` (trying again ${timeLabel(s.nextAttemptAt)})` : ''}`
                : 'Summary pending.'}
          </div>
        )}
        <div className="summary-footer muted">
          <a href={v.url} target="_blank" rel="noreferrer">
            Watch anyway
          </a>
          {s?.status === 'done' && s.costUsd > 0 && <span> · summary cost {usd(s.costUsd)}</span>}
        </div>
      </div>
      <div className="watch-actions">
        <button type="button" className="btn" onClick={() => void markRead(v)} title="Remove from the Read list">
          Mark read
        </button>
      </div>
    </li>
  )
}

/** Progress ("Summarizing 3 of 7") and why summaries are paused (no key, cap, rejected key). */
function SummarizerBanner(): React.JSX.Element | null {
  const { summarizer, watch } = useForge()
  if (!watch) return null
  const stats = watch.summaries
  if (summarizer?.running && summarizer.total > 0) {
    return (
      <div className="watch-info" role="status">
        Summarizing {Math.min(summarizer.done + 1, summarizer.total)} of {summarizer.total}
        {summarizer.currentTitle ? `: ${summarizer.currentTitle}` : ''}…
      </div>
    )
  }
  if (stats.capReached) {
    return (
      <div className="watch-warning" role="status">
        Monthly spending cap reached ({usd(stats.monthSpentUsd)} of {usd(stats.monthlyCapUsd)} this month). Summaries are
        paused until next month, or raise the cap under Summaries.
      </div>
    )
  }
  if (summarizer && !summarizer.hasApiKey && stats.pending > 0) {
    return (
      <div className="watch-warning" role="status">
        {stats.pending} video{stats.pending === 1 ? '' : 's'} waiting for a summary. Add your Anthropic API key under
        Summaries to start.
      </div>
    )
  }
  if (summarizer?.stopped === 'auth' || summarizer?.stopped === 'rate') {
    return (
      <div className="watch-warning" role="status">
        {summarizer.message}
      </div>
    )
  }
  return null
}

/** API key (Windows Credential Manager only), model, monthly cap, and what it costs. */
function SummarySettings(): React.JSX.Element {
  const { watch, summarizer, setAnthropicKey, removeAnthropicKey, setWatchSummarySettings } = useForge()
  const stats = watch!.summaries
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [cap, setCap] = useState(String(stats.monthlyCapUsd))
  useEffect(() => setCap(String(stats.monthlyCapUsd)), [stats.monthlyCapUsd])

  const saveKey = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!key.trim() || busy) return
    setBusy(true)
    try {
      if (await setAnthropicKey(key.trim())) setKey('')
    } finally {
      setBusy(false)
    }
  }

  const now = new Date()
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
  const projected = stats.monthSpentUsd > 0 ? (stats.monthSpentUsd / now.getDate()) * daysInMonth : 0
  const capNumber = Number(cap)
  const capValid = cap.trim() !== '' && Number.isFinite(capNumber) && capNumber >= 0 && capNumber <= 1000

  return (
    <section className="watch-settings">
      <h2 className="section-title">Summaries</h2>
      <div className="summary-settings-row">
        <span className="summary-label">Anthropic API key</span>
        {summarizer?.hasApiKey ? (
          <>
            <span className="muted">Saved in Windows Credential Manager</span>
            <button
              type="button"
              className="btn ghost danger"
              onClick={() => {
                if (window.confirm('Remove the Anthropic API key from this PC? Summaries stop until you add one again.')) {
                  void removeAnthropicKey()
                }
              }}
            >
              Remove key
            </button>
          </>
        ) : (
          <span className="muted">Not set</span>
        )}
      </div>
      <form className="watch-add watch-patreon-form" onSubmit={(e) => void saveKey(e)}>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={summarizer?.hasApiKey ? 'Paste a new key to replace it (sk-ant-…)' : 'Paste your API key (sk-ant-…)'}
          aria-label="Anthropic API key"
          disabled={busy}
        />
        <button type="submit" className="btn primary" disabled={busy || !key.trim()}>
          {busy ? 'Checking…' : 'Save key'}
        </button>
        <p className="muted watch-hint">
          Get a key at console.anthropic.com › API Keys (add a little credit under Billing first). It&apos;s checked with
          Anthropic, then stored only in Windows Credential Manager (&quot;ForgeDesk/AnthropicApiKey&quot;), never in
          Forge Desk&apos;s files, and never shown again.
        </p>
      </form>

      <div className="summary-settings-row">
        <label className="summary-label" htmlFor="summary-model">
          Model
        </label>
        <select
          id="summary-model"
          value={stats.model}
          onChange={(e) => void setWatchSummarySettings({ model: e.target.value })}
        >
          {SUMMARY_MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label} · ${m.inputPerMTok}/${m.outputPerMTok} per M tokens
            </option>
          ))}
        </select>
      </div>

      <form
        className="summary-settings-row"
        onSubmit={(e) => {
          e.preventDefault()
          if (capValid) void setWatchSummarySettings({ monthlyCapUsd: capNumber })
        }}
      >
        <label className="summary-label" htmlFor="summary-cap">
          Monthly cap (USD)
        </label>
        <input
          id="summary-cap"
          type="number"
          min={0}
          max={1000}
          step={0.5}
          value={cap}
          onChange={(e) => setCap(e.target.value)}
          className="summary-cap"
        />
        <button type="submit" className="btn" disabled={!capValid || capNumber === stats.monthlyCapUsd}>
          Save cap
        </button>
      </form>

      <p className="muted watch-hint">
        This month: {usd(stats.monthSpentUsd)} of {usd(stats.monthlyCapUsd)} · {stats.monthSummaries} summar
        {stats.monthSummaries === 1 ? 'y' : 'ies'}
        {stats.avgCostPerSummaryUsd !== null && ` · about ${usd(stats.avgCostPerSummaryUsd)} per summary`}
        {projected > 0 && ` · on pace for about ${usd(projected)} this month`}
        {stats.pending > 0 && ` · ${stats.pending} waiting`}. Summarizing stops when the next one would go over the cap.
        {summarizer?.hasYtDlp ? ' Transcripts via yt-dlp.' : ''}
      </p>
      <HotTopicSettingsForm />
    </section>
  )
}

/** Hot topics (Forge #200): thresholds, the daily research limit and what research costs. */
function HotTopicSettingsForm(): React.JSX.Element | null {
  const { version, notify } = useForge()
  const [stats, setStats] = useState<HotTopicStats | null>(null)
  useEffect(() => {
    window.forge.getHotTopicStats().then(setStats, () => setStats(null))
  }, [version])
  if (!stats) return null
  const s = stats.settings
  const save = async (patch: Partial<HotTopicSettings>): Promise<void> => {
    try {
      setStats(await window.forge.setHotTopicSettings(patch))
    } catch (e) {
      notify({ kind: 'error', text: (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') })
    }
  }
  const num = (label: string, value: number, min: number, max: number, key: keyof HotTopicSettings): React.JSX.Element => (
    <label className="summary-settings-row">
      <span className="summary-label">{label}</span>
      <select value={value} disabled={!s.enabled} onChange={(e) => void save({ [key]: Number(e.target.value) })}>
        {Array.from({ length: max - min + 1 }, (_, i) => min + i).map((n) => (
          <option key={n} value={n}>
            {n}
            {key === 'maxResearchPerDay' ? '' : ' channels'}
          </option>
        ))}
      </select>
    </label>
  )
  return (
    <>
      <h2 className="section-title">Hot topics</h2>
      <label className="summary-settings-row">
        <input type="checkbox" checked={s.enabled} onChange={(e) => void save({ enabled: e.target.checked })} />
        <span>Find topics several channels talk about (shown on the Brief)</span>
      </label>
      {num('World/News: hot at', s.worldMinChannels, 2, 10, 'worldMinChannels')}
      {num('Fun/Community: hot at', s.funMinChannels, 2, 10, 'funMinChannels')}
      {num('Researched topics per day', s.maxResearchPerDay, 0, 20, 'maxResearchPerDay')}
      <p className="muted watch-hint">
        Channels within 72 hours. Grouping uses one cheap Haiku call when new videos come in; each hot World/News topic gets
        one research call with web search (the model above, up to 5 searches at $0.01 each). Both count toward the monthly
        cap. This month: {stats.monthResearched} topic{stats.monthResearched === 1 ? '' : 's'} researched,{' '}
        {usd(stats.monthSpentUsd)} on hot topics
        {stats.avgCostPerTopicUsd !== null && ` · about ${usd(stats.avgCostPerTopicUsd)} per topic`} · {stats.researchedToday}{' '}
        researched today. Without an API key (or with the cap reached) topics are still found by matching titles, without a
        briefing.
      </p>
    </>
  )
}
