import { useEffect, useMemo, useRef, useState } from 'react'
import { toLocalDateString } from '@shared/db/dates.ts'
import { TASKS_START_COLLAPSED_DEFAULT, initialTasksExpanded, shouldAutoExpandFirstRun } from '@shared/db/up-next.ts'
import { ForgeContext, useForgeData } from './store'
import { Sidebar, VIEWS, type View } from './components/Sidebar'
import { TasksView } from './views/TasksView'
import { TodayView } from './views/TodayView'
import { CompletedView } from './views/CompletedView'
import { BoardView } from './views/BoardView'
import { TimelineView } from './views/TimelineView'
import { AssetsView } from './views/AssetsView'
import { WebsiteView } from './views/WebsiteView'
import { WatchView } from './views/WatchView'
import { SettingsView } from './views/SettingsView'
import { EmailView } from './views/EmailView'
import { MoneyView } from './views/MoneyView'
import { useMoneyCheck, useSubscriptionAlerts } from './money'
import { ReviewView } from './views/ReviewView'
import { BriefView } from './views/BriefView'
import { RecapView } from './views/RecapView'
import { CountdownView } from './views/CountdownView'
import { IdeasView } from './views/IdeasView'
import { TimeView } from './views/TimeView'
import { VideoStatsView } from './views/VideoStatsView'
import { FocusView } from './views/FocusView'
import { UpNextView } from './views/UpNextView'
import { MapView } from './views/MapView'
import { NowView } from './views/NowView'
import { HealthView } from './views/HealthView'
import { UpdateBanner } from './components/UpdateBanner'
import { AiNewsView } from './views/AiNewsView'
import { ErrorBoundary, TestCrash } from './components/ErrorBoundary'
import { DayJobPrompt } from './components/DayJob'
import { ancestorIds, countCompleted, indexTree, loadPref, savePref } from './lib'
import type { AddTarget } from './components/TaskTree'

export type ExpandedUpdate = Set<number> | ((prev: Set<number>) => Set<number>)

