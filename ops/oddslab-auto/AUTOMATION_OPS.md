# OddsLab 自动化运维说明（oddslab-auto）

本目录是当前代码库 `D:\造物空间\Lab\odds-lab` 内的自动化运维层（`ops/oddslab-auto`）。所有采集、风控、账本、日志与运行状态均保存在本机；HR 服务器只保留开云网页（Edge 登录页 + EdgeGuard 保活），本机通过 SSH 隧道 `OddsLab-CdpTunnel` 连接 HR 的 CDP 9333 抓取登录凭据。它只读写运行状态、日志和报告，不覆盖生产账本、凭据、第三方配置（风控参数仅在用户明确授权后调整并写入 `history`）。

## 1. 目录

| 路径 | 用途 |
|---|---|
| `*.cjs` | 自动化任务脚本（Node，UTF-8） |
| `*.ps1` | 旧任务包装脚本；`nightly-dataset.ps1` 已改为调用 `nightly-attribution.cjs` |
| `state/` | 心跳、健康、锁、额度探测、暂停标记、影子信号 |
| `logs/` | 按天 JSONL 日志（`<task>-YYYY-MM-DD.jsonl`） |
| `reports/` | 中文报告（每日报告、训练完整性、归因） |
| `data/` | 训练宽表等运行数据（不写回仓库） |
| `models/<date>/` | 周度候选模型与报告（不覆盖线上模型） |
| `backup-20261222/` | 改动前的脚本备份 |

## 2. 任务表

| 任务 | 北京时间 | 脚本 | 作用 |
|---|---|---|---|
| 每日安全更新 | 每天 05:00 | `daily-update.cjs` | fetch + 仅快进 + 8 项必需回归 + 兼容性检查 |
| 赛程刷新 | 00/06/12/18:05 | `refresh-schedule.cjs` | 免费刷新未来赛程、公开盘口、本地 `data/today` 派生 |
| 赛程驱动调度器 | 每 15 分钟 | `scheduler.cjs` | T-24h/6h/3h/1h/30m/10m 去重采集（T-10m 最后一跳兜底）；足球付费扫描后生成赛前残差特征；无赛事空转 |
| 实单准入检查 | 每 30 分钟 | `admission-check.cjs` | 只读运行 `check-live-ready.cjs football/nba`，输出 HOLD / MANUAL_REVIEW |
| 结算与账本检查 | 每 30 分钟（:10/:40） | `settlement-check.cjs` | 赛果补抓、三源对账（约 1 小时一次）、账实不符告警 |
| 每日报告 | 08:00 / 18:00 | `daily-report.cjs` | 中文运行报告 |
| 夜间报告 | 23:50 | `daily-report.cjs` | 中文运行报告 |
| 训练数据检查 | 每天 04:30 | `training-check.cjs` | 宽表、特征、模型验证字段、NBA 数据缺口 |
| 周度重训 | 周一 04:45 | `weekly-retrain.cjs` | 多赛季数据 + 宽表 + 候选模型（不覆盖线上） |
| 健康检查 | 每小时 :20 | `health-check.cjs` | 任务心跳、调度器、额度、账本、数据新鲜度 |

保留的既有任务：登录严查（2 分钟，凭据捕获失败按 4/8/15/30 分钟退避）、快照采集守护（5 分钟）、NBA 伤停 07:00、数据拉取 10:00、夜间宽表 23:15。另有浏览器守护 `edge-guard.ps1`（每 1 分钟检查 CDP 9333，Edge 进程丢失/挂起时用同一持久配置 `.edge-auto` 重启；不自动登录、不清 cookie）。

## 3. 可靠性与并发

- 每个写任务使用 `state/locks/<name>` 目录锁；超过 stale 时限的锁只在本目录内清理。
- 状态与报告使用同目录临时文件 + rename 原子写入。
- 日志按天分文件，天然轮转。
- 外部命令都有超时；Git fetch 3 次重试并退避。
- 调度器按 `事件|阶段` 去重，72 小时后清理记录；同一轮只抓一次公开盘口。
- 调度器每 15 分钟一跳，而 T-10m 窗口只有 10 分钟：若下一跳已到/过开赛，则在开赛前最后一跳补采 T-10m，避免整点/刻钟开赛场次漏采；开赛时间之后不再触发任何阶段。
- 开赛时间变化会产生新的去重键；已取消赛事不再出现在赛程中，不会继续采集。

## 4. API 额度策略

- 每次付费扫描前用 `/v4/sports` 做 **0 扣点** 探测，剩余额度写入 `state/quota_probe.json`。
- 保留 20%（至少 5 点）；剩余低于 15 点或可用额度低于 5 点即停止付费请求。
- 每日额度预算 = 可用额度 / 10~30 天视界；实际是否允许运行按“今日已用 + 单次均耗”比较，不假设每次固定 1 点。
- 单次均耗来自最近扫描日志的 `creditsUsed`；缓存命中（`cacheHits`）不扣点。
- 额度不足时只写原因，调度器继续空转；不通过多账号或其它方式绕过额度。
- The Odds API 不返回重置日期，报告只能给出预计天数。

## 5. 失败与暂停

`daily-update.cjs` 在回归或兼容性检查失败时写 `state/PAUSE_REQUEST.json`（`active:true`）。调度器、赛程刷新、影子记录、周度重训、夜间宽表读取该标记并跳过。全部通过后标记 `active:false`，不删除文件。

## 6. 安全边界

- 实单准入只读；`MANUAL_REVIEW` 也只写告警并等待人工。
- 小额试水（2026-12-28 用户明确授权）：独立配置 `data/experiment_survival_100/trial_config.json`（5 元/单、日上限 20 元、最多 1 单在途），`trial-order.cjs` 仅生成只读建议，逐单必须用户独立人工确认后自行提交；不修改任何模型 `verified`、不放宽样本外门禁、不自动下单、不恢复旧实单脚本。
- 所有旧实单任务保持暂停；`live-bet.ps1` 含已移除的 `ALLOW_UNVERIFIED_MODEL` 与 `live + sharp`，兼容性检查会报告，禁止恢复。
- 不修改 `risk_config.json`（仅用户明确授权后调整并写入 `history`）、真实账本、账户凭据、数据库配置。
- 影子信号写入 `state/shadow_signals.jsonl`，与真实账本隔离。
- 报告不输出密码、Cookie、Token、订单号等敏感字段。

## 7. 手动运行与核对

```powershell
node D:\造物空间\Lab\odds-lab\ops\oddslab-auto\automation_tests.cjs
node D:\造物空间\Lab\odds-lab\ops\oddslab-auto\scheduler.cjs --dry-run
node D:\造物空间\Lab\odds-lab\ops\oddslab-auto\residual-features.cjs --dry-run
node D:\造物空间\Lab\odds-lab\ops\oddslab-auto\daily-update.cjs --dry-run
node D:\造物空间\Lab\odds-lab\ops\oddslab-auto\daily-report.cjs
```

- 任务列表与下次运行时间：本机 Windows 任务计划 `OddsLab-*`（`schtasks /query /fo list /v`）；其中 `OddsLab-CdpTunnel` 负责维护到 HR Edge 的 CDP 隧道，HR 仅保留 `OddsLab-EdgeGuard` 让网页保活。
- 健康汇总：`state/HEALTH_LATEST.json`
- 最新报告：`reports/latest.md`
