import { desktopCapturer, screen } from 'electron'
import type { CaptureSource } from '../shared/api'

/**
 * desktopCapturer can hang (seen on macOS while its permission prompt is open or after a permission change),
 * which would leave "Looking for screens…" up forever. Give up after a while with an explanation.
 */
function getSources(options: Electron.SourcesOptions): Promise<Electron.DesktopCapturerSource[]> {
  let timer: NodeJS.Timeout | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          process.platform === 'darwin'
            ? 'The screens could not be listed. If macOS asked for Screen Recording access, allow it, then quit and reopen SlimCap.'
            : 'The screens could not be listed. Try Refresh.'
        )
      )
    }, 20_000)
  })
  return Promise.race([desktopCapturer.getSources(options), timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/** Names from the last listing, so a recording can be labelled with what the user picked. */
const lastNames = new Map<string, string>()

/**
 * Every display and app window that can be recorded, with a thumbnail.
 * Displays come first, the main display at the top, then left to right.
 */
export async function listSources(excludeIds: string[]): Promise<CaptureSource[]> {
  const sources = await getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 480, height: 480 },
    fetchWindowIcons: false
  })
  const displays = screen.getAllDisplays()
  const primaryId = screen.getPrimaryDisplay().id

  const screens = sources
    .filter((s) => s.id.startsWith('screen:'))
    .map((s) => ({ s, d: displays.find((d) => String(d.id) === s.display_id) }))
    .sort((a, b) => {
      const ap = a.d?.id === primaryId ? 0 : 1
      const bp = b.d?.id === primaryId ? 0 : 1
      return ap - bp || (a.d?.bounds.x ?? 0) - (b.d?.bounds.x ?? 0)
    })
    .map(({ s, d }, i): CaptureSource => {
      const width = d ? Math.round(d.bounds.width * d.scaleFactor) : undefined
      const height = d ? Math.round(d.bounds.height * d.scaleFactor) : undefined
      const isPrimary = d?.id === primaryId
      return {
        id: s.id,
        kind: 'screen',
        name: `Display ${i + 1}${isPrimary ? ' (main)' : ''}`,
        thumbnail: toDataUrl(s.thumbnail),
        width,
        height,
        isPrimary
      }
    })

  const windows = sources
    .filter((s) => s.id.startsWith('window:') && !excludeIds.includes(s.id))
    .filter((s) => s.name.trim() !== '' && !s.thumbnail.isEmpty())
    .map(
      (s): CaptureSource => ({
        id: s.id,
        kind: 'window',
        name: s.name,
        thumbnail: toDataUrl(s.thumbnail)
      })
    )

  lastNames.clear()
  for (const s of [...screens, ...windows]) lastNames.set(s.id, s.name)
  return [...screens, ...windows]
}

function toDataUrl(image: Electron.NativeImage): string {
  return `data:image/jpeg;base64,${image.toJPEG(75).toString('base64')}`
}

export interface FoundSource {
  id: string
  name: string
  /** Screens only: Electron's display id, to place the countdown and control bar on that display. */
  displayId?: string
}

/** Confirms the source still exists (a window may have closed) and returns its id and name. */
export async function findSource(id: string): Promise<FoundSource | null> {
  const type = id.startsWith('screen:') ? 'screen' : 'window'
  const sources = await getSources({ types: [type], thumbnailSize: { width: 0, height: 0 } })
  const found = sources.find((s) => s.id === id)
  if (!found) return null
  return {
    id: found.id,
    name: lastNames.get(id) ?? (type === 'screen' ? 'Display' : found.name),
    ...(found.display_id ? { displayId: found.display_id } : {})
  }
}
