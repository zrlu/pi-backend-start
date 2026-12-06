$ErrorActionPreference = 'Stop'
$env:MAGPIE_ADDR = '127.0.0.1:23425'
$env:MAGPIE_GATEWAY_URL = 'http://127.0.0.1:23425'
$logPath = Join-Path $HOME '.pi\agent\backend-logs\magpie-autostart.log'
New-Item -ItemType Directory -Force -Path (Split-Path $logPath) | Out-Null
& 'C:\Program Files\nodejs\node.exe' (Join-Path $PSScriptRoot 'autostart.cjs') *> $logPath
exit $LASTEXITCODE
