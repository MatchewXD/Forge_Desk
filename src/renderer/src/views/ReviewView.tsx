import { useEffect, useMemo, useState } from 'react'
import {
  mergeConflictGate,
  mergeEntryShown,
  mergeFinishedNotice,
  mergeQueueLabel,
  type CommandRun,
  type MergePlan,
  type MergeQueueEntry,
  type MergeQueueView,
  type MergeResult,
  type ReviewBranchStatus,
  type ReviewDiff,
  type ReviewItem
} from '@shared/review/model.ts'
import { useForge } from '../store'
import { mergeNotices, useMergeQueue } from '../components/MergeQueueBadge'
import { ReportMarkdown as Markdown } from '../components/ReportMarkdown'
import { AutoMergeLog, PolicyChip, useAutoMerge } from '../components/AutoMerge'
import { samePath } from '@shared/review/policy.ts'

const api = window.forge
const ipcMessage = (e: unknown): string => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

interface Group {
  key: string
  title: string
  repoPath: string | null
  items: ReviewItem[]
}

/** Group by repo (else project), keep newest first, then pull each item's unmerged dependencies ahead of it. */
function groupItems(items: ReviewItem[], statuses: Map<number, ReviewBranchStatus>): Group[] {
  const groups = new Map<string, Group>()
  for (const item of items) {
    const key = item.repoPath?.toLowerCase().replace(/\\/g, '/') ?? `project-${item.project?.id ?? 'none'}`
    let g = groups.get(key)
    if (!g) {
      g = { key, title: item.project?.title ?? 'No project', repoPath: item.repoPath, items: [] }
      groups.set(key, g)
    }
    g.items.push(item)
  }
  for (const g of groups.values()) g.items = mergeOrder(g.items, statuses)
  return [...groups.values()]
}

function mergeOrder(items: ReviewItem[], statuses: Map<number, ReviewBranchStatus>): ReviewItem[] {
  const byBranch = new Map(items.filter((i) => i.branch).map((i) => [i.branch!, i]))
  const out: ReviewItem[] = []
  const seen = new Set<number>()
  const visit = (item: ReviewItem): void => {
    if (seen.has(item.task.id)) return
    seen.add(item.task.id)
    for (const dep of statuses.get(item.task.id)?.dependsOn ?? []) {
      const other = byBranch.get(dep)
      if (other) visit(other)
    }
    out.push(item)
  }
  items.forEach(visit)
  return out
}

