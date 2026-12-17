import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'

/** Where finished recordings go: Videos\SlimCap on Windows, Movies/SlimCap on Mac. */
export function recordingsDir(): string {
  return join(app.getPath('videos'), 'SlimCap')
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

let ensured = false

export async function ensureRecordingDirs(): Promise<void> {
  await mkdir(inProgressDir(), { recursive: true })
  if (!ensured && process.platform === 'win32') {
    // Hide the working folder in Explorer, like a dot-folder on Mac. Failure is harmless.
    execFile('attrib', ['+h', inProgressDir()], { windowsHide: true }, () => undefined)
  }
  ensured = true
}
