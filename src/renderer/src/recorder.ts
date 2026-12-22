// The hidden capture page. It grabs the screen (plus computer sound and microphone),
// encodes it with the browser's built-in recorder, and hands each second of video to the main process,
// which appends it to the raw file on disk.

import type { RecorderJob } from '../../shared/api'

const api = window.slimcap.recorder

/** Preferred first. Matroska with H.264 stays valid even if the app is killed mid-recording. */
const CONTAINERS = [
  { mime: 'video/x-matroska;codecs=avc1', audio: 'opus' },
  { mime: 'video/webm;codecs=h264', audio: 'opus' },
  { mime: 'video/webm;codecs=vp9', audio: 'opus' },
  { mime: 'video/webm;codecs=vp8', audio: 'opus' }
]

const CHUNK_MS = 1000

let recorder: MediaRecorder | null = null
let streams: MediaStream[] = []
let audioContext: AudioContext | null = null
let pending: Promise<void> = Promise.resolve()
let stopping = false
let errorMessage: string | null = null

function describeMicError(e: DOMException): string {
  switch (e.name) {
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'The chosen microphone was not found (unplugged?). Recording without it.'
    case 'NotAllowedError':
      return 'Microphone access is turned off for apps in your system settings. Recording without it.'
    case 'NotReadableError':
      return 'The microphone is busy or not working. Recording without it.'
    default:
      return `The microphone could not be opened (${e.name || 'unknown'}${e.message ? `: ${e.message}` : ''}). Recording without it.`
  }
}

function pickMimeType(withAudio: boolean): string {
  for (const c of CONTAINERS) {
    const mime = withAudio ? `${c.mime},${c.audio}` : c.mime
    if (MediaRecorder.isTypeSupported(mime)) return mime
  }
  throw new Error('This computer cannot encode video in any supported format.')
}

/**
 * Standard: roughly 0.1 bits per pixel per frame (about 11 Mbit/s for 2560x1440 at 30 fps).
 * High: twice that, for sharper text and fast motion, at about double the file size.
 */
function videoBitrate(width: number, height: number, fps: number, quality: 'standard' | 'high'): number {
  const bps = width * height * fps * (quality === 'high' ? 0.2 : 0.1)
  return Math.round(Math.min(Math.max(bps, 4_000_000), quality === 'high' ? 50_000_000 : 30_000_000))
}

function releaseAll(): void {
  for (const s of streams) for (const t of s.getTracks()) t.stop()
  streams = []
  void audioContext?.close().catch(() => undefined)
  audioContext = null
}

