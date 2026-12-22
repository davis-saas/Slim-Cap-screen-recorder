import { open, readdir, readFile, rename, rm, stat, writeFile, access, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { BrowserWindow, session, type IpcMainInvokeEvent } from 'electron'
import type {
  RecorderJob,
  RecorderStartedInfo,
  RecordingOptions,
  RecordingResult,
  RecordingState,
  RecoveryReport
} from '../shared/api'
import { finishToMp4, probe } from './ffmpeg'
import { barContents, barDisplayFor, closeCountdown, displayFor, hideBar, runCountdown, showBar } from './panels'
import { ensureRecordingDirs, inProgressDir, preloadPath } from './paths'
import { askMediaAccess, isMac, mediaAccess, SCREEN_ACCESS_STEPS, systemAudioSupported } from './platform'
import { mediaUrl } from './protocol'
import { assertSender, pageUrl } from './security'
import { getSettings } from './settings'
import { findSource, type FoundSource } from './sources'

// How a recording flows:
//  1. start(): a hidden capture window opens and is told what to record; the 3-2-1 countdown runs meanwhile.
//  2. The capture window asks for the screen; the display-media handler below hands over the chosen source.
//  3. started(): once the countdown is over, the raw file is opened and the control bar appears.
//     chunk(): each second of video is appended to the file.
//  4. stop() -> the capture window flushes its last chunk -> stopped() -> FFmpeg turns the raw file into an MP4.
//     discard() works the same way but deletes the raw file instead.
// The raw file lives in <recordings>/.in-progress next to a small .json note, so that after a crash
// recoverInterrupted() can still finish it on the next launch.

const COUNTDOWN_SECONDS = 3

interface Sidecar {
  version: 1
  id: string
  rawFile: string
  mimeType: string
  reencodeVideo: boolean
  sourceName: string
  startedAt: number
}

interface ActiveSession {
  id: string
  options: RecordingOptions
  source: FoundSource
  window: BrowserWindow
  sidecarPath: string
  rawPath: string | null
  sidecar: Sidecar | null
  file: FileHandle | null
  bytes: number
  writeError: Error | null
  startTimer: NodeJS.Timeout | null
  stopTimer: NodeJS.Timeout | null
  finishing: boolean
  discard: boolean
  countdown: { done: Promise<void>; cancel: () => void } | null
  /** The main window was minimised (Windows) or hidden (Mac) by SlimCap when the recording began. */
  minimizedMain: boolean
  hiddenMain: boolean
}

/** How long to wait for more of the recording after Stop, counted from the last piece that arrived. */
const STOP_WAIT_MS = 15000

let state: RecordingState = { status: 'idle' }
let active: ActiveSession | null = null
let getMainWindow: () => BrowserWindow | null = () => null
let lastBroadcast = 0
const settledWaiters: Array<() => void> = []
const stateListeners: Array<(s: RecordingState) => void> = []

let recovery: RecoveryReport = { running: false, recovered: [], failed: [] }

export function initRecording(mainWindowGetter: () => BrowserWindow | null): void {
  getMainWindow = mainWindowGetter

  // Answers the capture window's screen request with the source picked in SlimCap's picker.
  // Any other request (another window, nothing picked) is refused.
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const s = active
    const frame = request.frame
    const fromCapturePage =
      s !== null &&
      frame !== null &&
      !s.window.isDestroyed() &&
      frame.processId === s.window.webContents.mainFrame.processId &&
      frame.routingId === s.window.webContents.mainFrame.routingId
    if (!s || !fromCapturePage) {
      callback(null)
      return
    }
    const wantsSystemAudio = s.options.systemAudio && request.audioRequested && systemAudioSupported()
    callback({
      video: { id: s.source.id, name: s.source.name },
      ...(wantsSystemAudio ? { audio: 'loopback' as const } : {})
    })
  })
}

export function getState(): RecordingState {
  return state
}

export function onStateChange(listener: (s: RecordingState) => void): void {
  stateListeners.push(listener)
}

