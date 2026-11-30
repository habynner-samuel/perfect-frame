# Frame do Pregador: remove o app deste computador.
# Nao remove o Node.js, o Python nem o yt-dlp (outros programas podem usar).

$dir = $PSScriptRoot
$host.UI.RawUI.WindowTitle = "Desinstalar Frame do Pregador"
Write-Host "Isso vai remover o Frame do Pregador deste computador." -ForegroundColor White
$ok = Read-Host "Digite S e aperte Enter para confirmar"
if ($ok -notmatch "^[sS]") { Write-Host "Nada foi removido."; Start-Sleep -Seconds 2; exit 0 }

& (Join-Path $dir "parar.ps1") -Silencioso

$name = "Frame do Pregador"
$desktop = [Environment]::GetFolderPath("Desktop")
$menu = Join-Path ([Environment]::GetFolderPath("Programs")) $name
Remove-Item (Join-Path $desktop "$name.lnk") -ErrorAction SilentlyContinue
Remove-Item $menu -Recurse -Force -ErrorAction SilentlyContinue

# a pasta e apagada depois que esta janela fechar (o script esta dentro dela)
$cmd = "Start-Sleep -Seconds 2; Remove-Item -LiteralPath '$($dir.Replace("'", "''"))' -Recurse -Force"
Start-Process powershell -WindowStyle Hidden -ArgumentList @("-NoProfile", "-Command", $cmd)
Write-Host "Frame do Pregador removido." -ForegroundColor Green
Start-Sleep -Seconds 2
