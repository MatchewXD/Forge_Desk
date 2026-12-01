// The phone's Review tab (Forge #358): Claude Code's finished work, from the PC's Review snapshot in
// Supabase (review.ts), with Merge / Send back / Retry merge. The buttons only send a command: Forge
// Desk on the PC runs it through the Review page's own code and reports back, and this screen shows it
// live (Queued → Merging on PC → Merged / Failed). Description and notes come from the phone's synced
// copy of the board (DbHost.reviewTask).
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { HostClient } from '../db/protocol.ts'
import type { ReviewTaskLocal } from '../db/host.ts'
import {
  commandView,
  diffLines,
  newCommandId,
  reviewButtons,
  type RemoteCommand,
  type RemoteCommandKind,
  type RemoteReviewItem
} from '../../shared/review/remote-model.ts'
import { noteAuthor } from './detail.ts'
import {
  REVIEW_POLL_MS,
  changeLabel,
  filesSummary,
  loadReview,
  pcStatus,
  recentResults,
  sendCommand,
  shownCommand,
  workspaceId,
  type ReviewServer,
  type ReviewState
} from './review.ts'

export interface ReviewProps {
  server: ReviewServer
  host: HostClient
  /** Bumped after a sync pulled something (notes / descriptions may have changed) */
  version: number
  toast: (text: string) => void
  /** Item to open (from a `#review/<uid>` link), then cleared */
  openUid: string | null
  onOpenUid: (uid: string | null) => void
}

/** Ask again every REVIEW_POLL_MS while the page is visible. */
function useReviewState(server: ReviewServer) {
  const [state, setState] = useState<ReviewState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const reload = useCallback(async () => {
    try {
      setState(await loadReview(server))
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
    }, REVIEW_POLL_MS)
    const vis = () => document.visibilityState === 'visible' && void reload()
    document.addEventListener('visibilitychange', vis)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', vis)
    }
  }, [reload])
  return { state, error, now, reload }
}

export function ReviewScreen(props: ReviewProps): React.JSX.Element {
  const { server, openUid, onOpenUid } = props
  const { state, error, now, reload } = useReviewState(server)
  const pc = pcStatus(state?.pcSeenAt ?? null, now)
  const open = state?.items.find((i) => i.taskUid === openUid) ?? null
  const recent = state ? recentResults(state, now) : []
  return (
    <div className="screen">
      <div className="screen-head">
        <h2>Review</h2>
        <span className={`chip ${pc.online ? 'ok' : 'warn'}`}>{pc.online ? 'PC online' : 'PC offline?'}</span>
      </div>
      {!pc.online && state && <p className="banner warn">{pc.label}</p>}
      {error && <p className="error">{error}</p>}
      {!state && !error && <p className="muted">Loading…</p>}
      {state && state.items.length === 0 && <p className="empty">Nothing waiting for review.</p>}
      {state && state.items.length > 0 && (
        <ul className="list">
          {state.items.map((it) => (
            <ReviewCard key={it.taskUid} item={it} command={shownCommand(state.commands, it.taskUid, now)} now={now} onOpen={() => onOpenUid(it.taskUid)} />
          ))}
        </ul>
      )}
      {recent.length > 0 && (
        <section>
          <h3>Recently done from the phone</h3>
          <ul className="list">
            {recent.map((c) => (
              <RecentLine key={c.id} host={props.host} command={c} now={now} />
            ))}
          </ul>
        </section>
      )}
      {state?.publishedAt && <p className="muted small">Updated by the PC {new Date(state.publishedAt).toLocaleString()}</p>}
      {openUid !== null && openUid !== '' && state && !open && (
        <p className="muted">That item isn’t in Review any more.</p>
      )}
      {open && state && (
        <ReviewItemScreen {...props} item={open} state={state} now={now} reload={reload} onClose={() => onOpenUid(null)} />
      )}
    </div>
  )
}

function ReviewCard({ item, command, now, onOpen }: { item: RemoteReviewItem; command: RemoteCommand | null; now: number; onOpen: () => void }): React.JSX.Element {
  const cv = command ? commandView(command, now) : null
  return (
    <li className="item review-card">
      <button className="item-body" onClick={onOpen}>
        <div className="item-title">
          <span className="muted">#{item.number}</span> {item.title}
        </div>
        <div className="item-meta">
          {item.project && <span className="path">{[item.project, ...item.path].join(' › ')}</span>}
          {item.verdict && <span className={`tag ${item.verdict.verdict === 'PASS' ? 'pass' : 'concern'}`}>{item.verdict.verdict}</span>}
        </div>
        <div className="item-meta">
          {item.files.length > 0 && <span>{filesSummary(item.files)}</span>}
          {item.merge?.status === 'stopped' ? (
            <span className="bad">Stopped: {item.merge.reason}</span>
          ) : item.merge ? (
            <span>{item.merge.label}</span>
          ) : (
            item.mergeState && <span className={item.mergeState.kind === 'ready' ? 'good' : 'warn-text'}>{item.mergeState.text}</span>
          )}
        </div>
        {cv && <div className={`cmd ${cv.tone}`}>{cv.label}</div>}
      </button>
    </li>
  )
}

