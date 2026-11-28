import { useEffect, useMemo, useState } from 'react'
import type {
  CommandRun,
  MergePlan,
  MergeResult,
  ReviewBranchStatus,
  ReviewDiff,
  ReviewItem
} from '@shared/review/model.ts'
import { useForge } from '../store'
import { ReportMarkdown as Markdown } from '../components/ReportMarkdown'
import { AutoMergeLog, PolicyChip, useAutoMerge } from '../components/AutoMerge'
import { samePath } from '@shared/review/policy.ts'

const api = window.forge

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
      {merging && <MergeDialog item={merging} onClose={() => setMerging(null)} />}
    </div>
  )
}

function ReviewCard(props: {
  item: ReviewItem
  status: ReviewBranchStatus | null
  byBranch: Map<string, ReviewItem>
  onOpenTask: (id: number) => void
  onMerge: () => void
}): React.JSX.Element {
  const { item, status } = props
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
        <button type="button" className="btn primary" disabled={!canMerge || busy} onClick={props.onMerge}>
          Merge…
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

function MergeDialog({ item, onClose }: { item: ReviewItem; onClose: () => void }): React.JSX.Element {
  const forge = useForge()
  const [plan, setPlan] = useState<MergePlan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<MergeResult | null>(null)
  const [extra, setExtra] = useState<CommandRun[]>([])
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    api.review
      .plan(item.task.id)
      .then(setPlan)
      .catch((e) => setError((e as Error).message))
  }, [item.task.id])

  const merge = async (): Promise<void> => {
    if (!plan) return
    setRunning(true)
    try {
      setResult(await api.review.merge(item.task.id, plan.tip))
      await forge.refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setRunning(false)
    }
  }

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
      <div className="modal review-modal" role="dialog" aria-label="Merge" onClick={(e) => e.stopPropagation()}>
        <h2>
          Merge #{item.task.id} {item.task.title}
        </h2>
        {error && <div className="review-flag bad">{error}</div>}
        {!plan && !error && <p className="muted">Checking the repo…</p>}

        {plan && !result && (
          <>
            {plan.blockers.map((b, i) => (
              <div key={i} className="review-flag bad">
                {b}
              </div>
            ))}
            {plan.warnings.map((w, i) => (
              <div key={i} className="review-flag warn">
                {w}
              </div>
            ))}
            <p>This will run, in order (stopping at the first failure). Nothing is pushed.</p>
            <pre className="plan-steps">{plan.steps.join('\n')}</pre>
            {plan.versionBump && (
              <p className="muted">
                The version goes from {plan.versionBump.from} to {plan.versionBump.to} (semver minor), amended into the
                merge commit, so the installed app knows a newer build is ready.
              </p>
            )}
            <p className="muted">
              On a conflict the merge is aborted and everything is left as it was. If a check fails the merge stays
              (local only) and you can undo it here. On success the item is marked done.
            </p>
            <div className="review-actions">
              <button
                type="button"
                className="btn primary"
                disabled={plan.blockers.length > 0 || running}
                onClick={() => void merge()}
              >
                {running ? 'Merging and running checks…' : `Merge into ${plan.baseBranch}`}
              </button>
              <button type="button" className="btn ghost" disabled={running} onClick={onClose}>
                Cancel
              </button>
            </div>
          </>
        )}

        {result && (
          <>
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
                The version is now {result.version}. For Forge Desk itself, the installed app then offers to rebuild and
                install it.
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
                      const t = await api.review.requestConflictFix(item.task.id, result.conflicts)
                      setNote(`Queued #${t.id} for Claude Code: “${t.title}”.`)
                      return null
                    })
                  }
                >
                  Ask Claude Code to resolve
                </button>
              )}
              {result.outcome === 'verify-failed' && result.mergeCommit && !note && (
                <button
                  type="button"
                  className="btn danger"
                  disabled={running}
                  onClick={() => {
                    if (window.confirm(`Undo merge ${result.mergeCommit}? (git reset --keep HEAD^1 on ${result.baseBranch})`)) {
                      void step(() => api.review.undoMerge(item.task.id, result.mergeCommit!), 'Merge undone.')
                    }
                  }}
                >
                  Undo merge
                </button>
              )}
              {result.outcome === 'merged' &&
                result.followUps.map((cmd) => {
                  const ran = extra.some((r) => r.command === cmd)
                  return (
                    <button
                      key={cmd}
                      type="button"
                      className="btn"
                      disabled={running || ran}
                      onClick={() => {
                        if (window.confirm(`The report lists a follow-up. Run it now in ${plan?.repoPath}?\n\n${cmd}`)) {
                          void step(() => api.review.runFollowUp(item.task.id, cmd))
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
          </>
        )}
      </div>
    </div>
  )
}
