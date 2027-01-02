# OddsLab NBA 伤停名单抓取 (每日 07:00 / 10:00, 赛前窗口)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$py = 'C:\Users\Administrator\AppData\Local\Programs\Python\Python312\python.exe'
if (-not (Test-Path $py)) { $py = 'python' }
$logDir = Join-Path $repo 'ops\oddslab-auto\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Start-Transcript -Path (Join-Path $logDir 'nba-injury.log') -Append | Out-Null
try {
  Set-Location $repo
  # 尽力而为:ESPN 偶发 403/不可达时不拖垮其它链路
  & $py tools/fetch_espn_intel.py --sport nba
  if ($LASTEXITCODE -ne 0) { Write-Output 'WARN fetch_espn_intel nba failed (best effort, upstream/UA issue)' }
  Write-Output 'NBA INJURY FETCH DONE'
  exit 0
} finally {
  Stop-Transcript | Out-Null
}
