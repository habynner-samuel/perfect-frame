# Instalador do Frame do Pregador para Windows.
#
# 1. Confere (e instala, se faltar) Node.js e Python, pelo winget.
# 2. Instala o yt-dlp e o FFmpeg (pacotes do Python, so para este usuario).
# 3. Copia o app para %LOCALAPPDATA%\FrameDoPregador e gera um token proprio.
# 4. Cria atalhos na area de trabalho e no menu Iniciar.
#
# Rodar: dois cliques em "Instalar.cmd". Para atualizar, rode de novo com o
# pacote novo: a configuracao e mantida.

param(
  [string]$Destino = (Join-Path $env:LOCALAPPDATA "FrameDoPregador"),
  [switch]$SemAtalhos,
  [switch]$SemAbrir
)

$ErrorActionPreference = "Stop"
$host.UI.RawUI.WindowTitle = "Instalar Frame do Pregador"
$pkg = $PSScriptRoot
$origem = Join-Path $pkg "arquivos"

function Say($text, $color = "Gray") { Write-Host $text -ForegroundColor $color }
function Step($text) { Write-Host ""; Write-Host "> $text" -ForegroundColor Cyan }
function Fail($text) {
  Write-Host ""
  Write-Host $text -ForegroundColor Red
  Write-Host ""
  Read-Host "Aperte Enter para fechar"
  exit 1
}

function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}

function Try-Winget($id, $label) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Fail "$label não está instalado e o winget não existe neste Windows. Instale o $label manualmente e rode o instalador de novo."
  }
  Say "Instalando $label (pode pedir permissão do Windows)..."
  & winget install --id $id -e --silent --accept-package-agreements --accept-source-agreements | Out-Null
  Refresh-Path
}

function Find-Node {
  $cands = @()
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $cands += $cmd.Source }
  $cands += "$env:ProgramFiles\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe"
  foreach ($c in $cands) {
    if ($c -and (Test-Path $c)) {
      $v = & $c -p "process.versions.node.split('.')[0]" 2>$null
      if ([int]$v -ge 18) { return $c }
    }
  }
  return $null
}

function Find-Python {
  $cands = @()
  foreach ($n in "python", "py") {
    $cmd = Get-Command $n -ErrorAction SilentlyContinue
    # o "python" da Microsoft Store e so um atalho que abre a loja: ignora
    if ($cmd -and $cmd.Source -notmatch "WindowsApps") { $cands += $cmd.Source }
  }
  $cands += Get-ChildItem "$env:LOCALAPPDATA\Programs\Python\Python3*\python.exe" -ErrorAction SilentlyContinue | ForEach-Object FullName
  $cands += Get-ChildItem "$env:ProgramFiles\Python3*\python.exe" -ErrorAction SilentlyContinue | ForEach-Object FullName
  foreach ($c in $cands) {
    try {
      $exe = & $c -c "import sys; print(sys.executable if sys.version_info >= (3, 9) else '')" 2>$null
      if ($exe -and (Test-Path $exe.Trim())) { return $exe.Trim() }
    } catch { }
  }
  return $null
}

Say "Instalador do Frame do Pregador" "White"
Say "Pasta de instalação: $Destino" "DarkGray"
if (-not (Test-Path (Join-Path $origem "app\server.js"))) { Fail "Pacote incompleto: a pasta 'arquivos' não foi encontrada ao lado deste instalador. Descompacte o .zip inteiro antes de instalar." }

# --- 1. Node.js ----------------------------------------------------------------
Step "Node.js"
$node = Find-Node
if (-not $node) { Try-Winget "OpenJS.NodeJS.LTS" "Node.js"; $node = Find-Node }
if (-not $node) { Fail "Não deu para instalar o Node.js. Instale a versão LTS em https://nodejs.org e rode o instalador de novo." }
Say "ok: $node"

# --- 2. Python + yt-dlp + FFmpeg ---------------------------------------------------
Step "Python"
$python = Find-Python
if (-not $python) { Try-Winget "Python.Python.3.12" "Python"; $python = Find-Python }
if (-not $python) { Fail "Não deu para instalar o Python. Instale em https://www.python.org (marque 'Add to PATH') e rode o instalador de novo." }
Say "ok: $python"

Step "yt-dlp e FFmpeg (para o link do YouTube)"
& $python -m pip install --user --upgrade --disable-pip-version-check --no-warn-script-location "yt-dlp[default]" imageio-ffmpeg 2>&1 | Out-Null
$ok = & $python -c "import yt_dlp, imageio_ffmpeg; print('ok')" 2>$null
if ($ok -ne "ok") { Say "Aviso: o yt-dlp não foi instalado. O app funciona, mas só com upload de arquivo." "Yellow" }
else { Say "ok" }

# --- 3. Copia o app ---------------------------------------------------------------
Step "Copiando o app"
$parar = Join-Path $Destino "parar.ps1"
if (Test-Path $parar) { & $parar -Silencioso }
New-Item -ItemType Directory -Force $Destino | Out-Null
# /MIR deixa a pasta igual ao pacote; config.json e logs ficam (atualizacao)
& robocopy $origem $Destino /MIR /XF config.json /XD logs /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "Falha ao copiar os arquivos para $Destino." }
Say "ok"

# --- Configuracao (token proprio deste computador) --------------------------------
$cfgPath = Join-Path $Destino "config.json"
$cfg = $null
if (Test-Path $cfgPath) { try { $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $cfg = $null } }
$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$newToken = [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
$config = [ordered]@{
  token    = if ($cfg -and $cfg.token) { $cfg.token } else { $newToken }
  sitePort = if ($cfg -and $cfg.sitePort) { $cfg.sitePort } else { 47870 }
  apiPort  = if ($cfg -and $cfg.apiPort) { $cfg.apiPort } else { 47871 }
  node     = $node
  python   = $python
}
($config | ConvertTo-Json) | Set-Content -Path $cfgPath -Encoding UTF8

# --- 4. Atalhos -------------------------------------------------------------------
if (-not $SemAtalhos) {
  Step "Criando atalhos"
  $ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $icon = Join-Path $Destino "frame.ico"
  $ws = New-Object -ComObject WScript.Shell
  function New-Shortcut($path, $script, $desc) {
    $s = $ws.CreateShortcut($path)
    $s.TargetPath = $ps
    $s.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $Destino $script)`""
    $s.WorkingDirectory = $Destino
    $s.IconLocation = "$icon,0"
    $s.Description = $desc
    $s.Save()
  }
  $name = "Frame do Pregador"
  $desktop = [Environment]::GetFolderPath("Desktop")
  $menu = Join-Path ([Environment]::GetFolderPath("Programs")) $name
  New-Item -ItemType Directory -Force $menu | Out-Null
  New-Shortcut (Join-Path $desktop "$name.lnk") "iniciar.ps1" "Abre o Frame do Pregador"
  New-Shortcut (Join-Path $menu "$name.lnk") "iniciar.ps1" "Abre o Frame do Pregador"
  New-Shortcut (Join-Path $menu "Fechar $name.lnk") "parar.ps1" "Fecha o Frame do Pregador"
  New-Shortcut (Join-Path $menu "Desinstalar $name.lnk") "desinstalar.ps1" "Remove o Frame do Pregador"
  Say "ok: área de trabalho e menu Iniciar"
}

Write-Host ""
Say "Instalação concluída!" "Green"
Say "Para abrir depois, use o atalho 'Frame do Pregador' na área de trabalho." "Gray"
if (-not $SemAbrir) {
  Write-Host ""
  Say "Abrindo agora..." "Gray"
  & (Join-Path $Destino "iniciar.ps1")
}
