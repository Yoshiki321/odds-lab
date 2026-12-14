# AGENTS.md — Odds-Lab（盘口与赔率实验室 · 会话入口）

## 启动第一步（不可跳过）
- **全能力总技能（Skill）**：`.claude/skills/odds-lab-capabilities.md` —— 所有接口调用、数据采集、算法模型、执行器、账本对账与定时自动化的一张总清单。
- **总操作手册（Skill）**：优先读取 `.claude/skills/odds-lab-ops.md` 、`docs/ARCHITECTURE_AND_OPS.md` 与 `docs/MARKETS_AND_API_REFERENCE.md`（同步代码、玩法/接口/网址全清单、发版打包、核心文件地图、每日循环采集与风控下注全流程）。
**必读**：`C:\zwkj\竞彩助手\.claude\CLAUDE.md`（全文，铁律+纪律+定时现状+自我提升闭环）。
读不到就停下来问，不要凭猜测干活。
## 架构现状（2026-09-30）
- 常驻服 v2 在 **9000**，由 Windows 任务计划 `JC9000` 托管（开机自启+崩溃拉起），**不是** OpenCode 的子进程，别去杀它、别重复起（EADDRINUSE）。
- `C:\JCapp` = `C:\zwkj\竞彩助手\app`（ASCII 结，任务计划/脚本一律用这个路径，中文路径会被任务计划存成 `???`）。
- `C:\JCroot` = `C:\zwkj\竞彩助手`（同上）。
## 干活方式（省窗口）
- 全部操作走 `http://127.0.0.1:9000` 的 HTTP 接口，**不要用 shell 跑 npx/tsx**（Windows 下每次 shell 调用都会弹 CMD 窗口）。
- 现成触发器（POST）：
  - `/api/trigger/refresh?date=YYYY-MM-DD` 抓盘+评分+赛果+快照
  - `/api/trigger/settle` 结算真注/虚拟注
  - `/api/trigger/audit` 分档校准+EV门审计
- 只读接口：`/api/health` `/api/summary` `/api/day/<date>` `/api/days` `/api/diary[/<date>]` `/api/mistakes` `/api/score-status`。
## 铁律速记（详见 CLAUDE.md）
- 研判/下单/写日记只能由我做，server 只做机械层（抓取+评分），不研判。
- 实单五门禁：分≥48 · R5窗(30min~8h) · M-04欧赔EV>0 · 欧赔齐全 · 让球选向含「让」。
- 注额：实单50 / 加注100 / 单日累计≤300 / 单场一单 / 日亏150停手。
- 缺席默认 = 不买。任何复盘点没覆盖到，就当没信号。
- EV门是印钞机，分数只负责入围；无欧赔永不实单（audit 247场：EV>0 组 ROI+39% vs EV≤0 组 −10%）。
- 日记：只写球（场次/盘口/信号/买卖/资金/结算），空仓也记一行。
- **接口优先 + 会话保活铁律（2026-12-01 用户定）**：
  - **业务操作只走接口**：日常扫盘、采集、查余额、查订单、下注、结算一律走 HTTP API / 现成 CLI；禁止为了这些操作打开或重启浏览器抓数据；浏览器不得代替接口下单/查单。
  - **掉线不等于浏览器没开**：`0401013` 是服务端判定 session 无效；本地 cookie/profile/页面常开不保证服务端不过期；API 用的 `checkid` / `request-code` / `requestid` 等是请求头快照，过期后要重抓。本规则只能让系统自动恢复，**不能保证“永远不掉线”**。
  - **允许常驻保活浏览器**：允许一个专用、最小化、持久 profile 的浏览器常开，**只**用于会话保活、检测登录态、周期性重抓请求头；不用隐身/临时 profile，不清 cookie/site data，不 logout，不重复登录其他窗口，不关/重载/丢弃 tab；机器不休眠、网络稳定；尽量关闭后台节流；能否真正续期以目标站点是否有刷新接口为准。
  - **启动与恢复边界**：常驻保活浏览器需要用户明确授权，先人工登录一次再常开；允许自动维护/重抓，但默认**不自动拉起浏览器**、不在 `0401013` 后盲目反复重开/登录；掉线即停止调用，转一次人工登录 + 重抓 + 回到接口模式。用户说暂停/后台全关或不开浏览器时，不自动拉起；恢复需用户明确说恢复/授权。
  - **安全红线**：账号密码、cookie、token、`api_credentials.json`、`.edge-auto`/浏览器 profile 不写入项目文件、不提交 git、不外发；不记录敏感请求头；浏览器自己的本机 profile 可保留会话，API 输出只保存 `safeHeaders` 且不含 `cookie`/`sec-*`；不用浏览器点击真单。真单仍走接口 + `ky_bet_live`/`ky_api_bet` + `ALLOW_LIVE_BET=YES_I_CONFIRM` + 五门禁 + fail-closed，`acceptOdds=1`，不重试；模型未 `verified=true` 只虚拟。
