import { app, shell, type IpcMainInvokeEvent, type Session, type WebContents } from 'electron'

/** SlimCap's own private address for its pages, used in the installed app. */
export const APP_ORIGIN = 'slimcap://app'

const devUrl = !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined
const devOrigin = devUrl ? originOf(devUrl) : null

/** scheme://host for any URL. Node gives "null" as the origin of custom schemes, so build it by hand. */
export function originOf(url: string): string | null {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}`
  } catch {
    return null
  }
}

/** True only for SlimCap's own pages (and, while developing, the local dev server). */
export function isAppUrl(url: string | undefined | null): boolean {
  if (!url) return false
  const origin = originOf(url)
  return origin === APP_ORIGIN || (devOrigin !== null && origin === devOrigin)
}

export function pageUrl(page: 'index' | 'recorder' | 'panel'): string {
  const base = devUrl ? devUrl.replace(/\/?$/, '/') : `${APP_ORIGIN}/`
  return new URL(`${page}.html`, base).toString()
}

/**
 * Throws unless the request came from the top frame of one of SlimCap's own pages,
 * and, when `expected` is given, from that exact window.
 */
export function assertSender(event: IpcMainInvokeEvent, expected?: WebContents | null): void {
  const frame = event.senderFrame
  if (!frame || frame.parent !== null || !isAppUrl(frame.url)) {
    throw new Error('Request refused: unknown sender')
  }
  if (expected !== undefined && (expected === null || event.sender !== expected)) {
    throw new Error('Request refused: wrong window')
  }
}

const ALLOWED_PERMISSIONS = new Set(['media', 'display-capture', 'clipboard-sanitized-write', 'fullscreen'])

/** Camera, microphone and screen access only for SlimCap's own pages; everything else is refused. */
export function installPermissionRules(ses: Session): void {
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(ALLOWED_PERMISSIONS.has(permission) && isAppUrl(details.requestingUrl))
  })
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    return ALLOWED_PERMISSIONS.has(permission) && isAppUrl(requestingOrigin)
  })
}

/** Every window: no pop-ups (https links go to the normal browser), no navigating away, no embedded webviews. */
export function lockDownWebContents(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://')) void shell.openExternal(url)
      return { action: 'deny' }
    })
    contents.on('will-navigate', (event, url) => {
      if (url !== contents.getURL()) event.preventDefault()
    })
    contents.on('will-attach-webview', (event) => event.preventDefault())
  })
}
