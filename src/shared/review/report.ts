// Pure parsers for the Review & Merge page: the /next-task hand-back report and a repo's
// CLAUDE.md verification commands. No Node or Electron imports.
import type { Note } from '../db/model.ts'
import type { ReviewReport } from './model.ts'

/** A note is a hand-back report when it has the report's Repo/Branch line (or "## Done:" heading). */
export function isReportNote(text: string): boolean {
  return /\*\*Branch:\*\*/.test(text) || /^##\s+Done:/m.test(text)
}

/** Value of `**Label:** \`value\`` in the report's header line. */
function field(text: string, label: string): string | null {
  const m = new RegExp(`\\*\\*${label}:\\*\\*\\s*\`([^\`]+)\``, 'i').exec(text)
  return m ? m[1].trim() : null
}

/** Lines of the section whose heading matches `heading`, up to the next heading of any level. */
function section(text: string, heading: RegExp): string[] {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && heading.test(l))
  if (start < 0) return []
  const out: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break
    out.push(line)
  }
  return out
}

/** Top-level bullets of a section (continuation lines are joined onto their bullet). */
function bullets(lines: string[]): string[] {
  const out: string[] = []
  for (const line of lines) {
    const m = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (m) out.push(m[1].trim())
    else if (line.trim() && out.length) out[out.length - 1] += ` ${line.trim()}`
    else if (line.trim()) out.push(line.trim())
  }
  return out.filter((b) => !/^nothing\.?$/i.test(b))
}

/** Programs a follow-up command may start with. Never git (no pushing from here). */
const FOLLOW_UP_PROGRAMS = /^(npm|npx|pnpm|yarn|node|python|py|pip|cargo|go|make|dotnet|powershell|pwsh)\s/i

/** Backticked commands in the given text that look like follow-ups to run after merging. */
export function extractCommands(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const cmd = m[1].trim()
    if (!FOLLOW_UP_PROGRAMS.test(cmd) || /\bgit\b/i.test(cmd)) continue
    if (!out.includes(cmd)) out.push(cmd)
  }
  return out
}

export function parseReport(note: Note): ReviewReport {
  const attention = bullets(section(note.text, /needs your attention/i))
  return {
    noteId: note.id,
    createdAt: note.createdAt,
    author: note.author,
    text: note.text,
    repo: field(note.text, 'Repo'),
    branch: field(note.text, 'Branch'),
    commit: field(note.text, 'Commit'),
    attention,
    followUps: extractCommands(attention.join('\n'))
  }
}

/** The latest hand-back report among an item's notes (oldest first), or null. */
export function latestReport(notes: Note[]): ReviewReport | null {
  for (let i = notes.length - 1; i >= 0; i--) {
    if (isReportNote(notes[i].text)) return parseReport(notes[i])
  }
  return null
}

/** Branch from the "Started by Claude Code on branch `…`" note (latest wins). */
export function startedBranch(notes: Note[]): string | null {
  for (let i = notes.length - 1; i >= 0; i--) {
    const m = /on branch\s+`([^`]+)`/i.exec(notes[i].text)
    if (m) return m[1].trim()
  }
  return null
}

/** Commands that are clearly checks (test / typecheck / lint / build), not dev servers or installs. */
const CHECK_COMMAND = /\b(test|tests|typecheck|type-check|tsc|lint|check|build|pytest|vitest|jest)\b/i
const NOT_A_CHECK = /\b(dev|start|serve|watch|install|dist|deploy|publish|push|release|mcp)\b/i

function backticked(line: string): string[] {
  return [...line.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim())
}

/** `npm run test:db` etc. — a runnable command, not a file name or a flag. */
function looksRunnable(cmd: string): boolean {
  return /^[\w.-]+(\s|$)/.test(cmd) && /\s/.test(cmd) && !/^git\s/i.test(cmd)
}

/**
 * The verification commands a repo's CLAUDE.md names. Preferred: a line that says
 * "verification commands" and lists them in backticks. Otherwise: the check-like commands
 * (test / typecheck / lint / build) at the start of the bullets of a "Commands" section.
 */
export function verificationCommands(claudeMd: string): string[] {
  const uniq = (xs: string[]): string[] => [...new Set(xs)]
  for (const line of claudeMd.split(/\r?\n/)) {
    if (!/verification commands?/i.test(line)) continue
    const cmds = backticked(line).filter(looksRunnable)
    if (cmds.length) return uniq(cmds)
  }
  const lines = section(claudeMd, /commands/i)
  const out: string[] = []
  for (const line of lines) {
    const m = /^\s{0,3}[-*+]\s+`([^`\n]+)`/.exec(line)
    if (!m) continue
    const cmd = m[1].trim()
    if (looksRunnable(cmd) && CHECK_COMMAND.test(cmd) && !NOT_A_CHECK.test(cmd)) out.push(cmd)
  }
  return uniq(out)
}
