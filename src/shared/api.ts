// The bridge between SlimCap's windows and the rest of the app.
// Everything a window is allowed to ask for is listed here, and nothing else.
// The main process also checks which window sent each request (see src/main/security.ts).

export interface AppInfo {
  name: string
  version: string
  platform: string
  /** True where computer sound can be recorded (Windows; Mac from macOS 14.2). */
  systemAudioSupported: boolean
  /** Why computer sound is unavailable, shown next to the switch; null when it is available. */
  systemAudioNote: string | null
  /** Where recordings are saved right now. */
  recordingsDir: string
  /** Why the saved shortcut is not working right now (e.g. another app took it), or null. */
  shortcutError: string | null
}

/** The macOS privacy switches SlimCap needs. */
export type PrivacyKind = 'screen' | 'microphone' | 'camera'
export type MediaAccess = 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown'

export interface Settings {
  /** Empty means the default (Videos\SlimCap or Movies/SlimCap). */
  saveFolder: string
  frameRate: 30 | 60
  quality: 'standard' | 'high'
  /** Electron accelerator, e.g. "Alt+Shift+R". Empty turns the shortcut off. */
  shortcut: string
  countdown: boolean
  /** Closing the window keeps SlimCap in the tray / menu bar. */
  closeToTray: boolean
  // Last choices, also used when recording is started from the tray or shortcut.
  lastSourceId: string | null
  /** null = no microphone, '' = system default. */
  micDeviceId: string | null
  systemAudio: boolean
  /** null = no webcam bubble. */
  cameraDeviceId: string | null
  bubbleShape: BubbleShape
  /** Width of the webcam window in screen points; the height follows from the shape. */
  bubbleWidth: number
  trayHintShown: boolean
}

export interface CaptureSource {
  id: string
  kind: 'screen' | 'window'
  name: string
  /** JPEG data URL. */
  thumbnail: string
  /** Screens only: physical pixel size of the display. */
  width?: number
  height?: number
  isPrimary?: boolean
}

export interface RecordingOptions {
  sourceId: string
  /** Microphone deviceId, '' for the system default, or null for no microphone. */
  micDeviceId: string | null
  systemAudio: boolean
}

/** Picture settings the main process adds before handing the job to the capture page. */
export interface RecorderConfig {
  frameRate: 30 | 60
  quality: 'standard' | 'high'
}

export interface RecorderJob {
  options: RecordingOptions
  config: RecorderConfig
}

export interface RecordingResult {
  fileName: string
  filePath: string
  /** slimcap://media/... address the window can play. */
  mediaUrl: string
  durationSec: number
  sizeBytes: number
  width: number
  height: number
  recovered: boolean
  /** Set when the recording was cut short by a problem rather than by pressing Stop. */
  warning?: string
}

export type RecordingState =
  | { status: 'idle' }
  | { status: 'starting'; sourceName: string }
  | { status: 'countdown'; sourceName: string; endsAt: number }
  | {
      status: 'recording'
      sourceName: string
      /** Epoch milliseconds when frames started arriving. */
      startedAt: number
      /** Total time spent paused before the current pause, in ms. */
      pausedMs: number
      /** Epoch ms when the current pause began, or null while running. */
      pausedAt: number | null
      bytes: number
      hasSystemAudio: boolean
      hasMic: boolean
      /** Why the microphone or computer sound is missing, when one was chosen but could not be recorded. */
      soundWarning?: string
    }
  | { status: 'finishing'; sourceName: string }
  | { status: 'done'; result: RecordingResult }
  | { status: 'error'; message: string }

/** A finished recording in the save folder, as the Library lists it. */
export interface LibraryItem {
  /** File name in the recordings folder, e.g. "SlimCap 2026-12-22 at 10.15.00.mp4". Identifies the item. */
  fileName: string
  filePath: string
  /** slimcap://media/... address the window can play. */
  mediaUrl: string
  sizeBytes: number
  /** Last change of the file, epoch ms (for a recording: when it was saved). */
  modifiedMs: number
}

