# OddsLab nightly attribution (23:15). ASCII only for PS 5.1.
# Writes training wide table + attribution report into C:\zs\odds-lab\ops\oddslab-auto (never overwrites repo data).
# Telemetry export is intentionally not called: it swallows inline build errors and uses git reset --hard/clean.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
& node (Join-Path $repo 'ops\oddslab-auto\nightly-attribution.cjs')
exit $LASTEXITCODE
