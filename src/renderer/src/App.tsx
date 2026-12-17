import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AppInfo, CaptureSource, RecordingResult, RecordingState, RecoveryReport } from '../../shared/api'

const api = window.slimcap

// ---- small helpers ----

function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(sec).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

const NO_MIC = '__none__'
const prefs = {
  get mic(): string {
    return localStorage.getItem('slimcap.mic') ?? ''
  },
  set mic(v: string) {
    localStorage.setItem('slimcap.mic', v)
  },
  get source(): string {
    return localStorage.getItem('slimcap.source') ?? ''
  },
  set source(v: string) {
    localStorage.setItem('slimcap.source', v)
  },
  get systemAudio(): boolean {
    return localStorage.getItem('slimcap.systemAudio') !== 'false'
  },
  set systemAudio(v: boolean) {
    localStorage.setItem('slimcap.systemAudio', String(v))
  }
}

// ---- app ----

export default function App(): React.JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [state, setState] = useState<RecordingState>({ status: 'idle' })
  const [recovery, setRecovery] = useState<RecoveryReport | null>(null)

  useEffect(() => {
    void api.getAppInfo().then(setInfo)
    void api.getRecordingState().then(setState)
    void api.getRecovery().then(setRecovery)
    const offState = api.onRecordingState(setState)
    const offRecovery = api.onRecovery(setRecovery)
    return () => {
      offState()
      offRecovery()
    }
  }, [])

  let body: React.JSX.Element
  switch (state.status) {
    case 'idle':
      body = <SetupView info={info} />
      break
    case 'starting':
      body = <BusyView title="Starting…" detail={state.sourceName} />
      break
    case 'recording':
      body = <RecordingView state={state} platform={info?.platform ?? ''} />
      break
    case 'finishing':
      body = <BusyView title="Saving your recording…" detail="This takes a few seconds." />
      break
    case 'done':
      body = <ReviewView result={state.result} />
      break
    case 'error':
      body = <ErrorView message={state.message} />
      break
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          SlimCap
        </div>
        <button className="link" onClick={() => void api.openRecordingsFolder()}>
          Open recordings folder
        </button>
      </header>
      <RecoveryBanner report={recovery} onDismiss={() => setRecovery(null)} />
      <main className="content">{body}</main>
    </div>
  )
}

// ---- views ----

function SetupView({ info }: { info: AppInfo | null }): React.JSX.Element {
  const [sources, setSources] = useState<CaptureSource[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [mics, setMics] = useState<MediaDeviceInfo[]>([])
  const [mic, setMic] = useState<string>(prefs.mic)
  const [systemAudio, setSystemAudio] = useState<boolean>(prefs.systemAudio)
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
        const saved = prefs.source
        if (saved && list.some((s) => s.id === saved)) return saved
        return (list.find((s) => s.isPrimary) ?? list[0])?.id ?? null
      })
    } catch (err) {
      setLoadError((err as Error).message)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const load = (): void => {
      void navigator.mediaDevices.enumerateDevices().then((all) => {
        setMics(all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications'))
      })
    }
    load()
    navigator.mediaDevices.addEventListener('devicechange', load)
    return () => navigator.mediaDevices.removeEventListener('devicechange', load)
  }, [])

  const screens = useMemo(() => sources?.filter((s) => s.kind === 'screen') ?? [], [sources])
  const windows = useMemo(() => sources?.filter((s) => s.kind === 'window') ?? [], [sources])
  const micKnown = mic === NO_MIC || mic === '' || mics.some((m) => m.deviceId === mic)
  const micValue = micKnown ? mic : ''

  const record = async (): Promise<void> => {
    if (!selected) return
    setStarting(true)
    setStartError(null)
    prefs.source = selected
    prefs.systemAudio = systemAudio
    try {
      await api.startRecording({
        sourceId: selected,
        micDeviceId: micValue === NO_MIC ? null : micValue,
        systemAudio: !!info?.systemAudioSupported && systemAudio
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
        {loadError && <p className="error-text">Could not list screens: {loadError}</p>}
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
              // Saved only when you choose, so an unplugged mic is remembered for when it is back.
              setMic(e.target.value)
              prefs.mic = e.target.value
            }}
          >
            <option value={NO_MIC}>No microphone</option>
            {mics.map((m) => (
              <option key={m.deviceId} value={m.deviceId === 'default' ? '' : m.deviceId}>
                {m.deviceId === 'default' ? `System default${labelSuffix(m.label)}` : m.label || 'Microphone'}
              </option>
            ))}
            {mics.length === 0 && <option value="">System default</option>}
          </select>
        </label>

        <label className={`toggle ${info && !info.systemAudioSupported ? 'disabled' : ''}`}>
          <input
            type="checkbox"
            checked={!!info?.systemAudioSupported && systemAudio}
            disabled={!info?.systemAudioSupported}
            onChange={(e) => setSystemAudio(e.target.checked)}
          />
          <span>Computer sound</span>
          {info && !info.systemAudioSupported && <small>Coming to Mac in a later phase</small>}
        </label>

        <div className="spacer" />
        {startError && <p className="error-text inline">{startError}</p>}
        <button className="record" disabled={!selected || starting} onClick={() => void record()}>
          <span className="record-dot" />
          Record
        </button>
      </footer>
    </div>
  )
}

function labelSuffix(label: string): string {
  const inner = label.replace(/^Default - /, '')
  return inner ? ` (${inner})` : ''
}

function cleanError(err: unknown): string {
  return String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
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

function RecordingView({
  state,
  platform
}: {
  state: Extract<RecordingState, { status: 'recording' }>
  platform: string
}): React.JSX.Element {
  const [now, setNow] = useState(Date.now())
  const [stopping, setStopping] = useState(false)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(t)
  }, [])

  const sound = [state.hasSystemAudio && 'computer sound', state.hasMic && 'microphone'].filter(Boolean).join(' + ')
  return (
    <div className="center">
      <div className="rec-indicator">
        <span className="rec-pulse" />
        Recording
      </div>
      <div className="timer">{formatDuration((now - state.startedAt) / 1000)}</div>
      <p className="muted">
        {state.sourceName} · {sound || 'no sound'} · {formatBytes(state.bytes)}
      </p>
      {state.micWarning && <p className="warning-text">{state.micWarning}</p>}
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
      <p className="hint">
        {platform === 'win32'
          ? 'This window is left out of the recording. You can minimise it.'
          : 'Minimise this window if it is on the screen you are recording.'}
      </p>
    </div>
  )
}

function BusyView({ title, detail }: { title: string; detail: string }): React.JSX.Element {
  return (
    <div className="center">
      <div className="spinner" />
      <h1 className="busy-title">{title}</h1>
      <p className="muted">{detail}</p>
    </div>
  )
}

function ReviewView({ result }: { result: RecordingResult }): React.JSX.Element {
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
        <button className="primary" onClick={() => void api.resetRecordingState()}>
          New recording
        </button>
      </div>
    </div>
  )
}

function ErrorView({ message }: { message: string }): React.JSX.Element {
  return (
    <div className="center">
      <h1 className="busy-title">Something went wrong</h1>
      <p className="error-text pre">{message}</p>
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
