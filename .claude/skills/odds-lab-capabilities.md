---
name: odds-lab-capabilities
description: Odds-Lab 全能力总技能 — 所有接口调用（开云 KY / 竞彩 / 澳客 / ESPN / Football-Data / Understat / The Odds API / 本地 9000）、所有数据采集脚本、所有算法与模型（去水/EV/Dixon-Coles/正态分差/残差训练/跨庄尖盘/CLV 归因/凯利/风控）、三态执行器、账本对账与定时自动化。收到「接口」「采集」「扫盘」「算 EV」「模型」「训练」「CLV」「对账」「账本」「影子信号」「定时任务」「自动化」「skill」「全能力」等词时直接按本 skill 执行。
---

# Odds-Lab 全能力 Skill（odds-lab-capabilities）

> 本文件把项目里**所有能力**（接口调用、数据采集、算法、训练、执行、审计、自动化）收口成一张可执行清单。
> 其他 skill 是分项展开；本文件是总入口。所有命令默认工作目录 `D:\造物空间\Lab\odds-lab`。

---

## 〇、不可违背的红线

1. **真钱下单不由 Agent 自主执行**：`live` 模式还需四把硬锁（无 `runtime/KILL_SWITCH`、`ALLOW_LIVE_BET=YES_I_CONFIRM`、模型 `verified=true` 且双基线通过、风控四算+熔断全过）。当前两模型均 `verified:false`，实单门禁保持关闭；不传 `ALLOW_UNVERIFIED_MODEL` 绕过。
2. **凭据零入库**：`runtime/api_credentials.json`、`runtime/sharp_api_credentials.json`、`app/config/db.json`、`.edge-auto/`、`ledger*` 均不打印、不提交、不外发；`git check-ignore` 必须命中。
3. **会话边界**：`0401013` = 服务端会话失效。掉线即停调用、不盲目重开/重登；由用户人工登录后走重抓流程。不保证永不过期。
4. **Fail-Closed**：任何模型/接口/字段缺失一律视为无信号；`verified!=true` 只跑 `paper` / `shadow`。
5. **如实汇报**：失败说失败，0 候选说 0 候选，不夸大。

---

## 一、能力总览（什么需求 → 用什么）

| 能力域 | 入口 | 类型 |
|---|---|---|
| 开云会话/凭据/登录态 | `ky_api_auth.cjs`、`ky_login_watch.cjs`、`ky_capture_current.cjs`、`ky_manual_capture.cjs`、`ky_probe_session.cjs` | 接口/运维 |
| 开云扫盘与盘口 | `ky_ev_scan.cjs`（足球）、`ky_nba_scan.cjs`（NBA）、`ky_sharp_scan.cjs`（跨庄） | 只读 |
| 跨庄尖盘（Pinnacle/Betfair） | The Odds API v4 + `ky_sharp_scan.cjs` | 只读 |
| 快照采集（T-30 / T-2m CLV） | `ky_snapshot_collector.cjs` | 只读采集 |
| 信号门禁 / 自动编排 | `ky_signal_gate.cjs`、`ky_auto_executor.cjs`（paper/shadow/live） | 执行层 |
| 统计建模与定价 | `pricing.cjs`、`match_crosswalk.cjs`、`app/src/shared/pricing.ts` | 算法库 |
| 足球模型训练 | `train_residual_model.py` | 算法/训练 |
| NBA 模型训练 | `train_nba_model.py` | 算法/训练 |
| 训练宽表与归因 | `build_training_dataset.py`、`export_shared_telemetry.cjs` | 数据/闭环 |
| 竞彩/公开数据采集 | `scraper.js`、`fetch_today_odds.js`、`fetch_results.cjs`、`fetch_live_scores.cjs`、`fetch_basketball_results.cjs`、`track_odds_snapshots.js` | 采集 |
| 免费外部源 | `fetch_football_data.py`、`fetch_espn_intel.py`、`fetch_xg.py`、`okooo_scraper.js`/`okooo_jingcai.js` | 采集 |
| Python 量化脚本 | `dixon_coles.py`、`ou_calc.py`、`ou_all.py`、`xg_quant.py` | 算法 |
| 账本 / 对账 / 结算 | `ky_recon.cjs`、`ky_reconcile.cjs`、`ky_order_lookup.cjs`、`ky_settle_ledger.cjs`、`ky_watch_orders.cjs`、`sim_ledger.cjs`、`vb_settle.js` | 记账 |
| 审计 / 测试 | `weekly_audit.cjs`、`pipeline_test.cjs`、`sim_test.cjs`、`sweep_test.cjs`、`ky_snapshot_test.cjs` | 质量 |
| 运维 / 自动化 | `ky_daemon.cjs`、`ky_watchdog.cjs`、`ky_collector_guard.cjs`、`ky_toast.cjs`、`edge-cdp.cjs`、`restart_server.cjs` | 运维 |

