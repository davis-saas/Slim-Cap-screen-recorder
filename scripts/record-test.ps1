# Developer test tool: makes one recording through a running dev copy of SlimCap (see scripts/cdp.mjs).
# Usage: scripts\record-test.ps1 -Source "screen:0:0" -Seconds 5 [-Mic "" | -NoMic] [-SystemAudio]
param(
  [Parameter(Mandatory = $true)][string]$Source,
  [int]$Seconds = 5,
  [string]$Mic = '',
  [switch]$NoMic,
  [switch]$SystemAudio,
  [int]$Port = 9333
)
$cdp = Join-Path $PSScriptRoot 'cdp.mjs'
$micJs = if ($NoMic) { 'null' } else { "'$Mic'" }
$sys = if ($SystemAudio) { 'true' } else { 'false' }
$r = node $cdp $Port index "await window.slimcap.startRecording({sourceId:'$Source', micDeviceId:$micJs, systemAudio:$sys}), 'started'" 2>&1
if ($LASTEXITCODE -ne 0) { "START FAILED: $r"; exit 1 }
Start-Sleep -Seconds $Seconds
node $cdp $Port index "await window.slimcap.stopRecording(), 'stopped'" 2>$null | Out-Null
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep 1
  $s = node $cdp $Port index "JSON.stringify(await window.slimcap.getRecordingState())" 2>$null
  if ($s -notmatch '"status":"(finishing|recording|starting|countdown)"') { break }
}
$s
node $cdp $Port index "await window.slimcap.resetRecordingState(), 'reset'" 2>$null | Out-Null
