import { app, BrowserWindow, screen, type Display, type WebContents } from 'electron'
import {
  BUBBLE_MAX_WIDTH,
  BUBBLE_MIN_WIDTH,
  bubbleHeight,
  type BubbleConfig,
  type BubbleShape
} from '../shared/api'
import { preloadPath } from './paths'
import { isMac } from './platform'
import { pageUrl } from './security'
import type { FoundSource } from './sources'

// The small floating windows: the 3-2-1 countdown, the control bar, and the webcam bubble.
// On Windows the countdown and bar are left out of recordings. Recent macOS records every window, so on Mac
// the bar goes on a display that is not being recorded (or is not shown); the bubble is meant to be recorded.

/** Set once SlimCap is quitting; until then the floating windows cannot be closed by keyboard (Alt+F4, Cmd+W). */
let appQuitting = false
app.on('before-quit', () => {
  appQuitting = true
})

const BAR_WIDTH = 340
const BAR_HEIGHT = 56
const COUNTDOWN_SIZE = 240

let countdownWin: BrowserWindow | null = null
let barWin: BrowserWindow | null = null
let bubbleWin: BrowserWindow | null = null
let bubbleConfig: BubbleConfig | null = null

function panelWindow(bounds: Electron.Rectangle, opts: { focusable: boolean; page: string }): BrowserWindow {
  const win = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: opts.focusable,
    // Mac: the first click works even while another app is in front (otherwise it only activates SlimCap).
    acceptFirstMouse: true,
    // Mac: a panel window can float over other apps' full-screen spaces without turning SlimCap into a
    // Dock-less background app (see skipTransformProcessType below).
    ...(isMac ? { type: 'panel' } : {}),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  })
  // Above everything else, including full-screen apps (on Mac thanks to the panel type). skipTransformProcessType
  // keeps macOS from turning SlimCap into a Dock-less background app (removing its Dock icon and menu bar).
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  // SlimCap opens and closes these itself (destroy() skips this); a keyboard close would leave it out of step.
  win.on('close', (event) => {
    if (!appQuitting) event.preventDefault()
  })
  void win.loadURL(`${pageUrl('panel')}#${opts.page}`)
  return win
}

/**
 * Where the control bar goes for a recording, or null for no bar.
 * Windows: on the recorded display (the bar is left out of the video).
 * Mac: the bar would be in the video, so for a display recording it goes on another display if there is one,
 * and otherwise is not shown (Stop and Pause are then in the menu bar icon and on the shortcut).
 */
export function barDisplayFor(source: FoundSource): Display | null {
  const recorded = displayFor(source.displayId)
  if (!isMac || !source.id.startsWith('screen:')) return recorded
  const others = screen.getAllDisplays().filter((d) => d.id !== recorded.id)
  if (others.length === 0) return null
  // Prefer the display with the mouse on it, else the main one, else any other.
  const cursor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const primary = screen.getPrimaryDisplay()
  return others.find((d) => d.id === cursor.id) ?? others.find((d) => d.id === primary.id) ?? others[0]!
}

/** The display a recording is on: the chosen screen, or for a window, the display under the mouse. */
export function displayFor(displayId: string | undefined): Display {
  const all = screen.getAllDisplays()
  return (
    (displayId ? all.find((d) => String(d.id) === displayId) : undefined) ??
    screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  )
}

function centeredIn(area: Electron.Rectangle, width: number, height: number): Electron.Rectangle {
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height
  }
}

// ---- countdown ----

/** Shows 3-2-1 in the middle of the display. Resolves when it has finished, or at once if cancelled. */
export function runCountdown(display: Display, seconds: number): { done: Promise<void>; cancel: () => void } {
  closeCountdown()
  const endsAt = Date.now() + seconds * 1000
  const win = panelWindow(centeredIn(display.workArea, COUNTDOWN_SIZE, COUNTDOWN_SIZE), {
    focusable: false,
    page: `countdown=${endsAt}`
  })
  win.setContentProtection(true)
  win.setIgnoreMouseEvents(true)
  win.once('ready-to-show', () => win.showInactive())
  countdownWin = win

  let timer: NodeJS.Timeout | null = null
  let finish: () => void = () => undefined
  const done = new Promise<void>((resolve) => {
    finish = () => {
      if (timer) clearTimeout(timer)
      timer = null
      closeCountdown()
      resolve()
    }
    timer = setTimeout(finish, seconds * 1000)
  })
  return { done, cancel: () => finish() }
}

export function closeCountdown(): void {
  if (countdownWin && !countdownWin.isDestroyed()) countdownWin.destroy()
  countdownWin = null
}