---

## 二、接口调用能力（原始 HTTP 层）

### 2.1 开云 KY（接口域从请求模板动态推导，历史常用 `https://api.71vfi7l.com`）
- 鉴权：`lang / checkid / request-code / requestid / accept / content-type` 请求头快照（存于 `runtime/api_credentials.json` 的 `templates`，含 `getOriginalDataPB`、`getMatchBaseInfoByOddsPB`、`structureMatchBaseInfoByMidsPB` 及可选 `getOrderListPB`、`countUnsettleTickets`、`betPB`）。
- 响应：`code:"0000000"` 成功；`data` 以 `H4sI` 开头 → `base64 → gunzip → JSON`；`0401013` 会话失效；`0400300` 业务错误。
- 赔率 `ov ÷ 100000`；金额 `betAmount` 分；派彩 `backAmount` 在 `detailList`。
- 结算码 `betResult`：0 在途 / 2 走水 / 3 输 / 4 赢 / 5 赢半 / 6 输半 / 7,8 取消退本。
- 关键路径：`/yewu11/v2/m/getOriginalDataPB`、`/yewu11/v1/w/getMatchBaseInfoByOddsPB`、`/yewu11/v1/w/structureMatchBaseInfoByMidsPB`、`/yewu12/user/amount`、`/yewurecord/order/betRecord/getOrderListPB`、`/yewu13/v1/betOrder/betPB`（提交真单，仅人工）。
- `getOriginalDataPB` 场次对象没有联赛名字段；联赛名在 `tids_obj`（按 `tid` → `tn`，如「欧洲冠军联赛」），虚拟赛过滤用 `VIRTUAL_RE`。
- 玩法 `hpid`：足球独赢 1 / 大小 2 / 让球 4 / 半场 17,18,19；NBA 独赢 37 / 大小 38 / 让分 39；`csid=1` 足球、`csid=2` 篮球。
- 详见 `docs/MARKETS_AND_API_REFERENCE.md`、`.claude/skills/kaiyun-api.md`。

### 2.2 竞彩官方 `https://webapi.sporttery.cn/gateway/`
- `uniform/football/getMatchCalculatorV1.qry`（当日盘 `had/hhad/crs/ttg/hafu`）· `uniform/basketball/getMatchCalculatorV1.qry`
- `uniform/football/getUniformMatchResultV1.qry`（历史赛果）· `getFixedBonusV1.qry`（单场详情/变盘）· `getMatchHeadV1.qry` · `getMatchListV1.qry` · `getVoteV1.qry`
- 传统足彩：`lottery/getFootBallDrawInfoV2.qry`、`getFootBallDrawInfoByDrawNumV1.qry`

### 2.3 外部数据与本地端点
- 澳客 `okooo.com/jingcai/`、`okooo.com/soccer/match/<id>/history/`（页面抓取）
- Football-Data `https://www.football-data.co.uk/mmz4281/...`（免费免 Key）
- ESPN `https://site.api.espn.com/apis/site/v2/sports/...`（免费免 Key；本机需浏览器 UA 才不被 403）
- Understat（`curl_cffi`，本机有时返回 HTML 错误页 → 尽力而为）
- The Odds API v4 `https://api.the-odds-api.com/v4/sports/<key>/odds/`（Key 存 `runtime/sharp_api_credentials.json`；免费 500 credits/月，剩余配额看响应头 `x-requests-remaining`）
- 本地服务 `http://127.0.0.1:9000`（`/api/health` `/api/summary` `/api/day/<date>` `/api/gate` `/api/virtual` `/api/bet` `/api/trigger/refresh|settle|audit`；本机未部署 PG 时不启动）
- Edge CDP `http://127.0.0.1:9333`（仅会话保活与请求头重抓；启动参数见 `docs/MARKETS_AND_API_REFERENCE.md`）

---

## 三、数据采集能力（现成命令）

