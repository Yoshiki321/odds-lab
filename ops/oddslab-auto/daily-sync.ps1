# OddsLab 每日同步 + 全套回归 (自动化任务调用)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$py = 'C:\Users\Administrator\AppData\Local\Programs\Python\Python312\python.exe'
if (-not (Test-Path $py)) { $py = 'python' }
$logDir = Join-Path $repo 'ops\oddslab-auto\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Start-Transcript -Path (Join-Path $logDir 'daily-sync.log') -Append | Out-Null
try {
  Set-Location $repo

  $ok = $false
  foreach ($i in 1..6) {
    git fetch origin main 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { $ok = $true; break }
    Start-Sleep -Seconds 20
  }
  if (-not $ok) { Write-Output 'FAIL fetch origin main after 6 attempts'; exit 1 }

  git merge --ff-only origin/main 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Output 'FAIL merge --ff-only origin/main'; exit 1 }

  $failed = @()
  node tools/sim_test.cjs;                         if ($LASTEXITCODE -ne 0) { $failed += 'sim_test' }
  node tools/sweep_test.cjs;                       if ($LASTEXITCODE -ne 0) { $failed += 'sweep_test' }
  node tools/pipeline_test.cjs;                    if ($LASTEXITCODE -ne 0) { $failed += 'pipeline_test' }
  & $py tools/train_residual_model.py --self-test; if ($LASTEXITCODE -ne 0) { $failed += 'train_self_test' }
  Set-Location (Join-Path $repo 'app')
  npm run typecheck;                               if ($LASTEXITCODE -ne 0) { $failed += 'typecheck' }
  npm run test:unit;                               if ($LASTEXITCODE -ne 0) { $failed += 'unit_test' }
  Set-Location $repo

  if ($failed.Count -gt 0) { Write-Output ('FAILED: ' + ($failed -join ', ')); exit 1 }
  Write-Output 'ALL CHECKS PASSED'
  exit 0
} finally {
  Stop-Transcript | Out-Null
}
