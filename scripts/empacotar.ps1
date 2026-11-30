# Gera o pacote de instalacao: dist\FrameDoPregador-<versao>.zip
#
# Rodar na pasta do projeto:  powershell -ExecutionPolicy Bypass -File scripts\empacotar.ps1
# O pacote leva o site ja compilado (servidor autonomo do Next.js), a Frame API,
# os modelos e o instalador. Quem instala nao precisa do codigo-fonte.

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$dist = Join-Path $root "dist"
$pkg = Join-Path $dist "FrameDoPregador"
$files = Join-Path $pkg "arquivos"

Write-Host "1/4 Compilando (servidor autonomo)..." -ForegroundColor Cyan
& node scripts/build-worker.mjs
if ($LASTEXITCODE) { throw "falha no worker" }
Remove-Item .next-pacote -Recurse -Force -ErrorAction SilentlyContinue
$env:BUILD_STANDALONE = "1"
$env:NEXT_TELEMETRY_DISABLED = "1"
& node node_modules/next/dist/bin/next build
if ($LASTEXITCODE) { throw "falha no build" }
Remove-Item Env:BUILD_STANDALONE

$standalone = Join-Path $root ".next-pacote\standalone"
$server = Get-ChildItem $standalone -Recurse -Filter server.js -Depth 6 | Where-Object { $_.DirectoryName -notmatch "node_modules" } | Select-Object -First 1
if (-not $server) { throw "server.js do modo standalone nao encontrado" }
$appSrc = $server.DirectoryName

Write-Host "2/4 Montando a pasta do pacote..." -ForegroundColor Cyan
Remove-Item $pkg -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force "$files\app", "$files\api" | Out-Null
& robocopy $appSrc "$files\app" /E /NFL /NDL /NJH /NJS /NP | Out-Null
& robocopy (Join-Path $root ".next-pacote\static") "$files\app\.next-pacote\static" /E /NFL /NDL /NJH /NJS /NP | Out-Null
& robocopy (Join-Path $root "public") "$files\app\public" /E /NFL /NDL /NJH /NJS /NP | Out-Null
Copy-Item scripts\frame-api.mjs "$files\api\frame-api.mjs"
Copy-Item scripts\native-scan.mjs "$files\api\native-scan.mjs"
# varredura rapida: ONNX Runtime nativo, so os binarios do Windows x64
$ortSrc = Join-Path $root "node_modules\onnxruntime-node"
$ortDst = "$files\api\node_modules\onnxruntime-node"
New-Item -ItemType Directory -Force "$ortDst\bin\napi-v6\win32" | Out-Null
Copy-Item (Join-Path $ortSrc "package.json") $ortDst
& robocopy (Join-Path $ortSrc "dist") "$ortDst\dist" /E /NFL /NDL /NJH /NJS /NP | Out-Null
& robocopy (Join-Path $ortSrc "lib") "$ortDst\lib" /E /NFL /NDL /NJH /NJS /NP | Out-Null
& robocopy (Join-Path $ortSrc "bin\napi-v6\win32\x64") "$ortDst\bin\napi-v6\win32\x64" /E /NFL /NDL /NJH /NJS /NP | Out-Null
& robocopy (Join-Path $root "node_modules\onnxruntime-common") "$files\api\node_modules\onnxruntime-common" /E /NFL /NDL /NJH /NJS /NP | Out-Null
Copy-Item scripts\frame.ico "$files\frame.ico"
# scripts do PowerShell com BOM (acentos certos no Windows PowerShell 5.1)
$utf8Bom = New-Object System.Text.UTF8Encoding $true
foreach ($f in "iniciar.ps1", "parar.ps1", "desinstalar.ps1") {
  [IO.File]::WriteAllText("$files\$f", (Get-Content "installer\$f" -Raw -Encoding UTF8), $utf8Bom)
}
[IO.File]::WriteAllText("$pkg\instalar.ps1", (Get-Content "installer\instalar.ps1" -Raw -Encoding UTF8), $utf8Bom)
Copy-Item installer\Instalar.cmd, installer\LEIA-ME.txt $pkg

Write-Host "3/4 Conferindo..." -ForegroundColor Cyan
foreach ($need in "app\server.js", "app\.next-pacote\static", "app\public\models\face_landmarker.task", "app\public\models\face_detection_yunet_2023mar.onnx", "app\public\vendor\ort", "app\public\analyzer.worker.js", "api\frame-api.mjs", "api\native-scan.mjs", "api\node_modules\onnxruntime-node\bin\napi-v6\win32\x64\onnxruntime.dll") {
  if (-not (Test-Path (Join-Path $files $need))) { throw "faltando no pacote: $need" }
}

Write-Host "4/4 Compactando..." -ForegroundColor Cyan
$zip = Join-Path $dist "FrameDoPregador-$version.zip"
Remove-Item $zip -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($pkg, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
$mb = [math]::Round((Get-Item $zip).Length / 1MB, 1)
Write-Host "Pronto: $zip ($mb MB)" -ForegroundColor Green
