# OddsLab weekly CLV audit + retrain (auto task). ASCII only (PS 5.1 encoding safe).
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$py = 'C:\Users\Administrator\AppData\Local\Programs\Python\Python312\python.exe'
if (-not (Test-Path $py)) { $py = 'python' }
$logDir = Join-Path $repo 'ops\oddslab-auto\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Start-Transcript -Path (Join-Path $logDir 'weekly.log') -Append | Out-Null
try {
  Set-Location $repo

  # audit: no snapshots on this box -> empty report, do not block
  node tools/weekly_audit.cjs 2>&1
  Write-Output "weekly_audit exit=$LASTEXITCODE"

  # Always retrain on the 3-season merged dataset (9586 rows), not single season
  $multi = 'data\free_sources\football_data_multi.jsonl'
  & $py tools/fetch_football_data.py --seasons 2425,2526,2627 --all --out $multi 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Output 'FAIL fetch_football_data'; exit 1 }

  & $py tools/build_training_dataset.py --football-data $multi 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Output 'FAIL build_training_dataset'; exit 1 }

  $wide = 'data\experiment_survival_100\dataset\training_wide.jsonl'
  & $py tools/train_residual_model.py --football-data $wide --target home --out data/experiment_survival_100/model/football_residual_v1.json 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Output 'FAIL train_residual home'; exit 1 }
  & $py tools/train_residual_model.py --football-data $wide --target ah --out data/experiment_survival_100/model/football_residual_ah_v2.json 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Output 'FAIL train_residual ah'; exit 1 }

  Write-Output 'WEEKLY DONE'
  exit 0
} finally {
  Stop-Transcript | Out-Null
}