/** What takes FFmpeg a moment to find out, so the Library asks for it per item. */
export interface LibraryDetails {
  /** JPEG data URL, or null when no picture could be taken from the file. */
  thumbnail: string | null
  durationSec: number
  width: number
  height: number
}

/** Pictures along a recording for the editor's timeline, evenly spaced over its length. */
export interface TimelineStrip {
  /** JPEG data URLs; empty when no pictures could be made. */
  images: string[]
  durationSec: number
}

/** A part of the original recording to keep, in seconds from its start. */
export interface EditSegment {
  start: number
  end: number
}

export interface ExportProgress {
  fileName: string
  /** 0 to 1. */
  fraction: number
  /** 'encoding' while the video is being made, 'finishing' for the last step (making it playable everywhere). */
  phase: 'preparing' | 'encoding' | 'finishing'
}

export interface RecoveryReport {
  running: boolean
  recovered: RecordingResult[]
  failed: string[]
}

/** What the capture page reports once the recorder is ready. */
export interface RecorderStartedInfo {
  mimeType: string
  width: number
  height: number
  frameRate: number
  hasSystemAudio: boolean
  hasMic: boolean
  soundWarning?: string
}

export interface ShortcutResult {
  ok: boolean
  error?: string
  settings: Settings
}

/** circle, rounded square, or wide rounded rectangle (16:9). */
export type BubbleShape = 'circle' | 'square' | 'wide'

export const BUBBLE_MIN_WIDTH = 120
export const BUBBLE_MAX_WIDTH = 1280

/** Height of the webcam window for a given shape and width. */
export function bubbleHeight(shape: BubbleShape, width: number): number {
  return shape === 'wide' ? Math.round((width * 9) / 16) : width
}

export interface BubbleConfig {
  deviceId: string
  shape: BubbleShape
  width: number
}

export interface SlimCapApi {
  getAppInfo(): Promise<AppInfo>
  listSources(): Promise<CaptureSource[]>
  startRecording(options: RecordingOptions): Promise<void>
  stopRecording(): Promise<void>
  pauseRecording(): Promise<void>
  resumeRecording(): Promise<void>
  discardRecording(): Promise<void>
  getRecordingState(): Promise<RecordingState>
  onRecordingState(listener: (state: RecordingState) => void): () => void
  resetRecordingState(): Promise<void>
  getRecovery(): Promise<RecoveryReport>
  onRecovery(listener: (report: RecoveryReport) => void): () => void
  showInFolder(filePath: string): Promise<void>
  openRecordingsFolder(): Promise<void>

  /** Library: every MP4 directly in the recordings folder, newest first. */
  listRecordings(): Promise<LibraryItem[]>
  getRecordingDetails(fileName: string): Promise<LibraryDetails>
  /** New name without ".mp4". Returns the renamed item. */
  renameRecording(fileName: string, newName: string): Promise<LibraryItem>
  /** Moves the file to the Recycle Bin (Windows) or Trash (Mac). */
  deleteRecording(fileName: string): Promise<void>
  /** Puts the file itself on the clipboard, to paste into a folder, an email or a chat. */
  copyRecording(fileName: string): Promise<void>

  /** Editor: pictures along the recording for the timeline. */
  getTimelineStrip(fileName: string): Promise<TimelineStrip>
  /** Saves the kept parts as a new MP4 next to the original ("… (edited).mp4"). The original is not changed. */
  exportEdit(fileName: string, segments: EditSegment[]): Promise<LibraryItem>
  cancelExport(): Promise<void>
  /** Tells SlimCap whether the editor has unsaved changes, so quitting or closing the window asks first. */
  setEditorDirty(dirty: boolean): void
  onExportProgress(listener: (progress: ExportProgress) => void): () => void

