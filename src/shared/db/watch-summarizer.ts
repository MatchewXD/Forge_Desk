// Background summary queue for "Summarize" channels (Forge #166). Runs one video at a time, after
// each feed check, without blocking anything: the app awaits nothing from it except progress.
// No Electron imports: the repository, the API client and the network are passed in, so the same
// queue could run in a cloud job later.
import { WATCH_SUMMARY_MAX_ATTEMPTS, WATCH_TRANSCRIPT_MAX_ATTEMPTS } from './model.ts'
import type { WatchRepository } from './watch-repository.ts'
import { WatchError, type FetchLike } from './watch-feed.ts'
import { SummaryApiError, estimateSummaryCost, summarizeTranscript, type SummaryClient } from './watch-summary.ts'
import { fetchTranscript, type YtDlpRunner } from './watch-youtube.ts'

/** Why the last run stopped early: no API key, key rejected, the monthly cap, or rate-limited/offline. */
export type SummarizerStop = 'no_key' | 'auth' | 'cap' | 'rate'

export interface SummarizerProgress {
  running: boolean
  /** Videos finished in this run (summarized, no transcript, or failed for now) */
  done: number
  /** done + still due: "Summarizing {done + 1} of {total}" */
  total: number
  currentTitle: string | null
  stopped: SummarizerStop | null
  /** Human-readable reason for `stopped` */
  message: string | null
  finishedAt: string | null
}

export interface SummarizerDeps {
  repo: WatchRepository
  /** The API client, or null when no API key is set */
  getClient: () => Promise<SummaryClient | null>
  fetch?: FetchLike
  /** undefined = find yt-dlp on PATH; null = don't use it */
  ytdlp?: YtDlpRunner | null
  /** Waits between quick re-asks for an empty caption track (tests pass a no-op) */
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
  onProgress?: (p: SummarizerProgress) => void
}

/** Auto-captions can appear a while after upload: a video younger than this with none is retried. */
const CAPTION_GRACE_MS = 48 * 3600_000
const NO_CAPTIONS_RETRY_MS = 3 * 3600_000
const RATE_RETRY_MS = 15 * 60_000

const IDLE: SummarizerProgress = {
  running: false,
  done: 0,
  total: 0,
  currentTitle: null,
  stopped: null,
  message: null,
  finishedAt: null
}

export class WatchSummarizer {
  private deps: SummarizerDeps
  private progress: SummarizerProgress = { ...IDLE }
  private current: Promise<SummarizerProgress> | null = null

  constructor(deps: SummarizerDeps) {
    this.deps = deps
  }

  status(): SummarizerProgress {
    return { ...this.progress }
  }