async function begin({ options, config }: RecorderJob): Promise<void> {
  const FRAME_RATE = config.frameRate === 60 ? 60 : 30
  // 1. The screen or window (the main process supplies the source the user picked).
  const display = await navigator.mediaDevices.getDisplayMedia({
    // Capped at 4K: larger (e.g. 5K/6K Retina) gets scaled down, keeping the encoder within its limits.
    video: { frameRate: { ideal: FRAME_RATE, max: FRAME_RATE }, width: { max: 3840 }, height: { max: 2160 } },
    audio: options.systemAudio
  })
  streams.push(display)
  const videoTrack = display.getVideoTracks()[0]
  if (!videoTrack) throw new Error('No picture came from the chosen screen.')

  // 2. Microphone. If it cannot be opened (unplugged, blocked, none at all), record without it and say why.
  let mic: MediaStream | null = null
  let micWarning: string | undefined
  if (options.micDeviceId !== null) {
    try {
      mic = await navigator.mediaDevices.getUserMedia({
        audio: options.micDeviceId ? { deviceId: { exact: options.micDeviceId } } : true,
        video: false
      })
      streams.push(mic)
    } catch (err) {
      const e = err as DOMException
      micWarning = describeMicError(e)
      mic = null
    }
  }

  // 3. Mix computer sound and microphone into one sound track. Only live tracks count: on a Mac where the
  // system-audio permission is off, macOS hands over a computer-sound track that has already ended.
  const live = (s: MediaStream | null): s is MediaStream =>
    !!s && s.getAudioTracks().some((t) => t.readyState === 'live')
  const hasSystemAudio = live(display)
  const hasMic = live(mic)
  const warnings: string[] = []
  if (micWarning) warnings.push(micWarning)
  if (options.systemAudio && !hasSystemAudio) {
    warnings.push(
      navigator.userAgent.includes('Mac')
        ? 'Computer sound is not being recorded. Allow SlimCap under System Settings > Privacy & Security > Screen & System Audio Recording (System Audio Recording Only), then restart SlimCap.'
        : 'Computer sound is not being recorded: the system did not provide it.'
    )
  }
  const audioSources = [hasSystemAudio ? display : null, hasMic ? mic : null].filter((s): s is MediaStream => !!s)
  const tracks: MediaStreamTrack[] = [videoTrack]
  if (audioSources.length > 0) {
    audioContext = new AudioContext({ sampleRate: 48000 })
    const mix = audioContext.createMediaStreamDestination()
    for (const s of audioSources) audioContext.createMediaStreamSource(s).connect(mix)
    await audioContext.resume()
    tracks.push(...mix.stream.getAudioTracks())
  }
  const combined = new MediaStream(tracks)

  const settings = videoTrack.getSettings()
  const width = settings.width ?? 1920
  const height = settings.height ?? 1080
  const frameRate = Math.round(settings.frameRate ?? FRAME_RATE)
  const mimeType = pickMimeType(audioSources.length > 0)

  recorder = new MediaRecorder(combined, {
    mimeType,
    videoBitsPerSecond: videoBitrate(width, height, frameRate, config.quality),
    audioBitsPerSecond: 160_000
  })

  // Chunks are sent strictly one after another so the file is written in order.
  recorder.ondataavailable = (e) => {
    if (e.data.size === 0) return
    const blob = e.data
    pending = pending.then(async () => api.chunk(await blob.arrayBuffer())).catch(() => undefined)
  }
  // Ending is always reported after the last chunk has been handed over, so nothing already recorded is lost.
  recorder.onstop = () => {
    void pending.then(() => {
      releaseAll()
      return errorMessage ? api.failed(errorMessage) : api.stopped()
    })
  }
  recorder.onerror = (e) => {
    errorMessage = `The video encoder reported an error (${(e as ErrorEvent).message || 'no details'}).`
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop()
    } else {
      void pending.then(() => api.failed(errorMessage!))
    }
  }

  // If the window being recorded closes, or the display is unplugged, finish normally.
  // Before recording has begun (during the countdown) there is nothing to keep: cancel with the reason.
  videoTrack.addEventListener('ended', () => {
    if (!recorder || recorder.state === 'inactive') {
      if (stopping) return
      stopping = true
      releaseAll()
      void api.failed('The window or display being recorded was closed before recording began.')
      return
    }
    stop()
  })

  // Tell the main process before the first chunk, so it can open the file.
  await api.started({
    mimeType,
    width,
    height,
    frameRate,
    hasSystemAudio,
    hasMic,
    ...(warnings.length > 0 ? { soundWarning: warnings.join(' ') } : {})
  })
  if (stopping) {
    releaseAll()
    await api.stopped()
    return
  }
  recorder.start(CHUNK_MS)
}

function stop(): void {
  stopping = true
  if (recorder && recorder.state !== 'inactive') recorder.stop()
}

// While paused, nothing is recorded and the finished video simply continues where it left off.
function pause(): void {
  if (recorder && recorder.state === 'recording') {
    // Hand over what was recorded so far, so a crash during a long pause loses nothing.
    recorder.requestData()
    recorder.pause()
  }
}

function resume(): void {
  if (recorder && recorder.state === 'paused') recorder.resume()
}

api.onBegin((job) => {
  begin(job).catch((err: Error) => {
    releaseAll()
    void api.failed(err.message || String(err))
  })
})
api.onStop(stop)
api.onPause(pause)
api.onResume(resume)
