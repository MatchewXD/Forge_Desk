import { useEffect, useRef, useState } from 'react'
import type { UpdateBuildResult, UpdateStatus } from '@shared/update/model.ts'
import { loadPref, savePref } from '../lib'

const LOG_MAX = 40_000

/**
 * "A newer Forge Desk is ready. Rebuild and install?" (Forge #175). Shown by the installed app when
 * the checkout's base branch has a newer package.json version. "Not now" hides it until an even newer
 * version shows up (remembered per machine as forge:updateDismissed).
 */
export function UpdateBanner(): React.JSX.Element | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(() => loadPref<string | null>('updateDismissed', null))
  const [log, setLog] = useState('')
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<UpdateBuildResult | null>(null)
  // Auto-merge (Forge #207) already ran npm run dist: then it's just "Install".
  const [ready, setReady] = useState<string | null>(null)
  const logRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    void window.forge.update.status().then(setStatus, () => undefined)
    const offStatus = window.forge.update.onStatus(setStatus)
    const offOutput = window.forge.update.onOutput((chunk) => setLog((prev) => (prev + chunk).slice(-LOG_MAX)))
    return () => {
      offStatus()
      offOutput()
    }
  }, [])

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [log])

  useEffect(() => {
    if (!status?.available) return setReady(null)
    void window.forge.update.readyInstaller().then(setReady, () => setReady(null))
  }, [status?.checkoutVersion, status?.available, status?.checkedAt])

  const building = running || Boolean(status?.building)
  if (!status?.enabled || !status.available || !status.checkoutVersion) return null
  // Forge #325: never offer a rebuild in the middle of the merge queue; it shows once the queue is empty.
  if ((status.mergesPending ?? 0) > 0 && !building && !log) return null
  if (dismissed === status.checkoutVersion && !building && !log) return null

  const rebuild = async (): Promise<void> => {
    setRunning(true)
    setResult(null)
    setLog('')
    try {
      setResult(await window.forge.update.rebuild())
    } catch (err) {
      setResult({ ok: false, message: (err as Error).message, installer: null, exitCode: null })
    } finally {
      setRunning(false)
    }
  }
  const install = async (): Promise<void> => {
    setRunning(true)
    try {
      const r = await window.forge.update.install()
      setResult({ ok: r.ok, message: r.message, installer: ready, exitCode: null })
    } finally {
      setRunning(false)
    }
  }
  const dismiss = (): void => {
    savePref('updateDismissed', status.checkoutVersion)
    setDismissed(status.checkoutVersion)
    setLog('')
    setResult(null)
  }

  return (
    <div className="update-banner" role="status">
      <div className="update-head">
        <strong>{ready ? 'Update ready – Install' : 'A newer Forge Desk is ready. Rebuild and install?'}</strong>
        {!building && (
          <button type="button" className="icon-btn" onClick={dismiss} aria-label="Not now" title="Not now">
            ×
          </button>
        )}
      </div>
      <p className="update-sub">
        v{status.checkoutVersion} is on {status.baseBranch ?? 'main'} in <code>{status.checkoutPath}</code>; this app is
        v{status.installed}.
      </p>
      {status.blockers.length > 0 && !building && (
        <ul className="update-blockers">
          {status.blockers.map((b, i) => (
            <li key={i}>{b}</li>
          ))}
        </ul>
      )}
      {building && (
        <p className="update-sub">
          Building the installer with <code>npm run dist</code>… this takes a few minutes. When it’s done the installer
          starts and Forge Desk closes so it can update.
        </p>
      )}
      {ready && !building && !result && (
        <p className="update-sub">The installer is already built. Install when it suits you; Forge Desk closes while it updates.</p>
      )}
      {result && (
        <p className={result.ok ? 'update-ok' : 'update-error'}>
          {result.ok ? (ready ? result.message : `${result.message} Starting the installer…`) : result.message}
        </p>
      )}
      {log && (
        <pre className="update-log" ref={logRef}>
          {log}
        </pre>
      )}
      <div className="btn-group">
        {ready ? (
          <button type="button" className="btn primary" disabled={building || Boolean(result?.ok)} onClick={() => void install()}>
            Install
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={building || status.blockers.length > 0 || Boolean(result?.ok)}
            onClick={() => void rebuild()}
          >
            {building ? 'Building…' : result && !result.ok ? 'Try again' : 'Rebuild and install'}
          </button>
        )}
        {!building && (
          <button type="button" className="btn ghost" onClick={dismiss}>
            Not now
          </button>
        )}
        {!building && status.blockers.length > 0 && (
          <button type="button" className="btn ghost" onClick={() => void window.forge.update.check().then(setStatus)}>
            Check again
          </button>
        )}
      </div>
    </div>
  )
}
