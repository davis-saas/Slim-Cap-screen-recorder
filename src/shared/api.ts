// The bridge between SlimCap's windows and the rest of the app.
// Everything a window is allowed to ask for is listed here, and nothing else.
// The main process also checks which window sent each request (see src/main/security.ts).

export interface AppInfo {
  name: string
  version: string
  platform: string
  /** True where Electron can capture computer audio (Windows only for now). */
  systemAudioSupported: boolean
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
  /** Microphone deviceId, or null for no microphone. */
  micDeviceId: string | null
  systemAudio: boolean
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
  | {
      status: 'recording'
      sourceName: string
      /** Epoch milliseconds when frames started arriving. */
      startedAt: number
      bytes: number
      hasSystemAudio: boolean
      hasMic: boolean
      /** Why the microphone is missing, when one was chosen but could not be opened. */
      micWarning?: string
    }
  | { status: 'finishing'; sourceName: string }
  | { status: 'done'; result: RecordingResult }
  | { status: 'error'; message: string }

export interface RecoveryReport {
  running: boolean
  recovered: RecordingResult[]
  failed: string[]
}

/** What the capture page reports once the recorder is running. */
export interface RecorderStartedInfo {
  mimeType: string
  width: number
  height: number
  frameRate: number
  hasSystemAudio: boolean
  hasMic: boolean
  micWarning?: string
}

export interface SlimCapApi {
  getAppInfo(): Promise<AppInfo>
  listSources(): Promise<CaptureSource[]>
  startRecording(options: RecordingOptions): Promise<void>
  stopRecording(): Promise<void>
  getRecordingState(): Promise<RecordingState>
  onRecordingState(listener: (state: RecordingState) => void): () => void
  resetRecordingState(): Promise<void>
  getRecovery(): Promise<RecoveryReport>
  onRecovery(listener: (report: RecoveryReport) => void): () => void
  showInFolder(filePath: string): Promise<void>
  openRecordingsFolder(): Promise<void>

  /** Used only by the hidden capture page. The main process rejects these from any other window. */
  recorder: {
    onBegin(listener: (options: RecordingOptions) => void): void
    onStop(listener: () => void): void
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
  getRecordingState: 'rec:get-state',
  recordingState: 'rec:state',
  resetRecordingState: 'rec:reset',
  getRecovery: 'recovery:get',
  recovery: 'recovery:update',
  showInFolder: 'file:show-in-folder',
  openRecordingsFolder: 'file:open-recordings-folder',

  recorderBegin: 'recorder:begin',
  recorderStop: 'recorder:stop',
  recorderStarted: 'recorder:started',
  recorderChunk: 'recorder:chunk',
  recorderStopped: 'recorder:stopped',
  recorderFailed: 'recorder:failed'
} as const
