// Summarizing a video transcript with Claude (Forge #166). No Electron, no DB, no SDK: the API
// is reached through a SummaryClient (watch-anthropic.ts in the app, a fake in tests), so the
// same code could run in a cloud job later.
import { summaryCost } from './model.ts'
import type { TranscriptCue } from './watch-youtube.ts'

/**
 * One request to the model: plain text in, JSON matching `schema` (default SUMMARY_SCHEMA) out.
 * With `webSearch`, Claude may search the web (Anthropic's server-side web search tool) and the
 * answer is plain text (`text`, `json` null) with the cited pages in `sources`.
 */
export interface SummaryRequest {
  model: string
  system: string
  prompt: string
  maxTokens: number
  schema?: Record<string, unknown>
  webSearch?: { maxUses: number }
  /** Default 'low' */
  effort?: 'low' | 'medium' | 'high'
}

export interface SummaryResponse {
  /** The model's JSON output, already parsed (null for a webSearch request) */
  json: unknown
  inputTokens: number
  outputTokens: number
  /** webSearch requests: the answer text, the pages it cites, and how many searches ran */
  text?: string
  sources?: { title: string; url: string }[]
  webSearches?: number
}

/** What went wrong calling the API: auth = bad key (stop everything); rate = try again later. */
export type SummaryApiErrorKind = 'auth' | 'rate' | 'refusal' | 'other'

export class SummaryApiError extends Error {
  readonly kind: SummaryApiErrorKind
  /** Tokens billed by a call that still failed (refusal, cut off, not JSON) */
  readonly usage: { inputTokens: number; outputTokens: number } | null
  constructor(kind: SummaryApiErrorKind, message: string, usage: { inputTokens: number; outputTokens: number } | null = null) {
    super(message)
    this.name = 'SummaryApiError'
    this.kind = kind
    this.usage = usage
  }
}

export interface SummaryClient {
  complete(req: SummaryRequest): Promise<SummaryResponse>
}

/** The JSON shape every call returns (a chunk's notes or the final summary). */
export const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    tldr: { type: 'string' },
    key_points: { type: 'array', items: { type: 'string' } },
    moments: {
      type: 'array',
      items: {
        type: 'object',
        properties: { seconds: { type: 'integer' }, label: { type: 'string' } },
        required: ['seconds', 'label'],
        additionalProperties: false
      }
    }
  },
  required: ['tldr', 'key_points', 'moments'],
  additionalProperties: false
} as const

export interface SummaryResult {
  tldr: string
  keyPoints: string[]
  moments: { seconds: number; label: string }[]
}

export interface SummaryCall {
  model: string
  inputTokens: number
  outputTokens: number
  costUsd: number
  /** What the call was for (default 'summary'); hot-topic calls carry their topic */
  purpose?: 'summary' | 'topics' | 'research' | 'ai_news'
  topicId?: number | null
  webSearches?: number
}

/** Max characters of transcript per request (~50K tokens): long videos are chunked. */
export const SUMMARY_CHUNK_CHARS = 200_000
/** Output budget per call (includes any thinking). */
const MAX_OUTPUT_TOKENS = 8_000

const SYSTEM = `You summarize YouTube videos from their transcripts for a busy viewer who reads summaries instead of watching.
Write in plain, direct English, even if the video is in another language. Report what the speakers actually say: their claims, arguments, numbers, recommendations and conclusions. Don't add outside facts or opinions, and don't pad.
Transcripts are often auto-generated captions: names and terms may be misspelled, and there is no punctuation or speaker labels. Fix obvious caption errors silently when the meaning is clear.
The transcript has [m:ss] or [h:mm:ss] time markers. A moment's "seconds" must come from the marker of the paragraph where it happens.`

function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/**
 * Transcript as compact text: cues merged into paragraphs of about `everySeconds`, each starting
 * with its time marker. Far fewer tokens than one line per cue, and enough for timestamp links.
 */
export function transcriptText(cues: TranscriptCue[], everySeconds = 30): string[] {
  const paras: string[] = []
  let start = -1
  let words: string[] = []
  const flush = (): void => {
    if (words.length) paras.push(`[${clock(start)}] ${words.join(' ')}`)
    words = []
  }
  for (const c of cues) {
    const text = c.text.replace(/\s+/g, ' ').trim()
    if (!text) continue
    if (start < 0 || c.start - start >= everySeconds) {
      flush()
      start = c.start
    }
    // Rolling auto-captions repeat the previous line; skip exact repeats.
    if (words.at(-1) !== text) words.push(text)
  }
  flush()
  return paras
}

/** Split paragraphs into chunks of at most `maxChars` (a paragraph is never split). */
export function chunkParagraphs(paras: string[], maxChars = SUMMARY_CHUNK_CHARS): string[] {
  const chunks: string[] = []
  let cur = ''
  for (const p of paras) {
    if (cur && cur.length + p.length + 1 > maxChars) {
      chunks.push(cur)
      cur = ''
    }
    cur = cur ? `${cur}\n${p}` : p
  }
  if (cur) chunks.push(cur)
  return chunks
}

/** Rough input-token estimate (≈3.5 characters per token for English captions). */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 3.5)
}

