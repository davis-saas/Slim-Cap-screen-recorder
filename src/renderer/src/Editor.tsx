import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { EditSegment, ExportProgress, LibraryItem, TimelineStrip } from '../../shared/api'
import { cleanError, formatBytes, useConfirm, useFlash } from './util'

// The editor: trim the start and end, cut parts out, undo/redo, and save the result as a new video.
// All times are seconds of the original recording. The original file is never changed.

const api = window.slimcap

/** The shortest piece of video the trims may leave. */
const MIN_KEEP = 0.1
/** Cuts shorter than this are ignored (less than about two frames). */
const MIN_CUT = 0.05
const HISTORY_LIMIT = 200

export interface Range {
  start: number
  end: number
}

export interface Edit {
  trimStart: number
  trimEnd: number
  /** Parts cut out between the trims, in order, never overlapping. */
  cuts: Range[]
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))

/** Puts an edit in order: cuts sorted, merged, kept inside the trims; a cut touching a trim becomes part of it. */
export function normalizeEdit(e: Edit, duration: number): Edit {
  let trimStart = clamp(e.trimStart, 0, duration)
  let trimEnd = clamp(e.trimEnd, 0, duration)
  if (trimEnd - trimStart < MIN_KEEP) {
    trimEnd = Math.min(duration, trimStart + MIN_KEEP)
    trimStart = Math.max(0, trimEnd - MIN_KEEP)
  }
  const sorted = e.cuts
    .map((c) => ({ start: Math.min(c.start, c.end), end: Math.max(c.start, c.end) }))
    .sort((a, b) => a.start - b.start)
  const merged: Range[] = []
  for (const c of sorted) {
    const last = merged[merged.length - 1]
    if (last && c.start <= last.end + 0.01) last.end = Math.max(last.end, c.end)
    else merged.push({ ...c })
  }
  // Cuts lying wholly in a trimmed-off part mean nothing (and would stop the merging below).
  // A cut reaching the start or end simply moves that trim.
  let cuts = merged.filter((c) => c.end > trimStart + 0.01 && c.start < trimEnd - 0.01)
  let changed = true
  while (changed) {
    changed = false
    const first = cuts[0]
    if (first && first.start <= trimStart + 0.01 && first.end > trimStart) {
      trimStart = first.end
      cuts = cuts.slice(1)
      changed = true
    }
    const last = cuts[cuts.length - 1]
    if (last && last.end >= trimEnd - 0.01 && last.start < trimEnd) {
      trimEnd = last.start
      cuts = cuts.slice(0, -1)
      changed = true
    }
  }
  cuts = cuts
    .map((c) => ({ start: Math.max(c.start, trimStart), end: Math.min(c.end, trimEnd) }))
    .filter((c) => c.end - c.start >= MIN_CUT)
  // Never cut everything away: if the trims crossed, keep a sliver.
  if (trimEnd - trimStart < MIN_KEEP) return { trimStart, trimEnd: Math.min(duration, trimStart + MIN_KEEP), cuts: [] }
  return { trimStart, trimEnd, cuts }
}

/** The parts that stay, in order. */
export function keptSegments(e: Edit): EditSegment[] {
  const out: EditSegment[] = []
  let at = e.trimStart
  for (const c of e.cuts) {
    if (c.start > at) out.push({ start: at, end: c.start })
    at = Math.max(at, c.end)
  }
  if (e.trimEnd > at) out.push({ start: at, end: e.trimEnd })
  return out.filter((s) => s.end - s.start > 0.001)
}

const keptLength = (e: Edit): number => keptSegments(e).reduce((sum, s) => sum + (s.end - s.start), 0)

/** The removed part (trimmed or cut) at time t, if any. */
function removedAt(t: number, e: Edit, duration: number): Range | null {
  if (t < e.trimStart - 0.0005) return { start: 0, end: e.trimStart }
  if (e.trimEnd < duration - 0.0005 && t >= e.trimEnd - 0.0005) return { start: e.trimEnd, end: duration }
  return e.cuts.find((c) => t >= c.start && t < c.end) ?? null
}

