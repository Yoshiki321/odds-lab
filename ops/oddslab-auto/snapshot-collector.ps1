# OddsLab snapshot collector guard (no browser, API only)
# Ensures one resident ky_snapshot_collector.cjs process is running (T-35~T-30 / T-25~T-20 / T-4~T-1 windows).
# Uses current runtime/api_credentials.json; auth expiry is handled by login-watch + collector reloading creds each minute.
$ErrorActionPreference = 'Continue'
$repo = 'C:\zs\odds-lab'
$logDir = 'C:\zs\odds-lab\ops\oddslab-auto\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
try {
  $existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'ky_snapshot_collector' }
  if ($existing) {
    Write-Output ("collector_running pid=" + (($existing | ForEach-Object { $_.ProcessId }) -join ','))
    exit 0
  }
  $state = 'C:\zs\odds-lab\data\experiment_survival_100\snapshots\_state.json'
  if (Test-Path $state) {
    try {
      $s = Get-Content $state -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($s.authError) { Write-Output ("skip_auth_error at=" + $s.authError.at); exit 0 }
    } catch {}
  }
  Start-Process -FilePath 'node' -ArgumentList 'tools\ky_snapshot_collector.cjs' -WorkingDirectory $repo -WindowStyle Hidden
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
