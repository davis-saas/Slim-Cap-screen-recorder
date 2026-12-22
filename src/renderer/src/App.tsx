import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AppInfo,
  CaptureSource,
  LibraryDetails,
  LibraryItem,
  RecordingResult,
  RecordingState,
  RecoveryReport,
  Settings
} from '../../shared/api'

import { Editor } from './Editor'
import { cleanError, formatBytes, formatDuration, useConfirm, useFlash } from './util'

const api = window.slimcap

// ---- small helpers ----

const NO_MIC = '__none__'
const NO_CAMERA = '__none__'

/** Phase 1 kept the mic and display choice in the window's own storage. Moved once into the settings file. */
async function migrateOldPrefs(): Promise<void> {
  const mic = localStorage.getItem('slimcap.mic')
  const source = localStorage.getItem('slimcap.source')
  const sys = localStorage.getItem('slimcap.systemAudio')
  if (mic === null && source === null && sys === null) return
  await api.updateSettings({
    ...(mic !== null ? { micDeviceId: mic === NO_MIC ? null : mic } : {}),
    ...(source ? { lastSourceId: source } : {}),
    ...(sys !== null ? { systemAudio: sys !== 'false' } : {})
  })
  localStorage.removeItem('slimcap.mic')
  localStorage.removeItem('slimcap.source')
  localStorage.removeItem('slimcap.systemAudio')
}

/** Lists microphones or cameras and keeps the list current when devices are plugged in or out. */
function useDevices(kind: MediaDeviceKind): MediaDeviceInfo[] {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  useEffect(() => {
    const load = (): void => {
      void navigator.mediaDevices.enumerateDevices().then((all) => {
        setDevices(all.filter((d) => d.kind === kind && d.deviceId !== 'communications'))
      })
    }
    load()
    navigator.mediaDevices.addEventListener('devicechange', load)
    return () => navigator.mediaDevices.removeEventListener('devicechange', load)
  }, [kind])
  return devices
}

// ---- app ----

export default function App(): React.JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [state, setState] = useState<RecordingState>({ status: 'idle' })
  const [recovery, setRecovery] = useState<RecoveryReport | null>(null)
  const [settings, setSettings] = useState<Settings | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [view, setView] = useState<'record' | 'library'>('record')
  /** Goes up on every click of the Library tab, so a click also leaves the player and returns to the grid. */
  const [libraryClicks, setLibraryClicks] = useState(0)
  /** "Edit" on the screen after a recording: the Library opens that file in the editor. */
  const [editRequest, setEditRequest] = useState<{ fileName: string; n: number } | null>(null)
  /** The editor's state, if one is open: leaving it must not silently lose changes or a save. */
  const editorStatus = useRef<{ fileName: string; dirty: boolean; saving: boolean } | null>(null)

  useEffect(() => {
    void api.getAppInfo().then(setInfo)
    void api.getRecordingState().then(setState)
    void api.getRecovery().then(setRecovery)
    void migrateOldPrefs()
      .catch(() => undefined)
      .then(() => api.getSettings())
      .then(setSettings)
    const offState = api.onRecordingState(setState)
    const offRecovery = api.onRecovery(setRecovery)
    const offSettings = api.onSettings((s) => {
      setSettings(s)
      // The save folder may have changed.
      void api.getAppInfo().then(setInfo)
    })
    return () => {
      offState()
      offRecovery()
      offSettings()
    }
  }, [])

  const busy =
    state.status === 'starting' ||
    state.status === 'countdown' ||
    state.status === 'recording' ||
    state.status === 'finishing'

  // A recording started from the shortcut or tray takes over the window, and its result must not be hidden
  // behind Settings afterwards: Settings closes whenever the recording state changes.
  useEffect(() => {
    setShowSettings(false)
  }, [state.status])
  const settingsOpen = showSettings && !busy && !!settings && !!info
  // The Library (and an edit in progress) stays loaded while a recording runs or Settings is open, just hidden,
  // so nothing is lost. A recording always ends on its own review screen.
  const libraryMounted = view === 'library' && !!info && !!settings
  const libraryOpen = libraryMounted && state.status === 'idle' && !settingsOpen

  const openView = (next: 'record' | 'library'): void => {
    if (busy) return
    const es = editorStatus.current
    if (next === 'record' && es && view === 'library') {
      if (es.saving) return
      if (es.dirty && !window.confirm(LOSE_EDITS)) return
    }
    setShowSettings(false)
    setView(next)
    if (next === 'library') setLibraryClicks((n) => n + 1)
    // Leaving a finished recording's screen (or an error) goes back to the normal start.
    if (state.status === 'done' || state.status === 'error') void api.resetRecordingState()
  }

  // The picker stays mounted (just hidden) while Settings is open, so the display you picked is kept.
  const setup =
    state.status === 'idle' && settings ? (
      <div className="view" style={settingsOpen || libraryOpen ? { display: 'none' } : undefined}>
        <SetupView info={info} settings={settings} />
      </div>
    ) : null

  let body: React.JSX.Element | null = null
  if (settingsOpen) {
    body = <SettingsView settings={settings!} info={info!} onClose={() => setShowSettings(false)} />
  } else if (libraryOpen) {
    body = null
  } else {
    switch (state.status) {
      case 'idle':
        body = settings ? null : <BusyView title="Loading…" detail="" />
        break
      case 'starting':
        body = <BusyView title="Starting…" detail={state.sourceName} />
        break
      case 'countdown':
        body = <CountdownView state={state} />
        break
      case 'recording':
        body = <RecordingView state={state} platform={info?.platform ?? ''} />
        break
      case 'finishing':
        body = <BusyView title="Saving your recording…" detail="This takes a few seconds." />
        break
      case 'done':
        body = (
          <ReviewView
            result={state.result}
            onLibrary={() => openView('library')}
            onEdit={() => {
              const es = editorStatus.current
              const other = es && view === 'library' && es.fileName !== state.result.fileName
              // Another video is being edited: keep that edit unless you say it can go.
              if (other && (es.saving || (es.dirty && !window.confirm(LOSE_EDITS)))) {
                openView('library')
                return
              }
              setEditRequest((r) => ({ fileName: state.result.fileName, n: (r?.n ?? 0) + 1 }))
              openView('library')
            }}
            onNew={() => openView('record')}
          />
        )
        break
      case 'error':
        body = <ErrorView message={state.message} info={info} />
        break
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          SlimCap
        </div>
        <nav className="tabs">
          <button
            className={`tab ${!settingsOpen && view === 'record' ? 'active' : ''}`}
            disabled={busy}
            onClick={() => openView('record')}
          >
            Record
          </button>
          <button
            className={`tab ${!settingsOpen && view === 'library' ? 'active' : ''}`}
            disabled={busy}
            title={busy ? 'Available once the recording is saved' : undefined}
            onClick={() => openView('library')}
          >
            Library
          </button>
        </nav>
        <div className="topbar-actions">
          <button className="link" onClick={() => void api.openRecordingsFolder()}>
            Open recordings folder
          </button>
          <button
            className={`link ${settingsOpen ? 'active' : ''}`}
            disabled={busy}
            title={busy ? 'Available once the recording is saved' : undefined}
            onClick={() => setShowSettings((v) => !v)}
          >
            Settings
          </button>
        </div>
      </header>
      <RecoveryBanner report={recovery} onDismiss={() => setRecovery(null)} />
      <main className="content">
        {setup}
        {libraryMounted && (
          <div className="view" style={libraryOpen ? undefined : { display: 'none' }}>
            <LibraryView
              info={info!}
              active={libraryOpen}
              backToGrid={libraryClicks}
              editRequest={editRequest}
              onEditHandled={() => setEditRequest(null)}
              onEditorStatus={(s) => {
                editorStatus.current = s
              }}
              onRecord={() => openView('record')}
            />
          </div>
        )}
        {body}
      </main>
    </div>
  )
}

