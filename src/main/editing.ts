import { access, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { EditSegment, ExportProgress, LibraryItem } from '../shared/api'
import { FfmpegCancelled, parseMediaInfo, runFfmpeg } from './ffmpeg'
import { itemFor, looksLikeMp4, recordingPath } from './library'
import { ensureRecordingDirs, inProgressDir, recordingsDir } from './paths'
import { getSettings } from './settings'

// Saving an edit: the parts of the recording you kept are joined into a new MP4 next to the original
// ("<name> (edited).mp4"). The original file is never changed.
//
// The video is made again (re-encoded) rather than copied, so every cut lands on the exact frame and the
// sound stays in step: each kept part is cut from the same timeline for picture and sound, and FFmpeg's
// concat joins them one after the other.

/** More parts than this make saving very slow (every frame passes through every part's filter). */
const MAX_SEGMENTS = 500
const MIN_LENGTH_SEC = 0.1

interface ActiveExport {
  fileName: string
  controller: AbortController
}

let active: ActiveExport | null = null
const settledWaiters: Array<() => void> = []

export function isExporting(): boolean {
  return active !== null
}

/** Resolves once no export is running (used before quitting). */
export function whenExportDone(): Promise<void> {
  if (!active) return Promise.resolve()
  return new Promise((r) => settledWaiters.push(r))
}

/** Stops the export under way, if any. The half-made file is removed. */
export function cancelExport(): void {
  active?.controller.abort()
}

/** Checks the parts sent by the editor: numbers, in order, not overlapping, inside the recording. */
function cleanSegments(input: unknown, durationSec: number): EditSegment[] {
  if (!Array.isArray(input) || input.length === 0) throw new Error('Nothing to save.')
  if (input.length > MAX_SEGMENTS) {
    throw new Error(`That is more than ${MAX_SEGMENTS - 1} cuts in one video, which SlimCap cannot save. Undo some of them.`)
  }
  const limit = durationSec > 0 ? durationSec + 0.5 : Number.MAX_SAFE_INTEGER
  const out: EditSegment[] = []
  let previousEnd = 0
  for (const s of input) {
    const start = Number((s as EditSegment)?.start)
    const end = Number((s as EditSegment)?.end)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > limit || start < previousEnd) {
      throw new Error('The edit could not be read. Close the editor and try again.')
    }
    // Pieces shorter than a frame cannot be cut out cleanly and add nothing.
    if (end - start >= 0.02) out.push({ start, end })
    previousEnd = end
  }
  const total = out.reduce((sum, s) => sum + (s.end - s.start), 0)
  if (out.length === 0 || total < MIN_LENGTH_SEC) throw new Error('The edited video would be empty. Keep at least a moment of it.')
  return out
}

/**
 * Moves every part's start and end onto the steady frame grid the filter makes (1/frameRate apart), so picture and
 * sound of each part are exactly as long as each other. Otherwise every join would add up to a frame of
 * silence or a held picture, and the video would grow longer than the edit with every cut.
 */
export function snapToFrames(segments: EditSegment[], frameRate: number): EditSegment[] {
  const snap = (x: number): number => Math.round(x * frameRate) / frameRate
  const out: EditSegment[] = []
  for (const s of segments) {
    const start = snap(s.start)
    const end = snap(s.end)
    if (end <= start) continue
    const last = out[out.length - 1]
    if (last && start <= last.end + 1e-9) last.end = Math.max(last.end, end)
    else out.push({ start, end })
  }
  return out
}

/**
 * The FFmpeg filter that cuts out every kept part and joins them, picture and sound together.
 * `videoLength` is how long the input lasts (after any seek), so a still picture at the end is held that long.
 */
