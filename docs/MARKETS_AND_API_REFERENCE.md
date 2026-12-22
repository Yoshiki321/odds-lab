# Odds-Lab 玩法口径、接口清单与运行边界总览

> 本文档是新环境/新 Agent 接管仓库后的**统一业务与接口速查手册（SSOT）**，将原本分散在 `.claude/skills/` 与各工具脚本中的玩法、接口路径、响应解包规则、网址与执行限制集中归档（不含任何账号、密码、Cookie、Token 或个人 `userId`）。

---

> 实盘入口现统一使用同一账本，独赢入口仅接受有对应模型的主胜及明确预期赔率。详见[算法修复与验证记录](ALGORITHM_VERIFICATION.md)。

## 一、下注方法（玩法与结算口径）

### 1. 中国竞彩官方（场次池 + 参考盘口）
| 项目 | 玩法 | 接口池字段 |
|---|---|---|
| 足球 | 胜平负 | `had` |
| 足球 | 让球胜平负 | `hhad`（配合 `goalLine`） |
| 足球 | 比分 / 总进球 / 半全场 | `crs` / `ttg` / `hafu` |
| 足球 | 混合过关、串关、单关 | `channel=c` 全池 |
| 篮球 | 胜负 / 让分 / 大小分 / 胜分差 | `mnl` / `hdc` / `hilo` / `wnm` |

### 2. 欧亚盘（真实结算口径：365 终指亚盘 / 99 家欧赔）
- **亚盘让球（AH）**：上盘 / 下盘，支持单场独立投注（如主队 `-1.5 @1.90`）
- **大小球（OU）**：大 / 小 `2.0 / 2.25 / 2.5 / 2.75 / 3.0 / 3.5…`（与 1X2 联合 Dixon-Coles 拟合总进球强度）
- **欧赔独赢（1X2）**：主胜 / 平 / 客胜（Power / Shin 去水）
- **结算口径**：赢 / 输 / 走盘（Push，退本 `pnl=0`）/ 赢半 / 输半（四分之一盘 `.25/.75`，开云斜杠格式如 `-0/0.5`、`-0.5/1`、`2/2.5`、`2.5/3`）

### 3. 开云 KY（接口下注玩法映射）
| 玩法 | `hpid` | 备注 |
|---|---|---|
| 全场独赢 | `1`（部分场次 `37`） | `ot`: `1` 主 / `X` 平 / `2` 客 |
| 全场大小 | `2` | `ol[0]` 大 / `ol[1]` 小，`hl.hv` 为盘口线 |
| 全场让球 | `4` | `ot`: `1` 主 / `2` 客，`hl.hv` 为盘口线 |
| 上半场独赢 / 大小 / 让球 | `17` / `18` / `19` | 足球半场盘口 |
| **NBA / 篮球独赢** | `37` | `csid=2`，两项胜负（无平局） |
| **NBA / 篮球大小分** | `38` | `csid=2`，全场总分大小 |
| **NBA / 篮球让分** | `39` | `csid=2`，全场让分盘（支持正态分差连续性修正） |

- 支持单关、串关（`seriesOrders[].orderDetailList[]`）、预约单（PreBet）、提前兑现（Cash Out）
- **滚球 LIVE**：当前阶段**仅允许虚拟单**（`tools/ky_virtual_live.cjs`），不走实单
- **核心下单参数**：`acceptOdds=1`（仅接受更好或不变赔率，拒绝更差赔率）、`marketTypeFinally: "EU"`、接口赔率 `ov` 为实际赔率 `× 100000`

### 4. 执行体系与账本隔离
- **三态自动化编排器**：`tools/ky_auto_executor.cjs`（支持 `--sport football|nba|all`，NBA 扫盘走 `tools/ky_nba_scan.cjs`，NBA 残差验证走 `tools/train_nba_model.py` → `model/basketball_verified.json`）
  - `paper`（默认）：零资金风险全自动跑闭环，记录 `decisionExplain` 到 `data/experiment_survival_100/virtual/auto_paper_ledger.json`
  - `shadow`：输出信号至 `snapshots/AUTO_SIGNALS.md` 并弹桌面 Toast，待人工确认
  - `live`：需四把硬锁全过（无 `runtime/KILL_SWITCH` + `ALLOW_LIVE_BET=YES_I_CONFIRM` + 模型 `verified=true` + 风控四算与连亏/日亏熔断全通过 + `+30s` 滑点复核）才单次调用 `tools/ky_bet_live.cjs`，不重试