| 目标 | 命令 | 输出 |
|---|---|---|
| 竞彩即时赔率 | `node scraper.js odds` | `data/odds/` |
| 竞彩全量/历史/直播 | `node scraper.js all\|history [date]\|league\|support [date]\|ctzc [N]\|live` | `data/{odds,history,league,support,ctzc,live}/` |
| 竞彩当日盘 | `node tools/fetch_today_odds.js` | `data/today/` |
| 已开奖赛果 | `node tools/fetch_results.cjs [date]` | `data/results/` |
| 比分直播 | `node tools/fetch_live_scores.cjs [date]` | `data/live/` |
| 竞彩篮球历史赛果 | `node tools/fetch_basketball_results.cjs <start> <end>` | `data/history/basketball/` |
| 盘口变盘历史 | `node tools/track_odds_snapshots.js` | `data/today/` 增量 |
| 澳客列表/详情 | `node tools/okooo_jingcai.js [--force]` · `node tools/okooo_scraper.js match <id> [--force]` | `data/okooo_cache/` |
| Football-Data 单赛季 | `python tools/fetch_football_data.py --season 2627 --all` | `data/free_sources/football_data_2627.jsonl` |
| Football-Data 多赛季 | `python tools/fetch_football_data.py --seasons 2425,2526,2627 --all --out data/free_sources/football_data_multi.jsonl` | 合并去重 9586 行 |
| Football-Data 赛程尖盘 | `python tools/fetch_football_data.py --fixtures` | `data/free_sources/football_data_fixtures.jsonl` |
| ESPN 足球首发/NBA 伤停 | `python tools/fetch_espn_intel.py --sport nba` · `--sport soccer --league eng.1` | `data/free_sources/espn_*.json` |
| Understat xG | `python tools/fetch_xg.py`（尽力而为） | `data/xg/` |
| 开云 T-30 / T-2m 快照 | `node tools/ky_snapshot_collector.cjs --once`（或常驻） | `data/experiment_survival_100/snapshots/` |
| 开云全接口目录 | `node tools/ky_api_catalog.cjs` / `ky_api_full_capture.cjs`（只读） | `runtime/api_catalog*.json` |
| 训练宽表 + 归因 | `python tools/build_training_dataset.py --football-data data/free_sources/football_data_multi.jsonl` | `dataset/training_wide.jsonl` + `reports/attribution_report_<date>.md` |
| 脱敏遥测回传 | `node tools/export_shared_telemetry.cjs`（需 `snapshots/_state.json`） | 推 `data/daily-sync` |

> 字段映射要点：Football-Data 亚盘赔率列 `ahOpen/ahClose` 经 `fetch_football_data.py` 映射为 `sharpOpenAh/softOpenAh/sharpCloseAh`；`build_training_dataset.py` 只保留 `sharpOpenAh/softOpenAh`，宽表 9586 行（含亚盘赔率 9585、射正 9584）。

---

## 四、算法与模型能力

### 4.1 定价内核 `tools/pricing.cjs`（Node，SSOT；`app/src/shared/pricing.ts` 同构）
- 去水：`devigProportional`、`devigPower`、`devigShin`、`devigConservative`（取 Shin/Power 更保守值）
- Dixon-Coles：`dcScoreMatrix`、`dcHandicapProbs`、`dcTotalProbs`、`fitDixonColesJoint(fair1x2, ouTarget, rho=-0.10)`（多尺度模式搜索，收敛误差 <0.005）
- 精确 EV：整盘/半盘三态 `(pWin,pPush,pLose)`、四分之一盘 50/50 拆盘、`calcThreeStateEV`
- 凯利：`shrunkKelly(ev, execOdds, stdErr, zScore, ...)`（1/4 凯利 + 不确定性收缩 + 上限 10%）、`scaleConcurrentStakes(stakes, maxWindowExposure)`
- CLV：`calcCLV`、收盘价价值

### 4.2 NBA 正态分差内核（同在 `pricing.cjs`）
- `normalCdf` / `normalInvCdf`（Acklam，精度 <1e-9）
- `nbaMuFromMoneyline`（两项独赢去水反推 μ，σ=12.5）、`nbaSpreadProbs`（整数盘 ±0.5 连续性修正）、`nbaTotalProbs`（总分 σ=18.5）、`SIGMA_NBA_TOTAL=17.5`（扫描器内）

### 4.3 跨源对齐 `tools/match_crosswalk.cjs`
- `alignMatch({kickoffMs,home,away}, candidates)`：开赛差 ≤30min + 主客队名同时命中 + 唯一命中（歧义直接 `ambiguous`）
- `teamMatch`：中英文别名库（五大联赛高频队 + NBA 30 队）；可 `--add` 维护
- 跨源唯一映射 `data/experiment_survival_100/crosswalk.json`

