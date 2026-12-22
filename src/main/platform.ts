import { release } from 'node:os'
import { shell, systemPreferences } from 'electron'
import type { MediaAccess, PrivacyKind } from '../shared/api'

// What differs between Windows and Mac: system permissions and computer-sound support.

export const isMac = process.platform === 'darwin'

/** The Darwin kernel version (macOS 14.2 = Darwin 23.2, macOS 15 = Darwin 24). */
function darwinVersion(): [number, number] {
  const [major, minor] = release().split('.').map((n) => Number(n) || 0)
  return [major ?? 0, minor ?? 0]
}

/**
 * Computer sound: Windows always; Mac from macOS 14.2 on, where Electron captures it through
 * the system's audio tap (it needs the "Screen & System Audio Recording" permission).
 */
export function systemAudioSupported(): boolean {
  if (process.platform === 'win32') return true
  if (!isMac) return false
  const [major, minor] = darwinVersion()
  return major > 23 || (major === 23 && minor >= 2)
}

/** Why computer sound is not available here, for the setup screen; null when it is. */
export function systemAudioNote(): string | null {
  if (systemAudioSupported()) return null
  return isMac ? 'Needs macOS 14.2 or newer' : 'Not available on this system'
}

/** Permission status from macOS. Windows has no such switches for desktop apps, so it is always 'granted'. */
export function mediaAccess(kind: PrivacyKind): MediaAccess {
  if (!isMac) return 'granted'
  const status = systemPreferences.getMediaAccessStatus(kind)
  return status === 'granted' || status === 'denied' || status === 'restricted' || status === 'not-determined'
    ? status
    : 'unknown'
}

/**
 * Asks macOS for microphone or camera access, showing its prompt the first time.
 * Resolves true when allowed. Screen access cannot be asked for this way: macOS asks on first capture.
 */
export async function askMediaAccess(kind: 'microphone' | 'camera'): Promise<boolean> {
  if (!isMac) return true
  if (mediaAccess(kind) === 'granted') return true
  try {
    return await systemPreferences.askForMediaAccess(kind)
  } catch {
    return false
  }
}

const PRIVACY_PANES: Record<PrivacyKind, string> = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  camera: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera'
}

/** Opens the right page of System Settings > Privacy & Security (Mac only; fixed addresses). */
export function openPrivacySettings(kind: PrivacyKind): void {
  if (isMac) void shell.openExternal(PRIVACY_PANES[kind])
}

/** The steps shown whenever macOS blocks screen recording. */
export const SCREEN_ACCESS_STEPS =
  'macOS is not letting SlimCap record the screen. Open System Settings > Privacy & Security > ' +
  'Screen & System Audio Recording and turn SlimCap on. If it is already on (this happens after installing a new ' +
  'version), select it, remove it with the minus button and add it again. Then quit and reopen SlimCap.'
