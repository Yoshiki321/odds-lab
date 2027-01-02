# OddsLab Edge guard (1 min): keep the dedicated CDP browser alive for session/credential recapture.
# ASCII only for PS 5.1. Never logs in, never clears cookies, never touches unrelated browser profiles.
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$auto = Join-Path $repo 'ops\oddslab-auto'
$logDir = Join-Path $auto 'logs'
$stateDir = Join-Path $auto 'state'
$logFile = Join-Path $logDir 'edge-guard.log'
$stateFile = Join-Path $stateDir 'edge-guard.json'
$cdpPort = 9333
$edgeExe = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$edgeArgs = '--remote-debugging-port=9333 --user-data-dir="' + (Join-Path $repo '.edge-auto') + '" --no-first-run --no-default-browser-check --restore-last-session https://www.w7spda.vip:6501/game/sport'

New-Item -ItemType Directory -Force -Path $logDir | Out-Null
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

function Write-GuardLog([string]$msg) {
  $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -LiteralPath $logFile -Value ("$ts $msg") -Encoding UTF8
}

function Test-CdpPort {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect('127.0.0.1', $cdpPort, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(1500, $false)
    if (-not $ok) { return $false }
    $client.EndConnect($iar)
    return $true
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Get-EdgeRoot {
  Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match '--remote-debugging-port=9333' -and $_.CommandLine -notmatch '--type=' }
}

function Read-FailCount {
  try {
    if (Test-Path -LiteralPath $stateFile) {
      $j = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
      return [int]$j.failCount
    }
  } catch {}
  return 0
}

function Save-FailCount([int]$n) {
  try {
    $obj = @{ failCount = $n; updatedAt = (Get-Date).ToString('s') } | ConvertTo-Json -Compress
    Set-Content -LiteralPath $stateFile -Value $obj -Encoding UTF8
  } catch {}
}

function Start-Edge {
  if (-not (Test-Path -LiteralPath $edgeExe)) {
    Write-GuardLog 'edge_exe_missing'
    return
  }
  Start-Process -FilePath $edgeExe -ArgumentList $edgeArgs -WindowStyle Minimized
  Write-GuardLog 'edge_restarted_with_persistent_profile'
}

if (Test-CdpPort) {
  $prev = Read-FailCount
  if ($prev -ne 0) {
    Save-FailCount 0
    Write-GuardLog 'cdp_recovered'
  }
  exit 0
}

$root = Get-EdgeRoot
if (-not $root) {
  Save-FailCount 0
  Write-GuardLog 'cdp_down_no_edge_process_restarting'
  Start-Edge
  Start-Sleep -Seconds 5
  if (Test-CdpPort) { Write-GuardLog 'cdp_ok_after_restart' } else { Write-GuardLog 'cdp_still_down_after_restart' }
  exit 0
}

$fails = (Read-FailCount) + 1
Save-FailCount $fails
if ($fails -lt 3) {
  Write-GuardLog ("cdp_down_process_alive_wait_" + $fails)
  exit 0
}

Write-GuardLog 'cdp_down_process_hung_killing_dedicated_profile_only'
Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'odds-lab\\\.edge-auto|odds-lab/\.edge-auto|--remote-debugging-port=9333' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
Start-Edge
Save-FailCount 1
Start-Sleep -Seconds 5
if (Test-CdpPort) { Write-GuardLog 'cdp_ok_after_hung_restart' } else { Write-GuardLog 'cdp_still_down_after_hung_restart' }
exit 0
