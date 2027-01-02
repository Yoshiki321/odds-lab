# OddsLab strict login watch (2 min): check session, toast only on state change
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$logDir = Join-Path $repo 'ops\oddslab-auto\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Start-Transcript -Path (Join-Path $logDir 'login-watch.log') -Append | Out-Null
try {
  Set-Location $repo
  $statusFile = 'data\experiment_survival_100\runtime\login_status.json'
  $watchLog = 'data\experiment_survival_100\runtime\login_watch.log'

  $prevOk = $true
  if (Test-Path $statusFile) {
    try { $prevOk = [bool](Get-Content $statusFile -Raw | ConvertFrom-Json).ok } catch { $prevOk = $true }
  }

  node tools/ky_login_watch.cjs

  $last = ''
  if (Test-Path $watchLog) { $last = [string](Get-Content $watchLog -Tail 1 | Out-String).Trim() }
  $ok = $false
  if ($last -match 'credentials_ok|daemon_running|daemon_start_requested|capture_done ok=true') { $ok = $true }

  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  $payload = @{ ok = $ok; checkedAt = $stamp; lastLog = $last } | ConvertTo-Json -Compress
  $payload | Set-Content -LiteralPath $statusFile -Encoding UTF8

  if (-not $ok -and $prevOk) {
    node tools/ky_toast.cjs 'OddsLab login ALERT' 'Login session stale and auto-recapture failed. Manual login required.'
    Write-Output "ALERT $stamp $last"
  } elseif ($ok -and -not $prevOk) {
    node tools/ky_toast.cjs 'OddsLab login OK' 'Session recovered, capture refreshed.'
    Write-Output "RECOVERED $stamp"
  } else {
    Write-Output "checked $stamp ok=$ok"
  }
  exit 0
} finally {
  Stop-Transcript | Out-Null
}
