# 接口全量测试与台账记录（2026-12-09）

> 测试方式：已登录浏览器会话 + 项目自带只读脚本；未提交任何真实订单。
> 接口域：`https://api.71vfi7l.com`；鉴权头：`lang / checkid / request-code / requestid / accept / content-type`。

## 一、只读接口测试结果

| 接口 | 方法 | 结果 | 说明 |
|---|---|---|---|
| `getOriginalDataPB` | GET | ✅ `0000000` | 379,375 bytes；`spList / tids_obj / matchsList / menus`，1859 场 |
| `getMatchBaseInfoByOddsPB` | POST | ✅ 已捕获 | 请求头快照已保存，EV 扫盘实测可用 |
| `structureMatchBaseInfoByMidsPB` | POST | ✅ 已捕获 | 请求头快照已保存 |
| `/yewu12/user/amount` | GET | ✅ `0000000` | 余额 **¥123.15**；解析到平台 userId 并已本地保存 |
| `/yewurecord/order/betRecord/getOrderListPB` | POST | ✅ `0000000` | 历史订单 44 笔；当前无在途 |
| `/yewurecord/order/betRecord/countUnsettleTickets` | GET | ⚠️ `0400300` | 未捕获该接口模板，当前路径返回业务错误码；不阻断对账 |
| `/yewu12/user/getUserInfoPB` | GET | ⚠️ `0400300` | 业务错误码；userId 已由余额接口反解 |
| `/yewu11/v1/user/getUserInfoPB` | GET | ❌ 404 | 路径不存在 |
| `/yewu11/v1/m/common/getSystemTime` | GET | ❌ 404 | 路径不存在 |
| `/yewu11/v1/m/common/getCategoryList` | GET | ❌ 404 | 路径不存在 |

结论：核心链路（赛程/盘口/赔率/余额/订单）全部可用；3 个辅助接口路径不对，不影响主流程。

## 二、三源对账（`ky_recon.cjs`）

- 余额：¥123.15
- 订单（API）：44 笔；结算分布 赢 19 / 赢半 1 / 输 22 / 其他 2 / 在途 0
- 净盈亏（按订单）：−491.47（历史旧单，非本系统账本产生）
- 系统账本记录：0 条
- 未结数接口：null（模板缺失）

## 三、只读 EV 扫盘（`ky_ev_scan.cjs 6 0.03`）

扫描 82 场，3 个 +EV 候选：

| mid | 赛事 | 线 | 赔率 | EV% | 备注 |
|---|---|---|---|---|---|
| 5903669 | 卢旺达爱国军 vs 东方之星 | -2.5 | 1.92 | 7.63 | 联合 OU 拟合 |
| 5903679 | 皇家马德里 vs 马德里CFF | -2.25 | 1.90 | 7.16 | 已落虚拟单 |
| 5685766 | 拜仁慕尼黑 vs 布拉格斯拉维亚 | -2.25 | 2.01 | 3.98 | 欧冠 |

## 四、Paper 全链路（零真钱）

`node tools/ky_auto_executor.cjs --mode paper --hours 6 --min-ev 0.03`

- 本轮执行：1 笔虚拟单 ✅
- 虚拟台账累计：2 笔（均为 `open`）
  1. `PAPER-5942203-1796746799421` 肯维岛 vs 洛斯托夫特镇 · 主 -2.75 @1.97 · ¥10 · EV 9.54%
  2. `PAPER-5903679-1796747392178` 皇家马德里 vs 马德里CFF · -2/2.5 @1.90 · ¥10 · EV 7.16%
- 台账文件：`data/experiment_survival_100/virtual/auto_paper_ledger.json`
- 决策快照含 `decisionExplain`（市场概率、DC λ、拟合误差、EV、凯利分数）

## 五、真单状态

**未下任何真单。** 模型 `football_residual_v1.json` 为 `verified: false`（`oosBeatsBaseline: false`），按项目铁律「模型未 verified=true 只虚拟」及五门禁，live 模式被 Fail-Closed 熔断拦截（`checkCircuitBreakers` 第 163–170 行）。未使用 `ALLOW_UNVERIFIED_MODEL` 绕过该门禁。
