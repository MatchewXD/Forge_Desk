import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type {
  Assignee,
  CalendarEvent,
  CalendarSource,
  CreateTaskInput,
  QueueStatus,
  Note,
  Task,
  TaskNode,
  TodayView,
  UpdateTaskInput,
  WatchChannelMode,
  WatchList,
  WatchVideo,
  RunningTimer,
  TimerStartInput,
  WeekTime
} from '@shared/db/model.ts'
import { addDays, toLocalDateString } from '@shared/db/dates.ts'
import type { EmailList } from '@shared/email/model.ts'
import type { ReviewItem } from '@shared/review/model.ts'
import type { CountdownStatus, CreateCountdownInput, UpdateCountdownInput } from '@shared/db/countdown.ts'
import { formatDuration } from '@shared/db/model.ts'
import type { UpNextItem } from '@shared/db/up-next.ts'
import type { NowState } from '@shared/db/now.ts'
import { DAY_JOB_RUNNING_MESSAGE } from '@shared/db/day-job.ts'
import type { WatchSummarizerStatus } from '../../preload/api'
import { loadPref, longDate, savePref } from './lib'

const api = window.forge

export interface Notice {
  id: number
  kind: 'info' | 'error'
  text: string
  action?: { label: string; run: () => void }
}

export type AssigneeFilter = Assignee | 'all'

