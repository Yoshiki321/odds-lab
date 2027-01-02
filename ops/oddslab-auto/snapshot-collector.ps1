# OddsLab snapshot collector guard (no browser, API only)
# Ensures one resident ky_snapshot_collector.cjs process is running (T-35~T-30 / T-25~T-20 / T-4~T-1 windows).
# Uses current runtime/api_credentials.json; auth expiry is handled by login-watch + collector reloading creds each minute.
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$logDir = Join-Path $repo 'ops\oddslab-auto\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
try {
  $existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'ky_snapshot_collector' }
  if ($existing) {
    Write-Output ("collector_running pid=" + (($existing | ForEach-Object { $_.ProcessId }) -join ','))
    exit 0
  }
  $state = Join-Path $repo 'data\experiment_survival_100\snapshots\_state.json'
  $loginOk = $false
  $loginFile = Join-Path $repo 'data\experiment_survival_100\runtime\login_status.json'
  if (Test-Path $loginFile) {
    try { $lj = Get-Content $loginFile -Raw -Encoding UTF8 | ConvertFrom-Json; $loginOk = [bool]$lj.ok } catch {}
  }
  if (Test-Path $state) {
    try {
      $s = Get-Content $state -Raw -Encoding UTF8 | ConvertFrom-Json
      # 凭据被登录守护刷新后（login_status.ok=true）自动恢复采集，不让旧 authError 永久卡住
      if ($s.authError -and -not $loginOk) { Write-Output ("skip_auth_error at=" + $s.authError.at); exit 0 }
    } catch {}
  }
  $nodeExe = 'C:\Program Files\nodejs\node.exe'
  if (-not (Test-Path $nodeExe)) { $nodeExe = 'node' }
  Start-Process -FilePath $nodeExe -ArgumentList 'tools\ky_snapshot_collector.cjs' -WorkingDirectory $repo -WindowStyle Hidden
  Start-Sleep -Seconds 3
  $after = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'ky_snapshot_collector' }
  if ($after) {
    Write-Output ("collector_started pid=" + (($after | ForEach-Object { $_.ProcessId }) -join ','))
  } else {
    Write-Output 'collector_start_failed'
    exit 1
  }
} catch {
  Write-Output ("guard_error " + $_.Exception.Message)
  exit 1
}