export function buildFilter(segments: EditSegment[], frameRate: number, hasAudio: boolean, videoLength: number): string {
  const n = segments.length
  const t = (x: number): string => x.toFixed(6)
  const lines: string[] = []
  // A steady frame rate first: screen recordings only get a new frame when something changes, so a part could
  // otherwise start on a frame from seconds before (or after) its real start and drift away from the sound.
  // start_time=0 also fills in the first moment if the picture starts a little late. tpad holds the last
  // picture up to the end: when the screen stopped changing before the recording ended (talking over a still
  // slide), there are no frames at all in that last stretch. It is limited to the length, or it never ends.
  lines.push(
    `[0:v]tpad=stop_mode=clone:stop_duration=${t(Math.max(0, videoLength))},fps=fps=${frameRate}:start_time=0,split=${n}${segments
      .map((_, i) => `[vs${i}]`)
      .join('')}`
  )
  if (hasAudio) {
    // Gaps in the sound are filled with silence, so its timeline matches the picture's from 0 onwards.
    lines.push(`[0:a]aresample=async=1:first_pts=0,asplit=${n}${segments.map((_, i) => `[as${i}]`).join('')}`)
  }
  segments.forEach((s, i) => {
    lines.push(`[vs${i}]trim=start=${t(s.start)}:end=${t(s.end)},setpts=PTS-STARTPTS[v${i}]`)
    if (hasAudio) lines.push(`[as${i}]atrim=start=${t(s.start)}:end=${t(s.end)},asetpts=PTS-STARTPTS[a${i}]`)
  })
  const pads = segments.map((_, i) => (hasAudio ? `[v${i}][a${i}]` : `[v${i}]`)).join('')
  lines.push(`${pads}concat=n=${n}:v=1:a=${hasAudio ? 1 : 0}[vc]${hasAudio ? '[ao]' : ''}`)
  // H.264 needs an even width and height.
  lines.push('[vc]scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[vo]')
  return lines.join(';\n')
}

async function freeName(dir: string, base: string): Promise<string> {
  const exists = (p: string): Promise<boolean> =>
    access(p).then(
      () => true,
      () => false
    )
  let name = `${base}.mp4`
  for (let n = 2; await exists(join(dir, name)); n++) name = `${base} (${n}).mp4`
  return name
}

/**
 * A name for the edited video: "<name> (edited)", short enough for Windows and macOS. Editing an edited video
 * gives "<name> (edited) (2)" (through freeName), not "(edited) (edited)".
 */
function editedBase(fileName: string, dir: string): string {
  let base = fileName.replace(/\.mp4$/i, '').replace(/ \(edited\)( \(\d+\))?$/, '')
  const fits = (b: string): boolean => {
    const longest = `${b} (edited) (999).mp4`
    return (
      Buffer.byteLength(longest, 'utf8') <= 255 && (process.platform !== 'win32' || join(dir, longest).length <= 259)
    )
  }
  while (base && !fits(base)) base = Array.from(base).slice(0, -1).join('').trimEnd()
  if (!base) throw new Error('The save folder\u2019s path is too long for a new file name. Choose a shorter save folder in Settings.')
  return `${base} (edited)`
}

