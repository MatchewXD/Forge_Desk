// AI News (Forge #326): one card per story from AI news feeds (several outlets on the same story =
// one card with "+N sources"), written by Claude in its own words with a "why it matters" line.
// New / Saved tabs, Got it, Save, Mute, Add to Idea Vault, Refresh now, and the feed list.
import { useEffect, useState } from 'react'
import type { AiNewsCard, AiNewsOverview } from '@shared/db/ai-news-model.ts'
import { useForge } from '../store'
import { loadPref, savePref } from '../lib'

const api = window.forge.aiNews

function dateText(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

function cleanError(err: unknown): string {
  return (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

export function AiNewsView(): React.JSX.Element {
  const forge = useForge()
  const [data, setData] = useState<AiNewsOverview | null>(null)
  const [tab, setTabState] = useState<'new' | 'saved' | 'feeds'>(() => loadPref('aiNewsTab', 'new'))
  const [busy, setBusy] = useState(false)
  const [feedUrl, setFeedUrl] = useState('')
  const setTab = (t: 'new' | 'saved' | 'feeds'): void => {
    setTabState(t)
    savePref('aiNewsTab', t)
  }
  const reload = async (): Promise<void> => {
    try {
      setData(await api.get())
    } catch (err) {
      forge.notify({ kind: 'error', text: cleanError(err) })
    }
  }
  useEffect(() => {
    void reload()
    return api.onChanged(() => void reload())
  }, [])

  const act = async (fn: () => Promise<unknown>, done?: string): Promise<void> => {
    try {
      await fn()
      if (done) forge.notify({ kind: 'info', text: done })
      await reload()
    } catch (err) {
      forge.notify({ kind: 'error', text: cleanError(err) })
    }
  }
  const refresh = async (): Promise<void> => {
    setBusy(true)
    try {
      setData(await api.refresh())
    } catch (err) {
      forge.notify({ kind: 'error', text: cleanError(err) })
    } finally {
      setBusy(false)
    }
  }

  const cards = tab === 'saved' ? (data?.saved ?? []) : (data?.cards ?? [])
  return (
    <div className="view ai-news-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>AI News</h1>
            <p className="muted">
              One card per story from AI news feeds, refreshed each morning.
              {data?.lastRunAt ? ` Last refresh ${dateText(data.lastRunAt)}.` : ' Not refreshed yet.'}
            </p>
          </div>
          <div className="view-actions">
            <button type="button" className="btn primary" disabled={busy} onClick={() => void refresh()}>
              {busy ? 'Refreshing…' : 'Refresh now'}
            </button>
          </div>
        </header>
        <div className="today-scroll">
          {data?.paused && <div className="review-flag warn">{data.paused}</div>}
          <div className="tabs" role="tablist">
            {(['new', 'saved', 'feeds'] as const).map((t) => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>
                {t === 'new' ? `New (${data?.cards.length ?? 0})` : t === 'saved' ? `Saved (${data?.saved.length ?? 0})` : 'Feeds'}
              </button>
            ))}
          </div>

          {tab !== 'feeds' && (
            <div className="ai-news-grid">
              {cards.map((c) => (
                <NewsCard key={c.id} card={c} act={act} />
              ))}
              {data && cards.length === 0 && (
                <p className="muted">{tab === 'saved' ? 'Nothing saved yet.' : 'No new stories. Refresh now, or check back tomorrow morning.'}</p>
              )}
            </div>
          )}

          {tab === 'feeds' && data && (
            <section className="today-section settings-section">
              <p className="muted small">Articles from these feeds are grouped into story cards. Only their titles and short snippets are sent to Claude.</p>
              <ul className="ai-news-feeds">
                {data.feeds.map((f) => (
                  <li key={f.id}>
                    <span className="ai-news-feed-title">{f.title}</span> <span className="muted small mono">{f.url}</span>
                    <span className={`small ${f.lastError ? 'sync-error' : 'muted'}`}>
                      {' '}
                      {f.lastError ? `· ${f.lastError}` : f.lastCheckedAt ? `· checked ${dateText(f.lastCheckedAt)}` : '· not checked yet'}
                    </span>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => {
                        if (window.confirm(`Stop following ${f.title}?`)) void act(() => api.removeFeed(f.id), `Removed ${f.title}.`)
                      }}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
              <div className="calendar-actions">
                <input className="add-input" value={feedUrl} placeholder="https://… (RSS or Atom feed)" spellCheck={false} onChange={(e) => setFeedUrl(e.target.value)} />
                <button
                  type="button"
                  className="btn"
                  disabled={!feedUrl.trim()}
                  onClick={() =>
                    void act(async () => {
                      await api.addFeed(feedUrl)
                      setFeedUrl('')
                    }, 'Feed added. It is read on the next refresh.')
                  }
                >
                  Add feed
                </button>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

function NewsCard({ card, act }: { card: AiNewsCard; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }): React.JSX.Element {
  const extra = card.sources.length - 1
  return (
    <article className="ai-news-card">
      <div className="ai-news-tags">
        {card.tags.map((t) => (
          <span key={t} className="chip">
            {t}
          </span>
        ))}
        <span className="muted small">{dateText(card.date)}</span>
      </div>
      <h3>{card.title}</h3>
      {card.summary ? <p>{card.summary}</p> : <p className="muted small">Headlines only (no summary yet).</p>}
      {card.whyItMatters && (
        <p className="ai-news-why">
          <strong>Why it matters:</strong> {card.whyItMatters}
        </p>
      )}
      <ul className="ai-news-sources">
        {card.sources.slice(0, 5).map((s) => (
          <li key={s.itemId}>
            <a href={s.url} target="_blank" rel="noreferrer">
              {s.outlet}: {s.title}
            </a>
          </li>
        ))}
      </ul>
      {extra > 0 && <p className="muted small">+{extra} source{extra === 1 ? '' : 's'}</p>}
      <div className="review-actions">
        {card.status === 'active' ? (
          <button type="button" className="btn" onClick={() => void act(() => window.forge.aiNews.gotIt(card.id))}>
            Got it
          </button>
        ) : (
          <button type="button" className="btn" onClick={() => void act(() => window.forge.aiNews.restore(card.id))}>
            Show again
          </button>
        )}
        <button type="button" className="btn ghost" onClick={() => void act(() => window.forge.aiNews.setSaved(card.id, !card.saved))}>
          {card.saved ? 'Unsave' : 'Save'}
        </button>
        <button type="button" className="btn ghost" onClick={() => void act(() => window.forge.aiNews.mute(card.id), 'Muted: this story won’t show again.')}>
          Mute topic
        </button>
        <button
          type="button"
          className="btn ghost"
          disabled={card.ideaId != null}
          onClick={() => void act(() => window.forge.aiNews.addToIdeas(card.id), 'Added to the Idea Vault Inbox.')}
        >
          {card.ideaId != null ? 'In Idea Vault' : 'Add to Idea Vault'}
        </button>
      </div>
    </article>
  )
}
