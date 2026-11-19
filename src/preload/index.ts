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
    onChange: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CHANNELS.moneyChanged, listener)
      return () => ipcRenderer.removeListener(CHANNELS.moneyChanged, listener)
    }
  }
}

contextBridge.exposeInMainWorld('forge', api)