- **底层实单脚本**：`tools/ky_bet_live.cjs` / `tools/ky_api_bet.cjs`（默认锁定，必须显式 `ALLOW_LIVE_BET=YES_I_CONFIRM`）
- **虚拟单与账本隔离**：
  - 模拟账本：`simulation.json`、`virtual/auto_paper_ledger.json`、`virtual/live_virtual.json`
  - 真实账本：`ledger.json`、`ledger_user_orders.json`（均在 `.gitignore` 屏蔽，严禁提交）
- **自我升级闭环**：`tools/build_training_dataset.py`（零泄漏训练宽表 + 五类 CLV 赛后归因报告）→ `tools/export_shared_telemetry.cjs`（每日 23:15 脱敏推送 `data/daily-sync`）→ `tools/train_residual_model.py`（周度 Walk-Forward 重训与 Fail-Closed 门禁）
- **历史实验策略槽位**：M1 `P2a_gl1`、M2 四维偏差、M3 冷门错杀、M4 让-1陷阱反向、M5 CRS 比分（各策略独立统计，未通过 OOS 验证前不放行实单）

---

## 二、核心接口清单

### 1. 开云 KY 体育接口（动态推导 `origin`，历史常用域 `https://api.71vfi7l.com`）

**赛程与盘口**
- `GET/POST /yewu11/v2/m/getOriginalDataPB`（或 `/yewu11/v1/w/getOriginalDataPB`）：全量赛事列表与开赛时间戳 `mgt`
- `POST /yewu11/v1/w/structureMatchBaseInfoByMidsPB`：按 `mids` 批量查赛事基础结构
- `POST /yewu11/v1/w/getMatchBaseInfoByOddsPB`：**单场实时盘口权威来源**（1X2 / 让球 / 大小球）
- `POST /yewu11/v2/w/getAllMatchesOddsPB` / `structureTournamentMatchesPB` / `getMatchLimitInfoByMidsNewPB`
- `POST /yewu11/v1/w/getAllInPlayMatchListPB`（滚球列表）、`GET /yewu11/v2/matchAnalysis/liveEventsPB`（实时事件）
- 其他辅助接口：`findTopMatchsPB`、`findTopIdsPB`、`collectMatchesPB`、`getOutrightDisplayMatchsPB`、`findPlaySortPB`、`findPlayTopPB`、`getCategoryList`、`loadTournamentMatchPB`、`loadMappingPB`、`loadNameListPB`、`menu/initPB`、`eventCollectionPB`、`tabSwitchPB`、`getSystemTime`、`currentTimeMillis`、`playbackVideoUrlPB`

**账户与订单**
- `POST /yewu13/v1/betOrder/betPB`：**提交真实订单**（单次提交，不重试）
- `POST /yewurecord/order/betRecord/getOrderListPB`：订单明细与结算查询（`userId` 必须通过环境变量 `KY_USER_ID` 或本地 `api_credentials.json` 注入，严禁硬编码）
- `GET /yewurecord/order/betRecord/countUnsettleTickets?outright=0`：未结单数（部分时段返回 `0400300` 已废弃，未结敞口以账本与订单列表为准）
- `GET /yewurecord/order/betRecord/getPreBetOrderListPB`：预约单列表
- `POST /yewu13/order/betRecord/queryCashOutMaxAmountListPB`：提前兑现报价
- `GET /yewu12/user/amount`（余额）、`/yewu11/v1/user/getUserInfoPB`、`/yewu12/user/getUserInfoPB`
- 主站登录相关：`/site/api/v1/user/login`、`/site/api/v1/user/member/getLoginAuthCode`、`/site/api/v1/user/member/info`（无签名返回 `6003`）

**响应解包与结果码规范**
- 正常返回 `code: "0000000"`；会话失效返回 `code: "0401013"`（需人工重新登录刷新请求头）
- 当 `data` 为以 `H4sI` 开头的字符串时，需做 `base64 decode -> gunzip -> JSON.parse`
- 赔率字段 `ov` 需除以 `100000`；下注金额 `betAmount` 单位为分（`÷ 100` 为元）；派彩 `backAmount` 在 `detailList` 层
- `betResult` 结算码：`0` 在途 / `2` 走水（退本） / `3` 输 / `4` 赢 / `5` 赢半 / `6` 输半 / `7,8` 取消或退本
- 回执 `orderNo`（16 位）与订单列表 `betNo`（15 位）不同，对账与账本主键以列表 `betNo` 为准

