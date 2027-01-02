# OddsLab local CDP tunnel guard: keeps 127.0.0.1:9333 forwarded to the HR server's Edge (remote debugging).
# The HR server only keeps the browser page alive; all automation and records live on this machine.
$ErrorActionPreference = 'Continue'
$logDir = Join-Path $PSScriptRoot 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir 'cdp-tunnel.log'
function Write-Log([string]$msg) {
  Add-Content -LiteralPath $logFile -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $msg) -Encoding UTF8
}
function Test-CdpPort {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect('127.0.0.1', 9333, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(1200, $false)
    if (-not $ok) { return $false }
    $client.EndConnect($iar)
    return $true
  } catch { return $false } finally { $client.Close() }
}
if (Test-CdpPort) { exit 0 }
$ssh = 'C:\Program Files\Git\usr\bin\ssh.exe'
$key = 'C:\Users\Administrator\.ssh\id_ed25519'
$known = 'C:\ProgramData\oddslab-ssh-known_hosts'
$args = @(
  '-N',
  '-L', '127.0.0.1:9333:127.0.0.1:9333',
  '-p', '8900',
  '-i', $key,
  '-o', 'IdentitiesOnly=yes',
  '-o', 'BatchMode=yes',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'ServerAliveInterval=30',
  '-o', 'ServerAliveCountMax=3',
  '-o', 'StrictHostKeyChecking=accept-new',
  '-o', "UserKnownHostsFile=$known",
  'dev2@139.196.51.10'
)
try {
  Start-Process -FilePath $ssh -ArgumentList $args -WindowStyle Hidden
  Start-Sleep -Seconds 2
  if (Test-CdpPort) { Write-Log 'tunnel_started' } else { Write-Log 'tunnel_start_pending' }
} catch {
  Write-Log ('guard_error ' + $_.Exception.Message)
  exit 1
}
exit 0