// ---- views ----

function SetupView({ info, settings }: { info: AppInfo | null; settings: Settings }): React.JSX.Element {
  const [sources, setSources] = useState<CaptureSource[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const mics = useDevices('audioinput')
  const cameras = useDevices('videoinput')
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoadError(null)
    try {
      const list = await api.listSources()
      setSources(list)
      // Keep the current pick, else the last one used, else the main display.
      setSelected((cur) => {
        if (cur && list.some((s) => s.id === cur)) return cur
        const saved = settings.lastSourceId
        if (saved && list.some((s) => s.id === saved)) return saved
        return (list.find((s) => s.isPrimary) ?? list[0])?.id ?? null
      })
    } catch (err) {
      setLoadError(cleanError(err))
    }
    // Only on open and Refresh: a later change of the remembered source must not move the current pick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const screens = useMemo(() => sources?.filter((s) => s.kind === 'screen') ?? [], [sources])
  const windows = useMemo(() => sources?.filter((s) => s.kind === 'window') ?? [], [sources])

  // Microphone: null = none, '' = system default, else a device. An unplugged choice shows as the default
  // but stays remembered, so it is used again once it is back.
  const mic = settings.micDeviceId
  const micKnown = mic === null || mic === '' || mics.some((m) => m.deviceId === mic)
  const micValue = mic === null ? NO_MIC : micKnown ? mic : ''

  // Camera: null = off. The stored choice is always shown as it is, even when that camera is unplugged,
  // so the list never claims "No camera" while the bubble is on.
  const camera = settings.cameraDeviceId
  const cameraValue = camera === null ? NO_CAMERA : camera
  const cameraListed = camera === null || cameras.some((c) => c.deviceId === camera)

  const selectedSource = sources?.find((s) => s.id === selected)
  const systemAudio = !!info?.systemAudioSupported && settings.systemAudio

  const record = async (): Promise<void> => {
    if (!selected) return
    setStarting(true)
    setStartError(null)
    try {
      await api.startRecording({
        sourceId: selected,
        micDeviceId: micValue === NO_MIC ? null : micValue,
        systemAudio
      })
    } catch (err) {
      setStartError(cleanError(err))
      setStarting(false)
    }
  }

  return (
    <div className="setup">
      <div className="setup-scroll">
        <SectionHeader title="Displays" action={<button className="link" onClick={() => void refresh()}>Refresh</button>} />
        {info && <ScreenAccessHelp info={info} messages={[loadError, startError]} />}
        {loadError && !isScreenAccessMessage(loadError) && <p className="error-text">Could not list screens: {loadError}</p>}
        {sources === null && !loadError && <p className="muted">Looking for screens…</p>}
        <div className="grid screens">
          {screens.map((s) => (
            <SourceCard key={s.id} source={s} selected={selected === s.id} onSelect={() => setSelected(s.id)} />
          ))}
        </div>

        {windows.length > 0 && (
          <>
            <SectionHeader title="Windows" />
            <div className="grid windows">
              {windows.map((s) => (
                <SourceCard key={s.id} source={s} selected={selected === s.id} onSelect={() => setSelected(s.id)} />
              ))}
            </div>
          </>
        )}
      </div>

      <footer className="controls">
        <label className="field">
          <span>Microphone</span>
          <select
            value={micValue}
            onChange={(e) => {
              const v = e.target.value
              void api.updateSettings({ micDeviceId: v === NO_MIC ? null : v })
              // Mac: the system asks once for microphone access; better now than when Record is pressed.
              if (v !== NO_MIC && info?.platform === 'darwin') void api.requestMediaAccess('microphone')
            }}
          >
            <option value={NO_MIC}>No microphone</option>
            {mics.map((m) => (
              <option key={m.deviceId} value={m.deviceId === 'default' ? '' : m.deviceId}>
                {m.deviceId === 'default' ? `System default${labelSuffix(m.label)}` : m.label || 'Microphone'}
              </option>
            ))}
            {!mics.some((m) => m.deviceId === 'default') && <option value="">System default</option>}
          </select>
        </label>

        <label className="field">
          <span>Camera</span>
          <select
            value={cameraValue}
            onChange={(e) => {
              const v = e.target.value
              void api.setCamera(v === NO_CAMERA ? null : v)
            }}
          >
            <option value={NO_CAMERA}>No camera</option>
            {cameras.map((c, i) => (
              <option key={c.deviceId || i} value={c.deviceId}>
                {c.label || `Camera ${i + 1}`}
              </option>
            ))}
            {!cameraListed && (
              <option value={cameraValue}>{camera === '' ? 'Default camera' : 'Chosen camera (not connected)'}</option>
            )}
            {cameras.length === 0 && camera !== '' && <option value="">Default camera</option>}
          </select>
        </label>

        <label className={`toggle ${info && !info.systemAudioSupported ? 'disabled' : ''}`}>
          <input
            type="checkbox"
            checked={systemAudio}
            disabled={!info?.systemAudioSupported}
            onChange={(e) => void api.updateSettings({ systemAudio: e.target.checked })}
          />
          <span>Computer sound</span>
          {info?.systemAudioNote && <small>{info.systemAudioNote}</small>}
        </label>

        <div className="spacer" />
        {startError && !isScreenAccessMessage(startError) && <p className="error-text inline">{startError}</p>}
        <button className="record" disabled={!selected || starting} onClick={() => void record()}>
          <span className="record-dot" />
          Record
        </button>
      </footer>
      {camera !== null && selectedSource?.kind === 'window' && (
        <p className="footnote">
          The camera bubble is only in the video when you record a whole display, not a single window.
        </p>
      )}
    </div>
  )
}

function labelSuffix(label: string): string {
  const inner = label.replace(/^Default - /, '')
  return inner ? ` (${inner})` : ''
}

function SectionHeader({ title, action }: { title: string; action?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="section-header">
      <h2>{title}</h2>
      {action}
    </div>
  )
}

function SourceCard({
  source,
  selected,
  onSelect
}: {
  source: CaptureSource
  selected: boolean
  onSelect: () => void
}): React.JSX.Element {
  const portrait = source.width !== undefined && source.height !== undefined && source.height > source.width
  return (
    <button className={`card ${selected ? 'selected' : ''}`} onClick={onSelect} title={source.name}>
      <div className="thumb">
        <img src={source.thumbnail} alt="" draggable={false} />
      </div>
      <div className="card-label">
        <span className="card-name">{source.name}</span>
        {source.width && source.height && (
          <span className="card-meta">
            {source.width}×{source.height}
            {portrait ? ' · portrait' : ''}
          </span>
        )}
      </div>
    </button>
  )
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(t)
  }, [intervalMs])
  return now
}