// ---- control bar ----

export function showBar(display: Display): void {
  hideBar()
  const area = display.workArea
  const win = panelWindow(
    {
      x: Math.round(area.x + (area.width - BAR_WIDTH) / 2),
      y: Math.round(area.y + area.height - BAR_HEIGHT - 28),
      width: BAR_WIDTH,
      height: BAR_HEIGHT
    },
    { focusable: true, page: 'bar' }
  )
  // Set before it is first drawn: Windows applies it from the next frame on.
  win.setContentProtection(true)
  win.once('ready-to-show', () => win.showInactive())
  barWin = win
}

export function hideBar(): void {
  if (barWin && !barWin.isDestroyed()) barWin.destroy()
  barWin = null
}

export function barContents(): WebContents | null {
  return barWin && !barWin.isDestroyed() ? barWin.webContents : null
}

// ---- webcam bubble ----

/**
 * The largest width that still fits on the display the bubble is on (at most 90% of it either way),
 * so a resize can never make the webcam window bigger than the screen.
 */
export function clampBubbleWidth(shape: BubbleShape, width: number, area: Electron.Rectangle): number {
  const ratio = bubbleHeight(shape, 1000) / 1000
  const max = Math.min(BUBBLE_MAX_WIDTH, area.width * 0.9, (area.height * 0.9) / ratio)
  return Math.round(Math.min(Math.max(width, BUBBLE_MIN_WIDTH), Math.max(BUBBLE_MIN_WIDTH, max)))
}

function bubbleDisplayArea(): Electron.Rectangle {
  if (bubbleWin && !bubbleWin.isDestroyed()) return screen.getDisplayMatching(bubbleWin.getBounds()).workArea
  return screen.getPrimaryDisplay().workArea
}

/** Shows, updates or (with null) closes the webcam bubble. Returns the width actually used. */
export function setBubble(config: BubbleConfig | null): number | null {
  if (!config) {
    bubbleConfig = null
    if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.destroy()
    bubbleWin = null
    return null
  }
  const width = clampBubbleWidth(config.shape, config.width, bubbleDisplayArea())
  const height = bubbleHeight(config.shape, width)
  bubbleConfig = { ...config, width }
  if (bubbleWin && !bubbleWin.isDestroyed()) {
    // A new shape keeps the bottom-left corner where the user put it.
    const b = bubbleWin.getBounds()
    bubbleWin.setBounds({ x: b.x, y: b.y + b.height - height, width, height })
    bubbleWin.webContents.send('bubble:config', bubbleConfig)
    return width
  }
  const area = screen.getPrimaryDisplay().workArea
  const win = panelWindow(
    { x: area.x + 32, y: area.y + area.height - height - 32, width, height },
    { focusable: true, page: 'bubble' }
  )
  win.webContents.on('did-finish-load', () => {
    if (bubbleWin === win) win.webContents.send('bubble:config', bubbleConfig)
  })
  win.once('ready-to-show', () => win.showInactive())
  win.on('closed', () => {
    if (bubbleWin === win) bubbleWin = null
  })
  bubbleWin = win
  return width
}

/** Live resize from the corner handle: the top-left corner stays put. Returns the width used. */
export function resizeBubble(width: number): number | null {
  if (!bubbleWin || bubbleWin.isDestroyed() || !bubbleConfig || !Number.isFinite(width)) return null
  const w = clampBubbleWidth(bubbleConfig.shape, width, bubbleDisplayArea())
  const b = bubbleWin.getBounds()
  bubbleWin.setBounds({ x: b.x, y: b.y, width: w, height: bubbleHeight(bubbleConfig.shape, w) })
  bubbleConfig = { ...bubbleConfig, width: w }
  return w
}

export function bubbleContents(): WebContents | null {
  return bubbleWin && !bubbleWin.isDestroyed() ? bubbleWin.webContents : null
}

export function moveBubble(x: number, y: number): void {
  if (!bubbleWin || bubbleWin.isDestroyed() || !Number.isFinite(x) || !Number.isFinite(y)) return
  const { width, height } = bubbleWin.getBounds()
  // setBounds with the size keeps Windows from growing the window when it crosses displays with different scaling.
  bubbleWin.setBounds({ x: Math.round(x), y: Math.round(y), width, height })
}

/** SlimCap's own floating windows, left out of the "Windows" list in the picker. */
export function panelSourceIds(): string[] {
  return [countdownWin, barWin, bubbleWin]
    .filter((w): w is BrowserWindow => !!w && !w.isDestroyed())
    .map((w) => w.getMediaSourceId())
}