function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000)
  if (s < 90) return 'just now'
  if (s < 5400) return `${Math.round(s / 60)} min ago`
  if (s < 129600) return `${Math.round(s / 3600)} h ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** Review & Merge: everything in Review, with its report, diff and a guarded Merge. Never pushes. */
export function ReviewView({ onOpenTask }: { onOpenTask: (id: number) => void }): React.JSX.Element {
  const forge = useForge()
  const items = forge.review
  const [statuses, setStatuses] = useState<Map<number, ReviewBranchStatus>>(new Map())
  const [merging, setMerging] = useState<ReviewItem | null>(null)
  const queue = useMergeQueue()
  const [showing, setShowing] = useState<MergeQueueEntry | null>(null)
  const entryOf = (taskId: number): MergeQueueEntry | null =>
    [...(queue?.entries ?? [])].reverse().find((e) => e.taskId === taskId) ?? null

  const ids = items.map((i) => i.task.id).join(',')
  useEffect(() => {
    let live = true
    for (const item of items) {
      api.review
        .status(item.task.id)
        .then((s) => live && setStatuses((prev) => new Map(prev).set(item.task.id, s)))
        .catch(() => undefined)
    }
    return () => {
      live = false
    }
  }, [ids, forge.version])

  const groups = useMemo(() => groupItems(items, statuses), [items, statuses])
  const byBranch = useMemo(() => new Map(items.filter((i) => i.branch).map((i) => [i.branch!, i])), [items])
  const autoMerge = useAutoMerge().data
  const policyOf = (repoPath: string | null) =>
    repoPath ? autoMerge?.policies.find((p) => samePath(p.repoPath, repoPath))?.policy ?? null : null

  return (
    <div className="view review-view">
      <div className="view-main">
        <header className="view-header">
          <div>
            <h1>Review</h1>
            <p className="muted">
              {items.length === 0
                ? 'Nothing waiting for review.'
                : `${items.length} item${items.length === 1 ? '' : 's'} waiting for you. Merging never pushes.`}
            </p>
          </div>
        </header>
        <div className="review-body">
          {queue && queue.entries.length > 0 && <MergeQueuePanel queue={queue} onOpenTask={onOpenTask} onShow={setShowing} />}
          {groups.map((g) => (
            <section key={g.key} className="review-group">
              <h2 className="review-group-title">
                {g.title}
                {g.repoPath && <span className="review-repo mono">{g.repoPath}</span>}
                {policyOf(g.repoPath) && <PolicyChip policy={policyOf(g.repoPath)!} />}
              </h2>
              {g.items.map((item) => (
                <ReviewCard
                  key={item.task.id}
                  item={item}
                  status={statuses.get(item.task.id) ?? null}
                  byBranch={byBranch}
                  onOpenTask={onOpenTask}
                  onMerge={() => setMerging(item)}
                  queued={entryOf(item.task.id)}
                  queue={queue?.entries ?? []}
                  onShowResult={setShowing}
                />
              ))}
            </section>
          ))}
          {items.length === 0 && (
            <p className="muted review-empty">When Claude Code hands work back, it shows up here to review and merge.</p>
          )}
          <AutoMergeLog onOpenTask={onOpenTask} />
        </div>
      </div>
      {merging && (
        <MergeDialog
          item={merging}
          status={statuses.get(merging.task.id) ?? null}
          last={entryOf(merging.task.id)}
          onClose={() => setMerging(null)}
        />
      )}
      {showing && <MergeResultDialog entry={showing} onClose={() => setShowing(null)} />}
    </div>
  )
}

function ReviewCard(props: {
  item: ReviewItem
  status: ReviewBranchStatus | null
  byBranch: Map<string, ReviewItem>
  onOpenTask: (id: number) => void
  onMerge: () => void
  /** Its newest merge-queue entry (Forge #325), if any */
  queued: MergeQueueEntry | null
  queue: MergeQueueEntry[]
  onShowResult: (e: MergeQueueEntry) => void
}): React.JSX.Element {
  const { item, status, queued } = props
  const inQueue = queued != null && (queued.status === 'queued' || queued.status === 'running')
  const forge = useForge()
  const [showDiff, setShowDiff] = useState(false)
  const [sendingBack, setSendingBack] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const report = item.report

  const act = async (fn: () => Promise<unknown>, done: string): Promise<void> => {
    setBusy(true)
    try {
      await fn()
      forge.notify({ kind: 'info', text: done })
      await forge.refresh()
    } catch (e) {
      forge.notify({ kind: 'error', text: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const deps = status?.dependsOn ?? []
  const canMerge = Boolean(status && !status.error && !status.merged && status.ahead > 0)

  return (
    <article className="review-card">
      <div className="review-card-head">
        <button type="button" className="link-btn review-title" onClick={() => props.onOpenTask(item.task.id)}>
          <span className="muted">#{item.task.id}</span> {item.task.title}
        </button>
        <span className="muted review-when" title={new Date(item.sortAt).toLocaleString()}>
          {timeAgo(item.sortAt)}
        </span>
      </div>
      {item.path.length > 0 && <div className="muted review-path">{item.path.join(' › ')}</div>}
      <div className="review-meta">
        <span>
          Branch <code>{item.branch ?? '—'}</code>
        </span>
        {report?.commit && (
          <span>
            Commit <code>{report.commit}</code>
            {status?.tip && status.tip !== report.commit && (
              <span className="muted"> (tip now {status.tip})</span>
            )}
          </span>
        )}
        {status?.baseBranch && !status.error && (
          <span className="muted">
            {status.ahead} commit{status.ahead === 1 ? '' : 's'} ahead of {status.baseBranch}
            {status.behind > 0 ? `, ${status.behind} behind` : ''} · {status.files.length} file{status.files.length === 1 ? '' : 's'}
          </span>
        )}
      </div>

      {queued && mergeEntryShown(queued) && (
        <div className={`review-flag merge-queue-state ${queued.status === 'stopped' ? 'bad' : queued.status === 'merged' ? 'ok' : 'info'}`}>
          {queued.result ? (
            <button type="button" className="link-btn" onClick={() => props.onShowResult(queued)}>
              {mergeQueueLabel(queued, props.queue)}
            </button>
          ) : (
            mergeQueueLabel(queued, props.queue)
          )}
          {queued.status === 'queued' && (
            <button
              type="button"
              className="link-btn merge-queue-cancel"
              onClick={() => void act(() => api.review.cancelQueued(queued.id), `Cancelled the merge of #${item.task.id}.`)}
            >
              Cancel
            </button>
          )}
          {queued.status === 'stopped' && queued.result?.outcome === 'conflict' && (
            <button
              type="button"
              className="link-btn merge-queue-resolve"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const t = await api.review.requestConflictFix(item.task.id, queued.result?.conflicts ?? [])
                  await api.review.dismissQueued(queued.id)
                  return t
                }, `Asked Claude Code to resolve the conflicts of #${item.task.id}.`)
              }
            >
              Ask Claude Code to resolve
            </button>
          )}
          {(queued.status === 'stopped' || queued.status === 'merged') && (
            <button
              type="button"
              className="link-btn merge-queue-dismiss"
              title="Hide this result on the card (the Merge queue list keeps it)"
              onClick={() => void api.review.dismissQueued(queued.id).catch((e) => forge.notify({ kind: 'error', text: ipcMessage(e) }))}
            >
              Dismiss
            </button>
          )}
        </div>
      )}
      {status?.error && <div className="review-flag bad">{status.error}</div>}
      {status?.merged && <div className="review-flag ok">Already merged into {status.baseBranch}. Mark it done.</div>}
      {status?.mergeState && (
        <div
          className={`review-flag merge-state ${status.mergeState.kind === 'ready' ? 'ok' : status.mergeState.kind === 'autofix' ? 'info' : 'warn'}`}
          title={status.mergeState.conflicts.length ? status.mergeState.conflicts.join('\n') : undefined}
        >
          {status.mergeState.kind === 'autofix' && status.mergeState.fixTaskId != null ? (
            <button type="button" className="link-btn" onClick={() => props.onOpenTask(status.mergeState!.fixTaskId!)}>
              {status.mergeState.text}
            </button>
          ) : (
            status.mergeState.text
          )}
        </div>
      )}
      {deps.length > 0 && (
        <div className="review-flag warn">
          Built on unmerged {deps.length === 1 ? 'branch' : 'branches'}{' '}
          {deps.map((d, i) => {
            const other = props.byBranch.get(d)
            return (
              <span key={d}>
                {i > 0 && ', '}
                <code>{d}</code>
                {other && <> (#{other.task.id})</>}
              </span>
            )
          })}
          . Merge {deps.length === 1 ? 'that' : 'those'} first.
        </div>
      )}

      {report && report.attention.length > 0 && (
        <div className="review-attention">
          <div className="review-attention-title">Needs your attention</div>
          <ul>
            {report.attention.map((a, i) => (
              <li key={i}>
                <Markdown text={a} className="inline-md" />
              </li>
            ))}
          </ul>
        </div>
      )}

      {report ? (
        <details className="review-report">
          <summary>Report · {new Date(report.createdAt).toLocaleString()}</summary>
          <Markdown text={report.text} />
        </details>
      ) : (
        <p className="muted">No hand-back report on this item.</p>
      )}

      <div className="review-actions">
        <button
          type="button"
          className="btn"
          disabled={!status || Boolean(status.error) || status.files.length === 0}
          onClick={() => setShowDiff((v) => !v)}
        >
          {showDiff ? 'Hide changes' : 'View changes'}
        </button>
        <button type="button" className="btn primary" disabled={!canMerge || busy || inQueue} onClick={props.onMerge}>
          {inQueue ? 'In the merge queue' : 'Merge…'}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => setSendingBack((v) => !v)}>
          Send back
        </button>
        <button
          type="button"
          className="btn ghost"
          disabled={busy}
          onClick={() => {
            if (window.confirm(`Mark “${item.task.title}” done without merging?`)) {
              void act(() => api.review.markDone(item.task.id), `Marked “${item.task.title}” done`)
            }
          }}
        >
          Mark done without merging
        </button>
      </div>

      {sendingBack && (
        <div className="review-sendback">
          <textarea
            rows={3}
            placeholder="What needs changing? This is added as your note and the item goes back to To Do."
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="review-actions">
            <button
              type="button"
              className="btn primary"
              disabled={!draft.trim() || busy}
              onClick={() => void act(() => api.review.sendBack(item.task.id, draft), `Sent “${item.task.title}” back`)}
            >
              Send back to To Do
            </button>
            <button type="button" className="btn ghost" onClick={() => setSendingBack(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {showDiff && <DiffPanel taskId={item.task.id} />}
    </article>
  )
}

function DiffPanel({ taskId }: { taskId: number }): React.JSX.Element {
  const [diff, setDiff] = useState<ReviewDiff | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    api.review
      .diff(taskId)
      .then((d) => live && setDiff(d))
      .catch((e) => live && setError((e as Error).message))
    return () => {
      live = false
    }
  }, [taskId])
  if (error) return <div className="review-flag bad">{error}</div>
  if (!diff) return <div className="muted">Loading changes…</div>
  return (
    <div className="review-diff">
      <ul className="review-files">
        {diff.files.map((f) => (
          <li key={f.path}>
            <span className={`file-status s-${f.status[0]}`}>{f.status[0]}</span> <span className="mono">{f.path}</span>
          </li>
        ))}
      </ul>
      <pre className="diff-text">
        {diff.diff.split('\n').map((line, i) => (
          <div
            key={i}
            className={
              line.startsWith('diff --git')
                ? 'd-file'
                : line.startsWith('@@')
                  ? 'd-hunk'
                  : line.startsWith('+') && !line.startsWith('+++')
                    ? 'd-add'
                    : line.startsWith('-') && !line.startsWith('---')
                      ? 'd-del'
                      : undefined
            }
          >
            {line || ' '}
          </div>
        ))}
      </pre>
      {diff.truncated && <p className="muted">The diff is cut short here; it’s too long to show in full.</p>}
    </div>
  )
}

function RunLog({ runs }: { runs: CommandRun[] }): React.JSX.Element {
  return (
    <ol className="run-log">
      {runs.map((r, i) => (
        <li key={i} className={r.skipped ? 'skipped' : r.ok ? 'ok' : 'bad'}>
          <details open={!r.ok && !r.skipped}>
            <summary>
              <span className="run-mark">{r.skipped ? '–' : r.ok ? '✓' : '✗'}</span> <code>{r.command}</code>
              {r.skipped && <span className="muted"> (skipped)</span>}
            </summary>
            {r.output && <pre className="run-output">{r.output}</pre>}
          </details>
        </li>
      ))}
    </ol>
  )
}

function MergeDialog(props: {
  item: ReviewItem
  status: ReviewBranchStatus | null
  /** The item's newest merge-queue entry (Forge #339: a conflict it stopped on is shown first) */
  last: MergeQueueEntry | null
  onClose: () => void
}): React.JSX.Element {
  const { item, onClose } = props
  const forge = useForge()
  const [plan, setPlan] = useState<MergePlan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [anyway, setAnyway] = useState(false)
  const [resolved, setResolved] = useState<string | null>(null)
  const predicted = props.status?.mergeState?.kind === 'conflicts' ? props.status.mergeState.conflicts : []
  const gate = anyway ? null : mergeConflictGate(props.last, props.status?.tip ?? plan?.tip ?? null, predicted)

  useEffect(() => {
    api.review
      .plan(item.task.id)
      .then(setPlan)
      .catch((e) => setError((e as Error).message))
  }, [item.task.id])

  // Forge #325: Merge only adds it to the merge queue and closes; the merge runs in the background.
  const merge = async (): Promise<void> => {
    if (!plan) return
    setAdding(true)
    try {
      const e = await api.review.merge(item.task.id, plan.tip)
      const finished = mergeFinishedNotice(e)
      if (finished || e.status === 'cancelled') {
        // Forge #339: it already finished (a conflict stops at once): say how, not "added to the queue".
        mergeNotices.announced.add(e.id)
        if (finished) forge.notify(finished)
      } else {
        mergeNotices.watched.add(e.id)
        const view = await api.review.queue()
        forge.notify({
          kind: 'info',
          text: `#${item.task.id} added to the merge queue: ${mergeQueueLabel(e, view.entries)}. You can keep working; you’ll be told when it finishes.`
        })
      }
      onClose()
    } catch (e) {
      setError(ipcMessage(e))
    } finally {
      setAdding(false)
    }
  }

  // Waiting / auto-merge running in this repo don't block queueing: the queue runs them in turn.
  const blockers = (plan?.blockers ?? []).filter((b) => !/^Not now: auto-merge is working|^Another merge is running/.test(b))
  return (
    <div className="modal-backdrop" role="presentation" onClick={() => !adding && onClose()}>
      <div className="modal review-modal" role="dialog" aria-label="Merge" onClick={(e) => e.stopPropagation()}>
        <h2>
          Merge #{item.task.id} {item.task.title}
        </h2>
        {error && <div className="review-flag bad">{error}</div>}
        {gate && (
          <div className="merge-conflict-gate">
            <div className="review-flag bad">
              {gate.lastStopped
                ? `The last merge of #${item.task.id} stopped on a conflict, and the branch hasn’t changed since. Merging again would stop the same way.`
                : `Merging #${item.task.id} now would stop on a conflict with ${plan?.baseBranch ?? 'the base branch'}.`}
            </div>
            <p>Conflicts in:</p>
            <ul className="review-files">
              {gate.files.map((f) => (
                <li key={f} className="mono">
                  {f}
                </li>
              ))}
            </ul>
            {resolved ? (
              <div className="review-flag ok">{resolved}</div>
            ) : (
              <p className="muted">
                Claude Code can merge the base branch into this branch, resolve the conflicts there and hand it back; then merge
                it from here.
              </p>
            )}
            <div className="review-actions">
              {!resolved && (
                <button
                  type="button"
                  className="btn primary"
                  disabled={adding}
                  onClick={() => {
                    setAdding(true)
                    api.review
                      .requestConflictFix(item.task.id, gate.files)
                      .then(async (t) => {
                        if (props.last && gate.lastStopped) await api.review.dismissQueued(props.last.id).catch(() => undefined)
                        setResolved(`Queued #${t.id} for Claude Code: “${t.title}”.`)
                        forge.notify({ kind: 'info', text: `Queued #${t.id} for Claude Code to resolve the conflicts of #${item.task.id}.` })
                        await forge.refresh()
                      })
                      .catch((e) => setError(ipcMessage(e)))
                      .finally(() => setAdding(false))
                  }}
                >
                  Ask Claude Code to resolve
                </button>
              )}
              {!resolved && (
                <button type="button" className="btn ghost" disabled={adding} onClick={() => setAnyway(true)}>
                  Merge anyway…
                </button>
              )}
              <button type="button" className="btn ghost" disabled={adding} onClick={onClose}>
                {resolved ? 'Close' : 'Cancel'}
              </button>
            </div>
          </div>
        )}
        {!gate && !plan && !error && <p className="muted">Checking the repo…</p>}

        {!gate && plan && (
          <>
            {blockers.map((b, i) => (
              <div key={i} className="review-flag bad">
                {b}
              </div>
            ))}
            {plan.warnings.map((w, i) => (
              <div key={i} className="review-flag warn">
                {w}
              </div>
            ))}
            <p>
              This goes into the <strong>merge queue</strong> and runs in the background (one merge at a time per repo, in the
              order you click), so you can keep using Forge Desk. It runs, in order (stopping at the first failure; nothing is
              pushed):
            </p>
            <pre className="plan-steps">{plan.steps.join('\n')}</pre>
            {plan.versionBump && (
              <p className="muted">
                The version goes from {plan.versionBump.from} to {plan.versionBump.to} (semver minor), amended into the
                merge commit, so the installed app knows a newer build is ready.
              </p>
            )}
            <p className="muted">
              On a conflict or a failing check the base branch is left as it was and the card says why. On success the item
              is marked done. The card and the sidebar show its progress.
            </p>
            <div className="review-actions">
              <button type="button" className="btn primary" disabled={blockers.length > 0 || adding} onClick={() => void merge()}>
                {adding ? 'Adding…' : `Merge into ${plan.baseBranch} (in the background)`}
              </button>
              <button type="button" className="btn ghost" disabled={adding} onClick={onClose}>
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** The merge queue (Forge #325): what's running, what's waiting (Cancel), and the latest results. */
function MergeQueuePanel(props: {
  queue: MergeQueueView
  onOpenTask: (id: number) => void
  onShow: (e: MergeQueueEntry) => void
}): React.JSX.Element {
  const forge = useForge()
  const active = props.queue.entries.filter((e) => e.status === 'queued' || e.status === 'running')
  const recent = props.queue.entries.filter((e) => e.status !== 'queued' && e.status !== 'running').slice(-8).reverse()
  const cancel = async (e: MergeQueueEntry): Promise<void> => {
    try {
      await api.review.cancelQueued(e.id)
      forge.notify({ kind: 'info', text: `Cancelled the merge of #${e.taskId}.` })
    } catch (err) {
      forge.notify({ kind: 'error', text: ipcMessage(err) })
    }
  }
  const line = (e: MergeQueueEntry): React.JSX.Element => (
    <li key={e.id} className={`merge-queue-line status-${e.status}`}>
      <button type="button" className="link-btn" onClick={() => props.onOpenTask(e.taskId)}>
        #{e.taskId} {e.taskTitle}
      </button>
      <span className="muted">{e.source === 'auto' ? ' · auto-merge' : ''}</span>
      <span className="merge-queue-label">
        {e.result ? (
          <button type="button" className="link-btn" onClick={() => props.onShow(e)}>
            {mergeQueueLabel(e, props.queue.entries)}
          </button>
        ) : (
          mergeQueueLabel(e, props.queue.entries)
        )}
      </span>
      {e.status === 'queued' && e.source === 'manual' && (
        <button type="button" className="link-btn" onClick={() => void cancel(e)}>
          Cancel
        </button>
      )}
    </li>
  )
  return (
    <section className="review-group merge-queue-panel" id="merge-queue">
      <h2 className="review-group-title">Merge queue</h2>
      {active.length > 0 ? <ul className="merge-queue-list">{active.map(line)}</ul> : <p className="muted">Nothing waiting.</p>}
      {recent.length > 0 && (
        <details open>
          <summary className="muted">Recent ({recent.length})</summary>
          <ul className="merge-queue-list">{recent.map(line)}</ul>
        </details>
      )}
    </section>
  )
}

/** A finished queued merge: its result, conflicts, checks and follow-ups (what the old dialog showed). */
function MergeResultDialog({ entry, onClose }: { entry: MergeQueueEntry; onClose: () => void }): React.JSX.Element {
  const forge = useForge()
  const result = entry.result as MergeResult
  const [running, setRunning] = useState(false)
  const [extra, setExtra] = useState<CommandRun[]>([])
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const step = async (fn: () => Promise<CommandRun | null>, done?: string): Promise<void> => {
    setRunning(true)
    try {
      const r = await fn()
      if (r) setExtra((prev) => [...prev, r])
      if (done) setNote(done)
      await forge.refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onClick={() => !running && onClose()}>
      <div className="modal review-modal" role="dialog" aria-label="Merge result" onClick={(e) => e.stopPropagation()}>
        <h2>
          Merge #{entry.taskId} {entry.taskTitle}
        </h2>
        {error && <div className="review-flag bad">{error}</div>}
        <div
          className={`review-flag ${result.outcome === 'merged' ? 'ok' : result.outcome === 'verify-failed' || result.outcome === 'conflict' ? 'warn' : 'bad'}`}
        >
          {result.message}
        </div>
        {result.conflicts.length > 0 && (
          <ul className="review-files">
            {result.conflicts.map((f) => (
              <li key={f} className="mono">
                {f}
              </li>
            ))}
          </ul>
        )}
        <RunLog runs={[...result.runs, ...extra]} />
        {result.outcome === 'merged' && result.version && (
          <p className="muted">
            The version is now {result.version}. For Forge Desk itself, the installed app offers to rebuild and install it
            once the merge queue is empty.
          </p>
        )}
        {note && <div className="review-flag ok">{note}</div>}
        <div className="review-actions">
          {result.outcome === 'conflict' && !note && (
            <button
              type="button"
              className="btn primary"
              disabled={running}
              onClick={() =>
                void step(async () => {
                  const t = await api.review.requestConflictFix(entry.taskId, result.conflicts)
                  setNote(`Queued #${t.id} for Claude Code: “${t.title}”.`)
                  return null
                })
              }
            >
              Ask Claude Code to resolve
            </button>
          )}
          {entry.source === 'manual' &&
            result.outcome === 'merged' &&
            result.followUps.map((cmd) => {
              const ran = extra.some((r) => r.command === cmd)
              return (
                <button
                  key={cmd}
                  type="button"
                  className="btn"
                  disabled={running || ran}
                  onClick={() => {
                    if (window.confirm(`The report lists a follow-up. Run it now in ${entry.repoPath}?\n\n${cmd}`)) {
                      void step(() => api.review.runFollowUp(entry.taskId, cmd))
                    }
                  }}
                >
                  {ran ? 'Ran' : 'Run'} <code>{cmd}</code>
                </button>
              )
            })}
          <button type="button" className="btn ghost" disabled={running} onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
