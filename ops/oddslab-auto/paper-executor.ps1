# OddsLab 自动下注编排器 - 仅 paper 模式 (零资金风险)
# 未配置开云凭据或 KILL_SWITCH 存在时静默跳过;永不切换到 live。
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$cred = Join-Path $repo 'data\experiment_survival_100\runtime\api_credentials.json'
$kill = Join-Path $repo 'data\experiment_survival_100\runtime\KILL_SWITCH'

if (Test-Path $kill) { exit 0 }
if (-not (Test-Path $cred)) { exit 0 }

Set-Location $repo
node tools/ky_auto_executor.cjs --mode shadow --sport all --hours 12 --min-ev 0.03
exit $LASTEXITCODE
