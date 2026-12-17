// SlimCap's small floating windows. The part after # in the address says which one this is:
//   #countdown=<end time>   the 3-2-1 before a recording starts
//   #bar                    the control bar while recording (timer, pause/resume, stop, discard)
//   #bubble                 the round webcam bubble

import './panel.css'
import type { BubbleConfig, BubbleShape, RecordingState } from '../../shared/api'

const api = window.slimcap
const root = document.getElementById('root')!
const mode = location.hash.slice(1)

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { className?: string; text?: string; title?: string } = {},
  children: Array<Node | string> = []
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (props.className) node.className = props.className
  if (props.text !== undefined) node.textContent = props.text
  if (props.title) node.title = props.title
  for (const c of children) node.append(c)
  return node
}

/** Small icons, drawn in code so nothing has to be loaded. */
type IconKind = 'pause' | 'play' | 'stop' | 'trash' | 'grip' | 'close' | 'circle' | 'square' | 'wide'

function icon(kind: IconKind): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', kind === 'grip' ? '8' : '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('viewBox', kind === 'grip' ? '0 0 8 14' : '0 0 14 14')
  const shapes: Record<typeof kind, string> = {
    pause: '<rect x="3" y="2" width="3" height="10" rx="1"/><rect x="8" y="2" width="3" height="10" rx="1"/>',
    play: '<path d="M4 2.2v9.6a.6.6 0 0 0 .9.5l7.6-4.8a.6.6 0 0 0 0-1L4.9 1.7a.6.6 0 0 0-.9.5z"/>',
    stop: '<rect x="2.5" y="2.5" width="9" height="9" rx="1.5"/>',
    trash:
      '<path d="M5 1.5h4M2 3.5h10M3.5 3.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
    grip: '<circle cx="2" cy="3" r="1.2"/><circle cx="6" cy="3" r="1.2"/><circle cx="2" cy="7" r="1.2"/><circle cx="6" cy="7" r="1.2"/><circle cx="2" cy="11" r="1.2"/><circle cx="6" cy="11" r="1.2"/>',
    close:
      '<path d="M3.5 3.5l7 7M10.5 3.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
    circle: '<circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/>',
    square: '<rect x="2" y="2" width="10" height="10" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.5"/>',
    wide: '<rect x="0.75" y="3.5" width="12.5" height="7" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/>'
  }
  svg.setAttribute('fill', 'currentColor')
  svg.innerHTML = shapes[kind]
  return svg
}

function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const mm = String(m).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

// ---- countdown ----

function countdown(endsAt: number): void {
  const circle = el('div', { className: 'countdown-circle' })
  root.append(el('div', { className: 'countdown' }, [circle]))
  const draw = (): void => {
    const left = Math.max(1, Math.ceil((endsAt - Date.now()) / 1000))
    if (circle.textContent !== String(left)) circle.textContent = String(left)
  }
  draw()
  setInterval(draw, 50)
}

// ---- control bar ----

function bar(): void {
  let state: RecordingState = { status: 'idle' }
  let confirmTimer: number | null = null

  const time = el('span', { text: '00:00' })
  const status = el('div', { className: 'bar-status' }, [el('span', { className: 'bar-dot' }), time])
  const pauseBtn = el('button', { className: 'bar-btn', title: 'Pause' })
  const stopBtn = el('button', { className: 'bar-btn stop', title: 'Stop and save' }, [icon('stop'), 'Stop'])
  const discardBtn = el('button', { className: 'bar-btn danger', title: 'Discard this recording' }, [icon('trash')])
  const grip = el('div', { className: 'grip', title: 'Drag to move' }, [icon('grip')])
  const wrap = el('div', { className: 'bar' }, [
    grip,
    status,
    el('div', { className: 'bar-spacer' }),
    pauseBtn,
    discardBtn,
    stopBtn
  ])
  root.append(wrap)

  const paused = (): boolean => state.status === 'recording' && state.pausedAt !== null

  const render = (): void => {
    if (state.status === 'recording') {
      const now = Date.now()
      const pausedNow = state.pausedAt !== null ? now - state.pausedAt : 0
      time.textContent = formatDuration((now - state.startedAt - state.pausedMs - pausedNow) / 1000)
    }
    wrap.classList.toggle('paused', paused())
    const wantPlay = paused()
    if (pauseBtn.dataset.kind !== (wantPlay ? 'play' : 'pause')) {
      pauseBtn.dataset.kind = wantPlay ? 'play' : 'pause'
      pauseBtn.replaceChildren(icon(wantPlay ? 'play' : 'pause'))
      pauseBtn.title = wantPlay ? 'Resume' : 'Pause'
    }
    const busy = state.status !== 'recording'
    pauseBtn.disabled = busy
    stopBtn.disabled = busy
    discardBtn.disabled = busy
  }

  pauseBtn.addEventListener('click', () => {
    void (paused() ? api.resumeRecording() : api.pauseRecording())
  })
  stopBtn.addEventListener('click', () => {
    void api.stopRecording()
  })
  // Discard needs a second click within 3 seconds, so a slip of the mouse never throws a recording away.
  discardBtn.addEventListener('click', () => {
    if (confirmTimer !== null) {
      window.clearTimeout(confirmTimer)
      confirmTimer = null
      void api.discardRecording()
      return
    }
    discardBtn.classList.add('confirm')
    discardBtn.replaceChildren(icon('trash'), 'Discard?')
    confirmTimer = window.setTimeout(() => {
      confirmTimer = null
      discardBtn.classList.remove('confirm')
      discardBtn.replaceChildren(icon('trash'))
    }, 3000)
  })

  api.onRecordingState((s) => {
    state = s
    render()
  })
  void api.getRecordingState().then((s) => {
    state = s
    render()
  })
  setInterval(render, 250)
}

