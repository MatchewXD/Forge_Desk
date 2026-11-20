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
  createTask: (input) => call(CHANNELS.createTask, input),
  updateTask: (id, patch) => call(CHANNELS.updateTask, id, patch),
  moveTask: (id, newParentId, index) => call(CHANNELS.moveTask, id, newParentId, index),
  completeTask: (id, cascade) => call(CHANNELS.completeTask, id, cascade),
  reopenTask: (id) => call(CHANNELS.reopenTask, id),
  listNotes: (taskId) => call(CHANNELS.listNotes, taskId),
  addNote: (taskId, text, author) => call(CHANNELS.addNote, taskId, text, author),
  deleteTask: (id) => call(CHANNELS.deleteTask, id),
  dbPath: () => call(CHANNELS.dbPath),
  getQueueStatus: () => call(CHANNELS.getQueueStatus),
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
  }
}

contextBridge.exposeInMainWorld('forge', api)
