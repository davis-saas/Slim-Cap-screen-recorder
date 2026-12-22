import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  Notification,
  session,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from 'electron'
import { IPC, type AppInfo, type RecordingOptions, type Settings, type ShortcutResult } from '../shared/api'
import { killAllFfmpeg } from './ffmpeg'
import { cancelExport, exportEdit, isExporting, removeStaleExports, whenExportDone } from './editing'
import {
  copyRecording,
  deleteRecording,
  getRecordingDetails,
  getTimelineStrip,
  listRecordings,
  renameRecording
} from './library'
import { bubbleContents, barContents, moveBubble, panelSourceIds, resizeBubble, setBubble } from './panels'
import { ensureRecordingDirs, preloadPath, recordingsDir } from './paths'
import {
  askMediaAccess,
  isMac,
  mediaAccess,
  openPrivacySettings,
  SCREEN_ACCESS_STEPS,
  systemAudioNote,
  systemAudioSupported
} from './platform'
import { handleScheme, registerScheme } from './protocol'
import {
  discard,
  getRecovery,
  getState,
  initRecording,
  isBusy,
  isRecovering,
  onRecorderChunk,
  onRecorderFailed,
  onRecorderStarted,
  onRecorderStopped,
  onStateChange,
  pause,
  recoverInterrupted,
  resetState,
  resume,
  showError,
  start,
  stop,
  whenRecoveryDone,
  whenSettled
} from './recording'
import { assertSender, installPermissionRules, lockDownWebContents, pageUrl } from './security'
import { getSettings, loadSettings, onSettingsChanged, updateSettings } from './settings'
import { listSources } from './sources'
import { createTray, destroyTray, setTrayShortcutLabel, updateTray } from './tray'

const APP_ID = 'com.slimcap.app'

registerScheme()
lockDownWebContents()

let mainWindow: BrowserWindow | null = null
/** Set once the user really quits, so closing the window no longer just hides it. */
let quitRequested = false
/** The editor has changes that are not saved yet (reported by the main window). */
let editorDirty = false
/** The user already said "Quit anyway" / "Close anyway" for unsaved edits or a save in progress. */
let lossConfirmed = false

const EXPORT_BLOCKS_RECORDING =
  'An edited video is being saved. Wait for it to finish (or cancel it in the editor), then start the recording.'

/**
 * Asks before something would throw away an edit: unsaved changes, or an edited video still being saved.
 * Resolves true when it is fine to go ahead.
 */
async function confirmLosingEdits(action: 'quit' | 'close'): Promise<boolean> {
  if (lossConfirmed || (!isExporting() && !editorDirty)) return true
  const saving = isExporting()
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  if (parent) showMainWindow()
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['Keep SlimCap open', action === 'quit' ? 'Quit anyway' : 'Close anyway'],
    defaultId: 0,
    cancelId: 0,
    message: saving ? 'Your edited video is still being saved.' : 'You have edits that are not saved yet.',
    detail: saving
      ? 'If you go ahead, the edited video is not saved. Your original recording is not affected.'
      : 'If you go ahead, those edits are lost. Your original recording is not affected.'
  }
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
  if (response !== 1) return false
  lossConfirmed = true
  return true
}
let askingAboutLoss = false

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

  // Closing the window keeps SlimCap running in the tray (unless turned off in Settings).
  win.on('close', (event) => {
    // Closing for real (not just to the tray) loses the editor: ask first if that loses work.
    if (!quitRequested && !getSettings().closeToTray && !lossConfirmed && (isExporting() || editorDirty)) {
      event.preventDefault()
      if (askingAboutLoss) return
      askingAboutLoss = true
      void confirmLosingEdits('close').then((ok) => {
        askingAboutLoss = false
        if (ok && !win.isDestroyed()) win.close()
      })
      return
    }
    if (quitRequested || !getSettings().closeToTray) return
    event.preventDefault()
    win.hide()
    if (!getSettings().trayHintShown && Notification.isSupported()) {
      updateSettings({ trayHintShown: true })
      new Notification({
        title: 'SlimCap is still running',
        body:
          process.platform === 'darwin'
            ? 'Start and stop recordings from the menu bar icon or with your shortcut.'
            : 'Start and stop recordings from the tray icon next to the clock, or with your shortcut.'
      }).show()
    }
  })

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
    // The editor went with the window: nothing would be left to show or cancel a save in progress.
    cancelExport()
    editorDirty = false
    lossConfirmed = false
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

