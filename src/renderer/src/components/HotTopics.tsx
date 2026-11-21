import { useState } from 'react'
import type { HotTopic, HotTopicVideo } from '@shared/db/model.ts'
import { useForge } from '../store'
import { Markdown } from './Markdown'

const api = window.forge

const KIND_LABEL = { world: 'World/News', fun: 'Fun/Community' } as const

/**
 * "Hot topics" (Forge #200) at the top of the Brief: events several followed channels covered.
 * Each topic: title, gist, channel chips (linking to the videos), Read briefing, Got it, Mute.
 */
export function HotTopicsCard(props: { topics: HotTopic[] }): React.JSX.Element | null {
  if (!props.topics.length) return null
  return (
    <section className="hot-topics" aria-label="Hot topics">
      <header className="hot-topics-head">
        <span className="section-title">Hot topics</span>
        <span className="muted">
          {props.topics.length} {props.topics.length === 1 ? 'topic' : 'topics'} several of your channels are talking about
        </span>
      </header>
      <ul className="hot-topic-list">
        {props.topics.map((t) => (
          <HotTopicItem key={t.id} topic={t} />
        ))}
      </ul>
    </section>
  )
}

function HotTopicItem(props: { topic: HotTopic }): React.JSX.Element {
  const { topic } = props
  const { notify } = useForge()
  const [open, setOpen] = useState(false)
  const [markVideos, setMarkVideos] = useState(true)
  const [busy, setBusy] = useState(false)
  const unwatched = topic.videos.filter((v) => v.status === 'unwatched')
  const r = topic.research

  const act = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      notify({ kind: 'error', text: (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') })
    } finally {
      setBusy(false)
    }
  }
  const undo = (marked: string[]) => ({
    label: 'Undo',
    run: () =>
      void act(async () => {
        for (const id of marked) await api.markUnwatched(id)
        await api.restoreHotTopic(topic.id)
      })
  })
  const gotIt = (): Promise<void> =>
    act(async () => {
      const out = await api.dismissHotTopic(topic.id, markVideos && unwatched.length > 0)
      const n = out.markedVideoIds.length
      notify({
        kind: 'info',
        text: n ? `Got it: “${topic.title}” (${n} video${n === 1 ? '' : 's'} marked done)` : `Got it: “${topic.title}”`,
        action: undo(out.markedVideoIds)
      })
    })
  const mute = (): Promise<void> =>
    act(async () => {
      await api.muteHotTopic(topic.id)
      notify({ kind: 'info', text: `Muted “${topic.title}”`, action: undo([]) })
    })

  return (
    <li className={`hot-topic${topic.kind ? ` kind-${topic.kind}` : ''}`}>
      <div className="hot-topic-title-row">
        {topic.kind && <span className={`hot-topic-kind kind-${topic.kind}`}>{KIND_LABEL[topic.kind]}</span>}
        <span className="hot-topic-title">{topic.title}</span>
        <span className="hot-topic-count muted">{topic.channelCount} channels</span>
      </div>
      {topic.gist && <p className="hot-topic-gist">{topic.gist}</p>}
      <div className="hot-topic-chips">
        {chips(topic.videos).map((c) => (
          <a
            key={c.video.videoId}
            className={`hot-chip${c.video.status === 'watched' ? ' done' : ''}`}
            href={c.video.url}
            target="_blank"
            rel="noreferrer"
            title={`${c.video.title}${c.more ? ` (+${c.more} more from this channel)` : ''}`}
          >
            {c.video.channelTitle}
            {c.more > 0 && <span className="hot-chip-more">+{c.more}</span>}
          </a>
        ))}
      </div>
      {r.status === 'done' && r.briefing && (
        <div className="hot-topic-briefing">
          <button type="button" className="link-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? 'Hide briefing' : 'Read briefing'}
          </button>
          {open && (
            <div className="hot-topic-briefing-body">
              <Markdown source={r.briefing} />
              {r.sources.length > 0 && (
                <div className="hot-topic-sources">
                  <span className="muted">Sources:</span>
                  {r.sources.map((s, i) => (
                    <a key={s.url} href={s.url} target="_blank" rel="noreferrer" title={s.url}>
                      [{i + 1}] {s.title || hostOf(s.url)}
                    </a>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {r.status === 'pending' && (
        <p className="hot-topic-note muted">{r.note ?? 'Researching soon…'}</p>
      )}
      {r.status === 'failed' && (
        <p className="hot-topic-note muted">
          {r.note ?? 'Research failed.'}{' '}
          <button
            type="button"
            className="link-btn"
            disabled={busy}
            onClick={() => void act(async () => void (await api.retryHotTopicResearch(topic.id)))}
          >
            Try again
          </button>
        </p>
      )}
      <div className="hot-topic-actions">
        <button type="button" className="btn" disabled={busy} onClick={() => void gotIt()}>
          Got it
        </button>
        {unwatched.length > 0 && (
          <label className="hot-topic-mark">
            <input type="checkbox" checked={markVideos} onChange={(e) => setMarkVideos(e.target.checked)} />
            also mark its {unwatched.length} video{unwatched.length === 1 ? '' : 's'} watched / read
          </label>
        )}
        <button type="button" className="btn ghost" disabled={busy} onClick={() => void mute()} title="Never show this topic again">
          Mute topic
        </button>
      </div>
    </li>
  )
}

/** One chip per channel (its newest video), with how many more it posted on the topic. */
function chips(videos: HotTopicVideo[]): { video: HotTopicVideo; more: number }[] {
  const out = new Map<string, { video: HotTopicVideo; more: number }>()
  for (const v of videos) {
    const c = out.get(v.channelId)
    if (c) c.more++
    else out.set(v.channelId, { video: v, more: 0 })
  }
  return [...out.values()]
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}
