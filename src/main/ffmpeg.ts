import { spawn } from 'node:child_process'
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

/** Runs FFmpeg (spawn, never fork: SlimCap's security settings block fork). Keeps the last 64 KB of its log. */
export function runFfmpeg(args: string[]): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(ffmpegPath(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text: string) => {
      stderr = (stderr + text).slice(-65536)
    })
    child.on('error', reject)
    child.on('close', (code) => resolvePromise({ code, stderr }))
  })
}

/**
 * Turns the raw recording into a normal MP4.
 * H.264 video is copied as-is (fast); only the sound is converted to AAC so every player can read it.
 * Other video codecs are re-encoded to H.264.
 */
export async function finishToMp4(input: string, output: string, reencodeVideo: boolean): Promise<void> {
  const video = reencodeVideo
    ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p']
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
}

/** Reads length, picture size and whether there is sound, from FFmpeg's description of the file. */
export async function probe(file: string): Promise<MediaInfo> {
  const { stderr } = await runFfmpeg(['-hide_banner', '-nostdin', '-i', file])
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr)
  const v = /Stream #[^\n]*Video:[^\n]*?,\s(\d{2,5})x(\d{2,5})/.exec(stderr)
  return {
    durationSec: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
    width: v ? Number(v[1]) : 0,
    height: v ? Number(v[2]) : 0,
    hasAudio: /Stream #[^\n]*Audio:/.test(stderr)
  }
}
