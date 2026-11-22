// Desktop notifications for Claude Code + the /work-queue runner (Forge #219).
//
// notify(message): shows a Windows toast through the user's ~/.claude/notify.ps1 (the same script
// the Claude Code hooks use). FORGE_DESK_NOTIFY_CMD (a JSON array, e.g. ["node","stub.js"]) replaces
// the command, with the message appended as the last argument; "off" disables notices. Never throws:
// a notice that can't be shown is not worth failing the runner for.
//
// stopHookShouldNotify(...): the decision behind scripts/stop-hook.ts, Claude Code's Stop hook. A turn
// end only means "your turn" when nothing is still working: no background subagent / shell is still
// running, and the session isn't a /work-queue dispatcher whose runner is still going (the runner
// shows its own "Queue empty" / "Queue stopped" notices instead).
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const NOTIFY_TITLE = 'Claude Code'
export const QUEUE_EMPTY_MESSAGE = 'Queue empty - Claude Code needs more work'
export const queueStoppedMessage = (reason: string | null | undefined): string => `Queue stopped: ${reason || 'stopped'}`

/** The command that shows `message`, or null when notices are off / there's no notify.ps1. */
export function notifyCommand(message: string, title = NOTIFY_TITLE): [string, string[]] | null {
  const override = process.env.FORGE_DESK_NOTIFY_CMD
  if (override === 'off') return null
  if (override) {
    const [program, ...pre] = JSON.parse(override) as string[]
    return [program, [...pre, message]]
  }
  const script = join(homedir(), '.claude', 'notify.ps1')
  if (process.platform !== 'win32' || !existsSync(script)) return null
  return ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Title', title, '-Message', message]]
}

/** Show a notice. Returns true if the command ran. */
export function notify(message: string, title = NOTIFY_TITLE): boolean {
  try {
    const cmd = notifyCommand(message, title)
    if (!cmd) return false
    execFileSync(cmd[0], cmd[1], { stdio: 'ignore', windowsHide: true, timeout: 20_000 })
    return true
  } catch {
    return false
  }
}

type Block = { type?: string; id?: string; name?: string; tool_use_id?: string; content?: unknown; text?: string }

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((b: Block) => (typeof b === 'string' ? b : (b?.text ?? textOf(b?.content)))).join('\n')
  return ''
}

/** What a session transcript (Claude Code's .jsonl, one entry per line) says about this session. */
export interface TranscriptFacts {
  /** It ran /work-queue and its `queue.ts start` succeeded */
  workQueue: boolean
  /** tool_use ids of background subagents / shells that haven't reported back yet */
  pendingBackground: string[]
}

export function readTranscriptFacts(jsonl: string): TranscriptFacts {
  let workQueueCommand = false
  let started = false
  const background = new Set<string>()
  const finished = new Set<string>()
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    let e: { type?: string; message?: { content?: unknown } }
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    // A background task's completion arrives as a <task-notification> naming its tool-use id. It is
    // logged in several entry shapes (queue-operation, queued_command attachment, user message), so
    // look at the raw line rather than one field.
    if (line.includes('task-notification')) {
      for (const m of line.matchAll(/<tool-use-id>([^<\\]+)<\/tool-use-id>/g)) finished.add(m[1].trim())
    }
    if (e.type !== 'user' && e.type !== 'assistant') continue
    const content = e.message?.content
    if (e.type === 'user') {
      const text = textOf(typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b: Block) => b?.type === 'text') : '')
      if (text.includes('<command-name>/work-queue</command-name>')) workQueueCommand = true
    }
    if (!Array.isArray(content)) continue
    for (const b of content as Block[]) {
      if (b?.type !== 'tool_result' || !b.tool_use_id) continue
      const t = textOf(b.content)
      if (/^\s*Async agent launched/.test(t) || /running in background with ID/i.test(t)) background.add(b.tool_use_id)
      if (/"event"\s*:\s*"started"/.test(t)) started = true
    }
  }
  return {
    workQueue: workQueueCommand && started,
    pendingBackground: [...background].filter((id) => !finished.has(id))
  }
}

/**
 * Should Claude Code's Stop hook show "Finished - your turn"? Not while background work is still
 * running in the session, and not in a /work-queue dispatcher whose runner is alive or has stopped
 * (the runner notifies on its own). Everything else (a normal session whose turn is over, a
 * work-queue session whose runner died without stopping) gets the notice.
 */
export function stopHookShouldNotify(facts: TranscriptFacts, queue: { alive: boolean; status: string } | null): boolean {
  if (facts.pendingBackground.length > 0) return false
  if (facts.workQueue && queue && (queue.alive || queue.status === 'stopped')) return false
  return true
}
