import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { app, shell } from 'electron'
import type { LibraryDetails, LibraryItem, TimelineStrip } from '../shared/api'
import { makeThumbnail, runFfmpeg } from './ffmpeg'
import { mediaUrl } from './protocol'
import { recordingsDir } from './paths'

// The Library: the finished recordings in the save folder (MP4 files sitting directly in it).
// Pictures and lengths come from FFmpeg, which takes a moment per file, so they are kept in a small
// cache in SlimCap's own data folder and only made again when a file changes.

// ---- which files ----

/** Characters that separate folders: \\ and / on Windows; only / on a Mac, where \\ is allowed in a name. */
const SEPARATOR = process.platform === 'win32' ? /[\\/]/ : /\//

/** The full path of a recording, or an error unless `fileName` is an MP4 sitting directly in the recordings folder. */
export function recordingPath(fileName: unknown): string {
  if (
    typeof fileName !== 'string' ||
    fileName.length === 0 ||
    fileName.length > 255 ||
    SEPARATOR.test(fileName) ||
    fileName.startsWith('.') ||
    extname(fileName).toLowerCase() !== '.mp4'
  ) {
    throw new Error('Not a SlimCap recording')
  }
  const root = resolve(recordingsDir())
  const full = resolve(root, fileName)
  const r = relative(root, full)
  if (!r || r.startsWith('..') || isAbsolute(r) || SEPARATOR.test(r)) throw new Error('Not a SlimCap recording')
  return full
}

export async function itemFor(fileName: string): Promise<LibraryItem | null> {
  const filePath = recordingPath(fileName)
  try {
    const st = await stat(filePath)
    if (!st.isFile()) return null
    return { fileName, filePath, mediaUrl: mediaUrl(fileName), sizeBytes: st.size, modifiedMs: st.mtimeMs }
  } catch {
    return null
  }
}

export async function listRecordings(): Promise<LibraryItem[]> {
  let names: string[]
  try {
    const entries = await readdir(recordingsDir(), { withFileTypes: true })
    names = entries
      .filter((e) => e.isFile() && !e.name.startsWith('.') && extname(e.name).toLowerCase() === '.mp4')
      .map((e) => e.name)
  } catch (err) {
    // No folder yet: nothing recorded so far. But if the place it should be in is gone too (an unplugged USB
    // stick or network drive), say so instead of showing an empty library.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      const parentThere = await access(dirname(recordingsDir())).then(
        () => true,
        () => false
      )
      if (parentThere) return []
    }
    throw new Error(
      'The save folder can\u2019t be opened right now. If it is on a USB drive or a network folder, check that it is connected.'
    )
  }
  const items = (await Promise.all(names.map((n) => itemFor(n).catch(() => null)))).filter(
    (i): i is LibraryItem => i !== null
  )
  items.sort((a, b) => b.modifiedMs - a.modifiedMs || a.fileName.localeCompare(b.fileName))
  void pruneCache(items)
  return items
}

// ---- pictures and lengths ----

function cacheDir(): string {
  return join(app.getPath('userData'), 'library-cache')
}

/** Same file, same size, same last change: same picture. A changed or replaced file gets a new one. */
function cacheKey(item: LibraryItem): string {
  return createHash('sha1').update(`${item.filePath}|${item.sizeBytes}|${item.modifiedMs}`).digest('hex')
}

interface CachedInfo {
  durationSec: number
  width: number
  height: number
  hasThumbnail: boolean
}

/** At most two FFmpeg runs at a time for pictures, so a big library does not swamp the computer. */
const MAX_JOBS = 2
let runningJobs = 0
const waiting: Array<() => void> = []

async function withJobSlot<T>(work: () => Promise<T>): Promise<T> {
  if (runningJobs >= MAX_JOBS) await new Promise<void>((r) => waiting.push(r))
  runningJobs++
  try {
    return await work()
  } finally {
    runningJobs--
    waiting.shift()?.()
  }
}

