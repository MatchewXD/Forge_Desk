import { formatQueueTime, type QueueStatus } from '@shared/db/model.ts'
import { useForge } from '../store'
import { PauseAutoMergeSwitch } from './AutoMerge'

type Tone = 'off' | 'ok' | 'busy' | 'warn' | 'bad'

function describe(q: QueueStatus | null, now = Date.now()): { tone: Tone; label: string; detail: string } {
  if (!q || (q.status === 'stopped' && !q.startedAt)) {
    return { tone: 'off', label: 'Work queue off', detail: 'Start it with /work-queue in Claude Code.' }
  }
  const until = q.endsAt
    ? new Date(q.endsAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : null
  const beat = q.heartbeatAgeSeconds != null ? `Last heartbeat ${formatAge(q.heartbeatAgeSeconds)} ago.` : ''
  if (q.status === 'stopped' && q.shutdownAt && Date.parse(q.shutdownAt) > now) {
    const at = formatQueueTime(q.shutdownAt)
    return {
      tone: 'warn',
      label: `Shutting down at ${at}`,
      detail: `${q.stoppedReason ?? 'Stopped'}. "Shut down when done" was on, so this PC shuts down at ${at}. To cancel, run shutdown /a.`
    }
  }
  if (q.status === 'stopped') {
    return { tone: 'off', label: 'Work queue stopped', detail: `${q.stoppedReason ?? 'Stopped'}. Start it again with /work-queue.` }
  }
  if (!q.alive) {
    return {
      tone: 'bad',
      label: 'Work queue not responding',
      detail: `${beat} The Claude Code session was probably closed. Start /work-queue again.`
    }
  }
  if (q.status === 'running') {
    const task = q.currentTaskId ? `#${q.currentTaskId} ${q.currentTaskTitle ?? ''}`.trim() : 'a task'
    return {
      tone: 'busy',
      label: q.paused ? `Pausing after #${q.currentTaskId}` : `Working on #${q.currentTaskId}`,
      detail: `Working on ${task}.${q.paused ? ' Paused: it will wait after this task.' : ''}${until ? ` Runs until ${until}.` : ''}`
    }
  }
  if (q.status === 'paused') {
    return { tone: 'warn', label: 'Work queue paused', detail: `Resume it from Claude (set_queue_paused).${until ? ` Runs until ${until}.` : ''} ${beat}` }
  }
  return {
    tone: 'ok',
    label: until ? `Queue waiting · until ${until}` : 'Queue waiting',
    detail: `Waiting for claude-code tasks in linked projects. ${beat}`
  }
}

function formatAge(s: number): string {
  if (s < 90) return `${s}s`
  if (s < 5400) return `${Math.round(s / 60)} min`
  return `${Math.round(s / 3600)} h`
}

/**
 * Sidebar status of the /work-queue runner (data from the queue_state table), plus the
 * "shut down the PC when done" switch while a session is going.
 */
export function QueueBadge(): React.JSX.Element {
  const { queue, setQueueShutdownWhenDone } = useForge()
  const { tone, label, detail } = describe(queue)
  const running = queue != null && queue.status !== 'stopped'
  const shutdownHint = queue?.shutdownWhenDone
    ? `When the run reaches its time limit${queue.endsAt ? ` (${formatQueueTime(queue.endsAt)})` : ''} and no task is running, this PC shuts down after a 5-minute warning (cancel with shutdown /a).`
    : 'Turn on to shut this PC down when the run reaches its time limit (never mid-task; 5-minute warning).'
  return (
    <div className="queue-box">
      <div className={`queue-badge tone-${tone}`} title={detail} role="status" aria-label={`${label}. ${detail}`}>
        <span className="queue-dot" aria-hidden />
        <span className="queue-label">{label}</span>
      </div>
      {running && (
        <label className="queue-shutdown" title={shutdownHint}>
          <input
            type="checkbox"
            checked={queue.shutdownWhenDone}
            onChange={(e) => void setQueueShutdownWhenDone(e.target.checked)}
          />
          Shut down PC when done
        </label>
      )}
      <PauseAutoMergeSwitch />
    </div>
  )
}