export interface ForgeData {
  /** Active tree: open items (done ancestors only as context), filtered by assignee. */
  tree: TaskNode[]
  assigneeFilter: AssigneeFilter
  setAssigneeFilter: (f: AssigneeFilter) => void
  /** Project filter shared by Board and Timeline (null = all projects). Remembered per machine. */
  projectFilter: number | null
  setProjectFilter: (id: number | null) => void
  /** Bumps on every data refresh (incl. external changes) so per-item fetches can follow. */
  version: number
  /** /work-queue runner status (null until first load) */
  queue: QueueStatus | null
  /** Switch "shut down the PC when done" for the running /work-queue session */
  setQueueShutdownWhenDone: (on: boolean) => Promise<void>
  /** Pause / resume or stop one work-queue lane (Forge #310; null = the main lane) */
  setQueueLanePaused: (lane: number | null, paused: boolean) => Promise<void>
  stopQueueLane: (lane: number | null) => Promise<void>
  /** Items in Review, newest first (Review & Merge page + sidebar badge) */
  review: ReviewItem[]
  listNotes: (taskId: number) => Promise<Note[]>
  addNote: (taskId: number, text: string) => Promise<boolean>
  /** Completed archive tree: done items + recurring completion logs, open ancestors as context. */
  completed: TaskNode[]
  today: TodayView | null
  loaded: boolean
  notice: Notice | null
  notify: (n: Omit<Notice, 'id'>) => void
  dismissNotice: () => void
  refresh: () => Promise<void>
  createTask: (input: CreateTaskInput) => Promise<Task | null>
  /** Resolves false if the update was rejected (the error is shown as a notice). */
  updateTask: (id: number, patch: UpdateTaskInput) => Promise<boolean>
  moveTask: (id: number, parentId: number | null, index?: number) => Promise<void>
  /** Complete an item (recurring: log the occurrence and roll forward). Shows a notice with Undo. */
  complete: (task: Task, cascade?: boolean) => Promise<void>
  /** Reopen a done item (and its done ancestors) back into the active tree. */
  reopen: (task: Task) => Promise<void>
  deleteTask: (id: number) => Promise<void>
  /** Watch List: unwatched videos, recently watched, followed channels (null until first load) */
  watch: WatchList | null
  /** A feed check is running (started from the UI) */
  watchChecking: boolean
  markWatched: (video: WatchVideo) => Promise<void>
  markUnwatched: (video: WatchVideo) => Promise<void>
  /** Resolves false if the channel couldn't be added (the error is shown as a notice). */
  addWatchChannel: (input: string, hideShorts: boolean) => Promise<boolean>
  removeWatchChannel: (channelId: string) => Promise<void>
  setWatchHideShorts: (channelId: string, hide: boolean) => Promise<void>
  checkWatchFeeds: (opts?: { quiet?: boolean }) => Promise<void>
  /** "Pull recent videos" (Forge #210): the channel's videos from the last N hours (the setting) */
  pullWatchRecent: (channelId: string) => Promise<void>
  /** "Recent videos on add" in hours (0 = start empty); false if refused (the error is shown) */
  setWatchBackfillHours: (hours: number) => Promise<boolean>
  /** Configured calendar feeds (secret addresses are never sent to the renderer) */
  calendars: CalendarSource[]
  /** Calendar occurrences for today and tomorrow (read-only) */
  events: CalendarEvent[]
  addCalendar: (name: string, url: string) => Promise<boolean>
  renameCalendar: (id: string, name: string) => Promise<boolean>
  removeCalendar: (id: string) => Promise<boolean>
  refreshCalendars: () => Promise<void>
  /** Email page: cached Gmail headers + per-tab unread counts (null until first load) */
  email: EmailList | null
  /** Link a Patreon RSS link to a channel; true on success */
  setWatchPatreon: (channelId: string, url: string) => Promise<boolean>
  removeWatchPatreon: (channelId: string) => Promise<void>
  /** Countdowns (e.g. Go Public) with readiness and days left; [] until first load */
  countdowns: CountdownStatus[]
  /** Resolve false if rejected (the error is shown as a notice). */
  createCountdown: (input: CreateCountdownInput) => Promise<boolean>
  updateCountdown: (id: number, patch: UpdateCountdownInput) => Promise<boolean>
  deleteCountdown: (id: number) => Promise<void>
  /** Idea Vault: unsorted ideas waiting in the Inbox (sidebar badge) */
  ideaInbox: number
  /** The running time-tracking timer (null = none). Lives in the DB, so it survives restarts. */
  timer: RunningTimer | null
  /** Time tracked this week (Monday to today) */
  weekTime: WeekTime | null
  /** Start a timer on an item (stops any other running timer) */
  startTimer: (taskId: number) => Promise<void>
  /** Free-text timer: description + item, category or client › project (Forge #182); false on error */
  startFreeTimer: (input: TimerStartInput) => Promise<boolean>
  stopTimer: () => Promise<void>
  /**
   * Forge #198: a timer start is waiting for "Stop the day-job timer now?" (the day-job timer only
   * stops by hand). Answer with answerDayJobPrompt.
   */
  dayJobPrompt: boolean
  answerDayJobPrompt: (stop: boolean) => void
  /** Summary queue state (null until first load) */
  summarizer: WatchSummarizerStatus | null
  /** Mark a Read list item read (toast with Undo) */
  markRead: (video: WatchVideo) => Promise<void>
  setWatchChannelMode: (channelId: string, mode: WatchChannelMode) => Promise<void>
  /** Verify + save the Anthropic API key; true on success */
  setAnthropicKey: (key: string) => Promise<boolean>
  removeAnthropicKey: () => Promise<void>
  setWatchSummarySettings: (patch: { model?: string; monthlyCapUsd?: number }) => Promise<boolean>
  retryWatchSummary: (video: WatchVideo) => Promise<void>
  /** Up Next (Forge #176): the ordered focus list, Now first ([] until first load) */
  upNext: UpNextItem[]
  /** Ids in Up Next, for the add/remove toggles on rows and cards */
  upNextIds: ReadonlySet<number>
  /** Add an item (0 = Now; default the end). Moves it if it's already there. */
  addToUpNext: (task: { id: number; title: string }, position?: number) => Promise<void>
  removeFromUpNext: (task: { id: number; title: string }) => Promise<void>
  /** Replace the order (drag reorder, planning helper) */
  setUpNext: (ids: number[]) => Promise<void>
  /** The Now page (Forge #181): current card, session, undo, summary (null until first load) */
  now: NowState | null
  /** Run a Now-page action (Done → Next, Skip, Back, Get started, …) and refresh; false if it failed */
  nowAction: (fn: (a: ForgeApiNow) => Promise<NowState>) => Promise<boolean>
}

type ForgeApiNow = typeof window.forge.now

let noticeSeq = 0

