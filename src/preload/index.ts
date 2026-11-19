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
  }
}

contextBridge.exposeInMainWorld('forge', api)
