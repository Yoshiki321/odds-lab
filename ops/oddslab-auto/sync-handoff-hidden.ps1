# Hidden wrapper for OddsLab local handoff sync (no console window, no popups).
$ErrorActionPreference = 'SilentlyContinue'
$node = 'C:\Program Files\nodejs\node.exe'
$script = Join-Path $PSScriptRoot 'sync-handoff.cjs'
& $node $script *> $null
exit $LASTEXITCODE