### 4.4 只读扫描器（均不下单）
- **足球模型扫盘** `node tools/ky_ev_scan.cjs [hours=6] [minEv=0.02]`：1X2 + 大小球联合 Dixon-Coles → 让球线 EV；输出候选 JSON；带 `evaluateFootballQualityGate`（默认硬拦 `|line|>1.75`、`fitErr>0.010`、`maxFavProb>0.82`；`--tier-only` 只主流联赛）
- **NBA 模型扫盘** `node tools/ky_nba_scan.cjs`：`csid=2` 去虚拟；hpid 37/39/38；ESPN 伤停加权（Out=1.0 / Doubtful=0.7 / Questionable=0.3）
- **跨庄尖盘扫描** `node tools/ky_sharp_scan.cjs --sport all --hours 12 --min-ev 0.025 [--full-markets] [--sharp-file <jsonl>]`：
  - 先查开云免费赛程识别活跃联赛（`tids_obj.tn` 映射），空窗 0 扣点
  - The Odds API `regions=eu&markets=spreads`（单联赛 1 点；`--full-markets` 拉全玩法）
  - 5 分钟本地缓存 `runtime/sharp_odds_cache.json`；日志打印 `active_leagues / sharp_events / aligned / candidates / credits_used / credits_remaining / cache_hits`
  - 同线零误差 `EV = p_sharp_fair × odds_ky − 1`；移盘跨线用正态（NBA，扣 0.5%）/ 联合 DC（足球，扣 0.8%）折算；EV > +18% 熔断
  - 链上限 `fut.slice(0,1200)`（200 会截掉欧冠等正赛）

### 4.5 足球残差模型 `tools/train_residual_model.py`
- 市场先验 Power 去水 + 时间衰减 Dixon-Coles（180 天半衰期、对手强度迭代修正）+ 特征：`logit(p_soft)-logit(p_sharp)`（`w_delta_logit`）、`fatigue`、`sot_diff`（射正净差，零泄漏）
- IRLS 优化 + 分层对角 L2 `[500,400,8,300,200,500]` + 温度缩放（锚向 1.0，边界 [0.70,2.00]）
- 目标：`--target home`（1X2 主胜）| `--target ah`（亚盘覆盖，过滤整盘走水）
- 验证：Walk-Forward 按日分批、Block Bootstrap 95% CI；**双基线**（主基线 + alt 基线）须同时通过才 `verified=true`；`n>=300` 且 CI 上界 <0
- 命令：
  ```bash
  python tools/train_residual_model.py --football-data data/experiment_survival_100/dataset/training_wide.jsonl --target home --out data/experiment_survival_100/model/football_residual_v1.json
  python tools/train_residual_model.py --football-data data/experiment_survival_100/dataset/training_wide.jsonl --target ah   --out data/experiment_survival_100/model/football_residual_ah_v2.json
  python tools/train_residual_model.py --self-test
  ```
- 最近结果（三赛季 9586 场）：home nEval 9526、brierDiff −0.001171、altBrierDiff +0.001098 → `verified:false`；ah nEval 8878、brierDiff −0.000034 → `verified:false`

### 4.6 NBA 残差模型 `tools/train_nba_model.py`
- 市场先验（独赢/让分 Power 去水）+ 60 天半衰期对手强度净效率 + `b2b_diff` 背靠背 + `injury_diff` 伤停；IRLS + 温度缩放 + Block Bootstrap
- 输出 `data/experiment_survival_100/model/basketball_verified.json`；`--self-test`（`verified:false` Fail-Closed 正常）

### 4.7 Python 量化脚本
- `tools/dixon_coles.py`（纯数学引擎）· `tools/ou_calc.py --odds 1.90 3.40 4.10`（欧赔 → λ/μ → 大小球公平赔率）· `tools/ou_all.py [--date]`（批量今日大小球）· `tools/xg_quant.py --today`（npxG → DC → +EV）

### 4.8 归因与审计
- `build_training_dataset.py`：零泄漏宽表 + CLV 五类赛后归因（`GOOD_BET_UNLUCKY` 等）+ 报告 `reports/attribution_report_<date>.md`
- `node tools/weekly_audit.cjs`：周度 CLV 审计（1X2、AH 同线/移盘跨线、OU 同线/移盘；去水后配对；写 `reports/weekly_audit_<date>.md`）

---

## 五、执行层与账本能力