// ---- webcam bubble ----

function bubble(): void {
  let stream: MediaStream | null = null
  let currentDevice: string | null = null

  const video = el('video')
  video.muted = true
  video.autoplay = true
  video.playsInline = true
  const face = el('div', { className: 'bubble-video' }, [el('span', { className: 'bubble-message', text: 'Starting camera…' })])

  // The camera is drawn into a canvas that is cut to the shape, and the <video> itself is never put on the
  // page. On Windows, Chromium may hand a live camera <video> to a separate graphics-card layer that sits
  // under the window and ignores the rounded clip; in this see-through window the whole square picture then
  // shows. A plain 2D canvas is always drawn as part of the page, and its corners really are transparent.
  const canvas = el('canvas', { className: 'bubble-canvas' }) as HTMLCanvasElement
  const ctx = canvas.getContext('2d', { alpha: true })!
  const BORDER_PX = 3 // matches the .bubble-video border
  let shape: BubbleShape = 'circle'
  let drawToken = 0
  let framesDrawn = 0
  ;(window as unknown as { bubbleFrames: () => number }).bubbleFrames = () => framesDrawn

  const drawFrame = (): void => {
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(face.clientWidth * dpr))
    const h = Math.max(1, Math.round(face.clientHeight * dpr))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    ctx.clearRect(0, 0, w, h)
    const vw = video.videoWidth
    const vh = video.videoHeight
    if (!vw || !vh) return
    ctx.save()
    ctx.beginPath()
    if (shape === 'circle') {
      ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2)
    } else {
      // Same corners as the CSS outline: its radius is a share of the outer box, minus the border.
      const b = BORDER_PX * dpr
      const ow = w + 2 * b
      const oh = h + 2 * b
      const rx = Math.max(0, (shape === 'square' ? 0.14 * ow : 0.07 * ow) - b)
      const ry = Math.max(0, (shape === 'square' ? 0.14 * oh : 0.125 * oh) - b)
      ctx.roundRect(0, 0, w, h, [{ x: rx, y: ry }])
    }
    ctx.clip()
    // Mirrored, like looking in a mirror; cropped to fill the shape (like object-fit: cover).
    ctx.translate(w, 0)
    ctx.scale(-1, 1)
    const s = Math.max(w / vw, h / vh)
    const sw = w / s
    const sh = h / s
    ctx.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, w, h)
    ctx.restore()
    framesDrawn++
  }

  const startDrawing = (): void => {
    const token = ++drawToken
    // Draw only when something changed: a new camera picture, or the window's size or shape.
    // If the browser never reports new camera pictures, fall back to drawing on every screen refresh.
    let newFrame = true
    let cameraReports = false
    let lastKey = ''
    const startedAt = performance.now()
    const watchFrames = (): void => {
      if (token !== drawToken) return
      video.requestVideoFrameCallback(() => {
        cameraReports = true
        newFrame = true
        watchFrames()
      })
    }
    watchFrames()
    const loop = (): void => {
      if (token !== drawToken) return
      const key = `${face.clientWidth}x${face.clientHeight}x${window.devicePixelRatio}:${shape}`
      const fallback = !cameraReports && performance.now() - startedAt > 1000
      if (newFrame || key !== lastKey || fallback) {
        newFrame = false
        lastKey = key
        drawFrame()
      }
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  }

  const SHAPE_NAMES: Record<BubbleShape, string> = {
    circle: 'Circle',
    square: 'Rounded square',
    wide: 'Wide (16:9)'
  }
  const shapeButtons = (['circle', 'square', 'wide'] as const).map((shape) => {
    const b = el('button', { title: SHAPE_NAMES[shape] }, [icon(shape)])
    b.dataset.shape = shape
    b.addEventListener('click', () => void api.bubble.setShape(shape))
    return b
  })
  const closeBtn = el('button', { title: 'Turn the camera off' }, [icon('close')])
  closeBtn.addEventListener('click', () => void api.bubble.close())
  const controls = el('div', { className: 'bubble-controls' }, [...shapeButtons, closeBtn])
  const handle = el('div', { className: 'bubble-resize', title: 'Drag to resize' })
  const wrap = el('div', { className: 'bubble shape-circle' }, [face, controls, handle])
  root.append(wrap)

  // Resizing: drag the corner handle. The window's top-left corner stays put; main keeps it on screen.
  let resize: { startX: number; startY: number; startWidth: number; id: number; width: number } | null = null
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    e.stopPropagation()
    const w = window.innerWidth
    resize = { startX: e.screenX, startY: e.screenY, startWidth: w, id: e.pointerId, width: w }
    handle.setPointerCapture(e.pointerId)
    wrap.classList.add('resizing')
  })
  handle.addEventListener('pointermove', (e) => {
    if (!resize || e.pointerId !== resize.id) return
    // Follow whichever way the mouse moved further, sideways or up/down (scaled by the shape's proportions).
    const dx = e.screenX - resize.startX
    const dy = (e.screenY - resize.startY) * (window.innerWidth / Math.max(1, window.innerHeight))
    resize.width = Math.round(resize.startWidth + (Math.abs(dx) >= Math.abs(dy) ? dx : dy))
    api.bubble.resizeTo(resize.width)
  })
  const endResize = (e: PointerEvent): void => {
    if (!resize || e.pointerId !== resize.id) return
    const width = resize.width
    resize = null
    wrap.classList.remove('resizing')
    void api.bubble.saveWidth(width)
  }
  handle.addEventListener('pointerup', endResize)
  handle.addEventListener('pointercancel', endResize)

  // Dragging is done here rather than with a drag region, because a drag region would hide the hover controls.
  let drag: { dx: number; dy: number; id: number } | null = null
  wrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || controls.contains(e.target as Node) || handle.contains(e.target as Node)) return
    drag = { dx: e.clientX, dy: e.clientY, id: e.pointerId }
    wrap.setPointerCapture(e.pointerId)
    wrap.classList.add('dragging')
  })
  wrap.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return
    api.bubble.moveTo(e.screenX - drag.dx, e.screenY - drag.dy)
  })
  const endDrag = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) return
    drag = null
    wrap.classList.remove('dragging')
  }
  wrap.addEventListener('pointerup', endDrag)
  wrap.addEventListener('pointercancel', endDrag)

  const showMessage = (text: string): void => {
    face.replaceChildren(el('span', { className: 'bubble-message', text }))
  }

  const stopCamera = (): void => {
    drawToken++
    for (const t of stream?.getTracks() ?? []) t.stop()
    stream = null
  }

  /** Each camera request gets a number; only the newest one may show its result. */
  let request = 0
  let opening = false

  const openCamera = async (deviceId: string): Promise<void> => {
    const mine = ++request
    stopCamera()
    opening = true
    showMessage('Starting camera…')
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 }
        },
        audio: false
      })
      // A newer request (another camera picked, or turned off) arrived meanwhile.
      if (mine !== request) {
        for (const t of s.getTracks()) t.stop()
        return
      }
      opening = false
      stream = s
      video.srcObject = s
      void video.play().catch(() => {
        /* muted autoplay normally covers this */
      })
      face.replaceChildren(canvas)
      startDrawing()
      s.getVideoTracks()[0]?.addEventListener('ended', () => {
        if (stream !== s) return
        // Forget the dead stream so the camera opens again when it is plugged back in.
        stopCamera()
        showMessage('Camera disconnected')
      })
    } catch (err) {
      if (mine !== request) return
      opening = false
      const name = (err as DOMException).name
      showMessage(
        name === 'NotAllowedError'
          ? 'Camera access is turned off in system settings'
          : name === 'NotReadableError'
            ? 'Camera is busy in another app'
            : 'Camera not found'
      )
    }
  }

  api.bubble.onConfig((config: BubbleConfig | null) => {
    if (!config) {
      currentDevice = null
      request++
      opening = false
      stopCamera()
      return
    }
    wrap.classList.remove('shape-circle', 'shape-square', 'shape-wide')
    wrap.classList.add(`shape-${config.shape}`)
    shape = config.shape
    for (const b of shapeButtons) b.classList.toggle('active', b.dataset.shape === config.shape)
    // Reopen for another camera, or when there is no working picture and none is on its way.
    if (config.deviceId !== currentDevice || (!stream && !opening)) {
      currentDevice = config.deviceId
      void openCamera(config.deviceId)
    }
  })
  // A camera plugged (back) in: try again if the bubble has no picture.
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (currentDevice !== null && !stream && !opening) void openCamera(currentDevice)
  })
  window.addEventListener('beforeunload', stopCamera)
}

// ---- start ----

if (mode.startsWith('countdown=')) countdown(Number(mode.slice('countdown='.length)) || Date.now() + 3000)
else if (mode === 'bar') bar()
else if (mode === 'bubble') bubble()
