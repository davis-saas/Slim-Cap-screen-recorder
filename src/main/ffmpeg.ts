import { spawn, type ChildProcess } from 'node:child_process'
import ffmpegStatic from 'ffmpeg-static'

/**
 * Path to the FFmpeg program that ships with SlimCap.
 * In the installed app it sits in app.asar.unpacked, because programs cannot run from inside app.asar.
 */
export function ffmpegPath(): string {
  if (!ffmpegStatic) throw new Error('FFmpeg is missing from this copy of SlimCap')
  return ffmpegStatic.replace(`app.asar${pathSep()}`, `app.asar.unpacked${pathSep()}`)
}

function pathSep(): string {
  return process.platform === 'win32' ? '\\' : '/'
}

interface RunResult {
  code: number | null
  stderr: string
}

export interface RunOptions {
  /** Called with each piece of FFmpeg's log as it arrives (used for progress). */
  onStderr?: (text: string) => void
  /** Stops FFmpeg; the run then fails with FfmpegCancelled. */
  signal?: AbortSignal
}

/** The run was stopped on purpose (Cancel, or quitting). */
export class FfmpegCancelled extends Error {
  constructor() {
    super('Cancelled')
    this.name = 'FfmpegCancelled'
  }
}

/** FFmpeg prints progress about twice a second; this long without a word means it is stuck. */
const SILENCE_LIMIT_MS = 90_000

const running = new Set<ChildProcess>()

/** Stops every FFmpeg SlimCap started (used when quitting gives up waiting). */
export function killAllFfmpeg(): void {
  for (const child of running) child.kill()
}

/** Runs FFmpeg (spawn, never fork: SlimCap's security settings block fork). Keeps the last 64 KB of its log. */
export function runFfmpeg(args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    if (options.signal?.aborted) {
      reject(new FfmpegCancelled())
      return
    }
    const child = spawn(ffmpegPath(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    running.add(child)
    let stderr = ''
    let stuck = false
    let cancelled = false
    const onAbort = (): void => {
      cancelled = true
      child.kill()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    let watchdog: NodeJS.Timeout | null = null
    const arm = (): void => {
      if (watchdog) clearTimeout(watchdog)
      watchdog = setTimeout(() => {
        stuck = true
        child.kill()
      }, SILENCE_LIMIT_MS)
    }
    arm()
    child.stderr.setEncoding('utf8')
    let secondPass = false
    child.stderr.on('data', (text: string) => {
      stderr = (stderr + text).slice(-65536)
      options.onStderr?.(text)
      // "faststart" then rewrites the whole file silently, which can take minutes for a long recording on a
      // slow drive; that is not a hang, so the watchdog stands down for it (quitting still has its own limit).
      if (!secondPass && /Starting second pass/.test(stderr.slice(-4096))) {
        secondPass = true
        if (watchdog) clearTimeout(watchdog)
        watchdog = null
      }
      if (!secondPass) arm()
    })
    const done = (): void => {
      if (watchdog) clearTimeout(watchdog)
      running.delete(child)
      options.signal?.removeEventListener('abort', onAbort)
    }
    child.on('error', (err) => {
      done()
      reject(err)
    })
    child.on('close', (code) => {
      done()
      if (cancelled) reject(new FfmpegCancelled())
      else if (stuck) reject(new Error('FFmpeg stopped responding while saving the file.'))
      else resolvePromise({ code, stderr })
    })
  })
}

/**
 * Turns the raw recording into a normal MP4.
 * H.264 video is copied as-is (fast); only the sound is converted to AAC so every player can read it.
 * Other video codecs are re-encoded to H.264.
 */
export async function finishToMp4(input: string, output: string, reencodeVideo: boolean): Promise<void> {
  // H.264 needs an even width and height; a recorded window can be any size, so trim one pixel if needed.
  const video = reencodeVideo
    ? ['-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p']
    : ['-c:v', 'copy']
  const args = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-fflags',
    '+genpts+discardcorrupt',
    '-i',
    input,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    ...video,
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    output
  ]
  const { code, stderr } = await runFfmpeg(args)
  if (code !== 0) {
    const tail = stderr.trim().split(/\r?\n/).slice(-4).join(' | ')
    throw new Error(`FFmpeg could not finish the file (code ${code}): ${tail}`)
  }
}

export interface MediaInfo {
  durationSec: number
  width: number
  height: number
  hasAudio: boolean
  /** The video's nominal frame rate ("tbr"), e.g. 30 or 60; 0 when unknown. */
  frameRate: number
}

/** Reads length, picture size and whether there is sound from FFmpeg's description of a file (its log). */
export function parseMediaInfo(stderr: string): MediaInfo {
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr)
  const v = /Stream #[^\n]*Video:[^\n]*?,\s(\d{2,5})x(\d{2,5})/.exec(stderr)
  return {
    durationSec: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
    width: v ? Number(v[1]) : 0,
    height: v ? Number(v[2]) : 0,
    hasAudio: /Stream #[^\n]*Audio:/.test(stderr),
    frameRate: Number(/Stream #[^\n]*Video:[^\n]*?([\d.]+)\s*tbr/.exec(stderr)?.[1] ?? 0) || 0
  }
}

/** Reads length, picture size and whether there is sound, from FFmpeg's description of the file. */
export async function probe(file: string): Promise<MediaInfo> {
  const { stderr } = await runFfmpeg(['-hide_banner', '-nostdin', '-i', file])
  return parseMediaInfo(stderr)
}

/**
 * Saves one frame of a video as a small JPEG (fitting in 480x270, never stretched) and reads the video's
 * length and size in the same run. Takes the frame at `atSec`; a video shorter than that gives no picture
 * (`ok` false), so the caller can try again at 0.
 */
export async function makeThumbnail(input: string, output: string, atSec: number): Promise<{ ok: boolean; info: MediaInfo }> {
  const { code, stderr } = await runFfmpeg([
    '-hide_banner',
    '-nostdin',
    '-y',
    // Read the file only as MP4, and only from disk: a file that merely ends in .mp4 is never treated as
    // some other format FFmpeg could guess from its contents.
    '-protocol_whitelist',
    'file',
    '-f',
    'mov',
    '-ss',
    String(atSec),
    '-i',
    input,
    '-frames:v',
    '1',
    '-vf',
    'scale=480:270:force_original_aspect_ratio=decrease',
    '-q:v',
    '5',
    '-f',
    'image2',
    output
  ])
  return { ok: code === 0 && !/Output file is empty|nothing was encoded/i.test(stderr), info: parseMediaInfo(stderr) }
}
