# Developer test tool: closes SlimCap's main window the way its X button does (sends WM_CLOSE).
# Usage: scripts\close-window.ps1 [-ProcessName electron]   (use SlimCap for the installed app)
param([string]$ProcessName = 'electron')
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class WinClose {
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
}
'@
$p = Get-Process $ProcessName -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq 'SlimCap' } | Select-Object -First 1
if (-not $p) { "no SlimCap window found"; exit 1 }
[void][WinClose]::PostMessage($p.MainWindowHandle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
"close sent"
