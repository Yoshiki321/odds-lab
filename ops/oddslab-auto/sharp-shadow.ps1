# OddsLab 跨庄尖盘影子扫描 (每日赛前黄金窗口, 零真钱)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$logDir = Join-Path $repo 'ops\oddslab-auto\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Start-Transcript -Path (Join-Path $logDir 'sharp-shadow.log') -Append | Out-Null
try {
  Set-Location $repo
  $statusFile = 'data\experiment_survival_100\runtime\login_status.json'
  if (Test-Path $statusFile) {
    try {
      $st = Get-Content $statusFile -Raw | ConvertFrom-Json
      if (-not [bool]$st.ok) { Write-Output "SKIP login stale (checked=$($st.checkedAt))"; exit 0 }
    } catch {}
  }
  node tools/ky_auto_executor.cjs --mode shadow --sport nba --strategy sharp --hours 12 --min-ev 0.01
  exit $LASTEXITCODE
} finally {
  Stop-Transcript | Out-Null
}
