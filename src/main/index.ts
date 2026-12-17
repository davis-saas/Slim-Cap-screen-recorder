import { app, BrowserWindow, ipcMain, session, shell } from 'electron'
import { IPC, type AppInfo, type RecordingOptions } from '../shared/api'
import { ensureRecordingDirs, preloadPath, recordingsDir } from './paths'
import { handleScheme, registerScheme } from './protocol'
import {
  getRecovery,
  getState,
  initRecording,
  isBusy,
  isRecovering,
  whenRecoveryDone,
  onRecorderChunk,
  onRecorderFailed,
  onRecorderStarted,
  onRecorderStopped,
  recoverInterrupted,
  resetState,
  start,
  stop,
  whenSettled
} from './recording'
import { assertSender, installPermissionRules, lockDownWebContents, pageUrl } from './security'
import { listSources } from './sources'
import { dirname, resolve } from 'node:path'

const APP_ID = 'com.slimcap.app'

registerScheme()
lockDownWebContents()

let mainWindow: BrowserWindow | null = null

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1040,
    height: 720,
    minWidth: 760,
    minHeight: 540,
    title: 'SlimCap',
    show: false,
    backgroundColor: '#111113',
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  // A window opened during a recording (Mac: reopened from the Dock) must also stay out of the video.
  if (isBusy()) win.setContentProtection(true)
  win.once('ready-to-show', () => win.show())
  void win.loadURL(pageUrl('index'))

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
    // The hidden capture window would otherwise keep the app (and a recording) alive with no way to stop it.
    if (process.platform !== 'darwin') app.quit()
    else if (isBusy()) void stop()
  })
  return win
}

function showMainWindow(): void {
  if (!mainWindow) {
    mainWindow = createMainWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

const mainContents = (): Electron.WebContents | null =>
  mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null

function registerIpc(): void {
  // Requests from the main window.
  ipcMain.handle(IPC.getAppInfo, (event): AppInfo => {
    assertSender(event, mainContents())
    return {
      name: app.getName(),
      version: app.getVersion(),
      platform: process.platform,
      systemAudioSupported: process.platform === 'win32'
    }
  })
  ipcMain.handle(IPC.listSources, (event) => {
    assertSender(event, mainContents())
    const own = mainWindow ? [mainWindow.getMediaSourceId()] : []
    return listSources(own)
  })
  ipcMain.handle(IPC.startRecording, (event, options: RecordingOptions) => {
    assertSender(event, mainContents())
    if (
      !options ||
      typeof options.sourceId !== 'string' ||
      (options.micDeviceId !== null && typeof options.micDeviceId !== 'string') ||
      typeof options.systemAudio !== 'boolean'
    ) {
      throw new Error('Invalid recording options')
    }
    return start({ sourceId: options.sourceId, micDeviceId: options.micDeviceId, systemAudio: options.systemAudio })
  })
  ipcMain.handle(IPC.stopRecording, (event) => {
    assertSender(event, mainContents())
    return stop()
  })
  ipcMain.handle(IPC.getRecordingState, (event) => {
    assertSender(event, mainContents())
    return getState()
  })
  ipcMain.handle(IPC.resetRecordingState, (event) => {
    assertSender(event, mainContents())
    resetState()
  })
  ipcMain.handle(IPC.getRecovery, (event) => {
    assertSender(event, mainContents())
    return getRecovery()
  })
  ipcMain.handle(IPC.showInFolder, (event, filePath: string) => {
    assertSender(event, mainContents())
    // Only files inside the recordings folder.
    if (typeof filePath !== 'string' || dirname(resolve(filePath)) !== resolve(recordingsDir())) {
      throw new Error('Not a SlimCap recording')
    }
    shell.showItemInFolder(filePath)
  })
  ipcMain.handle(IPC.openRecordingsFolder, async (event) => {
    assertSender(event, mainContents())
    await ensureRecordingDirs()
    await shell.openPath(recordingsDir())
  })

  // Messages from the hidden capture window (recording.ts checks it is that window).
  ipcMain.handle(IPC.recorderStarted, onRecorderStarted)
  ipcMain.handle(IPC.recorderChunk, onRecorderChunk)
  ipcMain.handle(IPC.recorderStopped, onRecorderStopped)
  ipcMain.handle(IPC.recorderFailed, onRecorderFailed)
}

// Only one copy of SlimCap runs at a time; opening it again brings the existing window forward.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', showMainWindow)

  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId(APP_ID)

    handleScheme()
    installPermissionRules(session.defaultSession)
    initRecording(() => mainWindow)
    registerIpc()
    showMainWindow()
    void recoverInterrupted()

    // Mac: clicking the Dock icon with no window open reopens it.
    app.on('activate', showMainWindow)
  })

  // Quitting while recording, saving or recovering: finish the file first, then quit.
  // Every quit attempt is held back while busy; the last one goes through once all work is done.
  let quitting = false
  app.on('before-quit', (event) => {
    if (!isBusy() && !isRecovering()) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    void stop()
      .then(() => Promise.all([whenSettled(), whenRecoveryDone()]))
      .finally(() => app.quit())
  })

  // Mac apps stay running after the last window closes; Windows apps quit (once any saving is done).
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !isBusy()) app.quit()
  })
}