function CountdownView({ state }: { state: Extract<RecordingState, { status: 'countdown' }> }): React.JSX.Element {
  const now = useNow(100)
  const left = Math.max(1, Math.ceil((state.endsAt - now) / 1000))
  return (
    <div className="center">
      <div className="countdown-number">{left}</div>
      <p className="muted">Recording {state.sourceName} starts in a moment…</p>
      <button className="secondary" onClick={() => void api.stopRecording()}>
        Cancel
      </button>
    </div>
  )
}

function RecordingView({
  state,
  platform
}: {
  state: Extract<RecordingState, { status: 'recording' }>
  platform: string
}): React.JSX.Element {
  const now = useNow(250)
  const [stopping, setStopping] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  useEffect(() => {
    if (!confirmDiscard) return
    const t = setTimeout(() => setConfirmDiscard(false), 3000)
    return () => clearTimeout(t)
  }, [confirmDiscard])

  const paused = state.pausedAt !== null
  const elapsed = now - state.startedAt - state.pausedMs - (paused ? now - state.pausedAt! : 0)
  const sound = [state.hasSystemAudio && 'computer sound', state.hasMic && 'microphone'].filter(Boolean).join(' + ')
  return (
    <div className="center">
      <div className={`rec-indicator ${paused ? 'paused' : ''}`}>
        <span className="rec-pulse" />
        {paused ? 'Paused' : 'Recording'}
      </div>
      <div className="timer">{formatDuration(elapsed / 1000)}</div>
      <p className="muted">
        {state.sourceName} · {sound || 'no sound'} · {formatBytes(state.bytes)}
      </p>
      {state.soundWarning && <p className="warning-text">{state.soundWarning}</p>}
      <div className="rec-buttons">
        <button
          className="secondary"
          disabled={stopping}
          onClick={() => void (paused ? api.resumeRecording() : api.pauseRecording())}
        >
          {paused ? 'Resume' : 'Pause'}
        </button>
        <button
          className="stop"
          disabled={stopping}
          onClick={() => {
            setStopping(true)
            void api.stopRecording()
          }}
        >
          <span className="stop-square" />
          Stop
        </button>
        <button
          className={`secondary danger ${confirmDiscard ? 'confirm' : ''}`}
          disabled={stopping}
          onClick={() => {
            if (!confirmDiscard) {
              setConfirmDiscard(true)
              return
            }
            setStopping(true)
            void api.discardRecording()
          }}
        >
          {confirmDiscard ? 'Click again to discard' : 'Discard'}
        </button>
      </div>
      <p className="hint">
        {platform === 'darwin'
          ? 'Stop, pause and the time are also in the menu bar icon. On a Mac the control bar only appears on a display you are not recording.'
          : 'The control bar at the bottom of the screen and this window are left out of the recording.'}
      </p>
    </div>
  )
}

