param([string]$Title, [string]$TextFile, [string]$Out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$lines = @(Get-Content -LiteralPath $TextFile -Encoding UTF8)
if ($lines.Count -eq 0) { $lines = @('') }
$fontTitle = New-Object System.Drawing.Font('Microsoft YaHei', 13, [System.Drawing.FontStyle]::Bold)
$fontBody  = New-Object System.Drawing.Font('Consolas', 12)
$fontNote  = New-Object System.Drawing.Font('Microsoft YaHei', 10)
$pad = 24
$lh = 21
$size = [System.Drawing.Graphics]::FromImage((New-Object System.Drawing.Bitmap 1,1)).MeasureString('M', $fontBody)
$charW = [single]($size.Width / 1.0)
$maxCols = 10
foreach ($l in $lines) { if ($l.Length -gt $maxCols) { $maxCols = $l.Length } }
$titleW = 0
if ($Title) { $g0 = [System.Drawing.Graphics]::FromImage((New-Object System.Drawing.Bitmap 1,1)); $titleW = [int]$g0.MeasureString($Title, $fontTitle).Width; $g0.Dispose() }
$bodyW = [int]($maxCols * $charW) + 8
$w = [Math]::Min([Math]::Max([Math]::Max($bodyW, $titleW) + $pad * 2, 240), 1600)
$h = [int]($pad * 2 + 34 + ($lines.Count * $lh))
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
$g.Clear([System.Drawing.Color]::FromArgb(248, 250, 252))
$pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(203, 213, 225)), 1
$g.DrawRectangle($pen, 0, 0, $w - 1, $h - 1)
$brushTitle = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(15, 23, 42))
$brushBody = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(30, 41, 59))
if ($Title) { $g.DrawString($Title, $fontTitle, $brushTitle, [single]$pad, [single]($pad - 4)) }
$y = $pad + 30
foreach ($l in $lines) {
  $g.DrawString($l, $fontBody, $brushBody, [single]$pad, [single]$y)
  $y += $lh
}
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output "OK $Out"