export function isBusy(): boolean {
  return (
    state.status === 'starting' ||
    state.status === 'countdown' ||
    state.status === 'recording' ||
    state.status === 'finishing'
  )
}

/** Resolves once no recording is starting, running or being saved. */
export function whenSettled(): Promise<void> {
  if (!isBusy()) return Promise.resolve()
  return new Promise((r) => settledWaiters.push(r))
}

function setState(next: RecordingState): void {
  state = next
  lastBroadcast = Date.now()
  const win = getMainWindow()
  if (win && !win.isDestroyed()) win.webContents.send('rec:state', next)
  barContents()?.send('rec:state', next)
  for (const l of stateListeners) l(next)
  if (!isBusy()) settledWaiters.splice(0).forEach((r) => r())
}

function makeId(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} at ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`
}

/**
 * Keeps SlimCap's own main window out of the video. Reliable on Windows.
 * Recent macOS ignores it (ScreenCaptureKit records such windows anyway), so on Mac start() hides the window.
 */
function hideMainWindowFromCapture(hidden: boolean): void {
  const win = getMainWindow()
  if (win && !win.isDestroyed()) win.setContentProtection(hidden)
}

/** Brings the main window back after a recording (to show the result, or the picker after a discard). */
function revealMainWindow(s: ActiveSession, focus: boolean): void {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return
  if (s.minimizedMain && win.isMinimized()) win.restore()
  if (s.hiddenMain && !win.isVisible()) win.show()
  if (focus) {
    win.show()
    win.focus()
  }
}

/** Set while start() is still looking up the source, so Stop or a quit in that moment cancels it. */
let pendingStart: { cancelled: boolean } | null = null

export async function start(options: RecordingOptions): Promise<void> {
  if (isBusy()) throw new Error('A recording is already running')
  // Busy from this moment on, before anything slow happens.
  const ticket = { cancelled: false }
  pendingStart = ticket
  hideMainWindowFromCapture(true)
  setState({ status: 'starting', sourceName: '' })

  let source: FoundSource | null
  try {
    // Looking the source up is also what makes macOS ask for screen access the first time.
    source = await findSource(options.sourceId)
    if (isMac) {
      // macOS reports "not allowed" until access is granted and SlimCap restarted (it cannot tell "never asked"
      // apart), so this check comes after the lookup above has had the chance to show the system's prompt.
      // A refusal must be explained, not end in a video of only the desktop wallpaper.
      if (mediaAccess('screen') !== 'granted') throw new Error(SCREEN_ACCESS_STEPS)
      // Show the microphone prompt now, before the countdown, rather than over the recording.
      if (options.micDeviceId !== null && mediaAccess('microphone') === 'not-determined') {
        await askMediaAccess('microphone')
      }
    }
    if (!source) throw new Error('That screen or window is no longer available. Refresh the list and pick again.')
    await ensureRecordingDirs()
  } catch (err) {
    pendingStart = null
    hideMainWindowFromCapture(false)
    setState({ status: 'error', message: (err as Error).message })
    throw err
  }
  pendingStart = null
  if (ticket.cancelled) {
    hideMainWindowFromCapture(false)
    setState({ status: 'idle' })
    return
  }

  const settings = getSettings()
  const id = makeId()
  setState({ status: 'starting', sourceName: source.name })

  const window = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    skipTaskbar: true,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Keep full speed while hidden, and let the sound mixer run without a click.
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required'
    }
  })

  const s: ActiveSession = {
    id,
    options,
    source,
    window,
    sidecarPath: join(inProgressDir(), `${id}.json`),
    rawPath: null,
    sidecar: null,
    file: null,
    bytes: 0,
    writeError: null,
    startTimer: null,
    stopTimer: null,
    finishing: false,
    discard: false,
    countdown: null,
    minimizedMain: false,
    hiddenMain: false
  }
  active = s

  window.webContents.on('render-process-gone', () => {
    if (active === s) void finish(s, 'The recorder stopped unexpectedly.')
  })

  s.startTimer = setTimeout(
    () => {
      if (active === s && !s.file) void abort(s, 'Recording did not start within 20 seconds.')
    },
    20000 + COUNTDOWN_SECONDS * 1000
  )

  // Move the main window out of the way. On Windows it is left out of the video anyway; on Mac it would be
  // recorded, so it is hidden completely (a minimised window could be brought back from the Dock by accident).
  const main = getMainWindow()
  if (main && !main.isDestroyed() && main.isVisible()) {
    if (isMac) {
      main.hide()
      s.hiddenMain = true
    } else if (!main.isMinimized()) {
      main.minimize()
      s.minimizedMain = true
    }
  }

  // The countdown runs while the capture page gets the screen ready, so recording starts right on "go".
  const display = displayFor(source.displayId)
  if (settings.countdown) {
    s.countdown = runCountdown(display, COUNTDOWN_SECONDS)
    setState({ status: 'countdown', sourceName: source.name, endsAt: Date.now() + COUNTDOWN_SECONDS * 1000 })
  }

  try {
    await window.loadURL(pageUrl('recorder'))
  } catch (err) {
    await abort(s, `The recorder could not open: ${(err as Error).message}`)
    throw err
  }
  if (active !== s) return
  const job: RecorderJob = {
    options,
    config: { frameRate: settings.frameRate, quality: settings.quality }
  }
  window.webContents.send('recorder:begin', job)
}

export async function stop(): Promise<void> {
  const s = active
  if (!s) {
    if (pendingStart) pendingStart.cancelled = true
    return
  }
  if (!s.file) {
    // Stopped during the countdown or before the first frame: nothing to keep.
    await abort(s, null)
    return
  }
  // Already stopping (a second press, or the shortcut and the bar together): nothing more to do.
  if (s.finishing || s.stopTimer) return
  setState({ status: 'finishing', sourceName: s.source.name })
  if (!s.window.isDestroyed()) s.window.webContents.send('recorder:stop')
  armStopTimer(s)
}

/**
 * If the capture page never confirms the end, save whatever reached the disk. The wait restarts with
 * every piece that still arrives, so a slow disk catching up is not cut off.
 */
function armStopTimer(s: ActiveSession): void {
  if (s.stopTimer) clearTimeout(s.stopTimer)
  s.stopTimer = setTimeout(() => {
    if (active === s) void finish(s, null)
  }, STOP_WAIT_MS)
}

/** Ends the recording without keeping anything. */
export async function discard(): Promise<void> {
  const s = active
  if (!s) {
    if (pendingStart) pendingStart.cancelled = true
    return
  }
  s.discard = true
  await stop()
}

export function pause(): void {
  const s = active
  if (!s || !s.file || s.finishing || state.status !== 'recording' || state.pausedAt !== null) return
  if (!s.window.isDestroyed()) s.window.webContents.send('recorder:pause')
  setState({ ...state, pausedAt: Date.now() })
}

export function resume(): void {
  const s = active
  if (!s || !s.file || s.finishing || state.status !== 'recording' || state.pausedAt === null) return
  if (!s.window.isDestroyed()) s.window.webContents.send('recorder:resume')
  setState({ ...state, pausedMs: state.pausedMs + (Date.now() - state.pausedAt), pausedAt: null })
}

export function resetState(): void {
  if (!isBusy()) setState({ status: 'idle' })
}

/** Puts a problem on screen that happened before a recording could start (e.g. from the tray or shortcut). */
export function showError(message: string): void {
  if (!isBusy()) setState({ status: 'error', message })
}

// ---- Messages from the hidden capture page ----

function sessionFor(event: IpcMainInvokeEvent): ActiveSession {
  const s = active
  assertSender(event, s && !s.window.isDestroyed() ? s.window.webContents : null)
  return s!
}

export async function onRecorderStarted(event: IpcMainInvokeEvent, info: RecorderStartedInfo): Promise<void> {
  const s = sessionFor(event)
  if (s.file || s.rawPath || s.finishing) return
  // The capture page is ready; recording begins when the countdown reaches zero.
  if (s.countdown) {
    await s.countdown.done
    // Mac records SlimCap's own windows: give the screen a moment to redraw without the countdown.
    if (isMac) await new Promise((r) => setTimeout(r, 150))
  }
  if (active !== s || s.finishing) return
  if (s.startTimer) clearTimeout(s.startTimer)
  const ext = /matroska/i.test(info.mimeType) ? '.mkv' : '.webm'
  const rawPath = join(inProgressDir(), `${s.id}${ext}`)
  s.rawPath = rawPath
  s.sidecar = {
    version: 1,
    id: s.id,
    rawFile: basename(s.rawPath),
    mimeType: info.mimeType,
    reencodeVideo: !/avc1|h264/i.test(info.mimeType),
    sourceName: s.source.name,
    startedAt: Date.now()
  }
  // The note goes first, so a crash at any later moment still leaves enough to recover.
  await writeFile(s.sidecarPath, JSON.stringify(s.sidecar, null, 2))
  // Stop, quit or a crash may have ended the session while the note was being written.
  if (active !== s) {
    await rm(s.sidecarPath, { force: true })
    return
  }
  const handle = await open(rawPath, 'w')
  if (active !== s) {
    await handle.close().catch(() => undefined)
    await rm(rawPath, { force: true })
    await rm(s.sidecarPath, { force: true })
    return
  }
  s.file = handle
  // The control bar, unless it would end up in the video (Mac, recording the display it would sit on).
  const barDisplay = barDisplayFor(s.source)
  if (barDisplay) showBar(barDisplay)
  setState({
    status: 'recording',
    sourceName: s.source.name,
    startedAt: s.sidecar.startedAt,
    pausedMs: 0,
    pausedAt: null,
    bytes: 0,
    hasSystemAudio: info.hasSystemAudio,
    hasMic: info.hasMic,
    ...(typeof info.soundWarning === 'string' ? { soundWarning: info.soundWarning.slice(0, 600) } : {})
  })
}

export async function onRecorderChunk(event: IpcMainInvokeEvent, data: unknown): Promise<void> {
  const s = sessionFor(event)
  if (!s.file || s.writeError) return
  const bytes = toBytes(data)
  try {
    await s.file.write(bytes)
    s.bytes += bytes.byteLength
    // Still arriving after Stop: wait for the rest.
    if (s.stopTimer && !s.finishing) armStopTimer(s)
  } catch (err) {
    // Usually a full disk. Stop and keep what was written.
    s.writeError = err as Error
    void stop()
    return
  }
  if (state.status === 'recording' && Date.now() - lastBroadcast > 500) {
    setState({ ...state, bytes: s.bytes })
  }
}

export async function onRecorderStopped(event: IpcMainInvokeEvent): Promise<void> {
  const s = sessionFor(event)
  await finish(s, null)
}

export async function onRecorderFailed(event: IpcMainInvokeEvent, message: string): Promise<void> {
  const s = sessionFor(event)
  let text = String(message).slice(0, 600)
  // macOS refused the screen: explain how to allow it instead of showing the system's terse error.
  if (isMac && !s.file && /NotAllowedError|Permission denied|not allowed/i.test(text)) text = SCREEN_ACCESS_STEPS
  if (s.file) await finish(s, text)
  else await abort(s, text)
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  throw new Error('Recorder sent data in an unexpected form')
}

// ---- Ending a recording ----

async function cleanupSession(s: ActiveSession): Promise<void> {
  if (s.startTimer) clearTimeout(s.startTimer)
  if (s.stopTimer) clearTimeout(s.stopTimer)
  s.countdown?.cancel()
  closeCountdown()
  hideBar()
  if (s.file) {
    await s.file.close().catch(() => undefined)
    s.file = null
  }
  if (!s.window.isDestroyed()) s.window.destroy()
  if (active === s) active = null
  hideMainWindowFromCapture(false)
}

/** Ends a recording that produced nothing worth keeping. */
async function abort(s: ActiveSession, message: string | null): Promise<void> {
  if (active !== s) return
  await cleanupSession(s)
  if (s.rawPath) await rm(s.rawPath, { force: true })
  await rm(s.sidecarPath, { force: true })
  setState(message ? { status: 'error', message } : { status: 'idle' })
  revealMainWindow(s, !!message)
}

/** Closes the raw file and turns it into the finished MP4 (or deletes it, for Discard). */
async function finish(s: ActiveSession, problem: string | null): Promise<void> {
  if (s.finishing || active !== s) return
  s.finishing = true
  // Recovery must leave this one alone while it is being saved, even though it is no longer "active".
  beingSaved.add(s.id)
  try {
    await finishSession(s, problem)
  } finally {
    beingSaved.delete(s.id)
  }
}

/** Ids of recordings being saved right now. */
const beingSaved = new Set<string>()

async function finishSession(s: ActiveSession, problem: string | null): Promise<void> {
  setState({ status: 'finishing', sourceName: s.source.name })
  await cleanupSession(s)

  if (s.discard) {
    if (s.rawPath) await rm(s.rawPath, { force: true })
    await rm(s.sidecarPath, { force: true })
    setState({ status: 'idle' })
    revealMainWindow(s, false)
    return
  }

  if (!s.rawPath || !s.sidecar || s.bytes === 0) {
    if (s.rawPath) await rm(s.rawPath, { force: true })
    await rm(s.sidecarPath, { force: true })
    setState({ status: 'error', message: problem ?? 'Nothing was recorded.' })
    revealMainWindow(s, true)
    return
  }

  try {
    const result = await finalize(s.rawPath, s.sidecar, false)
    // Saved, but cut short by a problem rather than by Stop: say so on the review screen.
    const warning = s.writeError
      ? `The recording stopped early because the file could not be written (${s.writeError.message}). Everything up to that point was saved.`
      : problem
        ? `The recording stopped early: ${problem} Everything up to that point was saved.`
        : undefined
    setState({ status: 'done', result: warning ? { ...result, warning } : result })
  } catch (err) {
    setState({
      status: 'error',
      message: `${(err as Error).message}\nThe raw recording was kept and SlimCap will try again next time it opens.`
    })
  }
  // Show the result.
  revealMainWindow(s, true)
}

async function exists(p: string): Promise<boolean> {
  return access(p).then(
    () => true,
    () => false
  )
}

async function freeName(dir: string, base: string): Promise<string> {
  let name = `${base}.mp4`
  for (let n = 2; await exists(join(dir, name)); n++) name = `${base} (${n}).mp4`
  return name
}

/**
 * Raw file -> finished MP4 next to its working folder (<folder>/.in-progress/raw -> <folder>/name.mp4).
 * All paths come from where the raw file is, so a change of save folder meanwhile cannot split the work.
 * Removes the raw file and note only after success.
 */
async function finalize(rawPath: string, meta: Sidecar, recovered: boolean): Promise<RecordingResult> {
  const workDir = dirname(rawPath)
  const destDir = dirname(workDir)
  const fileName = await freeName(destDir, `SlimCap ${meta.id}${recovered ? ' (recovered)' : ''}`)
  const filePath = join(destDir, fileName)
  // Written under a temporary name so a half-finished MP4 never appears in the folder.
  const temp = join(workDir, `${meta.id}.finishing.mp4`)
  try {
    await finishToMp4(rawPath, temp, meta.reencodeVideo)
  } catch (err) {
    // Don't leave a half-written file taking up space in the hidden folder.
    await rm(temp, { force: true }).catch(() => undefined)
    throw err
  }
  await rename(temp, filePath)
  // From here on the MP4 is saved. Remove the note first, so a problem below can never make the next
  // launch "recover" the same recording a second time; the rest is tidying and best effort.
  await rm(join(workDir, `${meta.id}.json`), { force: true }).catch(() => undefined)
  const info = await probe(filePath).catch(() => ({ durationSec: 0, width: 0, height: 0, hasAudio: false, frameRate: 0 }))
  const size = await stat(filePath).then(
    (st) => st.size,
    () => 0
  )
  // A raw file left behind here (e.g. locked by a virus scanner) is cleared by the next recovery run.
  await rm(rawPath, { force: true }).catch(() => undefined)
  return {
    fileName,
    filePath,
    mediaUrl: mediaUrl(fileName),
    durationSec: info.durationSec,
    sizeBytes: size,
    width: info.width,
    height: info.height,
    recovered
  }
}

// ---- Crash recovery ----

export function getRecovery(): RecoveryReport {
  return recovery
}

function publishRecovery(next: RecoveryReport): void {
  recovery = next
  const win = getMainWindow()
  if (win && !win.isDestroyed()) win.webContents.send('recovery:update', next)
}

let recoveryPromise: Promise<void> = Promise.resolve()
/** Recovery runs queued or running (a change of save folder queues another one). */
let recoveryRuns = 0

export function isRecovering(): boolean {
  return recoveryRuns > 0
}

export function whenRecoveryDone(): Promise<void> {
  return recoveryPromise
}

/** Finishes any recording a crash or power cut left behind. Runs at launch and when the save folder changes. Never throws. */
export function recoverInterrupted(): Promise<void> {
  recoveryRuns++
  recoveryPromise = recoveryPromise
    .then(() => runRecovery())
    .catch((err) => console.error('Recovery check failed:', err))
    .finally(() => {
      recoveryRuns--
    })
  return recoveryPromise
}

/**
 * Raw files whose note is gone belong to recordings that were already saved (the note is removed as soon
 * as the MP4 exists), but whose raw file could not be deleted at the time. They are safe to remove.
 */
async function removeOrphanRawFiles(dir: string, entries: string[]): Promise<void> {
  const noted = new Set(entries.filter((f) => f.endsWith('.json')).map((f) => basename(f, '.json')))
  for (const f of entries) {
    const m = /^(.+)\.(mkv|webm)$/.exec(f)
    if (!m) continue
    const id = m[1]!
    if (noted.has(id) || (active && active.id === id) || beingSaved.has(id)) continue
    await rm(join(dir, f), { force: true }).catch(() => undefined)
  }
}

async function runRecovery(): Promise<void> {
  await ensureRecordingDirs()
  const dir = inProgressDir()
  const entries = await readdir(dir)
  const notes = entries.filter((f) => f.endsWith('.json'))
  await removeOrphanRawFiles(dir, entries)
  if (notes.length === 0) return
  publishRecovery({ running: true, recovered: [], failed: [] })
  const recovered: RecordingResult[] = []
  const failed: string[] = []

  try {
    for (const note of notes) {
      const notePath = join(dir, note)
      try {
        const meta = JSON.parse(await readFile(notePath, 'utf8')) as Sidecar
        // Only plain names: the note must not point anywhere outside the working folder.
        if (typeof meta.id !== 'string' || /[\\/]/.test(meta.id) || meta.id !== basename(notePath, '.json')) {
          failed.push(`${note} (unreadable note, kept in ${dir})`)
          continue
        }
        if ((active && active.id === meta.id) || beingSaved.has(meta.id)) continue
        // Clear out a half-written MP4 from an interrupted save.
        await rm(join(dir, `${meta.id}.finishing.mp4`), { force: true })
        const rawPath = join(dir, basename(String(meta.rawFile)))
        const size = await stat(rawPath).then(
          (st) => st.size,
          () => 0
        )
        if (size === 0) {
          await rm(rawPath, { force: true })
          await rm(notePath, { force: true })
          continue
        }
        recovered.push(await finalize(rawPath, meta, true))
      } catch (err) {
        // Note gone meanwhile: a recording that finished normally while this run was going through the list.
        // (Any other missing file, e.g. FFmpeg itself, is a real failure and is reported.)
        if (!(await stat(notePath).then(() => true, () => false))) continue
        console.error('Recovery failed for', note, err)
        failed.push(`${basename(note, '.json')} (kept in ${dir})`)
      }
    }
  } finally {
    publishRecovery({ running: false, recovered, failed })
  }
}
