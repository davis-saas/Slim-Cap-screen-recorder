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

/**
 * Draws the icon in code: a red dot when idle, a red rounded square (like a stop button) while recording.
 * The change is in the shape, not only the colour, so it shows on light and dark menu bars and taskbars alike.
 */
function drawIcon(recording: boolean): NativeImage {
  const image = nativeImage.createEmpty()
  for (const scale of [1, 2]) {
    const size = 16 * scale
    const buf = Buffer.alloc(size * size * 4)
    const c = size / 2
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const px = x + 0.5 - c
        const py = y + 0.5 - c
        let cover: number
        if (recording) {
          // Rounded square: distance outside a square of half-size h with corner radius r (soft edge).
          const h = 5.5 * scale
          const r = 2 * scale
          const qx = Math.abs(px) - (h - r)
          const qy = Math.abs(py) - (h - r)
          const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
          cover = Math.max(0, Math.min(1, 0.5 - outside))
        } else {
          cover = Math.max(0, Math.min(1, 6.5 * scale - Math.hypot(px, py) + 0.5))
        }
        // BGRA, premultiplied.
        const i = (y * size + x) * 4
        buf[i] = Math.round(48 * cover)
        buf[i + 1] = Math.round(59 * cover)
        buf[i + 2] = Math.round(255 * cover)
        buf[i + 3] = Math.round(255 * cover)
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
  // The shortcut is shown in the menu's own style (⌥⇧R on Mac); it is registered elsewhere, not by the menu.
  const key: Partial<Electron.MenuItemConstructorOptions> = shortcutLabel
    ? { accelerator: shortcutLabel, registerAccelerator: false }
    : {}
  const items: Electron.MenuItemConstructorOptions[] = []
  if (s.status === 'recording') {
    items.push({ label: 'Stop and save', ...key, click: () => a.stopRecording() })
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
    items.push({ label: 'Start recording', ...key, click: () => a.startRecording() })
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
  updateTitle()
}

// Mac: the recording time next to the menu bar icon, since the control bar may be hidden there.
let titleTimer: NodeJS.Timeout | null = null

function elapsedText(s: Extract<RecordingState, { status: 'recording' }>): string {
  const now = Date.now()
  const ms = now - s.startedAt - s.pausedMs - (s.pausedAt !== null ? now - s.pausedAt : 0)
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0')
  const sec = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${m}:${sec}` : `${m}:${sec}`
}

function updateTitle(): void {
  if (process.platform !== 'darwin' || !tray || tray.isDestroyed()) return
  const s = lastState
  if (s.status === 'recording') {
    tray.setTitle(` ${elapsedText(s)}${s.pausedAt !== null ? ' ‖' : ''}`, { fontType: 'monospacedDigit' })
    if (!titleTimer) titleTimer = setInterval(updateTitle, 1000)
  } else {
    tray.setTitle('')
    if (titleTimer) clearInterval(titleTimer)
    titleTimer = null
  }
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
  if (titleTimer) clearInterval(titleTimer)
  titleTimer = null
  if (tray && !tray.isDestroyed()) tray.destroy()
  tray = null
}
