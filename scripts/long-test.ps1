# Developer test tool: a long recording through a running dev copy of SlimCap, with memory sampling
# and the flash-and-beep sync clip played near the start and near the end.
param(
  [int]$Minutes = 30,
  [string]$Source = 'screen:0:0',
  [Parameter(Mandatory = $true)][string]$SyncClip,
  [int]$Left = 60,
  [int]$Top = 60,
  [int]$Port = 9333
)
$cdp = Join-Path $PSScriptRoot 'cdp.mjs'

function Get-SlimCapMemoryMB {
  $procs = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*Cap Alternative*' -and $_.Name -eq 'electron.exe' }
  $ids = $procs.ProcessId
  $total = (Get-Process -Id $ids -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum
  $max = (Get-Process -Id $ids -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Maximum).Maximum
  '{0} MB total, largest process {1} MB, {2} processes' -f [math]::Round($total / 1MB), [math]::Round($max / 1MB), @($ids).Count
}

function Play-Clip { & ffplay -hide_banner -loglevel error -autoexit -noborder -alwaysontop -left $Left -top $Top -x 800 -y 600 $SyncClip }

"start $(Get-Date -Format T): $(Get-SlimCapMemoryMB)"
node $cdp $Port index "await window.slimcap.startRecording({sourceId:'$Source', micDeviceId:'', systemAudio:true}), 'started'" 2>$null
$t0 = Get-Date
Start-Sleep 3
Play-Clip

$end = $t0.AddMinutes($Minutes)
$clipAt = $end.AddSeconds(-20)
$nextSample = (Get-Date).AddMinutes(1)
while ((Get-Date) -lt $clipAt) {
  Start-Sleep 5
  if ((Get-Date) -ge $nextSample) {
    $st = node $cdp $Port index "(s => s.status + ' ' + Math.round((s.bytes||0)/1048576) + ' MB')(await window.slimcap.getRecordingState())" 2>$null
    "{0:N1} min: {1} | {2}" -f ((Get-Date) - $t0).TotalMinutes, $st, (Get-SlimCapMemoryMB)
    $nextSample = $nextSample.AddMinutes(1)
  }
}
Play-Clip
while ((Get-Date) -lt $end) { Start-Sleep 1 }

$stopAt = Get-Date
node $cdp $Port index "await window.slimcap.stopRecording(), 'stop sent'" 2>$null
for ($i = 0; $i -lt 600; $i++) {
  Start-Sleep 1
  $s = node $cdp $Port index "JSON.stringify(await window.slimcap.getRecordingState())" 2>$null
  if ($s -notmatch '"status":"(finishing|recording|starting)"') { break }
}
"saved {0:N1} s after stop: $s" -f ((Get-Date) - $stopAt).TotalSeconds
"end $(Get-Date -Format T): $(Get-SlimCapMemoryMB)"