/** Accepts the request only from one of the listed SlimCap windows. */
function assertFrom(event: IpcMainInvokeEvent | IpcMainEvent, ...allowed: Array<Electron.WebContents | null>): void {
  const match = allowed.find((wc) => wc !== null && wc === event.sender) ?? null
  assertSender(event as IpcMainInvokeEvent, match)
}

/**
 * The installed app gets a plain menu: on Mac the app, Edit and Window menus (so Cmd+C/V/Q/W work),
 * on Windows none. Electron's default menu would offer Reload and Developer Tools.
 */
function installAppMenu(): void {
  if (!app.isPackaged) return
  if (isMac) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]))
  } else {
    Menu.setApplicationMenu(null)
  }
}

// ---- starting from the tray or shortcut ----

/** Set while a tray/shortcut start is still looking for the screen, so a second press cancels it. */
let pendingQuickStart: { cancelled: boolean } | null = null

/** Records with the last choices from the main window; the main display if the last source is gone. */
async function startWithLastChoices(): Promise<void> {
  if (isBusy() || pendingQuickStart) return
  const ticket = { cancelled: false }
  pendingQuickStart = ticket
  const s = getSettings()
  try {
    const sources = await listSources([mainWindow?.getMediaSourceId() ?? '', ...panelSourceIds()])
    if (ticket.cancelled || isBusy()) return
    if (isExporting()) throw new Error(EXPORT_BLOCKS_RECORDING)
    const source =
      sources.find((x) => x.id === s.lastSourceId) ?? sources.find((x) => x.isPrimary) ?? sources.find((x) => x.kind === 'screen')
    if (!source) throw new Error('No screen was found to record.')
    pendingQuickStart = null
    await start({
      sourceId: source.id,
      micDeviceId: s.micDeviceId,
      systemAudio: systemAudioSupported() && s.systemAudio
    })
  } catch (err) {
    // Problems inside start() are already on screen; anything earlier is put there now.
    if (getState().status !== 'error') showError((err as Error).message || String(err))
    if (getState().status === 'error') showMainWindow()
  } finally {
    if (pendingQuickStart === ticket) pendingQuickStart = null
  }
}

/** The shortcut: starts a recording, or stops (and saves) the current one. */
function toggleRecording(): void {
  if (pendingQuickStart) {
    // Pressed again while still getting ready: cancel.
    pendingQuickStart.cancelled = true
    pendingQuickStart = null
    return
  }
  const st = getState().status
  if (st === 'recording' || st === 'countdown' || st === 'starting') void stop()
  else if (st !== 'finishing') void startWithLastChoices()
}

// ---- keyboard shortcut ----

let registeredShortcut = ''
/** Why the saved shortcut is not working, shown in Settings (e.g. another app took it before SlimCap started). */
let shortcutError: string | null = null
/** True while the shortcut box in Settings is listening, so pressing the current shortcut there is not taken by the system. */
let shortcutSuspended = false

function suspendShortcut(suspend: boolean): void {
  if (suspend === shortcutSuspended) return
  shortcutSuspended = suspend
  if (!registeredShortcut) return
  if (suspend) globalShortcut.unregister(registeredShortcut)
  else {
    try {
      if (!globalShortcut.isRegistered(registeredShortcut)) globalShortcut.register(registeredShortcut, toggleRecording)
    } catch {
      /* ignore: it was valid a moment ago */
    }
  }
}

