import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { protocol } from 'electron'
import { recordingsDir, rendererDir } from './paths'

// slimcap://app/...    SlimCap's own pages (the installed app's window content)
// slimcap://media/...  finished recordings in the recordings folder, for playback

const SCHEME = 'slimcap'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4'
}

/** Must run before the app is ready. */
export function registerScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true }
    }
  ])
}

export function mediaUrl(fileName: string): string {
  return `${SCHEME}://media/${encodeURIComponent(fileName)}`
}

/** Resolves `rel` inside `root`, or null if it would escape it. */
function insideRoot(root: string, rel: string): string | null {
  const full = resolve(root, rel)
  const r = relative(root, full)
  if (!r || r.startsWith('..') || isAbsolute(r)) return null
  return full
}

const notFound = (): Response => new Response('Not found', { status: 404 })

/** A malformed address (e.g. a stray %) must give "not found", not an error. */
function decodePath(path: string): string | null {
  try {
    return decodeURIComponent(path)
  } catch {
    return null
  }
}

async function serveApp(url: URL): Promise<Response> {
  const decoded = decodePath(url.pathname)
  if (decoded === null) return notFound()
  const rel = decoded.replace(/^\/+/, '') || 'index.html'
  const file = insideRoot(rendererDir(), rel)
  if (!file) return notFound()
  try {
    const body = await readFile(file)
    return new Response(body, {
      headers: { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream' }
    })
  } catch {
    return notFound()
  }
}

async function serveMedia(url: URL, request: Request): Promise<Response> {
  const name = decodePath(url.pathname.replace(/^\/+/, ''))
  // Only files sitting directly in the recordings folder, and only MP4s.
  // On a Mac \\ is an ordinary character in a file name; only / separates folders there.
  const separator = process.platform === 'win32' ? /[\\/]/ : /\//
  if (!name || separator.test(name) || extname(name).toLowerCase() !== '.mp4') return notFound()
  const file = insideRoot(recordingsDir(), name)
  if (!file) return notFound()

  let size: number
  try {
    const info = await stat(file)
    if (!info.isFile()) return notFound()
    size = info.size
  } catch {
    return notFound()
  }

  const base = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'no-store' }
  const range = request.headers.get('range')
  if (!range) {
    const body = Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>
    return new Response(body, { status: 200, headers: { ...base, 'content-length': String(size) } })
  }

  // Video players ask for byte ranges so they can jump around without reading the whole file.
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
  let start: number
  let end: number
  if (!m || (m[1] === '' && m[2] === '')) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } })
  }
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]))
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start >= size || start > end) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } })
  }
  const body = Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream<Uint8Array>
  return new Response(body, {
    status: 206,
    headers: { ...base, 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${size}` }
  })
}

/** Must run after the app is ready. */
export function handleScheme(): void {
  protocol.handle(SCHEME, async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
    const url = new URL(request.url)
    if (url.host === 'app') return serveApp(url)
    if (url.host === 'media') return serveMedia(url, request)
    return notFound()
  })
}
