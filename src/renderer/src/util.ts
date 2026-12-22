import { useEffect, useState } from 'react'

// Small helpers shared by SlimCap's main window screens.

export function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(sec).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/** The plain message of an error from the main process, without Electron's technical prefix. */
export function cleanError(err: unknown): string {
  return String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

/** Shows a short note ("Copied") or an error for a few seconds. */
export function useFlash(): [string | null, boolean, (text: string, isError?: boolean) => void] {
  const [flash, setFlash] = useState<{ text: string; error: boolean } | null>(null)
  useEffect(() => {
    if (!flash) return
    const t = setTimeout(() => setFlash(null), flash.error ? 8000 : 2500)
    return () => clearTimeout(t)
  }, [flash])
  return [flash?.text ?? null, flash?.error ?? false, (text, isError = false) => setFlash({ text, error: isError })]
}

/** "Delete" asks for a second click within 3 seconds. */
export function useConfirm(): [boolean, (on: boolean) => void] {
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    if (!confirm) return
    const t = setTimeout(() => setConfirm(false), 3000)
    return () => clearTimeout(t)
  }, [confirm])
  return [confirm, setConfirm]
}
