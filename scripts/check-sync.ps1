# Developer test tool: measures sound/picture sync in a recording of the flash-and-beep test clip.
# For every white flash it finds the nearest beep and reports how far apart they are (positive = sound late).
param([Parameter(Mandatory = $true)][string]$File)

$ffmpeg = node -e "process.stdout.write(require('ffmpeg-static'))"
$tmp = Join-Path $env:TEMP "slimcap-yavg.txt"

# Picture: average brightness per frame; a flash is a jump well above the running level.
& $ffmpeg -hide_banner -nostdin -loglevel error -i $File -map 0:v:0 -vf "signalstats,metadata=print:key=lavfi.signalstats.YAVG:file='$($tmp -replace '\\','/' -replace ':','\:')'" -f null - 2>&1 | Out-Null
$frames = @()
$t = $null
foreach ($line in Get-Content $tmp) {
  if ($line -match 'pts_time:([\d.]+)') { $t = [double]$Matches[1] }
  elseif ($line -match 'YAVG=([\d.]+)' -and $null -ne $t) { $frames += [pscustomobject]@{ t = $t; y = [double]$Matches[1] } }
}
Remove-Item $tmp -ErrorAction SilentlyContinue
$sorted = $frames.y | Sort-Object
$base = $sorted[[int]($sorted.Count / 2)]
$peak = $sorted[-1]
$threshold = $base + ($peak - $base) / 2
$flashes = @()
$prevAbove = $false
foreach ($f in $frames) {
  $above = $f.y -gt $threshold
  if ($above -and -not $prevAbove) { $flashes += $f.t }
  $prevAbove = $above
}

# Sound: the end of each silence is the start of a beep.
# Only the 1 kHz test tone counts, so other sound playing on the computer does not hide the gaps.
$sil = & $ffmpeg -hide_banner -nostdin -i $File -map 0:a:0 -af "bandpass=f=1000:width_type=h:w=60,bandpass=f=1000:width_type=h:w=60,silencedetect=noise=-38dB:d=0.3" -f null - 2>&1 | Out-String
$beeps = [regex]::Matches($sil, 'silence_end:\s*([\d.]+)') | ForEach-Object { [double]$_.Groups[1].Value }

"frames: $($frames.Count)  brightness median $([math]::Round($base,1)) peak $([math]::Round($peak,1))"
"flashes found: $($flashes.Count)   beeps found: $($beeps.Count)"
$offsets = @()
foreach ($fl in $flashes) {
  $near = $beeps | Sort-Object { [math]::Abs($_ - $fl) } | Select-Object -First 1
  if ($null -ne $near -and [math]::Abs($near - $fl) -lt 0.5) { $offsets += [math]::Round(($near - $fl) * 1000) }
}
if ($offsets.Count -eq 0) { "NO PAIRS: could not match flashes to beeps"; exit 1 }
"sound-minus-picture offsets (ms): $($offsets -join ', ')"
$m = ($offsets | Measure-Object -Average -Minimum -Maximum)
"average $([math]::Round($m.Average)) ms, min $($m.Minimum), max $($m.Maximum), first-to-last drift $($offsets[-1] - $offsets[0]) ms"
