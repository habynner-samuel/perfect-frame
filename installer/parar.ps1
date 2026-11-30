# Frame do Pregador: fecha o app (Frame API e site) que estiver rodando.
param([switch]$Silencioso)

$dir = $PSScriptRoot
$pattern = [regex]::Escape($dir)
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match $pattern }
foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
if ($procs) { Start-Sleep -Milliseconds 600 }

if (-not $Silencioso) {
  if ($procs) { Write-Host "Frame do Pregador fechado." -ForegroundColor Green }
  else { Write-Host "O Frame do Pregador já estava fechado." -ForegroundColor Gray }
  Start-Sleep -Seconds 2
}
