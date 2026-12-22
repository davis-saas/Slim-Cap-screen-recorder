import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import {
  IPC,
  type BubbleConfig,
  type ExportProgress,
  type RecorderJob,
  type RecordingState,
  type RecoveryReport,
  type Settings,
  type SlimCapApi
} from '../shared/api'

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
  pauseRecording: () => ipcRenderer.invoke(IPC.pauseRecording),
  resumeRecording: () => ipcRenderer.invoke(IPC.resumeRecording),
  discardRecording: () => ipcRenderer.invoke(IPC.discardRecording),
  getRecordingState: () => ipcRenderer.invoke(IPC.getRecordingState),
  onRecordingState: (listener) => subscribe<RecordingState>(IPC.recordingState, listener),
  resetRecordingState: () => ipcRenderer.invoke(IPC.resetRecordingState),
  getRecovery: () => ipcRenderer.invoke(IPC.getRecovery),
  onRecovery: (listener) => subscribe<RecoveryReport>(IPC.recovery, listener),
  showInFolder: (filePath) => ipcRenderer.invoke(IPC.showInFolder, filePath),
  openRecordingsFolder: () => ipcRenderer.invoke(IPC.openRecordingsFolder),
  listRecordings: () => ipcRenderer.invoke(IPC.listRecordings),
  getRecordingDetails: (fileName) => ipcRenderer.invoke(IPC.getRecordingDetails, fileName),
  renameRecording: (fileName, newName) => ipcRenderer.invoke(IPC.renameRecording, fileName, newName),
  deleteRecording: (fileName) => ipcRenderer.invoke(IPC.deleteRecording, fileName),
  copyRecording: (fileName) => ipcRenderer.invoke(IPC.copyRecording, fileName),
  getTimelineStrip: (fileName) => ipcRenderer.invoke(IPC.getTimelineStrip, fileName),
  exportEdit: (fileName, segments) => ipcRenderer.invoke(IPC.exportEdit, fileName, segments),
  cancelExport: () => ipcRenderer.invoke(IPC.cancelExport),
  setEditorDirty: (dirty) => ipcRenderer.send(IPC.editorDirty, dirty),
  onExportProgress: (listener) => subscribe<ExportProgress>(IPC.exportProgress, listener),

  getSettings: () => ipcRenderer.invoke(IPC.getSettings),
  updateSettings: (change) => ipcRenderer.invoke(IPC.updateSettings, change),
  onSettings: (listener) => subscribe<Settings>(IPC.settings, listener),
  chooseSaveFolder: (reset) => ipcRenderer.invoke(IPC.chooseSaveFolder, reset),
  setShortcut: (accelerator) => ipcRenderer.invoke(IPC.setShortcut, accelerator),
  suspendShortcut: (suspend) => ipcRenderer.invoke(IPC.suspendShortcut, suspend),
  setCamera: (deviceId) => ipcRenderer.invoke(IPC.setCamera, deviceId),
  requestMediaAccess: (kind) => ipcRenderer.invoke(IPC.requestMediaAccess, kind),
  openPrivacySettings: (kind) => ipcRenderer.invoke(IPC.openPrivacySettings, kind),
  relaunch: () => ipcRenderer.invoke(IPC.relaunch),

  bubble: {
    onConfig: (listener) => {
      subscribe<BubbleConfig | null>(IPC.bubbleConfig, listener)
    },
    setShape: (shape) => ipcRenderer.invoke(IPC.bubbleSetShape, shape),
    resizeTo: (width) => ipcRenderer.send(IPC.bubbleResize, width),
    saveWidth: (width) => ipcRenderer.invoke(IPC.bubbleSaveWidth, width),
    close: () => ipcRenderer.invoke(IPC.bubbleClose),
    moveTo: (x, y) => ipcRenderer.send(IPC.bubbleMove, x, y)
  },

  recorder: {
    onBegin: (listener) => {
      subscribe<RecorderJob>(IPC.recorderBegin, listener)
    },
    onStop: (listener) => {
      subscribe<void>(IPC.recorderStop, () => listener())
    },
    onPause: (listener) => {
      subscribe<void>(IPC.recorderPause, () => listener())
    },
    onResume: (listener) => {
      subscribe<void>(IPC.recorderResume, () => listener())
    },
    started: (info) => ipcRenderer.invoke(IPC.recorderStarted, info),
    chunk: (data) => ipcRenderer.invoke(IPC.recorderChunk, data),
    stopped: () => ipcRenderer.invoke(IPC.recorderStopped),
    failed: (message) => ipcRenderer.invoke(IPC.recorderFailed, message)
  }
}

contextBridge.exposeInMainWorld('slimcap', api)
