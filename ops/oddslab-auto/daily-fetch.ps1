# OddsLab 每日 10:00 拉取 Football-Data 尖盘与 Understat xG (自动化任务调用)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$py = 'C:\Users\Administrator\AppData\Local\Programs\Python\Python312\python.exe'
if (-not (Test-Path $py)) { $py = 'python' }
$logDir = Join-Path $repo 'ops\oddslab-auto\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Start-Transcript -Path (Join-Path $logDir 'daily-fetch.log') -Append | Out-Null
try {
  Set-Location $repo
  $y = (Get-Date).Year % 100
  if ((Get-Date).Month -ge 7) { $season = "$y$($y + 1)" } else { $season = "$($y - 1)$y" }

  & $py tools/fetch_football_data.py --season $season --all
  if ($LASTEXITCODE -ne 0) { Write-Output 'FAIL fetch_football_data'; exit 1 }

  # xG 为尽力而为:Understat 偶发封锁/不可达时不拖垮整个任务
  & $py tools/fetch_xg.py
  if ($LASTEXITCODE -ne 0) { Write-Output 'WARN fetch_xg failed (best effort, upstream issue) - continuing' }

  Write-Output 'DAILY FETCH DONE'
  exit 0
} finally {
  Stop-Transcript | Out-Null
}