/** What summarizing this transcript will roughly cost, for the cap check (before spending). */
export function estimateSummaryCost(model: string, cues: TranscriptCue[]): number {
  const chunks = chunkParagraphs(transcriptText(cues))
  const overhead = 600
  let cost = 0
  for (const c of chunks) cost += summaryCost(model, estimateTokens(c.length) + overhead, 1_500)
  if (chunks.length > 1) cost += summaryCost(model, chunks.length * 800 + overhead, 1_500)
  return cost
}

export interface VideoMeta {
  title: string
  channel: string
  publishedAt: string
  durationSeconds: number | null
}

function header(meta: VideoMeta): string {
  const len = meta.durationSeconds ? `, length ${clock(meta.durationSeconds)}` : ''
  return `Video: "${meta.title}" by ${meta.channel} (published ${meta.publishedAt.slice(0, 10)}${len})`
}

const FINAL_SPEC = `Return JSON with:
- "tldr": 2-3 sentences: what the video is about and its main takeaway.
- "key_points": 4-8 bullets, one sentence each, the most important points in the order they come up.
- "moments": 3-6 notable moments worth jumping to (a key claim, a story, a surprising turn), each with "seconds" (from the time markers) and a short "label" (under 12 words).`

const CHUNK_SPEC = `This is part {i} of {n} of a long transcript. Take notes on this part only. Return JSON with:
- "tldr": 2-3 sentences on what this part covers.
- "key_points": up to 8 one-sentence points from this part.
- "moments": up to 4 notable moments in this part, each with "seconds" (from the time markers) and a short "label".`

function clean(json: unknown): SummaryResult {
  const o = (json ?? {}) as { tldr?: unknown; key_points?: unknown; moments?: unknown }
  const str = (x: unknown): string => (typeof x === 'string' ? x.trim() : '')
  const keyPoints = Array.isArray(o.key_points) ? o.key_points.map(str).filter(Boolean) : []
  const moments = Array.isArray(o.moments)
    ? o.moments
        .map((m) => ({ seconds: Math.round(Number((m as { seconds?: unknown })?.seconds)), label: str((m as { label?: unknown })?.label) }))
        .filter((m) => Number.isFinite(m.seconds) && m.seconds >= 0 && m.label)
    : []
  const tldr = str(o.tldr)
  if (!tldr) throw new SummaryApiError('other', 'The model returned an empty summary')
  return { tldr, keyPoints, moments }
}

/**
 * Summarize a transcript. Short ones (most videos) take one call. Longer ones are chunked: one
 * call per chunk for notes, then one small call combining the notes. `onCall` is told about every
 * call's usage as it happens, so spending is recorded even if a later call fails.
 */
export async function summarizeTranscript(
  client: SummaryClient,
  model: string,
  meta: VideoMeta,
  cues: TranscriptCue[],
  onCall: (call: SummaryCall) => void
): Promise<SummaryResult> {
  const chunks = chunkParagraphs(transcriptText(cues))
  if (!chunks.length) throw new SummaryApiError('other', 'The transcript is empty')
  const call = async (prompt: string): Promise<SummaryResult> => {
    const record = (inputTokens: number, outputTokens: number): void =>
      onCall({ model, inputTokens, outputTokens, costUsd: summaryCost(model, inputTokens, outputTokens) })
    let res: SummaryResponse
    try {
      res = await client.complete({ model, system: SYSTEM, prompt, maxTokens: MAX_OUTPUT_TOKENS })
    } catch (err) {
      if (err instanceof SummaryApiError && err.usage) record(err.usage.inputTokens, err.usage.outputTokens)
      throw err
    }
    record(res.inputTokens, res.outputTokens)
    return clean(res.json)
  }

  let result: SummaryResult
  if (chunks.length === 1) {
    result = await call(`${header(meta)}\n\n<transcript>\n${chunks[0]}\n</transcript>\n\n${FINAL_SPEC}`)
  } else {
    const notes: SummaryResult[] = []
    for (let i = 0; i < chunks.length; i++) {
      const spec = CHUNK_SPEC.replace('{i}', String(i + 1)).replace('{n}', String(chunks.length))
      notes.push(await call(`${header(meta)}\n\n<transcript_part>\n${chunks[i]}\n</transcript_part>\n\n${spec}`))
    }
    const combined = notes
      .map(
        (n, i) =>
          `<part number="${i + 1}">\nSummary: ${n.tldr}\nPoints:\n${n.keyPoints.map((p) => `- ${p}`).join('\n')}\nMoments:\n${n.moments
            .map((m) => `- [${clock(m.seconds)}] (${m.seconds}s) ${m.label}`)
            .join('\n')}\n</part>`
      )
      .join('\n')
    result = await call(
      `${header(meta)}\n\nThe transcript was too long for one pass, so here are notes on each part, in order. Write the summary of the whole video from them.\n\n${combined}\n\n${FINAL_SPEC} Use the seconds given in the notes.`
    )
  }

  // Keep it tidy: the counts asked for, moments in order and inside the video.
  const end = meta.durationSeconds ?? Math.ceil(Math.max(0, ...cues.map((c) => c.start + c.dur)))
  return {
    tldr: result.tldr,
    keyPoints: result.keyPoints.slice(0, 8),
    moments: result.moments
      .filter((m) => !end || m.seconds <= end)
      .sort((a, b) => a.seconds - b.seconds)
      .slice(0, 6)
  }
}