### 2. 中国竞彩网（`https://webapi.sporttery.cn/gateway/`）
- `uniform/football/getMatchCalculatorV1.qry` / `uniform/basketball/getMatchCalculatorV1.qry`（当日盘口）
- `uniform/football/getUniformMatchResultV1.qry` / basketball（历史赛果）
- `uniform/football/getFixedBonusV1.qry`（单场详情与赔率变化历史）
- `uniform/football/getMatchHeadV1.qry`（排名/队徽）、`getMatchListV1.qry`（赛程）、`getVoteV1.qry`（支持率）
- `uniform/football/league/getLeagueListV1.qry`、`getMatchResultV1.qry`、`uniform/fb/getMatchDataPageListV1.qry`
- `lottery/getFootBallDrawInfoV2.qry`、`getFootBallDrawInfoByDrawNumV1.qry`（传统足彩）

### 3. 澳客 Okooo & 免费免 Key 量化数据源
- **澳客**：竞彩列表页与单场历史页（亚盘、99 家欧赔、365 终指、近况赢盘率）
- **Football-Data.co.uk**（`tools/fetch_football_data.py`）：11 个欧洲联赛尖盘初/收盘与赛果
- **ESPN Public JSON API**（`tools/fetch_espn_intel.py`）：足球 T−50m 首发/阵型与 NBA 伤停
- **Understat**（`tools/fetch_xg.py`，尽力而为）：五大联赛 xG / npxG
- **OpenLigaDB**：德甲 / 德乙官方级开源赛程与比分

### 4. 本地服务与调试端点
- `http://127.0.0.1:9000`：`/api/health`、`/api/summary`、`/api/day/<date>`、`/api/gate`、`/api/virtual`、`/api/bet`、`/api/trigger/refresh|settle|audit`
- `http://127.0.0.1:9333`：授权后的常驻保活 Edge CDP 端口（仅用于登录态保活与请求头重抓，不用于日常扫盘/下单）

---

## 三、常用网址速查

| 用途 | 网址 | 备注 |
|---|---|---|
| KY 网页前端 | `https://user-pc-new.zqt0510.com` | 体育子应用前端 |
| KY 主站登录页 | `https://www.w7spda.vip/user/login` | 443 端口可用 |
| KY 历史备用入口 | `https://www.w7spda.vip:6501/` | 6501 端口视线路可能不通 |
| KY 接口参考域 | `https://api.71vfi7l.com` | 代码内已改为按捕获模板动态推导 `origin` |
| 竞彩官方网/网关 | `https://www.sporttery.cn/` · `https://webapi.sporttery.cn/gateway/` | 公开只读 |
| 澳客 | `https://www.okooo.com/jingcai/` · `https://www.okooo.com/soccer/match/<matchId>/history/` | 页面抓取参考 |
| GitHub 仓库 | `https://github.com/Yoshiki321/odds-lab` | 主分支 `main` + 遥测分支 `data/daily-sync` |
| 本地看板 / CDP | `http://127.0.0.1:9000` · `http://127.0.0.1:9333` | 仅本机回环 |

---

## 四、运行红线与当前限制

1. **实单四把硬锁**：真实下单必须同时满足无 `runtime/KILL_SWITCH`、`ALLOW_LIVE_BET=YES_I_CONFIRM`、模型 `verified=true`（样本外 `n >= 300` 且 95% CI 上界 `< 0`）以及 `risk_config.json` 四算与连亏/日亏熔断全通过；`acceptOdds=1`，单次提交绝不重试。
2. **模型未验证只跑虚拟**：当前 `verified=false` 时信号门保持 `NO_SIGNAL`，自动任务仅运行 `paper` / `shadow` 模式。
3. **会话保活边界**：`0401013` 为服务端会话失效，掉线即停止接口调用与重启风暴，需人工重新登录一次后刷新 `runtime/api_credentials.json`（权限 `0600`，绝不入库）。
4. **敏感信息零入库**：`app/config/db.json`、`*credentials*`、`ledger*`、`userId`、Cookie、Token 与 `.edge-auto/` 严禁写入代码或提交至 Git。