function RecentLine({ host, command, now }: { host: HostClient; command: RemoteCommand; now: number }): React.JSX.Element {
  const [local, setLocal] = useState<ReviewTaskLocal | null>(null)
  useEffect(() => {
    void host.call<ReviewTaskLocal | null>('reviewTask', command.task_uid).then(setLocal, () => undefined)
  }, [host, command.task_uid])
  const cv = commandView(command, now)
  return (
    <li className="item">
      <div className="item-body">
        <div className="item-title">{local ? `#${local.id} ${local.title}` : command.kind === 'send_back' ? 'Sent back' : 'Merge'}</div>
        <div className={`cmd ${cv.tone}`}>{cv.label}</div>
      </div>
    </li>
  )
}

function ReviewItemScreen(
  props: ReviewProps & { item: RemoteReviewItem; state: ReviewState; now: number; reload: () => Promise<void>; onClose: () => void }
): React.JSX.Element {
  const { server, host, version, toast, item, state, now, reload, onClose } = props
  const [local, setLocal] = useState<ReviewTaskLocal | null | undefined>(undefined)
  const [sendingBack, setSendingBack] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // One id per tap, reused if the send has to be retried (the server keeps it to one command).
  const [pending, setPending] = useState<{ id: string; kind: RemoteCommandKind } | null>(null)
  const [openFiles, setOpenFiles] = useState<Set<string>>(() => new Set())
  const [showVerdict, setShowVerdict] = useState(false)
  useEffect(() => {
    let cancelled = false
    host.call<ReviewTaskLocal | null>('reviewTask', item.taskUid).then(
      (r) => !cancelled && setLocal(r),
      () => !cancelled && setLocal(null)
    )
    return () => {
      cancelled = true
    }
  }, [host, item.taskUid, version])
  const command = shownCommand(state.commands, item.taskUid, now, 24 * 3600_000)
  const cv = command ? commandView(command, now) : null
  const buttons = reviewButtons(item, command)
  const diffByPath = useMemo(() => new Map(item.diffs.map((d) => [d.path, d])), [item.diffs])

  const send = async (kind: RemoteCommandKind, text: string | null = null) => {
    setBusy(true)
    setProblem(null)
    const p = pending && pending.kind === kind ? pending : { id: newCommandId(), kind }
    setPending(p)
    try {
      const ws = await workspaceId(server)
      const c = await sendCommand(server, ws, { id: p.id, kind, taskUid: item.taskUid, note: text })
      setPending(null)
      if (c.id !== p.id) toast('A merge for this item is already on its way')
      if (kind === 'send_back') {
        setSendingBack(false)
        setNote('')
      }
      await reload()
    } catch (err) {
      setProblem(`${(err as Error).message} Tap again to retry.`)
    } finally {
      setBusy(false)
    }
  }
  const merge = (kind: 'merge' | 'retry') => {
    if (!confirm(`${kind === 'retry' ? 'Retry the merge of' : 'Merge'} #${item.number} into ${item.baseBranch ?? 'main'}? Forge Desk on the PC merges it and runs every check first.`)) return
    void send(kind)
  }
  const toggle = (path: string) =>
    setOpenFiles((s) => {
      const n = new Set(s)
      if (n.has(path)) n.delete(path)
      else n.add(path)
      return n
    })

  return (
    <div className="detail" role="dialog" aria-label={`Review #${item.number}`}>
      <div className="detail-head">
        <button onClick={onClose}>‹ Back</button>
        <span className="muted">#{item.number}</span>
      </div>
      <div className="screen">
        <div>
          <h2 className="review-title">{item.title}</h2>
          <div className="muted small">{[item.project ?? 'No project', ...item.path].join(' › ')}</div>
        </div>

        {cv && <div className={`cmd big ${cv.tone}`}>{cv.label}</div>}
        {item.merge?.status === 'stopped' && (!command || command.status !== 'failed') && (
          <div className="cmd big bad">Merge stopped: {item.merge.reason}</div>
        )}
        {item.error && <p className="error">{item.error}</p>}

        <div className="actions">
          {buttons.merge && (
            <button className="primary" disabled={busy} onClick={() => merge('merge')}>
              Merge
            </button>
          )}
          {buttons.retry && (
            <button className="primary" disabled={busy} onClick={() => merge('retry')}>
              Retry merge
            </button>
          )}
          {buttons.sendBack && !sendingBack && (
            <button disabled={busy} onClick={() => setSendingBack(true)}>
              Send back
            </button>
          )}
        </div>
        {sendingBack && (
          <div className="card tight">
            <label>
              What needs changing? (becomes a note; the task goes back to the queue)
              <textarea rows={4} value={note} onChange={(e) => setNote(e.target.value)} autoFocus />
            </label>
            <div className="row">
              <button className="primary" disabled={busy || !note.trim()} onClick={() => void send('send_back', note)}>
                Send back
              </button>
              <button disabled={busy} onClick={() => setSendingBack(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {problem && <p className="error">{problem}</p>}

        <section className="card tight">
          <div className="facts-row">
            <span>{item.branch ?? 'no branch'}</span>
            {item.tip && <span className="muted">{item.tip}</span>}
          </div>
          <div className="muted small">
            {item.ahead} commit{item.ahead === 1 ? '' : 's'} ahead of {item.baseBranch ?? 'main'}
            {item.behind > 0 ? `, ${item.behind} behind` : ''}
          </div>
          {item.mergeState && <div className={item.mergeState.kind === 'ready' ? 'good' : 'warn-text'}>{item.mergeState.text}</div>}
        </section>

        {item.verdict && (
          <section className="card tight">
            <button className="verdict-head" onClick={() => setShowVerdict((v) => !v)}>
              <span className={`tag ${item.verdict.verdict === 'PASS' ? 'pass' : 'concern'}`}>Reviewer: {item.verdict.verdict}</span>
              <span className="grow">{item.verdict.summary ?? (item.verdict.verdict === 'PASS' ? 'Safe to merge' : 'Not without a look')}</span>
              <span className="muted">{showVerdict ? '▾' : '▸'}</span>
            </button>
            {showVerdict && <div className="note-text">{item.verdict.text}</div>}
          </section>
        )}

        {item.attention.length > 0 && (
          <section>
            <h3>Needs your attention</h3>
            <ul className="attention">
              {item.attention.map((a, i) => (
                <li key={i}>{a}</li>
              ))}
            </ul>
          </section>
        )}

        <section>
          <h3>
            Files <span className="count">{item.files.length ? filesSummary(item.files) : ''}</span>
          </h3>
          {item.diffTrimmed && <p className="muted small">Some diffs are trimmed: see the PC for the rest.</p>}
          <ul className="files">
            {item.files.map((f) => {
              const path = f.path.includes(' → ') ? f.path.split(' → ').at(-1)! : f.path
              const d = diffByPath.get(path)
              const isOpen = openFiles.has(f.path)
              return (
                <li key={f.path}>
                  <button className="file-row" onClick={() => toggle(f.path)} aria-expanded={isOpen}>
                    <span className="file-status">{f.status.slice(0, 1)}</span>
                    <span className="file-path">{f.path}</span>
                    <span className="file-count">{changeLabel(f)}</span>
                  </button>
                  {isOpen && (
                    <div className="diff">
                      {d && d.text ? (
                        <pre>
                          {diffLines(d.text).map((l, i) => (
                            <span key={i} className={`dl ${l.kind}`}>
                              {l.text || ' '}
                            </span>
                          ))}
                        </pre>
                      ) : (
                        <p className="muted small">No diff here: see the PC.</p>
                      )}
                      {d?.trimmed && <p className="muted small">Trimmed, see PC for the rest of this file.</p>}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </section>

        <section>
          <h3>Description</h3>
          {local === undefined ? (
            <p className="muted">Loading…</p>
          ) : local === null ? (
            <p className="muted">The description and notes arrive with the next sync.</p>
          ) : (
            <div className="note-text">{local.description || <span className="muted">No description.</span>}</div>
          )}
        </section>

        {local && local.notes.length > 0 && (
          <section>
            <h3>Notes (latest first)</h3>
            <ul className="notes">
              {local.notes.map((n) => (
                <li key={n.id}>
                  <div className="muted small">
                    {noteAuthor(n)} · {new Date(n.createdAt).toLocaleString()}
                  </div>
                  <div className="note-text">{n.text}</div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  )
}