export default function App(): React.JSX.Element {
  const forge = useForgeData()
  const moneyCheck = useMoneyCheck()
  const subscriptionAlerts = useSubscriptionAlerts()
  // The Brief is the landing page: the app always opens on it.
  const [view, setView] = useState<View>('brief')
  // Forge #208: with "Tasks page starts collapsed" on (default), every start shows only the visions;
  // expanding is remembered for the rest of the session. Off, the saved expand state (#176) is used.
  const [startCollapsed] = useState<boolean>(() => loadPref('tasksStartCollapsed', TASKS_START_COLLAPSED_DEFAULT))
  const [expanded, setExpandedState] = useState<Set<number>>(() =>
    initialTasksExpanded(startCollapsed, loadPref<unknown>('expanded', []))
  )
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [addTarget, setAddTarget] = useState<AddTarget>(null)
  const firstLoad = useRef(true)
  // Focus mode is a full-window overlay over the current page (remembered across restarts).
  const [focus, setFocusState] = useState<boolean>(() => loadPref('focus', false))
  const setFocus = (on: boolean): void => {
    setFocusState(on)
    savePref('focus', on)
  }

  const setExpanded = (update: ExpandedUpdate): void => setExpandedState(update)
  useEffect(() => savePref('expanded', [...expanded]), [expanded])
  const navigate = (v: View): void => setView(v)
  // Brief cards link to pages by id; ignore ids this build doesn't have.
  const navigateTo = (page: string): void => {
    if ((VIEWS as readonly string[]).includes(page)) navigate(page as View)
  }

  const index = useMemo(() => indexTree(forge.tree), [forge.tree])

  // Test launches (Forge #207): the hidden `--test-launch` run opens every page through this hook.
  // crash() (Forge #334) makes the current page throw once, to check its error boundary.
  const [testCrash, setTestCrash] = useState<View | null>(null)
  useEffect(() => {
    ;(window as unknown as { __forgeTest?: unknown }).__forgeTest = { pages: [...VIEWS], go: navigateTo, crash: () => setTestCrash(view) }
  })

  // Forge #334: after the main process reloaded a crashed / hung window, say so once.
  useEffect(() => {
    void window.forge
      .takeRecoveryNotice()
      .then((n) => {
        if (n) forge.notify({ kind: 'error', text: `Forge Desk recovered from a crash (${n.reason}). Details: ${n.logPath}` })
      })
      .catch(() => undefined)
  }, [])

  // First run with no saved expansion (and "starts collapsed" off): open visions and projects.
  useEffect(() => {
    if (!forge.loaded || !firstLoad.current) return
    firstLoad.current = false
    if (shouldAutoExpandFirstRun(startCollapsed, expanded.size) && forge.tree.length > 0) {
      const s = new Set<number>()
      for (const e of index.values()) if (e.depth <= 1 && e.node.children.length) s.add(e.node.id)
      setExpanded(s)
    }
  }, [forge.loaded])

  // Drop selection if the item disappears (deleted here or by another process).
  useEffect(() => {
    if (selectedId != null && forge.loaded && !index.has(selectedId)) setSelectedId(null)
  }, [index, selectedId, forge.loaded])

  const openTask = (id: number): void => {
    setExpanded((prev) => {
      const s = new Set(prev)
      for (const a of ancestorIds(index, id)) s.add(a)
      return s
    })
    setSelectedId(id)
    navigate('tasks')
  }

  // "Add sub-item" from the Board's or Timeline's detail panel continues in the Tasks tree.
  const addChildInTasks = (id: number): void => {
    setExpanded((prev) => {
      const s = new Set(prev)
      for (const a of ancestorIds(index, id)) s.add(a)
      s.add(id)
      return s
    })
    setSelectedId(id)
    setAddTarget(id)
    navigate('tasks')
  }

  const today = forge.today?.today ?? toLocalDateString()

  // Shortcut: U adds the selected item to Up Next (or takes it off) on Tasks, Board and Timeline.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'u' && e.key !== 'U') return
      if (e.ctrlKey || e.metaKey || e.altKey || focus) return
      const el = e.target as HTMLElement | null
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return
      if (view !== 'tasks' && view !== 'board' && view !== 'timeline' && view !== 'map') return
      const node = selectedId != null ? index.get(selectedId)?.node : undefined
      if (!node || node.status === 'done' || node.isContext) return
      e.preventDefault()
      void (forge.upNextIds.has(node.id) ? forge.removeFromUpNext(node) : forge.addToUpNext(node))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  const completedCount = useMemo(() => countCompleted(forge.completed), [forge.completed])

  return (
    <ForgeContext.Provider value={forge}>
      <div className="app">
        <Sidebar
          view={view}
          onNavigate={navigate}
          badges={{
            today: [
              { count: forge.today?.overdue.length ?? 0, title: 'Overdue', tone: 'danger', alert: true },
              { count: forge.today?.dueToday.length ?? 0, title: 'Due today', alert: true }
            ],
            completed: [{ count: completedCount, title: 'Completed items', tone: 'muted' }],
            upnext: [{ count: forge.upNext.length, title: 'Items in Up Next', tone: 'muted' }],
            watch: [
              {
                count: (forge.watch?.unwatched.length ?? 0) + (forge.watch?.toRead.length ?? 0),
                title: 'Unwatched videos + summaries to read',
                alert: true
              }
            ],
            email: [
              {
                count: forge.email?.configured
                  ? (forge.email.categories.find((c) => c.category === 'primary')?.unread ?? 0)
                  : 0,
                title: 'Unread in Primary',
                alert: true
              }
            ],
            money: [
              {
                count: moneyCheck?.available ? moneyCheck.uncategorized : 0,
                title: 'Uncategorized transactions to sort',
                alert: true
              }
            ],
            review: [{ count: forge.review.length, title: 'Items waiting for your review', alert: true }],
            ideas: [{ count: forge.ideaInbox, title: 'Unsorted ideas in the Inbox', alert: true }]
          }}
          onOpenTask={openTask}
          onFocus={() => setFocus(true)}
        />
        <main className="content">
          {/* Forge #334: each page has its own error boundary (a new one per page), so one broken page
              never blanks the app. */}
          <ErrorBoundary key={view} name={view}>
          {testCrash === view && <TestCrash />}
          {!forge.loaded ? null : view === 'brief' ? (
            <BriefView onOpenTask={openTask} onNavigate={navigateTo} today={today} onOpenUpNext={() => navigate('upnext')} />
          ) : view === 'now' ? (
            <NowView today={today} onOpenTask={openTask} onOpenUpNext={() => navigate('upnext')} onOpenHealth={() => navigate('health')} />
          ) : view === 'upnext' ? (
            <UpNextView today={today} onOpenTask={openTask} />
          ) : view === 'today' ? (
            <TodayView
              onOpenTask={openTask}
              onOpenSettings={() => navigate('settings')}
              moneyCheck={moneyCheck}
              subscriptionAlerts={subscriptionAlerts}
              onOpenMoney={() => navigate('money')}
              onOpenCountdown={() => navigate('countdown')}
              onOpenUpNext={() => navigate('upnext')}
            />
          ) : view === 'completed' ? (
            <CompletedView />
          ) : view === 'board' ? (
            <BoardView today={today} selectedId={selectedId} onSelect={setSelectedId} onAddChild={addChildInTasks} />
          ) : view === 'timeline' ? (
            <TimelineView today={today} selectedId={selectedId} onSelect={setSelectedId} onAddChild={addChildInTasks} />
          ) : view === 'map' ? (
            <MapView today={today} selectedId={selectedId} onSelect={setSelectedId} onAddChild={addChildInTasks} />
          ) : view === 'assets' ? (
            <AssetsView />
          ) : view === 'website' ? (
            <WebsiteView />
          ) : view === 'watch' ? (
            <WatchView />
          ) : view === 'settings' ? (
            <SettingsView />
          ) : view === 'email' ? (
            <EmailView />
          ) : view === 'money' ? (
            <MoneyView />
          ) : view === 'review' ? (
            <ReviewView onOpenTask={openTask} />
          ) : view === 'recap' ? (
            <RecapView />
          ) : view === 'countdown' ? (
            <CountdownView today={today} onOpenTask={openTask} />
          ) : view === 'ideas' ? (
            <IdeasView onOpenTask={openTask} />
          ) : view === 'time' ? (
            <TimeView onOpenTask={openTask} />
          ) : view === 'videos' ? (
            <VideoStatsView onOpenTask={openTask} />
          ) : view === 'news' ? (
            <AiNewsView />
          ) : view === 'health' ? (
            <HealthView onOpenTask={openTask} />
          ) : (
            <TasksView
              today={today}
              expanded={expanded}
              setExpanded={setExpanded}
              selectedId={selectedId}
              onSelect={setSelectedId}
              addTarget={addTarget}
              setAddTarget={setAddTarget}
            />
          )}
          </ErrorBoundary>
        </main>
        <UpdateBanner />
        {focus && forge.loaded && <FocusView onExit={() => setFocus(false)} />}
        <DayJobPrompt />
        {forge.notice && (
          <div
            key={forge.notice.id}
            className={`toast ${forge.notice.kind}`}
            role={forge.notice.kind === 'error' ? 'alert' : 'status'}
          >
            <span>{forge.notice.text}</span>
            {forge.notice.action && (
              <button
                type="button"
                className="toast-action"
                onClick={() => {
                  forge.notice?.action?.run()
                  forge.dismissNotice()
                }}
              >
                {forge.notice.action.label}
              </button>
            )}
            <button type="button" className="icon-btn" onClick={forge.dismissNotice} aria-label="Dismiss">
              ×
            </button>
          </div>
        )}
      </div>
    </ForgeContext.Provider>
  )
}
