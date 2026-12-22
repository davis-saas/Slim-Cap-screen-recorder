import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { app } from 'electron'
import { BUBBLE_MAX_WIDTH, BUBBLE_MIN_WIDTH, type Settings } from '../shared/api'

// SlimCap's settings and last-used choices, kept in a small JSON file in the app's own data folder.

const DEFAULTS: Settings = {
  saveFolder: '',
  frameRate: 30,
  quality: 'standard',
  // macOS 15 refuses global shortcuts made only of Option/Shift, so the Mac default uses Control (⌃⌥R).
  shortcut: process.platform === 'darwin' ? 'Ctrl+Option+R' : 'Alt+Shift+R',
  countdown: true,
  closeToTray: true,
  lastSourceId: null,
  micDeviceId: '',
  systemAudio: true,
  cameraDeviceId: null,
  bubbleShape: 'circle',
  bubbleWidth: 240,
  trayHintShown: false
}

let current: Settings = { ...DEFAULTS }
const listeners: Array<(s: Settings, previous: Settings) => void> = []

function file(): string {
  return join(app.getPath('userData'), 'settings.json')
}

/** Only known keys with the right types get through; anything else keeps its current value. */
export function sanitize(input: unknown, base: Settings): Settings {
  const s = { ...base }
  if (!input || typeof input !== 'object') return s
  const v = input as Record<string, unknown>
  if (typeof v.saveFolder === 'string' && (v.saveFolder === '' || isAbsolute(v.saveFolder))) s.saveFolder = v.saveFolder
  if (v.frameRate === 30 || v.frameRate === 60) s.frameRate = v.frameRate
  if (v.quality === 'standard' || v.quality === 'high') s.quality = v.quality
  if (typeof v.shortcut === 'string' && v.shortcut.length <= 60) s.shortcut = v.shortcut
  if (typeof v.countdown === 'boolean') s.countdown = v.countdown
  if (typeof v.closeToTray === 'boolean') s.closeToTray = v.closeToTray
  if (v.lastSourceId === null || (typeof v.lastSourceId === 'string' && v.lastSourceId.length < 200)) s.lastSourceId = v.lastSourceId
  if (v.micDeviceId === null || (typeof v.micDeviceId === 'string' && v.micDeviceId.length < 300)) s.micDeviceId = v.micDeviceId
  if (typeof v.systemAudio === 'boolean') s.systemAudio = v.systemAudio
  if (v.cameraDeviceId === null || (typeof v.cameraDeviceId === 'string' && v.cameraDeviceId.length < 300)) {
    s.cameraDeviceId = v.cameraDeviceId
  }
  if (v.bubbleShape === 'circle' || v.bubbleShape === 'square' || v.bubbleShape === 'wide') s.bubbleShape = v.bubbleShape
  if (typeof v.bubbleWidth === 'number' && Number.isFinite(v.bubbleWidth)) {
    s.bubbleWidth = Math.round(Math.min(Math.max(v.bubbleWidth, BUBBLE_MIN_WIDTH), BUBBLE_MAX_WIDTH))
  } else if (v.bubbleSize === 'small' || v.bubbleSize === 'medium' || v.bubbleSize === 'large') {
    // Earlier versions had three fixed sizes.
    s.bubbleWidth = { small: 160, medium: 240, large: 320 }[v.bubbleSize]
  }
  if (typeof v.trayHintShown === 'boolean') s.trayHintShown = v.trayHintShown
  return s
}

/** Call once after the app is ready. A missing or damaged file simply means defaults. */
export function loadSettings(): void {
  try {
    current = sanitize(JSON.parse(readFileSync(file(), 'utf8')), DEFAULTS)
  } catch {
    current = { ...DEFAULTS }
  }
}

export function getSettings(): Settings {
  return current
}

let writing: Promise<void> = Promise.resolve()

/** Merges a change, saves it (written to a temp file first, so a crash never leaves a broken file) and tells listeners. */
export function updateSettings(change: Partial<Settings>): Settings {
  const previous = current
  current = sanitize({ ...current, ...change }, current)
  const snapshot = JSON.stringify(current, null, 2)
  writing = writing
    .then(async () => {
      await mkdir(dirname(file()), { recursive: true })
      const temp = `${file()}.tmp`
      await writeFile(temp, snapshot)
      await rename(temp, file())
    })
    .catch((err) => console.error('Could not save settings:', err))
  for (const l of listeners) l(current, previous)
  return current
}

export function onSettingsChanged(listener: (s: Settings, previous: Settings) => void): void {
  listeners.push(listener)
}