function BusyView({ title, detail }: { title: string; detail: string }): React.JSX.Element {
  return (
    <div className="center">
      <div className="spinner" />
      <h1 className="busy-title">{title}</h1>
      {detail && <p className="muted">{detail}</p>}
    </div>
  )
}

function ReviewView({
  result,
  onLibrary,
  onEdit,
  onNew
}: {
  result: RecordingResult
  onLibrary: () => void
  onEdit: () => void
  onNew: () => void
}): React.JSX.Element {
  return (
    <div className="review">
      {result.warning && <div className="banner warn">{result.warning}</div>}
      <div className="player">
        <video src={result.mediaUrl} controls autoPlay={false} preload="metadata" />
      </div>
      <div className="review-bar">
        <div className="review-info">
          <div className="review-name">{result.fileName}</div>
          <div className="muted">
            {formatDuration(result.durationSec)} · {result.width}×{result.height} · {formatBytes(result.sizeBytes)}
          </div>
        </div>
        <button className="secondary" onClick={() => void api.showInFolder(result.filePath)}>
          Show in folder
        </button>
        <button className="secondary" onClick={onLibrary}>
          Library
        </button>
        <button className="secondary" onClick={onEdit}>
          Edit
        </button>
        <button className="primary" onClick={onNew}>
          New recording
        </button>
      </div>
    </div>
  )
}

/** The steps the main process sends when macOS blocks screen recording (see SCREEN_ACCESS_STEPS). */
function isScreenAccessMessage(message: string | null): boolean {
  return !!message && message.includes('Screen & System Audio Recording') && message.includes('not letting SlimCap')
}

/**
 * Mac only: when macOS blocks screen recording, explain it with buttons for System Settings and a restart
 * (macOS only applies a new screen permission after SlimCap restarts).
 */
function ScreenAccessHelp({ info, messages }: { info: AppInfo; messages: Array<string | null> }): React.JSX.Element | null {
  const [restartError, setRestartError] = useState<string | null>(null)
  // Shown only after a real attempt was refused: macOS reports "not allowed" even before it has asked.
  if (info.platform !== 'darwin' || !messages.some(isScreenAccessMessage)) return null
  return (
    <div className="banner warn permission">
      <div>
        <strong>SlimCap needs permission to record the screen.</strong>
        <ol>
          <li>Click Open System Settings and turn on SlimCap under Screen &amp; System Audio Recording.</li>
          <li>
            Already on? This happens after installing a new version: select SlimCap, remove it with the minus (−)
            button, and add it again with plus (+).
          </li>
          <li>Click Restart SlimCap.</li>
        </ol>
        {restartError && <p className="error-text small">{restartError}</p>}
      </div>
      <div className="row">
        <button className="secondary small" onClick={() => void api.openPrivacySettings('screen')}>
          Open System Settings
        </button>
        <button
          className="primary small"
          onClick={() => void api.relaunch().catch((err) => setRestartError(cleanError(err)))}
        >
          Restart SlimCap
        </button>
      </div>
    </div>
  )
}

function ErrorView({ message, info }: { message: string; info: AppInfo | null }): React.JSX.Element {
  const access = isScreenAccessMessage(message)
  return (
    <div className="center">
      <h1 className="busy-title">{access ? 'Screen recording is blocked' : 'Something went wrong'}</h1>
      {access && info ? <ScreenAccessHelp info={info} messages={[message]} /> : <p className="error-text pre">{message}</p>}
      <button className="primary" onClick={() => void api.resetRecordingState()}>
        Back
      </button>
    </div>
  )
}

function RecoveryBanner({ report, onDismiss }: { report: RecoveryReport | null; onDismiss: () => void }): React.JSX.Element | null {
  if (!report || (!report.running && report.recovered.length === 0 && report.failed.length === 0)) return null
  return (
    <div className="banner">
      {report.running ? (
        <span>Finishing a recording that was interrupted last time…</span>
      ) : (
        <span>
          {report.recovered.length > 0 &&
            `Recovered ${report.recovered.length} interrupted recording${report.recovered.length > 1 ? 's' : ''}: ${report.recovered
              .map((r) => r.fileName)
              .join(', ')}. `}
          {report.failed.length > 0 && `Could not recover: ${report.failed.join(', ')}.`}
        </span>
      )}
      {!report.running && (
        <button className="link" onClick={onDismiss}>
          Dismiss
        </button>
      )}
    </div>
  )
}

