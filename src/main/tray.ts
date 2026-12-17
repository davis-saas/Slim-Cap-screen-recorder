import { Menu, Tray, nativeImage, type NativeImage } from 'electron'
import type { RecordingState } from '../shared/api'

// The tray icon (Windows, next to the clock) or menu bar icon (Mac) with a small menu.

export interface TrayActions {
  showWindow(): void
  startRecording(): void
  stopRecording(): void
  pauseRecording(): void
  resumeRecording(): void
  openFolder(): void
  quit(): void
}

let tray: Tray | null = null
let actions: TrayActions | null = null
let lastState: RecordingState = { status: 'idle' }
let shortcutLabel = ''

/** Draws a round dot icon in code: a red dot when idle, a red dot with a white ring while recording. */
function drawIcon(recording: boolean): NativeImage {
  const image = nativeImage.createEmpty()
  for (const scale of [1, 2]) {
    const size = 16 * scale
    const buf = Buffer.alloc(size * size * 4)
    const c = size / 2
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x + 0.5 - c, y + 0.5 - c)
        // Soft edges: coverage of a circle of radius r at distance d.
        const cover = (r: number): number => Math.max(0, Math.min(1, r - d + 0.5))
        const dot = cover(recording ? 4.2 * scale : 6.5 * scale)
        const ring = recording ? Math.max(0, cover(7.2 * scale) - cover(5.6 * scale)) : 0
        // BGRA, premultiplied.
        let r = 0
        let g = 0
        let b = 0
        let a = 0
        if (dot > 0) {
          r = 255 * dot
          g = 59 * dot
          b = 48 * dot
          a = 255 * dot
        }
        if (ring > 0) {
          r = r * (1 - ring) + 255 * ring
          g = g * (1 - ring) + 255 * ring
          b = b * (1 - ring) + 255 * ring
          a = a * (1 - ring) + 255 * ring
        }
        const i = (y * size + x) * 4
        buf[i] = Math.round(b)
        buf[i + 1] = Math.round(g)
        buf[i + 2] = Math.round(r)
        buf[i + 3] = Math.round(a)
      }
    }
    image.addRepresentation({ scaleFactor: scale, width: size, height: size, buffer: buf })
  }
  return image
}

const icons: { idle?: NativeImage; recording?: NativeImage } = {}

function iconFor(state: RecordingState): NativeImage {
  const recording = state.status === 'recording' || state.status === 'countdown' || state.status === 'starting'
  if (recording) return (icons.recording ??= drawIcon(true))
  return (icons.idle ??= drawIcon(false))
}

function buildMenu(): Menu {
  const a = actions!
  const s = lastState
  const key = shortcutLabel ? `   (${shortcutLabel})` : ''
  const items: Electron.MenuItemConstructorOptions[] = []
  if (s.status === 'recording') {
    items.push({ label: `Stop and save${key}`, click: () => a.stopRecording() })
    items.push(
      s.pausedAt !== null
        ? { label: 'Resume', click: () => a.resumeRecording() }
        : { label: 'Pause', click: () => a.pauseRecording() }
    )
  } else if (s.status === 'starting' || s.status === 'countdown') {
    items.push({ label: 'Cancel', click: () => a.stopRecording() })
  } else if (s.status === 'finishing') {
    items.push({ label: 'Saving…', enabled: false })
  } else {
    items.push({ label: `Start recording${key}`, click: () => a.startRecording() })
  }
  items.push(
    { type: 'separator' },
    { label: 'Open SlimCap', click: () => a.showWindow() },
    { label: 'Open recordings folder', click: () => a.openFolder() },
    { type: 'separator' },
    { label: 'Quit SlimCap', click: () => a.quit() }
  )
  return Menu.buildFromTemplate(items)
}

function tooltip(): string {
  switch (lastState.status) {
    case 'recording':
      return lastState.pausedAt !== null ? 'SlimCap – paused' : 'SlimCap – recording'
    case 'countdown':
    case 'starting':
      return 'SlimCap – starting'
    case 'finishing':
      return 'SlimCap – saving'
    default:
      return 'SlimCap'
  }
}

function refresh(): void {
  if (!tray || tray.isDestroyed()) return
  tray.setImage(iconFor(lastState))
  tray.setToolTip(tooltip())
  tray.setContextMenu(buildMenu())
}

export function createTray(a: TrayActions): void {
  actions = a
  tray = new Tray(iconFor(lastState))
  // Windows: a left click opens SlimCap; the menu is on right click. Mac: a click opens the menu.
  if (process.platform !== 'darwin') tray.on('click', () => a.showWindow())
  refresh()
}

export function updateTray(state: RecordingState): void {
  const iconChanged = iconFor(state) !== iconFor(lastState)
  const menuChanged =
    state.status !== lastState.status ||
    (state.status === 'recording' && lastState.status === 'recording' && (state.pausedAt === null) !== (lastState.pausedAt === null))
  lastState = state
  // Byte-count updates arrive twice a second; only rebuild when something visible changes.
  if (iconChanged || menuChanged) refresh()
}

export function setTrayShortcutLabel(label: string): void {
  shortcutLabel = label
  refresh()
}

export function destroyTray(): void {
  if (tray && !tray.isDestroyed()) tray.destroy()
  tray = null
}
