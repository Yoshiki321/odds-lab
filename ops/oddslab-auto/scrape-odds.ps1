# OddsLab 公开参考盘口快照采集 (自动化任务调用)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$logDir = Join-Path $repo 'ops\oddslab-auto\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Start-Transcript -Path (Join-Path $logDir 'scrape-odds.log') -Append | Out-Null
try {
  Set-Location $repo
  node scraper.js odds
  exit $LASTEXITCODE
} finally {
  Stop-Transcript | Out-Null
}