/** Requests already under way, so asking twice for the same file runs FFmpeg once. */
const inFlight = new Map<string, Promise<LibraryDetails>>()

async function readCached(key: string): Promise<LibraryDetails | null> {
  try {
    const info = JSON.parse(await readFile(join(cacheDir(), `${key}.json`), 'utf8')) as CachedInfo
    if (typeof info.durationSec !== 'number' || typeof info.width !== 'number' || typeof info.height !== 'number') return null
    let thumbnail: string | null = null
    if (info.hasThumbnail) {
      const jpg = await readFile(join(cacheDir(), `${key}.jpg`))
      thumbnail = `data:image/jpeg;base64,${jpg.toString('base64')}`
    }
    return { thumbnail, durationSec: info.durationSec, width: info.width, height: info.height }
  } catch {
    return null
  }
}

/** True when the file starts like an MP4 ("ftyp" at byte 4). Anything else is not handed to FFmpeg at all. */
export async function looksLikeMp4(file: string): Promise<boolean> {
  const handle = await open(file, 'r').catch(() => null)
  if (!handle) return false
  try {
    const head = Buffer.alloc(12)
    const { bytesRead } = await handle.read(head, 0, 12, 0)
    return bytesRead >= 8 && head.toString('latin1', 4, 8) === 'ftyp'
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function makeDetails(item: LibraryItem, key: string): Promise<LibraryDetails> {
  if (!(await looksLikeMp4(item.filePath))) return { thumbnail: null, durationSec: 0, width: 0, height: 0 }
  const dir = cacheDir()
  await mkdir(dir, { recursive: true })
  // Written under temporary names and renamed, so a half-written picture is never read back.
  const tempJpg = join(dir, `${key}.${process.pid}.tmp.jpg`)
  try {
    // A second in, past any fade-in; very short clips get their first frame instead.
    let result = await makeThumbnail(item.filePath, tempJpg, 1)
    if (!result.ok) result = await makeThumbnail(item.filePath, tempJpg, 0)
    const hasThumbnail = result.ok && (await access(tempJpg).then(() => true, () => false))
    const info: CachedInfo = {
      durationSec: result.info.durationSec,
      width: result.info.width,
      height: result.info.height,
      hasThumbnail
    }
    let thumbnail: string | null = null
    if (hasThumbnail) {
      const jpg = await readFile(tempJpg)
      thumbnail = `data:image/jpeg;base64,${jpg.toString('base64')}`
      await rename(tempJpg, join(dir, `${key}.jpg`))
    }
    // Only remember files FFmpeg could read; an unreadable one is tried again next time.
    if (hasThumbnail || info.durationSec > 0) {
      const tempJson = join(dir, `${key}.${process.pid}.tmp.json`)
      await writeFile(tempJson, JSON.stringify(info))
      await rename(tempJson, join(dir, `${key}.json`))
    }
    return { thumbnail, durationSec: info.durationSec, width: info.width, height: info.height }
  } finally {
    await rm(tempJpg, { force: true }).catch(() => undefined)
  }
}

export async function getRecordingDetails(fileName: unknown): Promise<LibraryDetails> {
  recordingPath(fileName)
  const item = await itemFor(fileName as string)
  if (!item) throw new Error('That recording is no longer in the folder.')
  const key = cacheKey(item)
  const pending = inFlight.get(key)
  if (pending) return pending
  const job = (async () => {
    const cached = await readCached(key)
    if (cached) return cached
    return withJobSlot(() => makeDetails(item, key))
  })()
  inFlight.set(key, job)
  try {
    return await job
  } finally {
    inFlight.delete(key)
  }
}

// ---- timeline pictures for the editor ----

/** How many pictures the editor's timeline gets; it repeats the nearest one when zoomed in. */
const STRIP_COUNT = 48
const stripInFlight = new Map<string, Promise<TimelineStrip>>()

async function makeStrip(item: LibraryItem, key: string): Promise<TimelineStrip> {
  if (!(await looksLikeMp4(item.filePath))) return { images: [], durationSec: 0 }
  const details = await getRecordingDetails(item.fileName)
  const duration = details.durationSec
  if (!(duration > 0)) return { images: [], durationSec: 0 }
  const dir = cacheDir()
  await mkdir(dir, { recursive: true })
  const stem = join(dir, `${key}.${process.pid}.tmp.strip`)
  // FFmpeg runs of 8 pictures each, two at a time: the file is opened once per picture, each time jumping straight
  // to the nearest full frame before that moment (fast, even in a long recording), and each picture goes to its own
  // small file. Two decoding threads per picture keep it quick while memory stays well under a gigabyte (all 48
  // at once with default threads took about 10 GB for a 1440p recording).
  const BATCH = 8
  const runBatch = (from: number): Promise<unknown> => {
    const inputs: string[] = []
    const outputs: string[] = []
    for (let i = from; i < Math.min(STRIP_COUNT, from + BATCH); i++) {
      const t = ((i + 0.5) * duration) / STRIP_COUNT
      inputs.push('-threads', '2', '-noaccurate_seek', '-protocol_whitelist', 'file', '-f', 'mov', '-ss', t.toFixed(3), '-i', item.filePath)
      outputs.push('-map', `${i - from}:v:0`, '-frames:v', '1', '-vf', 'scale=-2:90', '-q:v', '6', '-f', 'image2', `${stem}-${i}.jpg`)
    }
    return runFfmpeg(['-hide_banner', '-nostdin', '-y', ...inputs, ...outputs])
  }
  try {
    await withJobSlot(async () => {
      for (let from = 0; from < STRIP_COUNT; from += 2 * BATCH) {
        await Promise.all([runBatch(from), ...(from + BATCH < STRIP_COUNT ? [runBatch(from + BATCH)] : [])])
      }
    })
    const images: string[] = []
    let last: string | null = null
    const found: Array<string | null> = []
    for (let i = 0; i < STRIP_COUNT; i++) {
      const jpg = await readFile(`${stem}-${i}.jpg`).catch(() => null)
      found.push(jpg && jpg.length > 0 ? `data:image/jpeg;base64,${jpg.toString('base64')}` : null)
    }
    // A moment with no picture (e.g. a still window at the very end) borrows its neighbour's.
    for (const img of found) {
      if (img) last = img
      images.push(img ?? last ?? '')
    }
    const firstReal = found.find((x) => x) ?? ''
    for (let i = 0; i < images.length && !images[i]; i++) images[i] = firstReal
    const strip: TimelineStrip = firstReal ? { images, durationSec: duration } : { images: [], durationSec: duration }
    if (firstReal) {
      const temp = join(dir, `${key}.${process.pid}.tmp.json`)
      await writeFile(temp, JSON.stringify(strip))
      await rename(temp, join(dir, `${key}.strip.json`))
    }
    return strip
  } finally {
    await Promise.all(
      Array.from({ length: STRIP_COUNT }, (_, i) => rm(`${stem}-${i}.jpg`, { force: true }).catch(() => undefined))
    )
  }
}

/** Pictures along the whole recording, for the editor's timeline (made once per file, then cached). */
export async function getTimelineStrip(fileName: unknown): Promise<TimelineStrip> {
  recordingPath(fileName)
  const item = await itemFor(fileName as string)
  if (!item) throw new Error('That recording is no longer in the folder.')
  const key = cacheKey(item)
  const pending = stripInFlight.get(key)
  if (pending) return pending
  const job = (async () => {
    try {
      const cached = JSON.parse(await readFile(join(cacheDir(), `${key}.strip.json`), 'utf8')) as TimelineStrip
      if (Array.isArray(cached.images) && typeof cached.durationSec === 'number') return cached
    } catch {
      /* not made yet */
    }
    return makeStrip(item, key)
  })()
  stripInFlight.set(key, job)
  try {
    return await job
  } finally {
    stripInFlight.delete(key)
  }
}

/** Removes pictures of files that are no longer in the folder (deleted, renamed or changed elsewhere). */
let pruning = false
async function pruneCache(items: LibraryItem[]): Promise<void> {
  if (pruning) return
  pruning = true
  try {
    const keep = new Set(items.map(cacheKey))
    for (const key of inFlight.keys()) keep.add(key)
    for (const key of stripInFlight.keys()) keep.add(key)
    const files = await readdir(cacheDir()).catch(() => [] as string[])
    await Promise.all(
      files.map(async (f) => {
        const key = f.split('.')[0]
        // Temporary files of a run under way are left alone; old ones from a crash go.
        if (f.includes('.tmp.')) {
          const st = await stat(join(cacheDir(), f)).catch(() => null)
          if (!st || Date.now() - st.mtimeMs < 10 * 60_000) return
        } else if (keep.has(key)) {
          return
        }
        await rm(join(cacheDir(), f), { force: true }).catch(() => undefined)
      })
    )
  } finally {
    pruning = false
  }
}

// ---- rename, delete, copy ----

const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i
const MAX_NAME = 150

/** Checks a new name typed by the user and returns the file name it becomes, or throws a plain explanation. */
export function cleanNewName(input: unknown): string {
  if (typeof input !== 'string') throw new Error('Type a name.')
  let name = input.trim()
  if (name.toLowerCase().endsWith('.mp4')) name = name.slice(0, -4)
  // Windows drops dots and spaces at the end of a name, which would make the file hard to find.
  name = name.replace(/[. ]+$/, '').trim()
  if (!name) throw new Error('Type a name.')
  if (FORBIDDEN.test(name)) throw new Error('A name can\u2019t contain any of these: \\ / : * ? " < > |')
  if (name.startsWith('.')) throw new Error('A name can\u2019t start with a dot.')
  if (RESERVED.test(name)) throw new Error(`"${name}" is a name Windows keeps for itself. Pick another one.`)
  if (name.length > MAX_NAME) throw new Error(`Keep the name under ${MAX_NAME} characters.`)
  return `${name}.mp4`
}

/** Virus scanners and the search indexer often hold a new file for a moment; try again a few times first. */
async function retryBusy(work: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (attempt >= 4 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw err
      await new Promise((r) => setTimeout(r, 250))
    }
  }
}

/** Windows programs (Explorer, the Recycle Bin, many players) cannot handle a full path over 259 characters. */
const WINDOWS_MAX_PATH = 259
/** macOS allows 255 bytes per name; letters like é or ✓ take more than one. */
const MAC_MAX_NAME_BYTES = 255

export async function renameRecording(fileName: unknown, newName: unknown): Promise<LibraryItem> {
  const from = recordingPath(fileName)
  const target = cleanNewName(newName)
  const to = recordingPath(target)
  const before = await itemFor(fileName as string)
  if (!before) throw new Error('That recording is no longer in the folder.')
  if (target === fileName) return before
  const tooLong = (): Error => new Error('That name is too long for this folder. Try a shorter one.')
  if (process.platform === 'win32' && to.length > WINDOWS_MAX_PATH) {
    const room = WINDOWS_MAX_PATH - join(recordingsDir(), '.mp4').length
    throw room > 0 ? new Error(`That name is too long for this folder. Keep it under ${room} characters.`) : tooLong()
  }
  if (Buffer.byteLength(target, 'utf8') > MAC_MAX_NAME_BYTES) throw tooLong()

  // Never replace another file. A name that exists is only allowed when it differs only in capital letters
  // and is provably this very file (what that looks like on drives that ignore capitals: most Windows and Mac
  // drives). Some network drives report no file number (0); there, an existing name is always refused.
  const existing = await stat(to, { bigint: true }).catch(() => null)
  if (existing) {
    const self = await stat(from, { bigint: true })
    const fold = (n: string): string => n.normalize('NFC').toLowerCase()
    const caseOnly = fold(target) === fold(fileName as string)
    const sameFile = existing.ino !== 0n && existing.dev === self.dev && existing.ino === self.ino
    if (!caseOnly || !sameFile) {
      throw new Error(`There is already a recording called "${target.slice(0, -4)}".`)
    }
  }
  const explain = (err: unknown): Error => {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
      return new Error(
        'SlimCap is not allowed to rename it right now. It may be open in another program; close it there and try again.'
      )
    }
    if (code === 'ENAMETOOLONG') return tooLong()
    return new Error(`Could not rename it: ${(err as Error).message}`)
  }
  try {
    if (existing) {
      // Capital letters only: go through a temporary name, so the last step can never land on another file.
      // The temporary name is a normal, visible MP4, so even if both steps back fail the recording stays in
      // the Library (as "... (renaming)") and is never lost.
      const temp = join(dirname(from), `${(fileName as string).slice(0, -4)} (renaming ${process.pid}).mp4`)
      await retryBusy(() => rename(from, temp))
      try {
        await retryBusy(() => rename(temp, to))
      } catch (err) {
        await retryBusy(() => rename(temp, from)).catch(() => undefined)
        throw err
      }
    } else {
      await retryBusy(() => rename(from, to))
    }
  } catch (err) {
    throw explain(err)
  }
  const after = await itemFor(target)
  if (!after) throw new Error('The recording was renamed, but could not be found afterwards.')
  // Keep its picture: same file, new name.
  const oldKey = cacheKey(before)
  const newKey = cacheKey(after)
  if (oldKey !== newKey) {
    for (const ext of ['.json', '.jpg', '.strip.json']) {
      await rename(join(cacheDir(), oldKey + ext), join(cacheDir(), newKey + ext)).catch(() => undefined)
    }
  }
  return after
}