/** "12:34.5" style times in FFmpeg's log ("time=00:12:34.56"). */
function lastLoggedTime(text: string): number | null {
  const all = [...text.matchAll(/time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/g)]
  const m = all[all.length - 1]
  if (!m) return null
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

/**
 * Makes "<name> (edited).mp4" from the kept parts. `canStart` is asked first (a recording being saved must not
 * be slowed down). Progress goes to `onProgress`. Rejects with FfmpegCancelled when cancelled.
 */
export async function exportEdit(
  fileName: unknown,
  rawSegments: unknown,
  onProgress: (p: ExportProgress) => void
): Promise<LibraryItem> {
  if (active) throw new Error('An edited video is already being saved. Wait for it to finish, or cancel it.')
  // Taken at once (before anything is awaited), so a second request at the same moment is refused.
  const controller = new AbortController()
  active = { fileName: String(fileName), controller }
  const workDir = inProgressDir()
  const stamp = `${Date.now()}-${process.pid}`
  const temp = join(workDir, `edit-${stamp}.export.mp4`)
  const script = join(workDir, `edit-${stamp}.export.txt`)
  try {
    const source = recordingPath(fileName)
    const item = await itemFor(fileName as string)
    if (!item) throw new Error('That recording is no longer in the folder.')
    if (!(await looksLikeMp4(source))) throw new Error('This file is not a video SlimCap can edit.')
    const base = editedBase(item.fileName, recordingsDir())
    await ensureRecordingDirs()
    onProgress({ fileName: item.fileName, fraction: 0, phase: 'preparing' })
    // What is in the file: length (to check the edit against), frame rate, and whether there is sound.
    const { stderr } = await runFfmpeg(['-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-f', 'mov', '-i', source], {
      signal: controller.signal
    })
    const info = parseMediaInfo(stderr)
    if (info.width === 0) throw new Error('This file has no picture SlimCap can read.')
    const frameRate = Math.min(60, Math.max(10, Math.round(info.frameRate || 30)))
    const segments = snapToFrames(cleanSegments(rawSegments, info.durationSec), frameRate)
    const total = segments.reduce((sum, s) => sum + (s.end - s.start), 0)
    if (total < MIN_LENGTH_SEC) throw new Error('The edited video would be empty. Keep at least a moment of it.')

    // Skip the trimmed-off start without decoding it: jump to a whole second (a frame boundary at any frame
    // rate) a few seconds before the first kept part, and count every time from there.
    const seek = Math.max(0, Math.floor(segments[0]!.start) - 5)
    const shifted = segments.map((s) => ({ start: s.start - seek, end: s.end - seek }))
    const length = (info.durationSec > 0 ? info.durationSec : segments[segments.length - 1]!.end) - seek

    // The filter goes in a file: with many cuts it would be longer than Windows allows on a command line.
    await writeFile(script, buildFilter(shifted, frameRate, info.hasAudio, length))
    const high = getSettings().quality === 'high'
    const args = [
      '-hide_banner',
      '-nostdin',
      '-y',
      '-protocol_whitelist',
      'file',
      '-f',
      'mov',
      ...(seek > 0 ? ['-ss', String(seek)] : []),
      '-i',
      source,
      '-filter_complex_script',
      script,
      '-map',
      '[vo]',
      ...(info.hasAudio ? ['-map', '[ao]', '-c:a', 'aac', '-b:a', '192k'] : []),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      high ? '18' : '20',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      temp
    ]

    let lastSent = 0
    let finishing = false
    const { code, stderr: log } = await runFfmpeg(args, {
      signal: controller.signal,
      onStderr: (text) => {
        if (finishing) return
        if (/Starting second pass/.test(text)) {
          finishing = true
          onProgress({ fileName: item.fileName, fraction: 1, phase: 'finishing' })
          return
        }
        const sec = lastLoggedTime(text)
        const now = Date.now()
        if (sec === null || now - lastSent < 200) return
        lastSent = now
        onProgress({ fileName: item.fileName, fraction: Math.min(0.99, Math.max(0, sec / total)), phase: 'encoding' })
      }
    })
    if (code !== 0) {
      const tail = log.trim().split(/\r?\n/).slice(-3).join(' | ')
      throw new Error(`The edited video could not be made (FFmpeg code ${code}): ${tail}`)
    }
    if (controller.signal.aborted) throw new FfmpegCancelled()
    // FFmpeg can finish "successfully" with no picture at all; never save such a file.
    const frames = [...log.matchAll(/frame=\s*(\d+)/g)].pop()?.[1]
    const check = parseMediaInfo((await runFfmpeg(['-hide_banner', '-nostdin', '-i', temp], { signal: controller.signal })).stderr)
    if (frames === '0' || check.width === 0 || check.durationSec <= 0) {
      throw new Error('The edited video came out empty, so it was not saved. Please tell the developer which recording this was.')
    }

    // Next to the original, under a name no other file has.
    const finalName = await freeName(recordingsDir(), base)
    await rename(temp, join(recordingsDir(), finalName))
    const saved = await itemFor(finalName)
    if (!saved) throw new Error('The edited video was saved but could not be found afterwards.')
    return saved
  } finally {
    await rm(temp, { force: true }).catch(() => undefined)
    await rm(script, { force: true }).catch(() => undefined)
    active = null
    settledWaiters.splice(0).forEach((r) => r())
  }
}

/** Removes half-made edited videos left behind when SlimCap was closed in the middle of saving one. */
export async function removeStaleExports(): Promise<void> {
  if (active) return
  const dir = inProgressDir()
  const entries = await readdir(dir).catch(() => [] as string[])
  await Promise.all(
    entries
      .filter((f) => /^edit-[\w-]+\.export\.(mp4|txt)$/.test(f))
      .map(async (f) => {
        const st = await stat(join(dir, f)).catch(() => null)
        if (st && !active) await rm(join(dir, f), { force: true }).catch(() => undefined)
      })
  )
}