/** Registers the shortcut, replacing the previous one. Returns an error text if it cannot be used. */
function applyShortcut(accelerator: string): string | null {
  shortcutSuspended = false
  const previous = registeredShortcut
  if (previous) globalShortcut.unregister(previous)
  registeredShortcut = ''
  if (!accelerator) {
    setTrayShortcutLabel('')
    return null
  }
  let ok = false
  try {
    ok = globalShortcut.register(accelerator, toggleRecording)
  } catch {
    ok = false
  }
  if (ok) {
    registeredShortcut = accelerator
    setTrayShortcutLabel(accelerator)
    return null
  }
  // Put the old one back.
  if (previous) {
    try {
      if (globalShortcut.register(previous, toggleRecording)) registeredShortcut = previous
    } catch {
      /* ignore */
    }
  }
  setTrayShortcutLabel(registeredShortcut)
  if (isMac && !/(Command|Cmd|Ctrl|Control)/.test(accelerator)) {
    return `${accelerator} could not be used: macOS only allows shortcuts that include Command or Control.`
  }
  return `${accelerator} could not be used. Another app may already use it; try a different combination.`
}

// ---- webcam bubble ----

function applyCamera(s: Settings): void {
  // Mac: ask for camera access first (once), so the system prompt appears now and the bubble opens after it.
  if (s.cameraDeviceId !== null && isMac && mediaAccess('camera') === 'not-determined') {
    void askMediaAccess('camera').then(() => {
      const now = getSettings()
      if (now.cameraDeviceId !== null && mediaAccess('camera') !== 'not-determined') applyCamera(now)
    })
    return
  }
  const used = setBubble(
    s.cameraDeviceId !== null ? { deviceId: s.cameraDeviceId, shape: s.bubbleShape, width: s.bubbleWidth } : null
  )
  // A shape that would not fit on the screen at the saved width was made smaller: remember that.
  if (used !== null && used !== s.bubbleWidth) updateSettings({ bubbleWidth: used })
}

// ---- requests from SlimCap's windows ----

function validOptions(options: RecordingOptions): boolean {
  return (
    !!options &&
    typeof options.sourceId === 'string' &&
    options.sourceId.length < 200 &&
    (options.micDeviceId === null || typeof options.micDeviceId === 'string') &&
    typeof options.systemAudio === 'boolean'
  )
}