// ---- library ----

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** Same name, size and last change: the same file, so its picture can be reused after a refresh. */
function detailsKey(item: LibraryItem): string {
  return `${item.fileName}|${item.sizeBytes}|${item.modifiedMs}`
}

function displayName(fileName: string): string {
  return fileName.replace(/\.mp4$/i, '')
}

const LOSE_EDITS = 'You have edits that are not saved yet. Leave the editor and lose them?'

function LibraryView({
  info,
  active,
  backToGrid,
  editRequest,
  onEditHandled,
  onEditorStatus,
  onRecord
}: {
  info: AppInfo
  /** False while hidden (a recording, Settings): videos stop playing. */
  active: boolean
  backToGrid: number
  editRequest: { fileName: string; n: number } | null
  onEditHandled: () => void
  onEditorStatus: (s: { fileName: string; dirty: boolean; saving: boolean } | null) => void
  onRecord: () => void
}): React.JSX.Element {
  const [items, setItems] = useState<LibraryItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState<LibraryItem | null>(null)
  const [editing, setEditing] = useState<LibraryItem | null>(null)
  const [details, setDetails] = useState<Record<string, LibraryDetails | 'failed'>>({})
  const loadId = useRef(0)

  const load = useCallback(async () => {
    const id = ++loadId.current
    try {
      const list = await api.listRecordings()
      if (id !== loadId.current) return
      setItems(list)
      setError(null)
      // The file being played or edited may have been renamed or deleted elsewhere meanwhile.
      setPlaying((cur) => (cur ? (list.find((i) => i.fileName === cur.fileName) ?? null) : null))
      // An open editor stays (with a note) even if its file went away, so the edit isn't silently thrown out.
    } catch (err) {
      if (id === loadId.current) setError(cleanError(err))
    }
  }, [])

  // On open, when the save folder changes, and when you come back to SlimCap (files may have changed in Explorer/Finder).
  useEffect(() => {
    setItems(null)
    setPlaying(null)
    setEditing(null)
    void load()
  }, [load, info.recordingsDir])

  // Opened from the screen after a recording: go straight to the editor for that file.
  const handledRequest = useRef(0)
  const reloadedFor = useRef(0)
  useEffect(() => {
    if (!editRequest || editRequest.n === handledRequest.current || !items) return
    const it = items.find((i) => i.fileName === editRequest.fileName)
    if (!it) {
      // The list may predate the new recording: look once more, then give up.
      if (reloadedFor.current !== editRequest.n) {
        reloadedFor.current = editRequest.n
        void load()
      } else {
        handledRequest.current = editRequest.n
        onEditHandled()
      }
      return
    }
    handledRequest.current = editRequest.n
    onEditHandled()
    setPlaying(null)
    setEditing(it)
  }, [editRequest, items, load, onEditHandled])
  useEffect(() => setPlaying(null), [backToGrid])
  useEffect(() => {
    const onFocus = (): void => void load()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [load])

  // Each file's picture and length is asked for once.
  const requested = useRef(new Set<string>())
  const requestDetails = useCallback((item: LibraryItem) => {
    const key = detailsKey(item)
    if (requested.current.has(key)) return
    requested.current.add(key)
    api.getRecordingDetails(item.fileName).then(
      (d) => setDetails((c) => ({ ...c, [key]: d })),
      () => setDetails((c) => ({ ...c, [key]: 'failed' }))
    )
  }, [])

  const replaceItem = (oldName: string, next: LibraryItem | null): void => {
    setItems((cur) => {
      if (!cur) return cur
      if (!next) return cur.filter((i) => i.fileName !== oldName)
      return cur.map((i) => (i.fileName === oldName ? next : i))
    })
    setPlaying((cur) => (cur && cur.fileName === oldName ? next : cur))
  }

  if (editing) {
    return (
      <Editor
        key={editing.fileName}
        item={editing}
        active={active}
        platform={info.platform}
        closeRequest={backToGrid}
        missing={!!items && !items.some((i) => i.fileName === editing.fileName)}
        onStatus={(s) => onEditorStatus(s ? { fileName: editing.fileName, ...s } : null)}
        onClose={() => setEditing(null)}
        onSaved={(saved) => setItems((cur) => (cur ? [saved, ...cur.filter((i) => i.fileName !== saved.fileName)] : cur))}
        onOpenSaved={(saved) => {
          setEditing(null)
          setPlaying(saved)
        }}
      />
    )
  }

  if (playing) {
    const d = details[detailsKey(playing)]
    return (
      <LibraryPlayer
        item={playing}
        active={active}
        details={d && d !== 'failed' ? d : null}
        onBack={() => setPlaying(null)}
        onEdit={() => {
          setEditing(playing)
          setPlaying(null)
        }}
        onDeleted={() => replaceItem(playing.fileName, null)}
      />
    )
  }

  return (
    <div className="library">
      <div className="library-scroll">
        <SectionHeader
          title={items && items.length > 0 ? `Recordings (${items.length})` : 'Recordings'}
          action={
            <button className="link" onClick={() => void load()}>
              Refresh
            </button>
          }
        />
        {error && <p className="error-text">{error}</p>}
        {items === null && !error && <p className="muted">Looking for recordings…</p>}
        {items !== null && items.length === 0 && (
          <div className="center empty">
            <h1 className="busy-title">No recordings yet</h1>
            <p className="muted">Recordings you make are saved in {info.recordingsDir} and appear here.</p>
            <button className="primary" onClick={onRecord}>
              Make a recording
            </button>
          </div>
        )}
        {items !== null && items.length > 0 && (
          <div className="grid library-grid">
            {items.map((item) => (
              <LibraryCard
                key={item.fileName}
                item={item}
                details={details[detailsKey(item)]}
                platform={info.platform}
                onVisible={requestDetails}
                onPlay={() => setPlaying(item)}
                onEdit={() => setEditing(item)}
                onRenamed={(next) => replaceItem(item.fileName, next)}
                onDeleted={() => replaceItem(item.fileName, null)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function binName(platform: string): string {
  return platform === 'darwin' ? 'Trash' : 'Recycle Bin'
}

function LibraryCard({
  item,
  details,
  platform,
  onVisible,
  onPlay,
  onEdit,
  onRenamed,
  onDeleted
}: {
  item: LibraryItem
  details: LibraryDetails | 'failed' | undefined
  platform: string
  onVisible: (item: LibraryItem) => void
  onPlay: () => void
  onEdit: () => void
  onRenamed: (next: LibraryItem) => void
  onDeleted: () => void
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [working, setWorking] = useState(false)
  const [flash, flashIsError, showFlash] = useFlash()
  const [confirmDelete, setConfirmDelete] = useConfirm()

  // Pictures are made only for cards that are on screen (or about to be).
  useEffect(() => {
    if (details) return
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect()
          onVisible(item)
        }
      },
      { rootMargin: '300px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [details, item, onVisible])

  const ready = details && details !== 'failed' ? details : null

  const saveName = async (): Promise<void> => {
    const name = draft.trim()
    if (!editing) return
    setEditing(false)
    if (!name || name === displayName(item.fileName)) return
    setWorking(true)
    try {
      onRenamed(await api.renameRecording(item.fileName, name))
    } catch (err) {
      showFlash(cleanError(err), true)
    } finally {
      setWorking(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setConfirmDelete(false)
    setWorking(true)
    try {
      await api.deleteRecording(item.fileName)
      onDeleted()
    } catch (err) {
      showFlash(cleanError(err), true)
      setWorking(false)
    }
  }

  const copy = async (): Promise<void> => {
    setWorking(true)
    try {
      await api.copyRecording(item.fileName)
      showFlash('Copied. Paste it into a folder, an email or a chat.')
    } catch (err) {
      showFlash(cleanError(err), true)
    } finally {
      setWorking(false)
    }
  }

  const portrait = ready ? ready.height > ready.width : false
  return (
    <div className="card library-card" ref={ref}>
      <button className="thumb library-thumb" onClick={onPlay} title="Play">
        {ready?.thumbnail ? (
          <img src={ready.thumbnail} alt="" draggable={false} />
        ) : (
          <span className="muted small">{details === 'failed' || ready ? 'No preview' : ''}</span>
        )}
        {ready && ready.durationSec > 0 && (
          // Rounded, and never "00:00" for a clip under a second.
          <span className="duration-badge">{formatDuration(Math.max(1, Math.round(ready.durationSec)))}</span>
        )}
        <span className="play-badge" aria-hidden />
      </button>
      <div className="card-label">
        {editing ? (
          <input
            className="rename-input"
            autoFocus
            value={draft}
            maxLength={150}
            onChange={(e) => setDraft(e.target.value)}
            ref={(el) => {
              // Select the whole name once when the box opens (not again when you come back from another app).
              if (el && !el.dataset.selected) {
                el.dataset.selected = '1'
                el.select()
              }
            }}
            onBlur={() => {
              // Switching to another app is not "done typing": keep editing until you come back.
              if (!document.hasFocus()) return
              void saveName()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void saveName()
              if (e.key === 'Escape') setEditing(false)
            }}
          />
        ) : (
          <span className="card-name" title={item.fileName}>
            {displayName(item.fileName)}
          </span>
        )}
        <span className="card-meta">
          {formatDate(item.modifiedMs)} · {formatBytes(item.sizeBytes)}
          {ready && ready.width > 0 ? ` · ${ready.width}×${ready.height}${portrait ? ' portrait' : ''}` : ''}
        </span>
      </div>
      <div className="card-actions">
        <button className="link strong" disabled={working} onClick={onEdit}>
          Edit
        </button>
        <button
          className="link"
          disabled={working}
          onClick={() => {
            setDraft(displayName(item.fileName))
            setEditing(true)
          }}
        >
          Rename
        </button>
        <button className="link" disabled={working} onClick={() => void copy()}>
          Copy
        </button>
        <button className="link" disabled={working} onClick={() => void api.showInFolder(item.filePath)}>
          Show in folder
        </button>
        <button
          className={`link danger ${confirmDelete ? 'confirm' : ''}`}
          disabled={working}
          title={`Moves the file to the ${binName(platform)}`}
          onClick={() => void remove()}
        >
          {confirmDelete ? 'Click again to delete' : 'Delete'}
        </button>
      </div>
      {flash && <p className={flashIsError ? 'error-text small' : 'muted small'}>{flash}</p>}
    </div>
  )
}

function LibraryPlayer({
  item,
  active,
  details,
  onBack,
  onEdit,
  onDeleted
}: {
  item: LibraryItem
  active: boolean
  details: LibraryDetails | null
  onBack: () => void
  onEdit: () => void
  onDeleted: () => void
}): React.JSX.Element {
  const [working, setWorking] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  // Hidden (a recording started): stop, so it is not heard in the recording.
  useEffect(() => {
    if (!active) videoRef.current?.pause()
  }, [active])
  const [confirm, setConfirm] = useConfirm()
  const [flash, flashIsError, showFlash] = useFlash()
  const [unloaded, setUnloaded] = useState(false)

  const remove = async (): Promise<void> => {
    if (!confirm) {
      setConfirm(true)
      return
    }
    setConfirm(false)
    setWorking(true)
    // Let go of the file first, so nothing in SlimCap is holding it open.
    setUnloaded(true)
    await new Promise((r) => setTimeout(r, 100))
    try {
      await api.deleteRecording(item.fileName)
      onDeleted()
    } catch (err) {
      setUnloaded(false)
      showFlash(cleanError(err), true)
      setWorking(false)
    }
  }

  const copy = async (): Promise<void> => {
    setWorking(true)
    try {
      await api.copyRecording(item.fileName)
      showFlash('Copied. Paste it into a folder, an email or a chat.')
    } catch (err) {
      showFlash(cleanError(err), true)
    } finally {
      setWorking(false)
    }
  }

  return (
    <div className="review">
      <div className="player">
        {!unloaded && <video ref={videoRef} key={item.mediaUrl} src={item.mediaUrl} controls autoPlay preload="metadata" />}
      </div>
      <div className="review-bar">
        <button className="secondary" onClick={onBack}>
          ‹ Library
        </button>
        <div className="review-info">
          <div className="review-name">{displayName(item.fileName)}</div>
          <div className="muted">
            {formatDate(item.modifiedMs)}
            {details && details.durationSec > 0 ? ` · ${formatDuration(Math.max(1, Math.round(details.durationSec)))}` : ''}
            {details && details.width > 0 ? ` · ${details.width}×${details.height}` : ''}{' '}
            ·{' '}
            {formatBytes(item.sizeBytes)}
          </div>
          {flash && <div className={flashIsError ? 'error-text small' : 'muted small'}>{flash}</div>}
        </div>
        <button className="secondary" disabled={working} onClick={onEdit}>
          Edit
        </button>
        <button className="secondary" disabled={working} onClick={() => void copy()}>
          Copy file
        </button>
        <button className="secondary" disabled={working} onClick={() => void api.showInFolder(item.filePath)}>
          Show in folder
        </button>
        <button
          className={`secondary danger ${confirm ? 'confirm' : ''}`}
          disabled={working}
          onClick={() => void remove()}
        >
          {confirm ? 'Click again to delete' : 'Delete'}
        </button>
      </div>
    </div>
  )
}

// ---- settings ----

/** Turns a key press into Electron's shortcut text, e.g. "Alt+Shift+R". null while only modifiers are held. */
function acceleratorFrom(e: React.KeyboardEvent, platform: string): string | null {
  const code = e.code
  let key: string | null = null
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3)
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5)
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code
  else if (/^Numpad[0-9]$/.test(code)) key = `num${code.slice(6)}`
  else {
    const named: Record<string, string> = {
      Space: 'Space',
      Enter: 'Enter',
      Tab: 'Tab',
      Insert: 'Insert',
      Delete: 'Delete',
      Home: 'Home',
      End: 'End',
      PageUp: 'PageUp',
      PageDown: 'PageDown',
      ArrowUp: 'Up',
      ArrowDown: 'Down',
      ArrowLeft: 'Left',
      ArrowRight: 'Right',
      Minus: '-',
      Equal: '=',
      BracketLeft: '[',
      BracketRight: ']',
      Semicolon: ';',
      Quote: "'",
      Comma: ',',
      Period: '.',
      Slash: '/',
      Backslash: '\\',
      Backquote: '`',
      PrintScreen: 'PrintScreen'
    }
    key = named[code] ?? null
  }
  if (!key) return null
  const mods: string[] = []
  if (e.ctrlKey) mods.push('Ctrl')
  if (e.metaKey) mods.push(platform === 'darwin' ? 'Command' : 'Super')
  if (e.altKey) mods.push(platform === 'darwin' ? 'Option' : 'Alt')
  if (e.shiftKey) mods.push('Shift')
  return [...mods, key].join('+')
}

function prettyShortcut(acc: string, platform: string): string {
  if (!acc) return 'Off'
  if (platform !== 'darwin') return acc.replace(/\+/g, ' + ')
  return acc
    .replace(/Command\+?/g, '⌘')
    .replace(/(Option|Alt)\+?/g, '⌥')
    .replace(/Shift\+?/g, '⇧')
    .replace(/Ctrl\+?/g, '⌃')
}

function ShortcutField({
  settings,
  platform,
  startupError
}: {
  settings: Settings
  platform: string
  startupError: string | null
}): React.JSX.Element {
  const [listening, setListeningState] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // While listening, the current shortcut is switched off, so pressing it here is not taken by the system.
  const setListening = useCallback((on: boolean) => {
    setListeningState(on)
    void api.suspendShortcut(on)
  }, [])
  useEffect(() => () => void api.suspendShortcut(false), [])

  const save = async (acc: string): Promise<void> => {
    setListening(false)
    const res = await api.setShortcut(acc)
    setError(res.ok ? null : (res.error ?? 'That shortcut could not be used.'))
  }

  const shownError = error ?? startupError
  const modifierNames = platform === 'darwin' ? 'Command or Control' : 'Ctrl, Alt or the Windows key'

  return (
    <div className="setting-control column">
      <div className="row">
        <button
          className={`shortcut-box ${listening ? 'listening' : ''}`}
          onClick={() => {
            setError(null)
            setListening(true)
          }}
          onBlur={() => {
            if (listening) setListening(false)
          }}
          onKeyDown={(e) => {
            if (!listening) return
            e.preventDefault()
            if (e.key === 'Escape') {
              setListening(false)
              return
            }
            const acc = acceleratorFrom(e, platform)
            if (!acc) return
            // Shift alone is not enough: it would take capital letters away from every other app.
            // macOS 15 also refuses Option alone, so on Mac it must include Command or Control.
            const hasModifier = platform === 'darwin' ? e.ctrlKey || e.metaKey : e.ctrlKey || e.altKey || e.metaKey
            if (!hasModifier && !/^F\d+$/.test(acc)) {
              setError(`Use ${modifierNames} together with a key (Shift can be added; F-keys work alone).`)
              return
            }
            void save(acc)
          }}
        >
          {listening ? 'Press the keys…' : prettyShortcut(settings.shortcut, platform)}
        </button>
        {settings.shortcut && (
          <button className="link" onClick={() => void save('')}>
            Turn off
          </button>
        )}
      </div>
      {shownError && <p className="error-text small">{shownError}</p>}
    </div>
  )
}

function SettingsView({
  settings,
  info,
  onClose
}: {
  settings: Settings
  info: AppInfo
  onClose: () => void
}): React.JSX.Element {
  const [folderError, setFolderError] = useState<string | null>(null)

  const chooseFolder = async (reset?: 'default'): Promise<void> => {
    setFolderError(null)
    try {
      await api.chooseSaveFolder(reset)
    } catch (err) {
      setFolderError(cleanError(err))
    }
  }

  return (
    <div className="settings">
      <div className="settings-scroll">
        <h1 className="settings-title">Settings</h1>

        <div className="setting">
          <div className="setting-label">
            <div>Save recordings in</div>
            <small>{settings.saveFolder ? 'Your chosen folder' : 'The standard folder'}</small>
          </div>
          <div className="setting-control column">
            <div className="path">{info.recordingsDir}</div>
            <div className="row">
              <button className="secondary small" onClick={() => void chooseFolder()}>
                Change…
              </button>
              {settings.saveFolder && (
                <button className="link" onClick={() => void chooseFolder('default')}>
                  Use the standard folder
                </button>
              )}
            </div>
            {folderError && <p className="error-text small">{folderError}</p>}
          </div>
        </div>

        <div className="setting">
          <div className="setting-label">
            <div>Start / stop shortcut</div>
            <small>Works from any app, even when SlimCap is in the {info.platform === 'darwin' ? 'menu bar' : 'tray'}.</small>
          </div>
          <ShortcutField settings={settings} platform={info.platform} startupError={info.shortcutError} />
        </div>

        <div className="setting">
          <div className="setting-label">
            <div>Frame rate</div>
            <small>60 is smoother for fast motion and makes larger files.</small>
          </div>
          <div className="setting-control">
            <Segmented
              value={String(settings.frameRate)}
              options={[
                ['30', '30 fps'],
                ['60', '60 fps']
              ]}
              onChange={(v) => void api.updateSettings({ frameRate: v === '60' ? 60 : 30 })}
            />
          </div>
        </div>

        <div className="setting">
          <div className="setting-label">
            <div>Quality</div>
            <small>High keeps small text sharper, at about twice the file size.</small>
          </div>
          <div className="setting-control">
            <Segmented
              value={settings.quality}
              options={[
                ['standard', 'Standard'],
                ['high', 'High']
              ]}
              onChange={(v) => void api.updateSettings({ quality: v === 'high' ? 'high' : 'standard' })}
            />
          </div>
        </div>

        <div className="setting">
          <div className="setting-label">
            <div>Countdown</div>
            <small>3-2-1 on the screen before recording starts.</small>
          </div>
          <div className="setting-control">
            <input
              type="checkbox"
              className="switch"
              checked={settings.countdown}
              onChange={(e) => void api.updateSettings({ countdown: e.target.checked })}
            />
          </div>
        </div>

        <div className="setting">
          <div className="setting-label">
            <div>Keep running when the window is closed</div>
            <small>
              SlimCap stays in the {info.platform === 'darwin' ? 'menu bar' : 'tray next to the clock'}, ready for the
              shortcut. Quit from its menu.
            </small>
          </div>
          <div className="setting-control">
            <input
              type="checkbox"
              className="switch"
              checked={settings.closeToTray}
              onChange={(e) => void api.updateSettings({ closeToTray: e.target.checked })}
            />
          </div>
        </div>

        <p className="muted small">SlimCap {info.version}</p>
      </div>
      <footer className="controls">
        <div className="spacer" />
        <button className="primary" onClick={onClose}>
          Done
        </button>
      </footer>
    </div>
  )
}

function Segmented({
  value,
  options,
  onChange
}: {
  value: string
  options: Array<[string, string]>
  onChange: (v: string) => void
}): React.JSX.Element {
  return (
    <div className="segmented">
      {options.map(([v, label]) => (
        <button key={v} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  )
}
