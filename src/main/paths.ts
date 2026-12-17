import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { getSettings } from './settings'

export function defaultRecordingsDir(): string {
  return join(app.getPath('videos'), 'SlimCap')
}

/** Where finished recordings go: the folder chosen in Settings, else Videos\SlimCap (Windows) or Movies/SlimCap (Mac). */
export function recordingsDir(): string {
  return getSettings().saveFolder || defaultRecordingsDir()
}

/** Recordings being written right now (and any left behind by a crash). Same drive as the finished files. */
export function inProgressDir(): string {
  return join(recordingsDir(), '.in-progress')
}

/** The built window pages (inside app.asar when installed). */
export function rendererDir(): string {
  return join(__dirname, '../renderer')
}

export function preloadPath(): string {
  return join(__dirname, '../preload/index.js')
}

const hidden = new Set<string>()

export async function ensureRecordingDirs(): Promise<void> {
  const dir = inProgressDir()
  await mkdir(dir, { recursive: true })
  if (!hidden.has(dir) && process.platform === 'win32') {
    // Hide the working folder in Explorer, like a dot-folder on Mac. Failure is harmless.
    execFile('attrib', ['+h', dir], { windowsHide: true }, () => undefined)
  }
  hidden.add(dir)
}