function registerIpc(): void {
  // Requests from the main window.
  ipcMain.handle(IPC.getAppInfo, (event): AppInfo => {
    assertFrom(event, mainContents())
    return {
      name: app.getName(),
      version: app.getVersion(),
      platform: process.platform,
      systemAudioSupported: systemAudioSupported(),
      systemAudioNote: systemAudioNote(),
      recordingsDir: recordingsDir(),
      shortcutError
    }
  })
  ipcMain.handle(IPC.listSources, (event) => {
    assertFrom(event, mainContents())
    const own = mainWindow ? [mainWindow.getMediaSourceId()] : []
    // Listing is what makes macOS ask for screen access the first time (and add SlimCap to its list).
    // Only afterwards is "not allowed" a real refusal; without access the list shows just the wallpaper.
    return listSources([...own, ...panelSourceIds()]).then((list) => {
      if (isMac && mediaAccess('screen') !== 'granted') throw new Error(SCREEN_ACCESS_STEPS)
      return list
    })
  })
  ipcMain.handle(IPC.startRecording, (event, options: RecordingOptions) => {
    assertFrom(event, mainContents())
    if (!validOptions(options)) throw new Error('Invalid recording options')
    if (isExporting()) throw new Error(EXPORT_BLOCKS_RECORDING)
    // Remembered for next time, and for starting from the tray or shortcut.
    updateSettings({ lastSourceId: options.sourceId })
    return start({ sourceId: options.sourceId, micDeviceId: options.micDeviceId, systemAudio: options.systemAudio })
  })
  ipcMain.handle(IPC.resetRecordingState, (event) => {
    assertFrom(event, mainContents())
    resetState()
  })
  ipcMain.handle(IPC.getRecovery, (event) => {
    assertFrom(event, mainContents())
    return getRecovery()
  })
  ipcMain.handle(IPC.showInFolder, (event, filePath: string) => {
    assertFrom(event, mainContents())
    // Only files inside the recordings folder.
    if (typeof filePath !== 'string' || dirname(resolve(filePath)) !== resolve(recordingsDir())) {
      throw new Error('Not a SlimCap recording')
    }
    shell.showItemInFolder(filePath)
  })
  ipcMain.handle(IPC.openRecordingsFolder, async (event) => {
    assertFrom(event, mainContents())
    await ensureRecordingDirs()
    await shell.openPath(recordingsDir())
  })

  // The Library (main window only; library.ts checks every file name is a recording in the save folder).
  ipcMain.handle(IPC.listRecordings, (event) => {
    assertFrom(event, mainContents())
    return listRecordings()
  })
  ipcMain.handle(IPC.getRecordingDetails, (event, fileName: unknown) => {
    assertFrom(event, mainContents())
    return getRecordingDetails(fileName)
  })
  ipcMain.handle(IPC.renameRecording, (event, fileName: unknown, newName: unknown) => {
    assertFrom(event, mainContents())
    return renameRecording(fileName, newName)
  })
  ipcMain.handle(IPC.deleteRecording, (event, fileName: unknown) => {
    assertFrom(event, mainContents())
    return deleteRecording(fileName)
  })
  ipcMain.handle(IPC.copyRecording, (event, fileName: unknown) => {
    assertFrom(event, mainContents())
    return copyRecording(fileName)
  })

  // The editor.
  ipcMain.handle(IPC.getTimelineStrip, (event, fileName: unknown) => {
    assertFrom(event, mainContents())
    return getTimelineStrip(fileName)
  })
  ipcMain.handle(IPC.exportEdit, (event, fileName: unknown, segments: unknown) => {
    assertFrom(event, mainContents())
    // Saving an edit works the computer hard; it must not slow down a recording or its saving.
    if (isBusy() || isRecovering()) throw new Error('An edited video can be saved once the current recording is saved.')
    return exportEdit(fileName, segments, (progress) => mainContents()?.send(IPC.exportProgress, progress))
  })
  ipcMain.handle(IPC.cancelExport, (event) => {
    assertFrom(event, mainContents())
    cancelExport()
  })
  ipcMain.on(IPC.editorDirty, (event, dirty: unknown) => {
    try {
      assertFrom(event, mainContents())
    } catch {
      return
    }
    editorDirty = dirty === true
    if (!editorDirty) lossConfirmed = false
  })

  // Recording controls: from the main window or the floating control bar.
  ipcMain.handle(IPC.stopRecording, (event) => {
    assertFrom(event, mainContents(), barContents())
    return stop()
  })
  ipcMain.handle(IPC.discardRecording, (event) => {
    assertFrom(event, mainContents(), barContents())
    return discard()
  })
  ipcMain.handle(IPC.pauseRecording, (event) => {
    assertFrom(event, mainContents(), barContents())
    pause()
  })
  ipcMain.handle(IPC.resumeRecording, (event) => {
    assertFrom(event, mainContents(), barContents())
    resume()
  })
  ipcMain.handle(IPC.getRecordingState, (event) => {
    assertFrom(event, mainContents(), barContents())
    return getState()
  })

  // Settings.
  ipcMain.handle(IPC.getSettings, (event) => {
    assertFrom(event, mainContents())
    return getSettings()
  })
  ipcMain.handle(IPC.updateSettings, (event, change: Partial<Settings>) => {
    assertFrom(event, mainContents())
    if (!change || typeof change !== 'object') throw new Error('Invalid settings')
    // These have their own requests, which check them first.
    const {
      saveFolder: _f,
      shortcut: _s,
      cameraDeviceId: _c,
      bubbleShape: _bs,
      bubbleWidth: _bw,
      trayHintShown: _t,
      ...rest
    } = change
    return updateSettings(rest)
  })
  ipcMain.handle(IPC.chooseSaveFolder, async (event, reset?: unknown) => {
    assertFrom(event, mainContents())
    const busyMessage = (): string | null =>
      isBusy()
        ? 'The save folder can be changed once the current recording is saved.'
        : isRecovering()
          ? 'The save folder can be changed once SlimCap has finished saving the interrupted recording.'
          : isExporting()
            ? 'The save folder can be changed once the edited video is saved.'
            : null
    const before = busyMessage()
    if (before) throw new Error(before)
    let folder = ''
    if (reset !== 'default') {
      const res = await dialog.showOpenDialog(mainWindow!, {
        title: 'Choose where SlimCap saves recordings',
        defaultPath: recordingsDir(),
        properties: ['openDirectory', 'createDirectory']
      })
      const picked = res.filePaths[0]
      if (res.canceled || !picked || !isAbsolute(picked)) return null
      // Prove SlimCap can really write there (on Windows the permission check alone is not enough).
      const probe = join(picked, `.slimcap-write-test-${process.pid}`)
      try {
        await mkdir(picked, { recursive: true })
        await writeFile(probe, 'test')
        await rm(probe, { force: true })
      } catch {
        await rm(probe, { force: true }).catch(() => undefined)
        throw new Error('SlimCap cannot save in that folder. Pick another one.')
      }
      folder = picked
    }
    const after = busyMessage()
    if (after) throw new Error(after)
    const s = updateSettings({ saveFolder: folder })
    // A finished recording on screen lives in the old folder; go back to the start screen.
    resetState()
    // Finish anything a crash left behind in the new folder too.
    void recoverInterrupted().then(() => removeStaleExports())
    return s
  })
  ipcMain.handle(IPC.setShortcut, (event, accelerator: unknown): ShortcutResult => {
    assertFrom(event, mainContents())
    if (typeof accelerator !== 'string' || accelerator.length > 60) throw new Error('Invalid shortcut')
    const error = applyShortcut(accelerator)
    if (error) return { ok: false, error, settings: getSettings() }
    shortcutError = null
    return { ok: true, settings: updateSettings({ shortcut: accelerator }) }
  })
  ipcMain.handle(IPC.suspendShortcut, (event, suspend: unknown) => {
    assertFrom(event, mainContents())
    suspendShortcut(suspend === true)
  })
  ipcMain.handle(IPC.setCamera, (event, deviceId: unknown) => {
    assertFrom(event, mainContents())
    if (deviceId !== null && (typeof deviceId !== 'string' || deviceId.length > 300)) throw new Error('Invalid camera')
    applyCamera(updateSettings({ cameraDeviceId: deviceId }))
  })
  ipcMain.handle(IPC.requestMediaAccess, (event, kind: unknown) => {
    assertFrom(event, mainContents())
    if (kind !== 'microphone' && kind !== 'camera') throw new Error('Invalid permission')
    return askMediaAccess(kind)
  })
  ipcMain.handle(IPC.openPrivacySettings, (event, kind: unknown) => {
    assertFrom(event, mainContents())
    if (kind !== 'screen' && kind !== 'microphone' && kind !== 'camera') throw new Error('Invalid permission')
    openPrivacySettings(kind)
  })
  ipcMain.handle(IPC.relaunch, (event) => {
    assertFrom(event, mainContents())
    if (isBusy()) throw new Error('SlimCap can restart once the current recording is saved.')
    app.relaunch()
    app.quit()
  })

  // Requests from the webcam bubble.
  ipcMain.handle(IPC.bubbleSetShape, (event, shape: unknown) => {
    assertFrom(event, bubbleContents())
    if (shape !== 'circle' && shape !== 'square' && shape !== 'wide') throw new Error('Invalid shape')
    applyCamera(updateSettings({ bubbleShape: shape }))
  })
  ipcMain.on(IPC.bubbleResize, (event, width: unknown) => {
    try {
      assertFrom(event, bubbleContents())
    } catch {
      return
    }
    if (typeof width === 'number') resizeBubble(width)
  })
  ipcMain.handle(IPC.bubbleSaveWidth, (event, width: unknown) => {
    assertFrom(event, bubbleContents())
    if (typeof width !== 'number' || !Number.isFinite(width)) throw new Error('Invalid size')
    // The window may have been held back at the screen edge; save what it really is.
    const used = resizeBubble(width)
    if (used !== null) updateSettings({ bubbleWidth: used })
  })
  ipcMain.handle(IPC.bubbleClose, (event) => {
    assertFrom(event, bubbleContents())
    applyCamera(updateSettings({ cameraDeviceId: null }))
  })
  ipcMain.on(IPC.bubbleMove, (event, x: unknown, y: unknown) => {
    try {
      assertFrom(event, bubbleContents())
    } catch {
      return
    }
    if (typeof x === 'number' && typeof y === 'number') moveBubble(x, y)
  })

  // Messages from the hidden capture window (recording.ts checks it is that window).
  ipcMain.handle(IPC.recorderStarted, onRecorderStarted)
  ipcMain.handle(IPC.recorderChunk, onRecorderChunk)
  ipcMain.handle(IPC.recorderStopped, onRecorderStopped)
  ipcMain.handle(IPC.recorderFailed, onRecorderFailed)
}