export async function deleteRecording(fileName: unknown): Promise<void> {
  const file = recordingPath(fileName)
  const item = await itemFor(fileName as string)
  if (!item) return // Already gone.
  try {
    await shell.trashItem(file)
  } catch (err) {
    const bin = process.platform === 'darwin' ? 'Trash' : 'Recycle Bin'
    // Never deleted for good without asking: some drives (network folders, USB sticks) have no bin.
    throw new Error(
      `Could not move it to the ${bin}. It may be open in another program, or this drive has no ${bin}. (${(err as Error).message})`
    )
  }
}

const COPY_TIMEOUT_MS = 15_000

function run(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, { windowsHide: true, timeout: COPY_TIMEOUT_MS, env }, (err, _stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().split(/\r?\n/)[0]))
      else resolvePromise()
    })
  })
}

/** Puts the file itself (not its name) on the clipboard, like Copy in Explorer or Finder. */
export async function copyRecording(fileName: unknown): Promise<void> {
  const file = recordingPath(fileName)
  if (!(await itemFor(fileName as string))) throw new Error('That recording is no longer in the folder.')
  try {
    if (process.platform === 'win32') {
      // Windows PowerShell's Set-Clipboard puts a real file on the clipboard. The path goes in through an
      // environment variable, so no character in a file name can be read as a command.
      const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      await run(
        ps,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'Set-Clipboard -LiteralPath $env:SLIMCAP_COPY_FILE'],
        { ...process.env, SLIMCAP_COPY_FILE: file }
      )
    } else if (process.platform === 'darwin') {
      // The path is handed over as an argument, never as part of the script.
      await run('/usr/bin/osascript', [
        '-e',
        'on run argv',
        '-e',
        'set the clipboard to (POSIX file (item 1 of argv))',
        '-e',
        'end run',
        file
      ])
    } else {
      throw new Error('not available on this system')
    }
  } catch (err) {
    throw new Error(`Could not copy the file: ${(err as Error).message}`)
  }
}