  /** Work through every due summary. One run at a time: a call during a run gets that run. */
  run(): Promise<SummarizerProgress> {
    this.current ??= this.work().finally(() => {
      this.current = null
    })
    return this.current
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  private update(patch: Partial<SummarizerProgress>): void {
    this.progress = { ...this.progress, ...patch }
    this.deps.onProgress?.(this.status())
  }

  private stop(stopped: SummarizerStop, message: string): void {
    this.update({ stopped, message })
  }

  private async work(): Promise<SummarizerProgress> {
    const { repo } = this.deps
    let done = 0
    this.progress = { ...IDLE }
    repo.retryEmptyTranscriptsOnce()
    const due = repo.dueSummaryCount(this.now())
    if (due === 0) {
      this.update({ finishedAt: this.now().toISOString() })
      return this.status()
    }
    this.update({ running: true, total: due })
    try {
      let stats = repo.getSummaryStats(this.now())
      if (stats.monthSpentUsd >= stats.monthlyCapUsd) {
        repo.markCapReached(this.now())
        this.stop('cap', capMessage(stats.monthlyCapUsd))
        return this.status()
      }
      const client = await this.deps.getClient()
      if (!client) {
        this.stop('no_key', 'Add your Anthropic API key under Watch List › Summaries to start summarizing.')
        return this.status()
      }
      const seen = new Set<string>()
      for (;;) {
        const job = repo.nextSummaryJob(this.now())
        if (!job || seen.has(job.video.videoId)) break
        seen.add(job.video.videoId)
        const v = job.video
        this.update({ currentTitle: v.title, total: done + repo.dueSummaryCount(this.now()) })
        try {
          let transcript: Awaited<ReturnType<typeof fetchTranscript>>
          try {
            transcript = await fetchTranscript(v.videoId, { fetch: this.deps.fetch, ytdlp: this.deps.ytdlp, sleep: this.deps.sleep })
          } catch (err) {
            // YouTube keeps refusing the transcript: after a few tries (growing waits between them),
            // stop holding the video on the Read list and show it on the Watch List instead.
            if (err instanceof WatchError && job.attempts + 1 >= WATCH_TRANSCRIPT_MAX_ATTEMPTS) {
              repo.markNoTranscript(v.videoId, null, this.now(), `Gave up on the transcript after ${job.attempts + 1} tries: ${err.message}`)
              done++
              this.update({ done, currentTitle: null })
              continue
            }
            throw err
          }
          if (!transcript || transcript.cues.length === 0) {
            const young = this.now().getTime() - Date.parse(v.publishedAt) < CAPTION_GRACE_MS
            if (young && job.attempts + 1 < WATCH_SUMMARY_MAX_ATTEMPTS) {
              repo.recordSummaryFailure(v.videoId, 'No captions yet (YouTube adds auto-captions a while after upload)', {
                now: this.now(),
                retryInMs: NO_CAPTIONS_RETRY_MS
              })
            } else {
              repo.markNoTranscript(v.videoId, transcript?.durationSeconds ?? null, this.now())
            }
          } else {
            stats = repo.getSummaryStats(this.now())
            const estimate = estimateSummaryCost(stats.model, transcript.cues)
            if (stats.monthSpentUsd + estimate > stats.monthlyCapUsd) {
              repo.markCapReached(this.now())
              this.stop('cap', capMessage(stats.monthlyCapUsd))
              break
            }
            const result = await summarizeTranscript(
              client,
              stats.model,
              {
                title: v.title,
                channel: v.channelTitle,
                publishedAt: v.publishedAt,
                durationSeconds: transcript.durationSeconds
              },
              transcript.cues,
              (call) => repo.recordApiUsage(v.videoId, call, this.now())
            )
            const end = transcript.cues.at(-1)
            repo.saveSummary(
              v.videoId,
              result,
              {
                model: stats.model,
                durationSeconds: transcript.durationSeconds ?? (end ? Math.round(end.start + end.dur) : null),
                transcriptSource: transcript.source
              },
              this.now()
            )
          }
        } catch (err) {
          if (err instanceof SummaryApiError && err.kind === 'auth') {
            this.stop('auth', err.message)
            break
          }
          if (err instanceof SummaryApiError && err.kind === 'rate') {
            this.safeFail(v.videoId, err.message, { countAttempt: false, retryInMs: RATE_RETRY_MS })
            this.stop('rate', err.message)
            break
          }
          const message = err instanceof SummaryApiError || err instanceof WatchError ? err.message : String(err)
          this.safeFail(v.videoId, message, {})
        }
        done++
        this.update({ done, currentTitle: null })
      }
    } finally {
      this.update({ running: false, currentTitle: null, finishedAt: this.now().toISOString() })
    }
    return this.status()
  }

  /** Record a failure; the video may be gone (channel removed mid-run), which is fine. */
  private safeFail(videoId: string, message: string, opts: { countAttempt?: boolean; retryInMs?: number }): void {
    try {
      this.deps.repo.recordSummaryFailure(videoId, message, { now: this.now(), ...opts })
    } catch {
      /* no longer queued */
    }
  }
}

function capMessage(cap: number): string {
  return `Monthly spending cap of $${cap.toFixed(2)} reached: summaries are paused until next month or until you raise the cap.`
}
