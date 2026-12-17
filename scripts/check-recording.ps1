# Developer test tool: describes a SlimCap recording without opening its picture.
# Usage: powershell -File scripts\check-recording.ps1 "<path to mp4>"
param([Parameter(Mandatory = $true)][string]$File)

$ffmpeg = node -e "process.stdout.write(require('ffmpeg-static'))"
if (-not (Test-Path -LiteralPath $File)) { "MISSING: $File"; exit 1 }

"== $([IO.Path]::GetFileName($File)) ($([math]::Round((Get-Item -LiteralPath $File).Length / 1MB, 1)) MB)"

$info = & $ffmpeg -hide_banner -nostdin -i $File 2>&1 | Out-String
($info -split "`r?`n") | Where-Object { $_ -match 'Duration|Stream #' } | ForEach-Object { $_.Trim() }

# MP4 should start with the index ("moov") so it plays in browsers before fully downloading.
$bytes = [byte[]]::new(64KB)
$fs = [IO.File]::OpenRead($File); [void]$fs.Read($bytes, 0, $bytes.Length); $fs.Close()
$head = [Text.Encoding]::ASCII.GetString($bytes)
"faststart (moov before mdat): $($head.IndexOf('moov') -ge 0 -and ($head.IndexOf('mdat') -lt 0 -or $head.IndexOf('moov') -lt $head.IndexOf('mdat')))"

# Per-stream lengths: picture and sound should end together.
$streams = & $ffmpeg -hide_banner -nostdin -i $File -map 0 -c copy -f null - 2>&1 | Out-String
($streams -split "`r?`n") | Where-Object { $_ -match '^\s*(video|audio):|time=' } | Select-Object -Last 2 | ForEach-Object { "copy pass: " + $_.Trim() }

if ($info -match 'Audio:') {
  $vol = & $ffmpeg -hide_banner -nostdin -i $File -map 0:a:0 -af volumedetect -f null - 2>&1 | Out-String
  ($vol -split "`r?`n") | Where-Object { $_ -match 'mean_volume|max_volume' } | ForEach-Object { "sound: " + ($_ -replace '^.*\]\s*', '') }
}

# Count frames and fully black frames (a black recording would show up here).
$black = & $ffmpeg -hide_banner -nostdin -i $File -map 0:v:0 -vf "blackdetect=d=0.5:pix_th=0.05" -f null - 2>&1 | Out-String
$frames = [regex]::Matches($black, 'frame=\s*(\d+)') | Select-Object -Last 1
"video frames decoded: $($frames.Groups[1].Value)"
$blacks = ($black -split "`r?`n") | Where-Object { $_ -match 'black_start' }
if ($blacks) { $blacks | ForEach-Object { "BLACK: " + ($_ -replace '^.*\]\s*', '') } } else { "no black stretches" }