export function useForgeData(): ForgeData {
  const [tree, setTree] = useState<TaskNode[]>([])
  const [completed, setCompleted] = useState<TaskNode[]>([])
  const [today, setToday] = useState<TodayView | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [version, setVersion] = useState(0)
  const [queue, setQueue] = useState<QueueStatus | null>(null)
  const [review, setReview] = useState<ReviewItem[]>([])
  const [watch, setWatch] = useState<WatchList | null>(null)
  const [watchChecking, setWatchChecking] = useState(false)
  const [email, setEmail] = useState<EmailList | null>(null)
  const [countdowns, setCountdowns] = useState<CountdownStatus[]>([])
  const [ideaInbox, setIdeaInbox] = useState(0)
  const [timer, setTimer] = useState<RunningTimer | null>(null)
  const [weekTime, setWeekTime] = useState<WeekTime | null>(null)
  const [summarizer, setSummarizer] = useState<WatchSummarizerStatus | null>(null)
  const [upNext, setUpNextState] = useState<UpNextItem[]>([])
  const [nowState, setNowState] = useState<NowState | null>(null)
  const [assigneeFilter, setAssigneeFilterState] = useState<AssigneeFilter>(() => {
    try {
      return (localStorage.getItem('forge:assigneeFilter') as AssigneeFilter | null) ?? 'all'
    } catch {
      return 'all'
    }
  })
  const setAssigneeFilter = (f: AssigneeFilter): void => {
    setAssigneeFilterState(f)
    try {
      localStorage.setItem('forge:assigneeFilter', f)
    } catch {
      /* ignore */
    }
  }
  const [projectFilter, setProjectFilterState] = useState<number | null>(() =>
    loadPref<number | null>('projectFilter', loadPref<number | null>('boardProject', null))
  )
  const setProjectFilter = (id: number | null): void => {
    setProjectFilterState(id)
    savePref('projectFilter', id)
  }
  const [notice, setNotice] = useState<Notice | null>(null)
  const [calendars, setCalendars] = useState<CalendarSource[]>([])
  const [events, setEvents] = useState<CalendarEvent[]>([])
  const seq = useRef(0)
  const [dayJobPrompt, setDayJobPrompt] = useState(false)
  const dayJobAnswer = useRef<((stop: boolean) => void) | null>(null)

  const notify = useCallback((n: Omit<Notice, 'id'>) => setNotice({ ...n, id: ++noticeSeq }), [])

  // Info notices fade on their own; errors stay until dismissed.
  useEffect(() => {
    if (!notice || notice.kind === 'error') return
    const t = setTimeout(() => setNotice((cur) => (cur?.id === notice.id ? null : cur)), 6000)
    return () => clearTimeout(t)
  }, [notice])

  const refresh = useCallback(async () => {
    const mine = ++seq.current
    try {
      const day = toLocalDateString()
      // now.get() goes first: it catches a running session up (and may move the timer) before the
      // timer and the list are read.
      const [nw, t, c, d, q, w, m, r, cd, ic, tm, wk, un] = await Promise.all([
        api.now.get(),
        api.getTree({ view: 'active', assignee: assigneeFilter === 'all' ? undefined : assigneeFilter }),
        api.getTree({ view: 'completed' }),
        api.getToday(day),
        api.getQueueStatus(),
        api.getWatchList(),
        api.email.list(),
        api.review.list(),
        api.getCountdowns(day),
        api.ideas.counts(),
        api.time.running(),
        api.time.week(day),
        api.upNext.get()
      ])
      if (mine !== seq.current) return // a newer refresh superseded this one
      setTree(t)
      setCompleted(c)
      setToday(d)
      setQueue(q)
      setWatch(w)
      setEmail(m)
      setReview(r)
      setCountdowns(cd)
      setIdeaInbox(ic.inbox)
      setTimer(tm)
      setWeekTime(wk)
      setUpNextState(un.items)
      setNowState(nw)
      setLoaded(true)
      setVersion((v) => v + 1)
    } catch (e) {
      notify({ kind: 'error', text: (e as Error).message })
    }
  }, [notify, assigneeFilter])

  useEffect(() => {
    void refresh()
    const off = api.onExternalChange(() => void refresh())
    // Re-read on focus so "today" rolls over and stays fresh.
    const onFocus = (): void => void refresh()
    window.addEventListener('focus', onFocus)
    return () => {
      off()
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  // Calendar: read from the main process's cache; it re-downloads feeds and pings us when they change.
  const loadCalendar = useCallback(async () => {
    try {
      const today = toLocalDateString()
      const [s, e] = await Promise.all([api.listCalendars(), api.getCalendarEvents(today, addDays(today, 1))])
      setCalendars(s)
      setEvents(e)
    } catch (e) {
      console.error('calendar load failed', e)
    }
  }, [])

  useEffect(() => {
    void loadCalendar()
    const off = api.onCalendarChange(() => void loadCalendar())
    const onFocus = (): void => void loadCalendar()
    window.addEventListener('focus', onFocus)
    // Re-read every few minutes so "today" rolls over and finished events stay accurate.
    const id = setInterval(() => void loadCalendar(), 5 * 60_000)
    return () => {
      off()
      window.removeEventListener('focus', onFocus)
      clearInterval(id)
    }
  }, [loadCalendar])

  const calendarAction = async (fn: () => Promise<CalendarSource[]>): Promise<boolean> => {
    try {
      setCalendars(await fn())
      await loadCalendar()
      return true
    } catch (e) {
      notify({ kind: 'error', text: (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') })
      return false
    }
  }

  // Queue liveness is time-based: if the runner dies nothing writes to the DB, so re-check on a timer.
  useEffect(() => {
    const id = setInterval(() => {
      api
        .getQueueStatus()
        .then(setQueue)
        .catch(() => undefined)
    }, 30_000)
    return () => clearInterval(id)
  }, [])

  const run = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | null> => {
      try {
        const out = await fn()
        await refresh()
        return out
      } catch (e) {
        notify({ kind: 'error', text: (e as Error).message })
        return null
      }
    },
    [refresh, notify]
  )

  const reopen = async (task: Task): Promise<void> => {
    const out = await run(() => api.reopenTask(task.id))
    if (out) notify({ kind: 'info', text: `Reopened “${task.title}”` })
  }

  const complete = async (task: Task, cascade?: boolean): Promise<void> => {
    const out = await run(() => api.completeTask(task.id, cascade))
    if (!out) return
    if (task.recurrence && out.status !== 'done') {
      notify({
        kind: 'info',
        text: `Logged “${task.title}”${out.deadline ? ` — next due ${longDate(out.deadline)}` : ''}`
      })
    } else {
      notify({
        kind: 'info',
        text: `Completed “${task.title}”`,
        action: cascade ? undefined : { label: 'Undo', run: () => void reopen(out) }
      })
    }
  }

  const markUnwatched = async (video: WatchVideo): Promise<void> => {
    await run(() => api.markUnwatched(video.videoId))
  }

  const markWatched = async (video: WatchVideo): Promise<void> => {
    const out = await run(() => api.markWatched(video.videoId))
    if (out) {
      notify({ kind: 'info', text: `Watched “${video.title}”`, action: { label: 'Undo', run: () => void markUnwatched(video) } })
    }
  }

  const markRead = async (video: WatchVideo): Promise<void> => {
    const out = await run(() => api.markWatched(video.videoId))
    if (out) {
      notify({ kind: 'info', text: `Read “${video.title}”`, action: { label: 'Undo', run: () => void markUnwatched(video) } })
    }
  }

  // Summary queue progress is pushed by the main process ("Summarizing 3 of 7").
  useEffect(() => {
    api
      .getWatchSummarizer()
      .then(setSummarizer)
      .catch(() => undefined)
    return api.onWatchSummarizer(setSummarizer)
  }, [])

  const checkWatchFeeds = async (opts: { quiet?: boolean } = {}): Promise<void> => {
    setWatchChecking(true)
    try {
      const res = await run(() => api.checkWatchFeeds())
      if (!res || opts.quiet) return
      if (res.errors.length) {
        notify({ kind: 'error', text: `Couldn't check ${res.errors.map((e) => e.title).join(', ')}: ${res.errors[0].error}` })
      } else {
        notify({
          kind: 'info',
          text: res.newVideos ? `${res.newVideos} new video${res.newVideos === 1 ? '' : 's'}` : 'No new videos'
        })
      }
    } finally {
      setWatchChecking(false)
    }
  }

  // Watch List feeds: check on app start and when the network comes back (the main process also
  // checks on a timer). It signals db:changed when a check finishes, which refreshes the data.
  useEffect(() => {
    const check = (): void => {
      void api.checkWatchFeeds().catch(() => undefined)
      // Email: sync on app start / reconnect (the main process also syncs every 5 minutes).
      void api.email.sync().catch(() => undefined)
    }
    check()
    const onOnline = check
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  const stopTimer = async (): Promise<void> => {
    const out = await run(() => api.time.stop())
    if (out) notify({ kind: 'info', text: `Stopped “${out.title}” · ${formatDuration(out.seconds)}` })
  }

  /** Ask "Stop the day-job timer now?" (Yes / Keep running); resolves true for Yes. */
  const askStopDayJob = (): Promise<boolean> =>
    new Promise((resolve) => {
      dayJobAnswer.current?.(false)
      dayJobAnswer.current = resolve
      setDayJobPrompt(true)
    })

  /**
   * Start a timer; if the day-job timer is running (the start is refused), ask first and start again
   * with stopDayJob on Yes. Keep running = nothing changes.
   */
  const startChecked = async (start: (stopDayJob: boolean) => Promise<unknown>): Promise<boolean> => {
    try {
      await start(false)
      await refresh()
      return true
    } catch (e) {
      const msg = (e as Error).message
      if (!msg.includes(DAY_JOB_RUNNING_MESSAGE)) {
        notify({ kind: 'error', text: msg })
        return false
      }
    }
    if (!(await askStopDayJob())) return false
    return (await run(() => start(true))) !== null
  }

  const upNextIds = new Set(upNext.map((i) => i.id))

  const removeFromUpNext = async (task: { id: number; title: string }): Promise<void> => {
    const before = upNext.findIndex((i) => i.id === task.id)
    const out = await run(() => api.upNext.remove(task.id))
    if (out && before >= 0) {
      notify({
        kind: 'info',
        text: `Removed “${task.title}” from Up Next`,
        action: { label: 'Undo', run: () => void run(() => api.upNext.add(task.id, before)) }
      })
    }
  }

  return {
    tree,
    now: nowState,
    nowAction: async (fn) => (await run(() => fn(api.now))) !== null,
    upNext,
    upNextIds,
    addToUpNext: async (task, position) => {
      const out = await run(() => api.upNext.add(task.id, position))
      if (out) {
        const at = out.items.findIndex((i) => i.id === task.id)
        notify({ kind: 'info', text: at === 0 ? `“${task.title}” is Now` : `Added “${task.title}” to Up Next (#${at + 1})` })
      }
    },
    removeFromUpNext,
    setUpNext: async (ids) => {
      // Show the new order right away (drag reorder); the refresh after the write confirms it.
      const byId = new Map(upNext.map((i) => [i.id, i]))
      if (ids.every((id) => byId.has(id))) setUpNextState(ids.map((id, position) => ({ ...byId.get(id)!, position })))
      await run(() => api.upNext.set(ids))
    },
    queue,
    setQueueShutdownWhenDone: async (on) => {
      const q = await run(() => api.setQueueShutdownWhenDone(on))
      if (q) setQueue(q)
    },
    setQueueLanePaused: async (lane, paused) => {
      const q = await run(() => api.setQueuePaused(paused, lane))
      if (q) setQueue(q)
    },
    stopQueueLane: async (lane) => {
      const q = await run(() => api.stopQueueLane(lane))
      if (q) setQueue(q)
    },
    review,
    timer,
    weekTime,
    startTimer: async (taskId) => void (await startChecked((stopDayJob) => api.time.start(taskId, { stopDayJob }))),
    startFreeTimer: (input) => startChecked((stopDayJob) => api.time.startFree({ ...input, stopDayJob })),
    stopTimer,
    dayJobPrompt,
    answerDayJobPrompt: (stop) => {
      const resolve = dayJobAnswer.current
      dayJobAnswer.current = null
      setDayJobPrompt(false)
      resolve?.(stop)
    },
    watch,
    email,
    watchChecking,
    markWatched,
    markUnwatched,
    addWatchChannel: async (input, hideShorts) => {
      const ch = await run(() => api.addWatchChannel(input, hideShorts))
      if (ch) {
        const recent = ch.unwatchedCount
        notify({
          kind: 'info',
          text: `Following ${ch.title}.${recent ? ` Added ${recent} recent video${recent === 1 ? '' : 's'};` : ''} New videos will show up here.`
        })
      }
      return ch !== null
    },
    pullWatchRecent: async (channelId) => {
      const r = await run(() => api.pullWatchRecent(channelId))
      if (r) {
        notify({
          kind: 'info',
          text: r.added
            ? `Added ${r.added} recent video${r.added === 1 ? '' : 's'} from ${r.title}`
            : `No recent videos from ${r.title} to add`
        })
      }
    },
    setWatchBackfillHours: async (hours) => (await run(() => api.setWatchBackfillHours(hours))) !== null,
    removeWatchChannel: async (channelId) => void (await run(() => api.removeWatchChannel(channelId))),
    setWatchHideShorts: async (channelId, hide) => void (await run(() => api.setWatchHideShorts(channelId, hide))),
    checkWatchFeeds,
    setWatchPatreon: async (channelId, url) => {
      const ch = await run(() => api.setWatchPatreon(channelId, url))
      if (ch) {
        notify({
          kind: 'info',
          text: 'Patreon linked. Patreon-only episodes from now on will show up here; shows also on YouTube stay YouTube.'
        })
      }
      return ch !== null
    },
    removeWatchPatreon: async (channelId) => void (await run(() => api.removeWatchPatreon(channelId))),
    countdowns,
    createCountdown: async (input) => (await run(() => api.createCountdown(input))) !== null,
    updateCountdown: async (id, patch) => (await run(() => api.updateCountdown(id, patch))) !== null,
    deleteCountdown: async (id) => void (await run(() => api.deleteCountdown(id))),
    ideaInbox,
    summarizer,
    markRead,
    setWatchChannelMode: async (channelId, mode) => {
      const ch = await run(() => api.setWatchChannelMode(channelId, mode))
      if (ch && mode === 'summarize') {
        notify({ kind: 'info', text: `${ch.title}: new videos will be summarized and go on the Read list.` })
      }
    },
    setAnthropicKey: async (key) => {
      const s = await run(() => api.setAnthropicKey(key))
      if (s) {
        setSummarizer(s)
        notify({ kind: 'info', text: 'API key verified and saved in Windows Credential Manager.' })
      }
      return s !== null
    },
    removeAnthropicKey: async () => {
      const s = await run(() => api.removeAnthropicKey())
      if (s) setSummarizer(s)
    },
    setWatchSummarySettings: async (patch) => (await run(() => api.setWatchSummarySettings(patch))) !== null,
    retryWatchSummary: async (video) => void (await run(() => api.retryWatchSummary(video.videoId))),
    assigneeFilter,
    setAssigneeFilter,
    projectFilter,
    setProjectFilter,
    version,
    listNotes: (taskId) => api.listNotes(taskId),
    addNote: async (taskId, text) => (await run(() => api.addNote(taskId, text, 'me'))) !== null,
    completed,
    today,
    loaded,
    notice,
    notify,
    dismissNotice: () => setNotice(null),
    refresh,
    createTask: (input) => run(() => api.createTask(input)),
    updateTask: async (id, patch) => (await run(() => api.updateTask(id, patch))) !== null,
    moveTask: async (id, parentId, index) => void (await run(() => api.moveTask(id, parentId, index))),
    complete,
    reopen,
    deleteTask: async (id) => void (await run(() => api.deleteTask(id))),
    calendars,
    events,
    addCalendar: (name, url) => calendarAction(() => api.addCalendar(name, url)),
    renameCalendar: (id, name) => calendarAction(() => api.renameCalendar(id, name)),
    removeCalendar: (id) => calendarAction(() => api.removeCalendar(id)),
    refreshCalendars: async () => void (await calendarAction(() => api.refreshCalendars()))
  }
}

export const ForgeContext = createContext<ForgeData | null>(null)

export function useForge(): ForgeData {
  const ctx = useContext(ForgeContext)
  if (!ctx) throw new Error('useForge must be used inside ForgeContext')
  return ctx
}