// Only one copy of SlimCap runs at a time; opening it again brings the existing window forward.
// Mac computer sound: use Apple's audio tap (macOS 14.2+) for Electron's 'loopback' capture. Electron 39+ already
// does by default; switched on explicitly so it does not depend on that default. Must be set before the app is ready.
if (isMac) app.commandLine.appendSwitch('enable-features', 'MacCatapSystemAudioLoopbackCapture')

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (app.isReady()) showMainWindow()
  })

  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId(APP_ID)
    installAppMenu()

    loadSettings()
    handleScheme()
    installPermissionRules(session.defaultSession)
    initRecording(() => mainWindow)
    registerIpc()

    onSettingsChanged((s) => {
      mainContents()?.send(IPC.settings, s)
    })
    onStateChange(updateTray)
    createTray({
      showWindow: showMainWindow,
      startRecording: () => void startWithLastChoices(),
      stopRecording: () => void stop(),
      pauseRecording: pause,
      resumeRecording: resume,
      openFolder: () => {
        void ensureRecordingDirs().then(() => shell.openPath(recordingsDir()))
      },
      quit: () => app.quit()
    })
    shortcutError = applyShortcut(getSettings().shortcut)
    if (shortcutError) console.warn(shortcutError)

    showMainWindow()
    applyCamera(getSettings())
    void recoverInterrupted().then(() => removeStaleExports())

    // Mac: clicking the Dock icon with no window open reopens it.
    // Mac: clicking the Dock icon while recording would put the window into the video; the menu bar icon
    // (Open SlimCap) still opens it on purpose.
    app.on('activate', () => {
      const st = getState().status
      if (st === 'starting' || st === 'recording' || st === 'countdown') return
      showMainWindow()
    })
  })

  // Quitting while recording, saving or recovering: finish the file first, then quit.
  // Every quit attempt is held back while busy; the last one goes through once all work is done.
  // If saving hangs, SlimCap still quits after 2 minutes: the raw recording stays on disk and is
  // finished on the next launch.
  const QUIT_WAIT_MS = 120_000
  let quitting = false
  let forceQuit = false
  app.on('before-quit', (event) => {
    // Unsaved edits or an edited video being saved: ask first (once).
    if (!forceQuit && !lossConfirmed && (isExporting() || editorDirty)) {
      event.preventDefault()
      if (askingAboutLoss) return
      askingAboutLoss = true
      void confirmLosingEdits('quit').then((ok) => {
        askingAboutLoss = false
        if (ok) app.quit()
      })
      return
    }
    quitRequested = true
    if (forceQuit || (!isBusy() && !isRecovering() && !isExporting())) return
    event.preventDefault()
    // A half-saved edited video is simply dropped (the original and your edit's source are untouched).
    cancelExport()
    if (quitting) return
    quitting = true
    let timer: NodeJS.Timeout | null = null
    const gaveUp = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => r('timeout'), QUIT_WAIT_MS)
    })
    const done = stop().then(() => Promise.all([whenSettled(), whenRecoveryDone(), whenExportDone()]))
    void Promise.race([done, gaveUp])
      .then((outcome) => {
        if (outcome === 'timeout') {
          forceQuit = true
          killAllFfmpeg()
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (timer) clearTimeout(timer)
        // If something new started meanwhile, this quit goes round again and stops that too.
        quitting = false
        app.quit()
      })
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    destroyTray()
  })

  // Mac apps stay running after the last window closes; Windows apps quit (once any saving is done).
  // The floating windows (bubble) do not count: with only those left, SlimCap quits as before.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !isBusy()) app.quit()
  })
}