  getSettings(): Promise<Settings>
  updateSettings(change: Partial<Settings>): Promise<Settings>
  onSettings(listener: (settings: Settings) => void): () => void
  /** Opens a folder picker (or, with 'default', goes back to the standard folder). null if cancelled. */
  chooseSaveFolder(reset?: 'default'): Promise<Settings | null>
  setShortcut(accelerator: string): Promise<ShortcutResult>
  /** Turns the shortcut off while Settings listens for a new one, and back on after. */
  suspendShortcut(suspend: boolean): Promise<void>
  /** Turns the webcam bubble on (with a camera) or off (null). */
  setCamera(deviceId: string | null): Promise<void>
  /** Mac: shows the system's microphone/camera prompt now (once), instead of in the middle of a recording. */
  requestMediaAccess(kind: 'microphone' | 'camera'): Promise<boolean>
  /** Mac: opens System Settings at the right privacy page. */
  openPrivacySettings(kind: PrivacyKind): Promise<void>
  /** Quits and reopens SlimCap (macOS applies a new screen permission only after a restart). */
  relaunch(): Promise<void>

  /** Used only by the webcam bubble window. */
  bubble: {
    onConfig(listener: (config: BubbleConfig | null) => void): void
    setShape(shape: BubbleShape): Promise<void>
    /** Live resize while dragging the corner handle (top-left corner stays put). */
    resizeTo(width: number): void
    /** Saves the width once the drag ends. */
    saveWidth(width: number): Promise<void>
    close(): Promise<void>
    /** Moves the bubble window so its top-left corner is at this screen point. */
    moveTo(x: number, y: number): void
  }

  /** Used only by the hidden capture page. The main process rejects these from any other window. */
  recorder: {
    onBegin(listener: (job: RecorderJob) => void): void
    onStop(listener: () => void): void
    onPause(listener: () => void): void
    onResume(listener: () => void): void
    started(info: RecorderStartedInfo): Promise<void>
    chunk(data: ArrayBuffer): Promise<void>
    stopped(): Promise<void>
    failed(message: string): Promise<void>
  }
}

export const IPC = {
  getAppInfo: 'app:get-info',
  listSources: 'sources:list',
  startRecording: 'rec:start',
  stopRecording: 'rec:stop',
  pauseRecording: 'rec:pause',
  resumeRecording: 'rec:resume',
  discardRecording: 'rec:discard',
  getRecordingState: 'rec:get-state',
  recordingState: 'rec:state',
  resetRecordingState: 'rec:reset',
  getRecovery: 'recovery:get',
  recovery: 'recovery:update',
  showInFolder: 'file:show-in-folder',
  openRecordingsFolder: 'file:open-recordings-folder',
  listRecordings: 'library:list',
  getRecordingDetails: 'library:details',
  renameRecording: 'library:rename',
  deleteRecording: 'library:delete',
  copyRecording: 'library:copy',
  getTimelineStrip: 'editor:strip',
  exportEdit: 'editor:export',
  cancelExport: 'editor:cancel-export',
  exportProgress: 'editor:export-progress',
  editorDirty: 'editor:dirty',

  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  settings: 'settings:changed',
  chooseSaveFolder: 'settings:choose-folder',
  setShortcut: 'settings:set-shortcut',
  suspendShortcut: 'settings:suspend-shortcut',
  setCamera: 'camera:set',
  requestMediaAccess: 'permission:request',
  openPrivacySettings: 'permission:open-settings',
  relaunch: 'app:relaunch',

  bubbleConfig: 'bubble:config',
  bubbleSetShape: 'bubble:set-shape',
  bubbleResize: 'bubble:resize',
  bubbleSaveWidth: 'bubble:save-width',
  bubbleClose: 'bubble:close',
  bubbleMove: 'bubble:move',

  recorderBegin: 'recorder:begin',
  recorderStop: 'recorder:stop',
  recorderPause: 'recorder:pause',
  recorderResume: 'recorder:resume',
  recorderStarted: 'recorder:started',
  recorderChunk: 'recorder:chunk',
  recorderStopped: 'recorder:stopped',
  recorderFailed: 'recorder:failed'
} as const