### 5.1 三态自动编排 `tools/ky_auto_executor.cjs`
```bash
node tools/ky_auto_executor.cjs --mode paper  [--sport football|nba|all] [--strategy model|sharp] [--hours 12] [--min-ev 0.03] [--tier-only] [--no-wait]
node tools/ky_auto_executor.cjs --mode shadow [--sport all] [--strategy sharp|model] [--hours 12] [--min-ev 0.025]
# live 仅人工在四把硬锁全过时执行（Agent 不代下）
```
- `paper` → `virtual/auto_paper_ledger.json`（含 `decisionExplain`：`pMkt1x2`/`dcLambdas`/`modelProb`/`evPct`/`kellyFrac`/`slippageDelta` 或 sharp 的 `sharpBook`/`sharpLine`/`sameLine`）
- `shadow` → `snapshots/AUTO_SIGNALS.md` + Toast，不下单
- 熔断：`runtime/KILL_SWITCH`、`runtime/auto_executor.lock`（10 分钟过期）· 连亏 3 笔 · 当日止损 · 在途敞口（`risk_config.json` `maxConcurrentOpenRisk` 默认 30）· 当日下注额 `dailyMaxRisk` · 同场当日去重 · `+30s` 滑点复核（线变/赔率跳水 >0.08 放弃）
- 风险参数：`data/experiment_survival_100/risk_config.json`、`autonomy_rules.json`
- 模型文件：`model/football_residual_v1.json`（home）、`model/football_residual_ah_v2.json`（ah）、`model/basketball_verified.json`（NBA）；跨玩法绑定防错（home 验证不能放行 ah）

### 5.2 门禁与信号
- `node tools/ky_signal_gate.cjs`：只读判定（OOS `verified=true`、非封盘、净 EV>+2.5%、+30s 滑点、时间窗 [30min,8h]、盘口一致）
- 扫盘计划 `sweep_plan.cjs`；模拟账本 `sim_ledger.cjs`；虚拟单 `ky_virtual_bet.cjs` / `ky_virtual_live.cjs`（滚球仅虚拟）

### 5.3 账本与对账
- `node tools/ky_recon.cjs [--json]` → `runtime/recon.json`（余额 / 订单列表 / 未结数三源；账本主键 `betNo` 15 位；派彩在 `detailList.backAmount`）
- `node tools/ky_reconcile.cjs`、`node tools/ky_order_lookup.cjs <kw>`、`node tools/ky_settle_ledger.cjs`（按平台结果结算本地 `ledger_user_orders.json`）、`node tools/ky_watch_orders.cjs`
- 真实账本 `ledger.json` / `ledger_user_orders.json` 与虚拟账完全隔离

### 5.4 会话保活与凭据
- 启动/恢复：确认 Edge CDP 9333 在线 → 用户人工登录 → `node tools/ky_capture_current.cjs`（活跃体育页）或 `node tools/ky_manual_capture.cjs`（大厅「进入游戏」）→ 写入 `runtime/api_credentials.json` → `node tools/ky_login_watch.cjs` 验证 `credentials_ok`
- 探测：`node tools/ky_probe_session.cjs`（只读）；`ky_api_auth.cjs` 提供 `load/save/saveMerged/getUserId/safeHeaders`（`userId` 来自 `KY_USER_ID` 或凭据文件，禁止硬编码）
- `runtime/login_status.json`：`{ok, checkedAt, lastLog}`，供跨庄窗口做 Fail-Closed 预检

---

## 六、本机自动化（本机 Windows 任务计划 + 仓库内 `ops/oddslab-auto\`）

