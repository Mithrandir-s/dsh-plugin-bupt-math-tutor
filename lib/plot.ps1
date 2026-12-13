param(
  [Parameter(Mandatory=$true)][string]$SpecFile,
  [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$spec = Get-Content -LiteralPath $SpecFile -Raw -Encoding UTF8 | ConvertFrom-Json
$W = [int]$spec.width; $H = [int]$spec.height
$bmp = New-Object System.Drawing.Bitmap $W, $H
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit

function Hex([string]$s) { [System.Drawing.ColorTranslator]::FromHtml($s) }
$bg = Hex $spec.bg
$g.Clear($bg)

$ax = $spec.axes
$L = [int]$ax.left; $R = [int]$ax.right; $Top = [int]$ax.top; $B = [int]$ax.bottom
$X0 = $L; $X1 = $W - $R; $Y0 = $H - $B; $Y1 = $Top

$fontTick = New-Object System.Drawing.Font('Segoe UI', 10)
$fontLabel = New-Object System.Drawing.Font('Segoe UI', 11)
$fontTitle = New-Object System.Drawing.Font('Microsoft YaHei', 15, [System.Drawing.FontStyle]::Bold)
$fontFoot = New-Object System.Drawing.Font('Microsoft YaHei', 10)

$gridPen = New-Object System.Drawing.Pen (Hex '#1E293B'), 1
$axisPen = New-Object System.Drawing.Pen (Hex '#64748B'), 1.4
$textBrush = New-Object System.Drawing.SolidBrush (Hex '#E2E8F0')
$mutedBrush = New-Object System.Drawing.SolidBrush (Hex '#94A3B8')

# 网格
foreach ($t in $spec.x.ticks) {
  $px = [double]$t.px
  $g.DrawLine($gridPen, $px, $Y1, $px, $Y0)
  $g.DrawString([string]$t.label, $fontTick, $mutedBrush, [float]($px - 14), [float]($Y0 + 4))
}
foreach ($t in $spec.y.ticks) {
  $py = [double]$t.py
  $g.DrawLine($gridPen, $X0, $py, $X1, $py)
  $g.DrawString([string]$t.label, $fontTick, $mutedBrush, [float]($X0 - 44), [float]($py - 7))
}

# 坐标轴
$g.DrawLine($axisPen, $X0, $Y0, $X1, $Y0)
$g.DrawLine($axisPen, $X0, $Y0, $X0, $Y1)

# 标题与轴名
if ($spec.title) { $g.DrawString([string]$spec.title, $fontTitle, $textBrush, [float]$L, [float]8) }
if ($spec.xlabel) { $sz = $g.MeasureString([string]$spec.xlabel, $fontLabel); $tw = [float]$sz.Width; $g.DrawString([string]$spec.xlabel, $fontLabel, $mutedBrush, [float](($W - $tw)/2), [float]($H - 26)) }
if ($spec.ylabel) { $g.DrawString([string]$spec.ylabel, $fontLabel, $mutedBrush, [float]8, [float]($Top - 18)) }

# 曲线
foreach ($s in $spec.series) {
  $pen = New-Object System.Drawing.Pen (Hex $s.color), ([float]$s.width)
  if ($s.dashed) { $pen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash }
  $pts = New-Object 'System.Collections.Generic.List[System.Drawing.PointF]'
  foreach ($p in $s.points) { $pts.Add((New-Object System.Drawing.PointF ([float]$p[0]), ([float]$p[1]))) }
  if ($pts.Count -ge 2) { $g.DrawLines($pen, $pts.ToArray()) }
}

# 数据点与注记（标注自动错开，靠右时向左展开，避免压线/被裁）
$mi = 0
foreach ($m in $spec.markers) {
  $mb = New-Object System.Drawing.SolidBrush (Hex $m.color)
  $rad = if ($m.radius) { [float]$m.radius } else { 5.0 }
  $g.FillEllipse($mb, [float]($m.x - $rad), [float]($m.y - $rad), [float]($rad*2), [float]($rad*2))
  if ($m.label) {
    $lw = [float]($g.MeasureString([string]$m.label, $fontFoot).Width)
    $lx = if (($m.x + 8 + $lw) -gt ($X1 - 4)) { [float]($m.x - $lw - 8) } else { [float]($m.x + 8) }
    $dy = if ($mi % 2 -eq 0) { -22 } else { 8 }
    $ly2 = [float]($m.y + $dy)
    if ($ly2 -lt ($Y1 + 2)) { $ly2 = [float]($m.y + 10) }
    $g.DrawString([string]$m.label, $fontFoot, $textBrush, $lx, $ly2)
  }
  $mi++
}

# 图例（右上角，逐个 series 的 label）
$ly = [float]($Top + 2)
foreach ($s in $spec.series) {
  if (-not $s.label) { continue }
  $pen = New-Object System.Drawing.Pen (Hex $s.color), ([float]$s.width)
  if ($s.dashed) { $pen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash }
  $g.DrawLine($pen, [float]($X1 - 150), $ly, [float]($X1 - 118), $ly)
  $g.DrawString([string]$s.label, $fontFoot, $textBrush, [float]($X1 - 112), [float]($ly - 9))
  $ly += 18
}

if ($spec.footer) { $g.DrawString([string]$spec.footer, $fontFoot, $mutedBrush, [float]$L, [float]($Y0 + 26)) }

$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
exit 0
