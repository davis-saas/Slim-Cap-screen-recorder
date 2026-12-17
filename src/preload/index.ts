import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type SlimCapApi } from '../shared/api'

const api: SlimCapApi = {
  getAppInfo: () => ipcRenderer.invoke(IPC.getAppInfo)
}

contextBridge.exposeInMainWorld('slimcap', api)
