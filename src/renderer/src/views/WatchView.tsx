import { useState } from 'react'
import type { WatchChannel, WatchVideo } from '@shared/db/model.ts'
import { WATCH_CHECK_INTERVAL_MINUTES } from '@shared/db/model.ts'
import { useForge } from '../store'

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

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/** Watch List: new videos from followed YouTube channels, until marked watched. */
export function WatchView(): React.JSX.Element {
  const { watch, watchChecking, checkWatchFeeds } = useForge()
  const [showChannels, setShowChannels] = useState(false)
  if (!watch) return <div className="view" />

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
              className={`btn${showChannels ? ' primary' : ''}`}
              onClick={() => setShowChannels((v) => !v)}
              aria-expanded={showChannels}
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

          {showChannels && <ChannelSettings channels={watch.channels} />}

          {watch.unwatched.length === 0 ? (
            <div className="empty">
              <h2>{watch.channels.length === 0 ? 'No channels yet' : 'All caught up'}</h2>
              <p className="muted">
                {watch.channels.length === 0
                  ? 'Add a YouTube channel under Channels. Videos it publishes after that will show up here.'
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

          {watch.recentlyWatched.length > 0 && <RecentlyWatched videos={watch.recentlyWatched} />}
        </div>
      </div>
    </div>
  )
}

function VideoCard(props: { video: WatchVideo; showChannel: boolean }): React.JSX.Element {
  const { markWatched } = useForge()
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
      </div>
    </li>
  )
}

function RecentlyWatched(props: { videos: WatchVideo[] }): React.JSX.Element {
  const { markUnwatched } = useForge()
  const [open, setOpen] = useState(false)
  return (
    <section className="today-section watch-recent">
      <h2 className="section-title">
        <button type="button" className="link-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? '▾' : '▸'} Recently watched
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

function ChannelSettings(props: { channels: WatchChannel[] }): React.JSX.Element {
  const { addWatchChannel, removeWatchChannel, setWatchHideShorts, removeWatchPatreon } = useForge()
  const [input, setInput] = useState('')
  const [hideShorts, setHideShorts] = useState(true)
  const [busy, setBusy] = useState(false)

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
              className="btn ghost danger"
              onClick={() => {
                if (window.confirm(`Stop following ${c.title}? Its videos leave the Watch List.`)) {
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
      <p className="muted watch-hint">Only videos published after you add a channel show up.</p>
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
