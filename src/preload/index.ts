import { contextBridge, ipcRenderer } from 'electron'
import { CHANNELS, type ForgeApi, type IpcResult } from './api'

async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  const res = (await ipcRenderer.invoke(channel, ...args)) as IpcResult<T>
  if (!res.ok) throw new Error(res.error)
  return res.data
}

const api: ForgeApi = {
  getTree: (opts) => call(CHANNELS.getTree, opts),
  getToday: (today) => call(CHANNELS.getToday, today),
  getAncestors: (id) => call(CHANNELS.getAncestors, id),
  getWeeklyRecap: (date) => call(CHANNELS.getWeeklyRecap, date),
  createTask: (input) => call(CHANNELS.createTask, input),
  updateTask: (id, patch) => call(CHANNELS.updateTask, id, patch),
  moveTask: (id, newParentId, index) => call(CHANNELS.moveTask, id, newParentId, index),
  completeTask: (id, cascade) => call(CHANNELS.completeTask, id, cascade),
  reopenTask: (id) => call(CHANNELS.reopenTask, id),
  listNotes: (taskId) => call(CHANNELS.listNotes, taskId),
  addNote: (taskId, text, author) => call(CHANNELS.addNote, taskId, text, author),
  deleteTask: (id) => call(CHANNELS.deleteTask, id),
  dbPath: () => call(CHANNELS.dbPath),
  reportRendererError: (e) => call(CHANNELS.reportRendererError, e),
  takeRecoveryNotice: () => call(CHANNELS.takeRecoveryNotice),
  getQueueStatus: () => call(CHANNELS.getQueueStatus),
  setQueueShutdownWhenDone: (on) => call(CHANNELS.setQueueShutdownWhenDone, on),
  setQueuePaused: (paused, lane) => call(CHANNELS.setQueuePaused, paused, lane),
  stopQueueLane: (lane) => call(CHANNELS.stopQueueLane, lane),
  getWebsiteConfig: () => call(CHANNELS.getWebsiteConfig),
  saveWebsiteConfig: (config) => call(CHANNELS.saveWebsiteConfig, config),
  getWebsiteTaskboard: (refresh) => call(CHANNELS.getWebsiteTaskboard, refresh),
  getWatchList: () => call(CHANNELS.getWatchList),
  markWatched: (videoId) => call(CHANNELS.markWatched, videoId),
  markUnwatched: (videoId) => call(CHANNELS.markUnwatched, videoId),
  addWatchChannel: (input, hideShorts) => call(CHANNELS.addWatchChannel, input, hideShorts),
  removeWatchChannel: (channelId) => call(CHANNELS.removeWatchChannel, channelId),
  setWatchHideShorts: (channelId, hide) => call(CHANNELS.setWatchHideShorts, channelId, hide),
  checkWatchFeeds: () => call(CHANNELS.checkWatchFeeds),
  pullWatchRecent: (channelId, hours) => call(CHANNELS.pullWatchRecent, channelId, hours),
  setWatchBackfillHours: (hours) => call(CHANNELS.setWatchBackfillHours, hours),
  email: {
    list: () => call(CHANNELS.emailList),
    get: (id) => call(CHANNELS.emailGet, id),
    sync: () => call(CHANNELS.emailSync),
    testAccount: (input) => call(CHANNELS.emailTestAccount, input),
    saveAccount: (input) => call(CHANNELS.emailSaveAccount, input),
    removeAccount: () => call(CHANNELS.emailRemoveAccount)
  },
  getCalendarEvents: (from, to) => call(CHANNELS.getCalendarEvents, from, to),
  listCalendars: () => call(CHANNELS.listCalendars),
  addCalendar: (name, url) => call(CHANNELS.addCalendar, name, url),
  renameCalendar: (id, name) => call(CHANNELS.renameCalendar, id, name),
  removeCalendar: (id) => call(CHANNELS.removeCalendar, id),
  refreshCalendars: () => call(CHANNELS.refreshCalendars),
  onCalendarChange: (cb) => {
    const listener = (): void => cb()
    ipcRenderer.on(CHANNELS.calendarChanged, listener)
    return () => ipcRenderer.removeListener(CHANNELS.calendarChanged, listener)
  },
  setWatchPatreon: (channelId, url) => call(CHANNELS.setWatchPatreon, channelId, url),
  removeWatchPatreon: (channelId) => call(CHANNELS.removeWatchPatreon, channelId),
  getBrief: (lastSeenAt) => call(CHANNELS.getBrief, lastSeenAt),
  markBriefSeen: () => call(CHANNELS.markBriefSeen),
  getCountdowns: (today) => call(CHANNELS.getCountdowns, today),
  createCountdown: (input) => call(CHANNELS.createCountdown, input),
  updateCountdown: (id, patch) => call(CHANNELS.updateCountdown, id, patch),
  deleteCountdown: (id) => call(CHANNELS.deleteCountdown, id),
  upNext: {
    get: () => call(CHANNELS.upNextGet),
    set: (ids) => call(CHANNELS.upNextSet, ids),
    add: (id, position) => call(CHANNELS.upNextAdd, id, position),
    remove: (id) => call(CHANNELS.upNextRemove, id),
    suggestions: (today) => call(CHANNELS.upNextSuggestions, today)
  },
  now: {
    get: () => call(CHANNELS.nowGet),
    start: () => call(CHANNELS.nowStart),
    complete: (cascade) => call(CHANNELS.nowComplete, cascade),
    skip: () => call(CHANNELS.nowSkip),
    back: () => call(CHANNELS.nowBack),
    pause: () => call(CHANNELS.nowPause),
    resume: () => call(CHANNELS.nowResume),
    stop: () => call(CHANNELS.nowStop),
    dismissSummary: () => call(CHANNELS.nowDismissSummary),
    setAutoTimer: (on) => call(CHANNELS.nowSetAutoTimer, on)
  },
  setWatchChannelMode: (channelId, mode) => call(CHANNELS.setWatchChannelMode, channelId, mode),
  getWatchSummarizer: () => call(CHANNELS.getWatchSummarizer),
  setAnthropicKey: (key) => call(CHANNELS.setAnthropicKey, key),
  removeAnthropicKey: () => call(CHANNELS.removeAnthropicKey),
  setWatchSummarySettings: (patch) => call(CHANNELS.setWatchSummarySettings, patch),
  retryWatchSummary: (videoId) => call(CHANNELS.retryWatchSummary, videoId),
  runWatchSummaries: () => call(CHANNELS.runWatchSummaries),
  dismissHotTopic: (id, markVideos) => call(CHANNELS.dismissHotTopic, id, markVideos),
  muteHotTopic: (id) => call(CHANNELS.muteHotTopic, id),
  restoreHotTopic: (id) => call(CHANNELS.restoreHotTopic, id),
  retryHotTopicResearch: (id) => call(CHANNELS.retryHotTopicResearch, id),
  getHotTopicStats: () => call(CHANNELS.getHotTopicStats),
  setHotTopicSettings: (patch) => call(CHANNELS.setHotTopicSettings, patch),
  onWatchSummarizer: (cb) => {
    const listener = (_e: unknown, s: Parameters<typeof cb>[0]): void => cb(s)
    ipcRenderer.on(CHANNELS.watchSummarizerChanged, listener)
    return () => ipcRenderer.removeListener(CHANNELS.watchSummarizerChanged, listener)
  },
  onExternalChange: (cb) => {
    const listener = (): void => cb()
    ipcRenderer.on(CHANNELS.dbChanged, listener)
    return () => ipcRenderer.removeListener(CHANNELS.dbChanged, listener)
  },
  assets: {
    search: (q) => call(CHANNELS.assetsSearch, q),
    get: (id) => call(CHANNELS.assetsGet, id),
    update: (id, patch) => call(CHANNELS.assetsUpdate, id, patch),
    setMediaInfo: (id, info) => call(CHANNELS.assetsSetMediaInfo, id, info),
    rescan: () => call(CHANNELS.assetsRescan),
    folders: () => call(CHANNELS.assetsFolders),
    tags: () => call(CHANNELS.assetsTags),
    projects: () => call(CHANNELS.assetsProjects),
    roots: () => call(CHANNELS.assetsRoots),
    addRoot: (path) => call(CHANNELS.assetsAddRoot, path),
    removeRoot: (path) => call(CHANNELS.assetsRemoveRoot, path),
    pickFolder: () => call(CHANNELS.assetsPickFolder),
    showInFolder: (id) => call(CHANNELS.assetsShowInFolder, id),
    hasFfmpeg: () => call(CHANNELS.assetsFfmpeg),
    onChange: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CHANNELS.assetsChanged, listener)
      return () => ipcRenderer.removeListener(CHANNELS.assetsChanged, listener)
    }
  },
  money: {
    overview: () => call(CHANNELS.moneyOverview),
    check: () => call(CHANNELS.moneyCheck),
    transactions: (q) => call(CHANNELS.moneyTransactions, q),
    spending: (month) => call(CHANNELS.moneySpending, month),
    setCategory: (id, categoryId, learn) => call(CHANNELS.moneySetCategory, id, categoryId, learn),
    sortGroups: () => call(CHANNELS.moneySortGroups),
    sortGroup: (sourceKey, categoryId) => call(CHANNELS.moneySortGroup, sourceKey, categoryId),
    undoSort: (undo) => call(CHANNELS.moneyUndoSort, undo),
    rules: () => call(CHANNELS.moneyRules),
    createRule: (pattern, match, categoryId) => call(CHANNELS.moneyCreateRule, pattern, match, categoryId),
    updateRule: (id, patch) => call(CHANNELS.moneyUpdateRule, id, patch),
    deleteRule: (id) => call(CHANNELS.moneyDeleteRule, id),
    createCategory: (name, kind) => call(CHANNELS.moneyCreateCategory, name, kind),
    updateCategory: (id, patch) => call(CHANNELS.moneyUpdateCategory, id, patch),
    deleteCategory: (id) => call(CHANNELS.moneyDeleteCategory, id),
    createAccount: (input) => call(CHANNELS.moneyCreateAccount, input),
    updateAccount: (id, patch) => call(CHANNELS.moneyUpdateAccount, id, patch),
    deleteAccount: (id) => call(CHANNELS.moneyDeleteAccount, id),
    connect: (token) => call(CHANNELS.moneyConnect, token),
    disconnect: () => call(CHANNELS.moneyDisconnect),
    refresh: () => call(CHANNELS.moneyRefresh),
    importCsv: (target) => call(CHANNELS.moneyImportCsv, target),
    setAiAccess: (on) => call(CHANNELS.moneySetAiAccess, on),
    reset: () => call(CHANNELS.moneyReset),
    subscriptions: () => call(CHANNELS.moneySubscriptions),
    subscriptionAlerts: () => call(CHANNELS.moneySubscriptionAlerts),
    addSubscription: (input) => call(CHANNELS.moneyAddSubscription, input),
    updateSubscription: (id, patch) => call(CHANNELS.moneyUpdateSubscription, id, patch),
    deleteSubscription: (id) => call(CHANNELS.moneyDeleteSubscription, id),
    confirmSuggestion: (key, overrides) => call(CHANNELS.moneyConfirmSuggestion, key, overrides),
    dismissSuggestion: (key) => call(CHANNELS.moneyDismissSuggestion, key),
    restoreSuggestion: (key) => call(CHANNELS.moneyRestoreSuggestion, key),
    ackSubscriptionAlert: (id) => call(CHANNELS.moneyAckSubscriptionAlert, id),
    onChange: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CHANNELS.moneyChanged, listener)
      return () => ipcRenderer.removeListener(CHANNELS.moneyChanged, listener)
    }
  },
  review: {
    list: () => call(CHANNELS.reviewList),
    status: (taskId) => call(CHANNELS.reviewStatus, taskId),
    diff: (taskId) => call(CHANNELS.reviewDiff, taskId),
    plan: (taskId) => call(CHANNELS.reviewPlan, taskId),
    merge: (taskId, expectedTip) => call(CHANNELS.reviewMerge, taskId, expectedTip),
    queue: () => call(CHANNELS.mergeQueueGet),
    cancelQueued: (entryId) => call(CHANNELS.mergeQueueCancel, entryId),
    dismissQueued: (entryId) => call(CHANNELS.mergeQueueDismiss, entryId),
    onQueueChanged: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CHANNELS.mergeQueueChanged, listener)
      return () => ipcRenderer.removeListener(CHANNELS.mergeQueueChanged, listener)
    },
    undoMerge: (taskId, mergeCommit) => call(CHANNELS.reviewUndoMerge, taskId, mergeCommit),
    runFollowUp: (taskId, command) => call(CHANNELS.reviewRunFollowUp, taskId, command),
    requestConflictFix: (taskId, conflicts) => call(CHANNELS.reviewRequestConflictFix, taskId, conflicts),
    sendBack: (taskId, note) => call(CHANNELS.reviewSendBack, taskId, note),
    markDone: (taskId) => call(CHANNELS.reviewMarkDone, taskId)
  },
  update: {
    status: () => call(CHANNELS.updateStatus),
    check: () => call(CHANNELS.updateCheck),
    rebuild: () => call(CHANNELS.updateRebuild),
    readyInstaller: () => call(CHANNELS.updateReadyInstaller),
    install: () => call(CHANNELS.updateInstall),
    onStatus: (cb) => {
      const listener = (_e: unknown, s: Parameters<typeof cb>[0]): void => cb(s)
      ipcRenderer.on(CHANNELS.updateChanged, listener)
      return () => ipcRenderer.removeListener(CHANNELS.updateChanged, listener)
    },
    onOutput: (cb) => {
      const listener = (_e: unknown, chunk: string): void => cb(chunk)
      ipcRenderer.on(CHANNELS.updateOutput, listener)
      return () => ipcRenderer.removeListener(CHANNELS.updateOutput, listener)
    }
  },
  sync: {
    get: () => call(CHANNELS.syncGet),
    saveConfig: (config) => call(CHANNELS.syncSaveConfig, config),
    removeConfig: () => call(CHANNELS.syncRemoveConfig),
    signIn: (email, password) => call(CHANNELS.syncSignIn, email, password),
    signOut: () => call(CHANNELS.syncSignOut),
    firstUploadSummary: () => call(CHANNELS.syncFirstUploadSummary),
    firstUpload: () => call(CHANNELS.syncFirstUpload),
    syncNow: () => call(CHANNELS.syncNow),
    reuploadAll: () => call(CHANNELS.syncReuploadAll),
    onChanged: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CHANNELS.syncChanged, listener)
      return () => ipcRenderer.removeListener(CHANNELS.syncChanged, listener)
    }
  },
  watchLater: {
    save: (videoId) => call(CHANNELS.watchLaterSave, videoId),
    watched: (videoId) => call(CHANNELS.watchLaterWatched, videoId),
    remove: (videoId) => call(CHANNELS.watchLaterRemove, videoId),
    reorder: (videoIds) => call(CHANNELS.watchLaterReorder, videoIds),
    retry: (videoId) => call(CHANNELS.watchLaterRetry, videoId),
    youtubeStatus: () => call(CHANNELS.youtubePlaylistStatus),
    youtubeSaveClient: (clientId, clientSecret) => call(CHANNELS.youtubePlaylistSaveClient, clientId, clientSecret),
    youtubeConnect: () => call(CHANNELS.youtubePlaylistConnect),
    youtubePlaylists: () => call(CHANNELS.youtubePlaylistList),
    youtubeSetPlaylist: (p) => call(CHANNELS.youtubePlaylistSet, p),
    youtubeDisconnect: () => call(CHANNELS.youtubePlaylistDisconnect)
  },
  aiNews: {
    get: () => call(CHANNELS.aiNewsGet),
    refresh: () => call(CHANNELS.aiNewsRefresh),
    gotIt: (id) => call(CHANNELS.aiNewsGotIt, id),
    mute: (id) => call(CHANNELS.aiNewsMute, id),
    restore: (id) => call(CHANNELS.aiNewsRestore, id),
    setSaved: (id, saved) => call(CHANNELS.aiNewsSetSaved, id, saved),
    addToIdeas: (id) => call(CHANNELS.aiNewsAddToIdeas, id),
    addFeed: (url, title) => call(CHANNELS.aiNewsAddFeed, url, title),
    removeFeed: (id) => call(CHANNELS.aiNewsRemoveFeed, id),
    onChanged: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CHANNELS.aiNewsChanged, listener)
      return () => ipcRenderer.removeListener(CHANNELS.aiNewsChanged, listener)
    }
  },
  alerts: {
    get: () => call(CHANNELS.alertsGet),
    saveSettings: (patch) => call(CHANNELS.alertsSaveSettings, patch),
    saveConfig: (config) => call(CHANNELS.alertsSaveConfig, config),
    removeConfig: () => call(CHANNELS.alertsRemoveConfig),
    sendTest: (config) => call(CHANNELS.alertsSendTest, config)
  },
  autoMerge: {
    get: () => call(CHANNELS.autoMergeGet),
    setPolicy: (projectId, policy) => call(CHANNELS.autoMergeSetPolicy, projectId, policy),
    setEnabled: (on) => call(CHANNELS.autoMergeSetEnabled, on),
    setPaused: (paused) => call(CHANNELS.autoMergeSetPaused, paused),
    undo: (entryId) => call(CHANNELS.autoMergeUndo, entryId),
    restoreBackup: (entryId) => call(CHANNELS.autoMergeRestoreBackup, entryId)
  },
  ideas: {
    search: (q) => call(CHANNELS.ideasSearch, q),
    get: (id) => call(CHANNELS.ideasGet, id),
    inbox: () => call(CHANNELS.ideasInbox),
    counts: () => call(CHANNELS.ideasCounts),
    tags: () => call(CHANNELS.ideasTags),
    create: (input) => call(CHANNELS.ideasCreate, input),
    update: (id, patch) => call(CHANNELS.ideasUpdate, id, patch),
    file: (id, choice) => call(CHANNELS.ideasFile, id, choice),
    undoSort: (undo) => call(CHANNELS.ideasUndoSort, undo),
    delete: (id) => call(CHANNELS.ideasDelete, id),
    images: (ideaId) => call(CHANNELS.ideasImages, ideaId),
    addImage: (ideaId, name, dataUrl) => call(CHANNELS.ideasAddImage, ideaId, name, dataUrl),
    removeImage: (imageId) => call(CHANNELS.ideasRemoveImage, imageId),
    toTask: (ideaId, input) => call(CHANNELS.ideasToTask, ideaId, input)
  },
  time: {
    running: () => call(CHANNELS.timeRunning),
    start: (taskId, opts) => call(CHANNELS.timeStart, taskId, opts),
    stop: () => call(CHANNELS.timeStop),
    entries: (filter) => call(CHANNELS.timeEntries, filter),
    addEntry: (input) => call(CHANNELS.timeAddEntry, input),
    updateEntry: (id, patch) => call(CHANNELS.timeUpdateEntry, id, patch),
    deleteEntry: (id) => call(CHANNELS.timeDeleteEntry, id),
    report: (query) => call(CHANNELS.timeReport, query),
    week: (today) => call(CHANNELS.timeWeek, today),
    exportCsv: (query) => call(CHANNELS.timeExportCsv, query),
    pickClockifyFile: () => call(CHANNELS.timePickClockify),
    importClockify: (mapping) => call(CHANNELS.timeImportClockify, mapping),
    timesheet: (date, workTypeId) => call(CHANNELS.timeTimesheet, date, workTypeId),
    workTypes: () => call(CHANNELS.timeWorkTypes),
    createWorkType: (input) => call(CHANNELS.timeCreateWorkType, input),
    updateWorkType: (id, patch) => call(CHANNELS.timeUpdateWorkType, id, patch),
    deleteWorkType: (id) => call(CHANNELS.timeDeleteWorkType, id),
    moveWorkType: (id, index) => call(CHANNELS.timeMoveWorkType, id, index),
    startFree: (input) => call(CHANNELS.timeStartFree, input),
    categories: () => call(CHANNELS.timeCategories),
    createCategory: (input) => call(CHANNELS.timeCreateCategory, input),
    updateCategory: (id, patch) => call(CHANNELS.timeUpdateCategory, id, patch),
    deleteCategory: (id) => call(CHANNELS.timeDeleteCategory, id),
    lifetime: () => call(CHANNELS.timeLifetime),
    clockifyKeyStatus: () => call(CHANNELS.timeClockifyKeyStatus),
    setClockifyKey: (key) => call(CHANNELS.timeSetClockifyKey, key),
    removeClockifyKey: () => call(CHANNELS.timeRemoveClockifyKey),
    fetchClockifyApi: () => call(CHANNELS.timeFetchClockifyApi)
  },
  dayJob: {
    status: () => call(CHANNELS.dayJobStatus),
    saveSettings: (patch) => call(CHANNELS.dayJobSaveSettings, patch),
    report: (query) => call(CHANNELS.dayJobReport, query),
    dismissFlag: (entryId) => call(CHANNELS.dayJobDismissFlag, entryId),
    stop: () => call(CHANNELS.dayJobStop)
  },
  videos: {
    list: (query) => call(CHANNELS.videosList, query),
    add: (inputs, link) => call(CHANNELS.videosAdd, inputs, link),
    update: (id, patch) => call(CHANNELS.videosUpdate, id, patch),
    remove: (id) => call(CHANNELS.videosRemove, id),
    history: (id) => call(CHANNELS.videosHistory, id),
    refresh: (force) => call(CHANNELS.videosRefresh, force),
    keyStatus: () => call(CHANNELS.videosKeyStatus),
    setKey: (key) => call(CHANNELS.videosSetKey, key),
    removeKey: () => call(CHANNELS.videosRemoveKey),
    addChannel: (input) => call(CHANNELS.videosAddChannel, input),
    updateChannel: (id, patch) => call(CHANNELS.videosUpdateChannel, id, patch),
    removeChannel: (id, removeVideos) => call(CHANNELS.videosRemoveChannel, id, removeVideos)
  },
  health: {
    today: () => call(CHANNELS.healthToday),
    overview: () => call(CHANNELS.healthOverview),
    logWorkout: (input) => call(CHANNELS.healthLogWorkout, input),
    clearWorkout: (day) => call(CHANNELS.healthClearWorkout, day),
    unlogExercise: (day, exerciseId) => call(CHANNELS.healthUnlogExercise, day, exerciseId),
    logMeal: (input) => call(CHANNELS.healthLogMeal, input),
    removeMeal: (id) => call(CHANNELS.healthRemoveMeal, id),
    weighIn: (lb, day) => call(CHANNELS.healthWeighIn, lb, day),
    removeWeighIn: (day) => call(CHANNELS.healthRemoveWeighIn, day),
    measure: (input) => call(CHANNELS.healthMeasure, input),
    updateSettings: (patch) => call(CHANNELS.healthUpdateSettings, patch),
    setRecipeStatus: (id, status, tested) => call(CHANNELS.healthSetRecipeStatus, id, status, tested),
    setWeekMenu: (weekStart, menuId) => call(CHANNELS.healthSetWeekMenu, weekStart, menuId),
    attachTasks: (weekStart) => call(CHANNELS.healthAttachTasks, weekStart),
    usdaKeyStatus: () => call(CHANNELS.healthUsdaKeyStatus),
    setUsdaKey: (key) => call(CHANNELS.healthSetUsdaKey, key),
    removeUsdaKey: () => call(CHANNELS.healthRemoveUsdaKey),
    refreshFood: (foodId) => call(CHANNELS.healthRefreshFood, foodId)
  }
}

contextBridge.exposeInMainWorld('forge', api)
