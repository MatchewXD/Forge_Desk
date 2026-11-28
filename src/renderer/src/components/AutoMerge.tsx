import { useCallback, useEffect, useState } from 'react'
import type { AutoMergeEntry, MergePolicy } from '@shared/review/policy.ts'
import type { AutoMergeOverview } from '../../../preload/api'
import { useForge } from '../store'

/** Auto-merge overview (policies, switches, log), reloaded whenever the DB changes. */
export function useAutoMerge(): { data: AutoMergeOverview | null; reload: () => Promise<void> } {
  const { version } = useForge()
  const [data, setData] = useState<AutoMergeOverview | null>(null)
  const reload = useCallback(async () => {
    try {
      setData(await window.forge.autoMerge.get())
    } catch {
      /* shown as nothing */
    }
  }, [])
  useEffect(() => {
    void reload()
  }, [reload, version])
  return { data, reload }
}

/**
 * Undo an auto-merge: reverts the merge commit (git revert -m 1), bumps the version and rebuilds
 * (Forge Desk); the task goes back to Review. If the merge had a migration, it then offers to
 * restore the DB backup made before it (Forge Desk restarts to do that).
 */
export function UndoAutoMergeButton(props: { entry: Pick<AutoMergeEntry, 'id' | 'taskTitle' | 'mergeCommit'>; onDone?: () => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const undo = async (): Promise<void> => {
    if (!window.confirm(`Undo the auto-merge of “${props.entry.taskTitle}”?\n\nThis reverts the merge${props.entry.mergeCommit ? ` ${props.entry.mergeCommit}` : ''} on main (git revert -m 1), bumps the version and rebuilds. Later merges stay. The task goes back to Review.`)) return
    setBusy(true)
    setMessage(null)
    try {
      const r = await window.forge.autoMerge.undo(props.entry.id)
      setMessage(`Reverted as ${r.revertCommit}${r.version ? ` (v${r.version})` : ''}.${r.build ? ` ${r.build.message}` : ''}`)
      if (
        r.backupPath &&
        window.confirm(`That merge added a database migration. Restore the database backup made before it?\n\n${r.backupPath}\n\nForge Desk restarts to do it; the current database is kept as a safety copy.`)
      ) {
        await window.forge.autoMerge.restoreBackup(props.entry.id)
      }
      props.onDone?.()
    } catch (err) {
      setMessage((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className="automerge-undo">
      <button type="button" className="btn ghost small" disabled={busy} onClick={() => void undo()}>
        {busy ? 'Undoing…' : 'Undo'}
      </button>
      {message && <span className="muted small">{message}</span>}
    </span>
  )
}

const timeOf = (iso: string): string =>
  new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/** Recent auto-merge runs (Review page): merged ones with Undo, fallbacks with their reasons. */
export function AutoMergeLog(props: { onOpenTask: (id: number) => void }): React.JSX.Element | null {
  const { data, reload } = useAutoMerge()
  if (!data || !data.log.length) return null
  return (
    <section className="automerge-log">
      <h2 className="section-title">Auto-merge</h2>
      <ul>
        {data.log.slice(0, 12).map((e) => (
          <li key={e.id} className={`automerge-entry ${e.outcome}${e.undoneAt ? ' undone' : ''}`}>
            <button type="button" className="link-btn" onClick={() => props.onOpenTask(e.taskId)} title="Open the task (reviewer note is there)">
              #{e.taskId} {e.summary || e.taskTitle}
            </button>
            <span className="muted small">
              {' '}
              {e.projectTitle} · {timeOf(e.createdAt)} · reviewer {e.reviewerVerdict ?? '—'}
              {e.outcome === 'merged' ? ` · merged ${e.mergeCommit}${e.version ? ` · v${e.version}` : ''}` : ''}
              {e.backupPath ? ' · DB backed up' : ''}
              {e.undoneAt ? ` · undone (${e.undoCommit})` : ''}
            </span>
            {e.outcome === 'manual' && <div className="automerge-reasons">Fell back to manual: {e.reasons.join('; ')}</div>}
            {e.outcome === 'merged' && !e.undoneAt && <UndoAutoMergeButton entry={e} onDone={() => void reload()} />}
          </li>
        ))}
      </ul>
    </section>
  )
}

export function PolicyChip(props: { policy: MergePolicy }): React.JSX.Element {
  return (
    <span
      className={`policy-chip ${props.policy}`}
      title={
        props.policy === 'auto'
          ? 'Auto-merge: after an independent review and all checks, the work queue merges finished tasks itself (never pushes).'
          : 'Manual: the reviewer writes a “safe to merge?” note, and you click Merge.'
      }
    >
      {props.policy === 'auto' ? 'Auto-merge' : 'Manual merge'}
    </span>
  )
}

/** Settings: auto-merge on/off, pause, and the merge policy of every project with a repo path. */
export function MergePolicySettings(): React.JSX.Element {
  const { data, reload } = useAutoMerge()
  const [error, setError] = useState<string | null>(null)
  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    setError(null)
    try {
      await fn()
      await reload()
    } catch (err) {
      setError((err as Error).message)
    }
  }
  return (
    <section className="today-section settings-section">
      <h2 className="section-title">Merging</h2>
      <p className="muted settings-intro">
        In <strong>auto</strong> repos the work queue merges a finished task into main itself, but only after an
        independent reviewer passes it, every check in the repo’s CLAUDE.md passes on the merged main, and none of the
        stop conditions apply (money, credentials, deleting data, PC control, [manual]; keyword hits are checked by the reviewer). It never pushes.
        In <strong>manual</strong> repos the reviewer still writes a “safe to merge?” note, and you merge from the Review page.
      </p>
      {data && (
        <>
          <label className="settings-check">
            <input type="checkbox" checked={data.settings.enabled} onChange={(e) => void act(() => window.forge.autoMerge.setEnabled(e.target.checked))} />
            Auto-merge on (off = no reviewer, nothing merged automatically; everything waits in Review as before)
          </label>
          <label className="settings-check">
            <input type="checkbox" checked={data.settings.paused} onChange={(e) => void act(() => window.forge.autoMerge.setPaused(e.target.checked))} />
            Paused (the reviewer still runs; nothing is merged)
          </label>
          <table className="policy-table">
            <tbody>
              {data.policies.map((p) => (
                <tr key={p.projectId}>
                  <td>{p.title}</td>
                  <td className="muted small">{p.repoPath}</td>
                  <td>
                    <select
                      value={p.policy}
                      disabled={p.locked}
                      title={p.locked ? 'Always manual: merging its main deploys the live website, so only Matt merges it.' : undefined}
                      onChange={(e) => void act(() => window.forge.autoMerge.setPolicy(p.projectId, e.target.value as MergePolicy))}
                    >
                      <option value="auto">auto</option>
                      <option value="manual">manual</option>
                    </select>
                    {p.locked ? <span className="muted small"> (always manual)</span> : p.isDefault && <span className="muted small"> (default)</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {error && <p className="error-text">{error}</p>}
    </section>
  )
}

/** The big "Pause auto-merge" switch under the queue badge. */
export function PauseAutoMergeSwitch(): React.JSX.Element | null {
  const { data, reload } = useAutoMerge()
  if (!data || !data.settings.enabled) return null
  const { paused, running } = data.settings
  return (
    <div className="automerge-switch">
      <button
        type="button"
        className={`btn small ${paused ? 'primary' : 'ghost'}`}
        title={paused ? 'Auto-merge is paused: finished tasks wait in Review. Click to resume.' : 'Stop the work queue from merging anything until you resume.'}
        onClick={() => void window.forge.autoMerge.setPaused(!paused).then(reload)}
      >
        {paused ? '▶ Resume auto-merge' : '❚❚ Pause auto-merge'}
      </button>
      {running && <span className="muted small">Merging #{running.taskId}…</span>}
    </div>
  )
}
