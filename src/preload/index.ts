import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type RecordingOptions, type RecordingState, type RecoveryReport, type SlimCapApi } from '../shared/api'

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T): void => listener(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: SlimCapApi = {
  getAppInfo: () => ipcRenderer.invoke(IPC.getAppInfo),
  listSources: () => ipcRenderer.invoke(IPC.listSources),
  startRecording: (options) => ipcRenderer.invoke(IPC.startRecording, options),
  stopRecording: () => ipcRenderer.invoke(IPC.stopRecording),
  getRecordingState: () => ipcRenderer.invoke(IPC.getRecordingState),
  onRecordingState: (listener) => subscribe<RecordingState>(IPC.recordingState, listener),
  resetRecordingState: () => ipcRenderer.invoke(IPC.resetRecordingState),
  getRecovery: () => ipcRenderer.invoke(IPC.getRecovery),
  onRecovery: (listener) => subscribe<RecoveryReport>(IPC.recovery, listener),
  showInFolder: (filePath) => ipcRenderer.invoke(IPC.showInFolder, filePath),
  openRecordingsFolder: () => ipcRenderer.invoke(IPC.openRecordingsFolder),

  recorder: {
    onBegin: (listener) => {
      subscribe<RecordingOptions>(IPC.recorderBegin, listener)
    },
    onStop: (listener) => {
      subscribe<void>(IPC.recorderStop, () => listener())
    },
    started: (info) => ipcRenderer.invoke(IPC.recorderStarted, info),
    chunk: (data) => ipcRenderer.invoke(IPC.recorderChunk, data),
    stopped: () => ipcRenderer.invoke(IPC.recorderStopped),
    failed: (message) => ipcRenderer.invoke(IPC.recorderFailed, message)
  }
}

contextBridge.exposeInMainWorld('slimcap', api)
