# Frame do Pregador: abre o app instalado.
# Sobe a Frame API e o site (escondidos, so neste computador) e abre o navegador.

$ErrorActionPreference = "Stop"
$dir = $PSScriptRoot
$host.UI.RawUI.WindowTitle = "Frame do Pregador"

function Say($text, $color = "Gray") { Write-Host $text -ForegroundColor $color }
function Fail($text) {
  Say ""
  Say $text "Red"
  Say ""
  Read-Host "Aperte Enter para fechar"
  exit 1
}

Say "Frame do Pregador" "White"
Say "Abrindo, isso leva alguns segundos..." "DarkGray"

$cfgPath = Join-Path $dir "config.json"
if (-not (Test-Path $cfgPath)) { Fail "Configuração não encontrada. Rode o instalador de novo." }
$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not (Test-Path $cfg.node)) { Fail "O Node.js não foi encontrado em $($cfg.node). Rode o instalador de novo." }

# Fecha versoes antigas deste app (pelo caminho da pasta de instalacao)
& (Join-Path $dir "parar.ps1") -Silencioso

$logs = Join-Path $dir "logs"
New-Item -ItemType Directory -Force $logs | Out-Null

# Variaveis que os dois processos herdam
# 127.0.0.1 (e nao localhost): em alguns Windows localhost tenta IPv6 primeiro
$site = "http://127.0.0.1:$($cfg.sitePort)"
$api = "http://127.0.0.1:$($cfg.apiPort)"
$env:FRAME_API_TOKEN = $cfg.token
$env:FRAME_API_HOST = "127.0.0.1"
$env:FRAME_API_PORT = "$($cfg.apiPort)"
$env:FRAME_API_ALLOWED_ORIGINS = "$site,http://localhost:$($cfg.sitePort)"
$env:PYTHON = $cfg.python
$env:FRAME_API_BASE_URL = $api
$env:FRAME_API_PUBLIC_URL = $api
$env:FRAME_LOCAL_APP = "1"
$env:NODE_ENV = "production"
$env:PORT = "$($cfg.sitePort)"
$env:HOSTNAME = "127.0.0.1"

Start-Process -FilePath $cfg.node -ArgumentList "`"$dir\api\frame-api.mjs`"" -WorkingDirectory "$dir\api" -WindowStyle Hidden `
  -RedirectStandardOutput "$logs\api.log" -RedirectStandardError "$logs\api-erros.log"
Start-Process -FilePath $cfg.node -ArgumentList "`"$dir\app\server.js`"" -WorkingDirectory "$dir\app" -WindowStyle Hidden `
  -RedirectStandardOutput "$logs\site.log" -RedirectStandardError "$logs\site-erros.log"

function Wait-Url($url, $seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
      if ($r.StatusCode -eq 200) { return $r }
    } catch { }
    Start-Sleep -Milliseconds 700
  }
  return $null
}

if (-not (Wait-Url "$api/health" 30)) {
  Say "A parte do YouTube não ligou. O site abre mesmo assim, só com upload de arquivo. Detalhes em $logs\api-erros.log" "Yellow"
  Start-Sleep -Seconds 3
}
if (-not (Wait-Url "$site/api/frame/config" 60)) {
  Fail "O site não ligou. Veja o arquivo $logs\site-erros.log ou rode o instalador de novo."
}

Say "Pronto! Abrindo o navegador." "Green"
Start-Process $site
Start-Sleep -Seconds 1