> 定时任务已迁回本机 Windows 任务计划（`OddsLab-*`，`schtasks /query` 可查）；脚本与运行态统一在当前代码库 `D:\造物空间\Lab\odds-lab\ops\oddslab-auto\`，日志在 `logs\`。HR 服务器只保留开云网页与 `OddsLab-EdgeGuard` 保活，本机 `OddsLab-CdpTunnel` 通过 SSH 隧道连接 HR 的 CDP 9333。全部 `Asia/Shanghai`。

| 任务 | 时间 | 命令/脚本 | 说明 |
|---|---|---|---|
| 每日同步+回归 | 08:30 | `daily-sync.ps1` | fetch+ff-only 合并 → sim/sweep/pipeline/自检/typecheck/unit |
| 盘口采集 | 09:05 / 13:10 / 18:30 | `scrape-odds.ps1` | `node scraper.js odds` |
| 数据拉取 | 10:00 | `daily-fetch.ps1` | Football-Data 动态赛季 + Understat（尽力而为） |
| NBA 伤停 | 07:00 / 10:00 | `nba-injury.ps1` | `fetch_espn_intel.py --sport nba`（403 时尽力而为） |
| 训练宽表+归因 | 23:15 | `nightly-dataset.ps1` | 只用 `football_data_multi.jsonl` 建宽表；有 `_state.json` 才跑 `export_shared_telemetry.cjs` |
| 周度审计+重训 | 周日 23:30 | `weekly.ps1` | `weekly_audit` + 三赛季拉取 + 宽表 + home/ah 重训 |
| 跨庄影子扫描 | 19:30 / 22:30 / 02:30 / 07:30 | `sharp-shadow.ps1` | `ky_auto_executor --mode shadow --sport all --strategy sharp --hours 12 --min-ev 0.025`；先查 `login_status.json`，掉线 `SKIP login stale` |
| 登录严查守护 | 每 2 分钟 | `login-watch.ps1` | `ky_login_watch.cjs` + 写 `login_status.json`；状态翻转时 Toast 告警 |
| paper 执行器(15min) | 暂停 | `paper-executor.ps1` | 原双项目 paper，`--strategy model`；已暂停 |

> 关键约定：PowerShell 5.1 脚本**必须纯 ASCII**（中文注释会因 GBK 编码破坏解析）；`.ps1` 参数放在脚本内；no `Remove-Item`（用 Move/Copy 归档）。

---

## 七、故障处置 SOP

1. **登录掉线**（`credentials_stale_capturing` / `capture_failed` / 页面显示登录）：
   - 暂停登录守护 → 告知用户人工登录 → 标签页导回可用体育页（443 或 6501 `/game/sport/ob?enName=YBTY`）→ `ky_capture_current.cjs` / `ky_manual_capture.cjs` → `ky_login_watch.cjs` 确认 `credentials_ok` → 恢复守护 → `ky_sharp_scan.cjs` 验证链路
   - `daemon_start_failed ... KYDaemon` 在本机可忽略（无计划任务）
2. **跨庄 aligned=0**：先查 `active_leagues` / `tids_obj` 联赛名映射；再查扫描上限；再查开赛时间窗与别名
3. **API 扣点**：先看 `credits_remaining`；预算 = 每次 1–3 点 × 4 窗口/天；空窗 0 点；5 分钟缓存
4. **github.com 连不上**：DNS 给的 IP 可能被阻断；可达备用 IP `140.82.113.3` / `140.82.114.3`，用临时 `git -c http.sslVerify=false fetch https://<ip>/...` 或重试等待；勿改系统 hosts
5. **宽表重复行**：`build_training_dataset` 默认会 glob 全部 `data/football_data/*.jsonl` → 必须显式 `--football-data data/free_sources/football_data_multi.jsonl`
6. **锁文件**：`runtime/auto_executor.lock` 10 分钟过期；熔断时 `process.exit` 可能不释放，归档移动即可

---

## 八、验证与汇报

```bash
node tools/sim_test.cjs            # 21 组
node tools/sweep_test.cjs          # 14 组
node tools/pipeline_test.cjs       # 35 组
python tools/train_residual_model.py --self-test
python tools/train_nba_model.py --self-test
python tools/build_training_dataset.py --self-test
cd app && npm run typecheck && npm run test:unit
```

汇报模板（固定 5 项）：**代码版本**（main SHA）· **测试结果** · **服务与采集**（定时任务、登录状态、API 配额）· **今日信号与注单**（实单 0 + 影子/虚拟候选 + 资金）· **待人工处理项**。

---

## 九、相关文件索引

- `.claude/skills/odds-lab-ops.md` 同步/发版/每日循环 SOP
- `.claude/skills/kaiyun-api.md` 开云接口细节 · `kaiyun-survival-experiment.md` 生存实验
- `.claude/skills/jingcai-scraper.md` 竞彩接口 · `euroasia-ou.md` 欧亚盘 · `free-data-sources.md` 免费数据源
- `.claude/skills/model-vault.md` 模型库 · `backtest-learning.md` 回测 · `xg-quant.md` xG
- `docs/ARCHITECTURE_AND_OPS.md` 建模范式与时间表 · `docs/MARKETS_AND_API_REFERENCE.md` 玩法/接口/网址总览
- `AGENTS.md` · `README.md` · `data/experiment_survival_100/README*`、`risk_config.json`、`autonomy_rules.json`