function sameEdit(a: Edit, b: Edit): boolean {
  const near = (x: number, y: number): boolean => Math.abs(x - y) < 0.0005
  return (
    near(a.trimStart, b.trimStart) &&
    near(a.trimEnd, b.trimEnd) &&
    a.cuts.length === b.cuts.length &&
    a.cuts.every((c, i) => near(c.start, b.cuts[i]!.start) && near(c.end, b.cuts[i]!.end))
  )
}

/** 1:23.4 (or 1:02:03.4). */
export function formatTime(sec: number): string {
  const tenths = Math.max(0, Math.round(sec * 10))
  const s = Math.floor(tenths / 10)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  const body = h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
  return `${body}.${tenths % 10}`
}

interface History {
  past: Edit[]
  present: Edit
  future: Edit[]
}

type SaveState =
  | { status: 'idle' }
  | { status: 'saving'; fraction: number; phase: ExportProgress['phase'] }
  | { status: 'saved'; item: LibraryItem }
  | { status: 'error'; message: string }

export function Editor({
  item,
  active,
  platform,
  closeRequest,
  onClose,
  onSaved,
  onOpenSaved,
  missing,
  onStatus
}: {
  item: LibraryItem
  /** The file was renamed, moved or deleted outside SlimCap: the edit can no longer be saved. */
  missing: boolean
  /** Tells the Library whether there are unsaved changes or a save running (so leaving can ask first). */
  onStatus: (status: { dirty: boolean; saving: boolean } | null) => void
  /** False while the editor is hidden (e.g. a recording is running): playback stops. */
  active: boolean
  platform: string
  /** Goes up when the Library tab is clicked: the editor closes if nothing would be lost. */
  closeRequest: number
  onClose: () => void
  onSaved: (saved: LibraryItem) => void
  onOpenSaved: (saved: LibraryItem) => void
}): React.JSX.Element {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [duration, setDuration] = useState(0)
  const [aspect, setAspect] = useState(16 / 9)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [history, setHistory] = useState<History | null>(null)
  /** A trim handle being dragged: shown live, written to the history when let go. */
  const [draft, setDraft] = useState<Edit | null>(null)
  const [selection, setSelection] = useState<Range | null>(null)
  /** A removed part that was clicked, offered for "Restore". */
  const [picked, setPicked] = useState<Range | null>(null)
  const [strip, setStrip] = useState<TimelineStrip | null>(null)
  const [zoom, setZoom] = useState(1)
  const [save, setSave] = useState<SaveState>({ status: 'idle' })
  const [savedEdit, setSavedEdit] = useState<Edit | null>(null)
  const [confirmLeave, setConfirmLeave] = useConfirm()
  const [notice, , showNotice] = useFlash()
  const showNoticeRef = useRef(showNotice)
  showNoticeRef.current = showNotice

  const edit = draft ?? history?.present ?? null
  const editRef = useRef<Edit | null>(edit)
  editRef.current = edit
  const original = useMemo<Edit | null>(() => (duration > 0 ? { trimStart: 0, trimEnd: duration, cuts: [] } : null), [duration])
  const dirty = !!edit && !!original && !sameEdit(edit, savedEdit ?? original)
  const changed = !!edit && !!original && !sameEdit(edit, original)
  const saving = save.status === 'saving'
  const mod = platform === 'darwin' ? '⌘' : 'Ctrl+'

  // ---- loading ----

  useEffect(() => {
    let alive = true
    api.getTimelineStrip(item.fileName).then(
      (s) => alive && setStrip(s),
      () => alive && setStrip({ images: [], durationSec: 0 })
    )
    return () => {
      alive = false
    }
  }, [item.fileName])

  const onLoaded = (): void => {
    const v = videoRef.current
    if (!v) return
    const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : (strip?.durationSec ?? 0)
    if (!(d > 0)) {
      setLoadError('SlimCap cannot play this file, so it cannot be edited.')
      return
    }
    if (v.videoWidth > 0 && v.videoHeight > 0) setAspect(v.videoWidth / v.videoHeight)
    setDuration(d)
    setHistory((h) => h ?? { past: [], present: { trimStart: 0, trimEnd: d, cuts: [] }, future: [] })
  }

  // ---- editing ----

  const commit = useCallback(
    (next: Edit) => {
      const n = normalizeEdit(next, duration)
      setDraft(null)
      setPicked(null)
      if (keptLength(n) < MIN_KEEP - 1e-6) {
        showNoticeRef.current('That would remove the whole video. At least a moment of it has to stay.')
        return
      }
      setHistory((h) => {
        if (!h || sameEdit(n, h.present)) return h
        return { past: [...h.past, h.present].slice(-HISTORY_LIMIT), present: n, future: [] }
      })
    },
    [duration]
  )

  const undo = useCallback(() => {
    setHistory((h) => (h && h.past.length ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1]!, future: [h.present, ...h.future] } : h))
    setPicked(null)
  }, [])
  const redo = useCallback(() => {
    setHistory((h) => (h && h.future.length ? { past: [...h.past, h.present], present: h.future[0]!, future: h.future.slice(1) } : h))
    setPicked(null)
  }, [])

  const seek = useCallback(
    (t: number) => {
      const v = videoRef.current
      const to = clamp(t, 0, duration)
      if (v) v.currentTime = to
      setTime(to)
    },
    [duration]
  )

  const cutSelection = useCallback(() => {
    const e = editRef.current
    if (!e || !selection) return
    commit({ ...e, cuts: [...e.cuts, selection] })
    setSelection(null)
    // Don't leave the picture sitting inside the part that was just removed.
    const v = videoRef.current
    if (v && v.currentTime >= selection.start && v.currentTime < selection.end) seek(selection.end)
  }, [commit, selection, seek])

  const restorePicked = useCallback(() => {
    const e = editRef.current
    if (!e || !picked) return
    if (Math.abs(picked.start) < 0.0005 && Math.abs(picked.end - e.trimStart) < 0.0005) commit({ ...e, trimStart: 0 })
    else if (Math.abs(picked.start - e.trimEnd) < 0.0005) commit({ ...e, trimEnd: duration })
    else commit({ ...e, cuts: e.cuts.filter((c) => Math.abs(c.start - picked.start) > 0.0005 || Math.abs(c.end - picked.end) > 0.0005) })
    setPicked(null)
  }, [commit, duration, picked])

  const trimStartHere = (): void => {
    const e = editRef.current
    if (e) commit({ ...e, trimStart: Math.min(time, e.trimEnd - MIN_KEEP) })
  }
  const trimEndHere = (): void => {
    const e = editRef.current
    if (e) commit({ ...e, trimEnd: Math.max(time, e.trimStart + MIN_KEEP) })
  }

  // ---- playback (skipping what was removed) ----

  const togglePlay = useCallback(() => {
    const v = videoRef.current
    const e = editRef.current
    if (!v || !e) return
    if (!v.paused) {
      v.pause()
      return
    }
    // At (or past) the end: start again from the start. In a removed part: from the next kept moment.
    if (v.currentTime >= e.trimEnd - 0.0005 || v.ended) v.currentTime = e.trimStart
    else {
      const r = removedAt(v.currentTime, e, duration)
      if (r) v.currentTime = r.end
    }
    void v.play()
  }, [duration])

  /** While playing: jump over removed parts and stop at the end trim. */
  const skipRemoved = useCallback((): void => {
    const v = videoRef.current
    const e = editRef.current
    if (!v || !e || v.paused) return
    if (e.trimEnd < duration - 0.0005 && v.currentTime >= e.trimEnd - 0.0005) {
      v.pause()
      v.currentTime = e.trimEnd
      return
    }
    const r = removedAt(v.currentTime, e, duration)
    if (r) v.currentTime = r.end
  }, [duration])

  useEffect(() => {
    if (!playing) return
    let raf = 0
    const tick = (): void => {
      const v = videoRef.current
      if (!v) return
      skipRemoved()
      setTime(v.currentTime)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing, skipRemoved])

  // Hidden (a recording started, or Settings opened): stop playing, so it is not heard in the recording.
  useEffect(() => {
    if (!active) videoRef.current?.pause()
  }, [active])

  // ---- leaving ----

  const leave = (): void => {
    if (saving) return
    if (dirty && !confirmLeave) {
      setConfirmLeave(true)
      return
    }
    onClose()
  }
  const lastClose = useRef(closeRequest)
  useEffect(() => {
    if (closeRequest === lastClose.current) return
    lastClose.current = closeRequest
    if (saving) return
    // Library tab clicked with unsaved changes: the "‹ Library" button asks, a second click leaves.
    if (dirty && !confirmLeave) setConfirmLeave(true)
    else onClose()
  }, [closeRequest, dirty, saving, onClose, confirmLeave, setConfirmLeave])

  // Let the Library (and quitting) know when leaving would lose something.
  const onStatusRef = useRef(onStatus)
  onStatusRef.current = onStatus
  useEffect(() => {
    onStatusRef.current({ dirty, saving })
    api.setEditorDirty(dirty)
  }, [dirty, saving])
  useEffect(
    () => () => {
      onStatusRef.current(null)
      api.setEditorDirty(false)
    },
    []
  )

  // ---- saving ----

  useEffect(
    () =>
      api.onExportProgress((p) => {
        if (p.fileName === item.fileName) setSave((s) => (s.status === 'saving' ? { status: 'saving', fraction: p.fraction, phase: p.phase } : s))
      }),
    [item.fileName]
  )

  const startSave = async (): Promise<void> => {
    const e = editRef.current
    if (!e || saving) return
    videoRef.current?.pause()
    setSave({ status: 'saving', fraction: 0, phase: 'preparing' })
    try {
      const saved = await api.exportEdit(item.fileName, keptSegments(e))
      setSavedEdit(e)
      setSave({ status: 'saved', item: saved })
      onSaved(saved)
    } catch (err) {
      const message = cleanError(err)
      setSave(/(^|: )Cancelled$/.test(message) ? { status: 'idle' } : { status: 'error', message })
    }
  }

  // ---- keyboard ----

  useEffect(() => {
    if (!active) return
    const onKey = (ev: KeyboardEvent): void => {
      const target = ev.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range')) return
      if (saving || !editRef.current) return
      const cmd = ev.ctrlKey || ev.metaKey
      const key = ev.key
      const frame = 1 / 30
      if (key === ' ') {
        ev.preventDefault()
        togglePlay()
      } else if (cmd && key.toLowerCase() === 'z') {
        ev.preventDefault()
        if (ev.shiftKey) redo()
        else undo()
      } else if (cmd && key.toLowerCase() === 'y') {
        ev.preventDefault()
        redo()
      } else if (key === 'Delete' || key === 'Backspace') {
        ev.preventDefault()
        if (selection) cutSelection()
      } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
        ev.preventDefault()
        videoRef.current?.pause()
        const step = ev.shiftKey ? 1 : frame
        seek((videoRef.current?.currentTime ?? 0) + (key === 'ArrowLeft' ? -step : step))
      } else if (key === 'Escape') {
        setSelection(null)
        setPicked(null)
      } else if (!cmd && (key === 'i' || key === 'I')) {
        const t = videoRef.current?.currentTime ?? 0
        setPicked(null)
        setSelection((s) => ({ start: t, end: Math.max(t + MIN_CUT, s && s.end > t ? s.end : editRef.current!.trimEnd) }))
      } else if (!cmd && (key === 'o' || key === 'O')) {
        const t = videoRef.current?.currentTime ?? 0
        setPicked(null)
        setSelection((s) => ({ start: Math.min(t - MIN_CUT, s && s.start < t ? s.start : editRef.current!.trimStart), end: t }))
      } else if (key === 'Home') {
        ev.preventDefault()
        seek(editRef.current.trimStart)
      } else if (key === 'End') {
        ev.preventDefault()
        seek(editRef.current.trimEnd)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, saving, togglePlay, undo, redo, cutSelection, selection, seek])

  // ---- view ----

  const length = edit ? keptLength(edit) : 0
  return (
    <div className="editor">
      <div className="player editor-player">
        <video
          ref={videoRef}
          src={item.mediaUrl}
          preload="auto"
          onLoadedMetadata={onLoaded}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onSeeked={() => !playing && setTime(videoRef.current?.currentTime ?? 0)}
          onTimeUpdate={skipRemoved}
          onError={() => setLoadError('SlimCap cannot play this file, so it cannot be edited.')}
          onClick={togglePlay}
        />
        {loadError && <div className="editor-message error-text">{loadError}</div>}
      </div>

      <div className="editor-toolbar">
        <button className="secondary icon" disabled={!edit || saving} onClick={togglePlay} title="Play / pause (Space)">
          {playing ? 'Pause' : 'Play'}
        </button>
        <div className="editor-time">
          <span>{formatTime(time)}</span>
          <span className="muted">
            {' '}
            / {formatTime(duration)} · new length <strong>{formatTime(length)}</strong>
          </span>
        </div>
        <div className="spacer" />
        <button className="secondary small" disabled={!edit || saving} onClick={trimStartHere} title="Trim everything before the playhead">
          Start here
        </button>
        <button className="secondary small" disabled={!edit || saving} onClick={trimEndHere} title="Trim everything after the playhead">
          End here
        </button>
        {picked ? (
          <button className="secondary small" disabled={saving} onClick={restorePicked} title="Put the removed part back">
            Restore part
          </button>
        ) : (
          <button className="secondary small" disabled={!selection || saving} onClick={cutSelection} title="Remove the selected part (Delete)">
            Cut
          </button>
        )}
        <button className="secondary small" disabled={!history?.past.length || saving} onClick={undo} title={`Undo (${mod}Z)`}>
          Undo
        </button>
        <button className="secondary small" disabled={!history?.future.length || saving} onClick={redo} title={`Redo (${mod}${platform === 'darwin' ? '⇧Z' : 'Y'})`}>
          Redo
        </button>
        <ZoomControl duration={duration} zoom={zoom} onZoom={setZoom} />
      </div>

      {edit && duration > 0 ? (
        <Timeline
          duration={duration}
          edit={edit}
          time={time}
          playing={playing}
          zoom={zoom}
          aspect={aspect}
          strip={strip}
          selection={selection}
          picked={picked}
          disabled={saving}
          onZoom={setZoom}
          onSeek={(t) => {
            seek(t)
          }}
          onSelect={(r) => {
            setSelection(r)
            setPicked(null)
          }}
          onPick={(r) => {
            setPicked(r)
            setSelection(null)
          }}
          onDraft={setDraft}
          onCommit={commit}
        />
      ) : (
        <div className="timeline placeholder">{!loadError && <span className="muted small">Loading…</span>}</div>
      )}

      <p className="hint editor-hint">
        Drag across the timeline to select a part, then Cut. Drag the yellow handles to trim the start and end. Space
        plays, ← → step one frame, {mod}Z undoes.
      </p>

      <div className="review-bar">
        <button className={`secondary ${confirmLeave ? 'danger confirm' : ''}`} disabled={saving} onClick={leave}>
          {confirmLeave ? 'Leave without saving?' : '‹ Library'}
        </button>
        <div className="review-info">
          <div className="review-name">Editing {item.fileName.replace(/\.mp4$/i, '')}</div>
          <div className="muted small">
            {save.status === 'saved'
              ? dirty
                ? `Saved earlier as “${save.item.fileName.replace(/\.mp4$/i, '')}”. Your newer changes are not saved yet.`
                : `Saved as “${save.item.fileName.replace(/\.mp4$/i, '')}”. The original is unchanged.`
              : `${formatBytes(item.sizeBytes)} · Saving makes a new video; the original stays as it is.`}
          </div>
          {missing && (
            <div className="error-text small">
              This recording was renamed, moved or deleted outside SlimCap, so this edit can&apos;t be saved.
            </div>
          )}
          {save.status === 'error' && <div className="error-text small">{save.message}</div>}
          {notice && <div className="error-text small">{notice}</div>}
        </div>
        {save.status === 'saved' && !dirty && (
          <button className="secondary" onClick={() => onOpenSaved(save.item)}>
            Play edited video
          </button>
        )}
        <button className="primary" disabled={!changed || !dirty || saving || !!loadError || missing} onClick={() => void startSave()}>
          Save as new video
        </button>
      </div>

      {save.status === 'saving' && (
        <div className="modal-backdrop">
          <div className="modal">
            <h2>{save.phase === 'finishing' ? 'Finishing…' : 'Saving your edited video…'}</h2>
            <p className="muted small">You can keep using your computer. SlimCap can&apos;t record until this is done.</p>
            <div className="progress">
              <div className="progress-bar" style={{ width: `${Math.round(save.fraction * 100)}%` }} />
            </div>
            <p className="muted small">
              {save.phase === 'finishing'
                ? 'Making the file ready to play everywhere.'
                : save.phase === 'preparing'
                  ? 'Getting ready…'
                  : `${Math.round(save.fraction * 100)}% · ${formatTime(length)} of video`}
            </p>
            <button className="secondary" onClick={() => void api.cancelExport()}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Zoom is exponential: the slider's middle shows about a minute across on a long recording. */
function ZoomControl({ duration, zoom, onZoom }: { duration: number; zoom: number; onZoom: (z: number) => void }): React.JSX.Element | null {
  const max = maxZoom(duration)
  if (max <= 1.01) return null
  const value = Math.round((Math.log(zoom) / Math.log(max)) * 100)
  return (
    <label className="zoom" title="Zoom the timeline (or Ctrl + mouse wheel over it)">
      <span className="muted small">Zoom</span>
      <input type="range" min={0} max={100} value={value} onChange={(e) => onZoom(Math.pow(max, Number(e.target.value) / 100))} />
    </label>
  )
}

/** Zoomed all the way in, about 8 seconds fill the timeline. */
function maxZoom(duration: number): number {
  return clamp(duration / 8, 1, 400)
}

const TICK_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600]

function tickLabel(t: number, step: number): string {
  const m = Math.floor(t / 60)
  const s = t - m * 60
  if (step < 1) return `${m}:${s.toFixed(1).padStart(4, '0')}`
  return `${m}:${String(Math.round(s)).padStart(2, '0')}`
}

/** grab: how far from the handle's exact time it was grabbed, so grabbing never makes it jump. */
type Drag =
  | { kind: 'trim-start' | 'trim-end'; base: Edit; grab: number; startX: number; moved: boolean }
  | { kind: 'sel-start' | 'sel-end'; other: number; grab: number; startX: number; moved: boolean }
  | { kind: 'press'; startX: number; startT: number; moved: boolean }
  | { kind: 'scrub' }

function Timeline({
  duration,
  edit,
  time,
  playing,
  zoom,
  aspect,
  strip,
  selection,
  picked,
  disabled,
  onZoom,
  onSeek,
  onSelect,
  onPick,
  onDraft,
  onCommit
}: {
  duration: number
  edit: Edit
  time: number
  playing: boolean
  zoom: number
  aspect: number
  strip: TimelineStrip | null
  selection: Range | null
  picked: Range | null
  disabled: boolean
  onZoom: (z: number) => void
  onSeek: (t: number) => void
  onSelect: (r: Range | null) => void
  onPick: (r: Range | null) => void
  onDraft: (e: Edit | null) => void
  onCommit: (e: Edit) => void
}): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const [viewWidth, setViewWidth] = useState(800)
  const drag = useRef<Drag | null>(null)
  /** Where to keep the time under the mouse after a Ctrl+wheel zoom. */
  const anchor = useRef<{ t: number; offset: number } | null>(null)

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setViewWidth(el.clientWidth))
    ro.observe(el)
    setViewWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  // A little room on both sides, so the trim handles at the very start and end are fully visible.
  const PAD = 8
  const width = Math.max(50, viewWidth - 2 * PAD) * zoom
  const x = (t: number): number => (t / duration) * width
  const timeAt = (clientX: number): number => {
    const rect = innerRef.current!.getBoundingClientRect()
    return clamp(((clientX - rect.left) / rect.width) * duration, 0, duration)
  }

  // Keep the zoom centred on the mouse (wheel) or on the playhead (slider).
  const lastZoom = useRef(zoom)
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || lastZoom.current === zoom) return
    lastZoom.current = zoom
    const a = anchor.current ?? { t: time, offset: el.clientWidth / 2 }
    anchor.current = null
    el.scrollLeft = PAD + (a.t / duration) * width - a.offset
  }, [zoom, width, duration, time])

  // Follow the playhead while playing.
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !playing || zoom <= 1) return
    const px = PAD + x(time)
    if (px < el.scrollLeft || px > el.scrollLeft + el.clientWidth - 20) el.scrollLeft = px - el.clientWidth * 0.1
  })

  const onWheel = (e: React.WheelEvent): void => {
    if (!(e.ctrlKey || e.metaKey) || e.deltaY === 0) return
    const el = scrollRef.current!
    const rect = el.getBoundingClientRect()
    anchor.current = { t: timeAt(e.clientX), offset: e.clientX - rect.left }
    // In proportion to the gesture: a mouse notch zooms in steps, a trackpad pinch smoothly.
    const px = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY
    onZoom(clamp(zoom * Math.exp(-px * 0.005), 1, maxZoom(duration)))
  }

  // Ctrl+wheel (and a trackpad pinch) must not zoom the whole window; a plain mouse wheel scrolls sideways.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onNativeWheel = (e: WheelEvent): void => {
      if (e.ctrlKey || e.metaKey) e.preventDefault()
      else if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) {
        el.scrollLeft += e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY
        e.preventDefault()
      }
    }
    el.addEventListener('wheel', onNativeWheel, { passive: false })
    return () => el.removeEventListener('wheel', onNativeWheel)
  }, [])

  // Only what is on screen (plus a margin) is drawn, so long recordings zoomed far in stay quick.
  const [scrollLeft, setScrollLeft] = useState(0)
  const visibleFrom = scrollLeft - PAD - viewWidth
  const visibleTo = scrollLeft + 2 * viewWidth

  const onPointerDown = (e: React.PointerEvent): void => {
    if (disabled || e.button !== 0) return
    const role = (e.target as HTMLElement).dataset.role
    try {
      // Keep getting the mouse while dragging, even outside the timeline.
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    } catch {
      /* not a real pointer (e.g. a pen that went away): dragging still works inside the timeline */
    }
    const t = timeAt(e.clientX)
    const startX = e.clientX
    if (role === 'trim-start' || role === 'trim-end') {
      const at = role === 'trim-start' ? edit.trimStart : edit.trimEnd
      drag.current = { kind: role, base: edit, grab: t - at, startX, moved: false }
    } else if (role === 'sel-start' && selection) {
      drag.current = { kind: 'sel-start', other: selection.end, grab: t - selection.start, startX, moved: false }
    } else if (role === 'sel-end' && selection) {
      drag.current = { kind: 'sel-end', other: selection.start, grab: t - selection.end, startX, moved: false }
    }
    else if (role === 'ruler') {
      drag.current = { kind: 'scrub' }
      onSeek(t)
    } else drag.current = { kind: 'press', startX: e.clientX, startT: t, moved: false }
  }

  const onPointerMove = (e: React.PointerEvent): void => {
    const d = drag.current
    if (!d) return
    let t = timeAt(e.clientX)
    if (d.kind !== 'scrub' && d.kind !== 'press') {
      // A click on a handle (no real movement) changes nothing.
      if (!d.moved && Math.abs(e.clientX - d.startX) < 3) return
      d.moved = true
      t = clamp(t - d.grab, 0, duration)
    }
    if (d.kind === 'trim-start') {
      onDraft({ ...d.base, trimStart: clamp(t, 0, d.base.trimEnd - MIN_KEEP) })
      onSeek(clamp(t, 0, d.base.trimEnd - MIN_KEEP))
    } else if (d.kind === 'trim-end') {
      onDraft({ ...d.base, trimEnd: clamp(t, d.base.trimStart + MIN_KEEP, duration) })
      onSeek(clamp(t, d.base.trimStart + MIN_KEEP, duration))
    } else if (d.kind === 'sel-start' || d.kind === 'sel-end') {
      onSelect({ start: Math.min(t, d.other), end: Math.max(t, d.other) })
      onSeek(t)
    } else if (d.kind === 'scrub') {
      onSeek(t)
    } else if (d.kind === 'press') {
      if (!d.moved && Math.abs(e.clientX - d.startX) < 4) return
      d.moved = true
      onSelect({ start: Math.min(d.startT, t), end: Math.max(d.startT, t) })
    }
  }

  const onPointerUp = (e: React.PointerEvent): void => {
    const d = drag.current
    drag.current = null
    if (!d) return
    let t = timeAt(e.clientX)
    if (d.kind !== 'scrub' && d.kind !== 'press') {
      if (!d.moved) {
        onDraft(null)
        return
      }
      t = clamp(t - d.grab, 0, duration)
    }
    if (d.kind === 'trim-start' || d.kind === 'trim-end') {
      onCommit(
        d.kind === 'trim-start'
          ? { ...d.base, trimStart: clamp(t, 0, d.base.trimEnd - MIN_KEEP) }
          : { ...d.base, trimEnd: clamp(t, d.base.trimStart + MIN_KEEP, duration) }
      )
    } else if (d.kind === 'press') {
      if (d.moved) {
        const r = { start: Math.min(d.startT, t), end: Math.max(d.startT, t) }
        onSelect(r.end - r.start >= MIN_CUT ? r : null)
      } else {
        // A click: move the playhead there; a click on a removed part also offers to restore it.
        onSelect(null)
        onPick(removedAt(t, edit, duration))
        onSeek(t)
      }
    } else if ((d.kind === 'sel-start' || d.kind === 'sel-end') && selection && selection.end - selection.start < MIN_CUT) {
      onSelect(null)
    }
  }

  // Ruler marks: at least ~80 px apart.
  const step = TICK_STEPS.find((s) => (s / duration) * width >= 80) ?? 3600
  const ticks: number[] = []
  const stepPx = (step / duration) * width
  for (let i = Math.max(0, Math.floor(visibleFrom / stepPx)); i * step <= duration + 1e-6 && i * stepPx <= visibleTo; i++) {
    ticks.push(Math.round(i * step * 1000) / 1000)
  }

  // Pictures: as many as fit side by side, each showing the nearest moment.
  const tileH = 54
  const tileW = Math.max(28, Math.min(240, tileH * aspect))
  const images = strip?.images ?? []
  const tileCount = images.length ? Math.ceil(width / tileW) : 0
  const firstTile = Math.max(0, Math.floor(visibleFrom / tileW))
  const lastTile = Math.min(tileCount, Math.ceil(visibleTo / tileW))

  const removed: Array<Range & { kind: 'trim' | 'cut' }> = [
    ...(edit.trimStart > 0 ? [{ start: 0, end: edit.trimStart, kind: 'trim' as const }] : []),
    ...edit.cuts.map((c) => ({ ...c, kind: 'cut' as const })),
    ...(edit.trimEnd < duration ? [{ start: edit.trimEnd, end: duration, kind: 'trim' as const }] : [])
  ]
  const isPicked = (r: Range): boolean => !!picked && Math.abs(picked.start - r.start) < 0.0005 && Math.abs(picked.end - r.end) < 0.0005

  return (
    <div
      className={`timeline ${disabled ? 'disabled' : ''}`}
      ref={scrollRef}
      onWheel={onWheel}
      onScroll={(e) => setScrollLeft((e.currentTarget as HTMLDivElement).scrollLeft)}
      style={{ overflowX: zoom > 1 ? 'auto' : 'hidden' }}
    >
      <div
        className="tl-inner"
        ref={innerRef}
        style={{ width, margin: `0 ${PAD}px` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          drag.current = null
          onDraft(null)
        }}
      >
        <div className="tl-ruler" data-role="ruler">
          {ticks.map((t) => (
            <span key={t} className="tl-tick" data-role="ruler" style={{ left: x(t) }}>
              {tickLabel(t, step)}
            </span>
          ))}
        </div>
        <div className="tl-track">
          <div className="tl-tiles">
            {!strip && <span className="tl-loading muted small">Loading pictures…</span>}
            {Array.from({ length: Math.max(0, lastTile - firstTile) }, (_, k) => {
              const i = firstTile + k
              const t = ((i + 0.5) * tileW * duration) / width
              const img = images[clamp(Math.floor((t / duration) * images.length), 0, images.length - 1)]
              return <img key={i} src={img} alt="" draggable={false} style={{ left: i * tileW, width: tileW, height: tileH }} />
            })}
          </div>
          {removed.map((r) => (
            <div
              key={`${r.kind}-${r.start}-${r.end}`}
              className={`tl-removed ${r.kind} ${isPicked(r) ? 'picked' : ''}`}
              style={{ left: x(r.start), width: Math.max(1, x(r.end) - x(r.start)) }}
            />
          ))}
          {selection && (
            <div className="tl-selection" style={{ left: x(selection.start), width: Math.max(2, x(selection.end) - x(selection.start)) }}>
              <span className="tl-sel-handle start" data-role="sel-start" />
              <span className="tl-sel-handle end" data-role="sel-end" />
            </div>
          )}
          <span className="tl-trim start" data-role="trim-start" style={{ left: x(edit.trimStart) }} title="Drag to trim the start" />
          <span className="tl-trim end" data-role="trim-end" style={{ left: x(edit.trimEnd) }} title="Drag to trim the end" />
        </div>
        <div className="tl-playhead" style={{ left: x(time) }} />
      </div>
    </div>
  )
}
