# NBA 残差模型真实数据回填与样本外验证（2026-12-24）

## 1. 数据来源与范围

- 来源：ESPN 公开 NBA API（`site.api.espn.com` 赛程/赛果 + `sports.core.api.espn.com` 赔率），本地缓存于 `C:\zs\oddslab-auto\data\nba_cache\`。
- 抓取区间：2025-10-01 ~ 2026-12-23（美国东部日期），仅保留 `season.slug=regular-season`、已完赛、非中立场的比赛。
- 原始事件 1,680 场；缺失可用让分盘口 5 场；最终 **1,675 场**，日期 2025-10-21 ~ 2026-12-23。
  - 2025-26 赛季：1,224 场
  - 2026-27 赛季（截至 12-23）：451 场
- 剔除：非常规赛/未完成 233 场、中立场 8 场、无可用赛前让分盘口 5 场。
- 赔率来源：优先 DraftKings（provider 100，1,425 场），其次 ESPN BET（provider 58，250 场）；排除 Live Odds 项。
- 字段口径：
  - `spread_line`：主队让分（负数=主让），取收盘盘口；
  - `odds_spread`：主/客两项让分赔率；1,666 场成功取到收盘赔率，9 场退回当前盘口赔率；
  - `delta_line = spread_line - open_line`（收盘盘口 − 开盘盘口，非零 1,263 场）；
  - `b2b_diff`：按美国东部本地日期计算上一场是否背靠背，主队背靠背 -1、客队背靠背 +1（非零 399 场）；
  - `injury_diff`：**全部为 0**。ESPN 历史接口未提供可复现的赛前伤停量化明细，本数据集不做伪造。
- 输出：`C:\zs\oddslab-auto\data\nba_wide.jsonl`（1,675 行）。该文件只作为本地训练输入，未覆盖仓库内任何文件。

## 2. 真实训练与 Walk-Forward 验证

命令：

```powershell
python tools\train_nba_model.py --dataset C:\zs\oddslab-auto\data\nba_wide.jsonl --out C:\zs\oddslab-auto\models\exp-20261224-nba\basketball_verified.json
```

训练脚本不变：每日只用之前历史拟合，预测当日；市场基线为让分赔率去水概率；验证门禁 n≥300 且 Block Bootstrap 95% CI 上界 < 0。

| 指标 | 数值 |
|---|---:|
| 总行数（totalLoaded） | 1,675 |
| 评估场次（nEval） | 1,607 |
| 模型 Brier | 0.250897 |
| 市场基线 Brier | 0.249705 |
| Brier 差（模型 − 基线） | +0.001192 |
| 95% CI | [-0.000001, +0.002479] |
| 温度 | 1.55 |
| `oosBeatsBaseline` | false |
| `verified` | **false** |

权重（最后一次历史拟合）：`w_mkt=1.041058822066`，`w_stat_diff=0.00616478225`，`w_delta_line=-0.007513485143`，`w_b2b=-0.042554396905`，`w_injury=0.0`，`bias=-0.007545936239`。

结论：模型点估计与 CI 均未显示跑赢市场；`verified=false`，不能作为实单模型使用。本次没有修改 `data/experiment_survival_100/model/basketball_verified.json`，也没有放宽任何验证阈值。

## 3. 局限

1. NBA 模型训练代码的固定特征只有 5 项；当前仅回填了让分盘口、开盘/收盘盘口移动与背靠背，`injury_diff=0`。
2. 赔率来自 ESPN 汇总的 DraftKings/ESPN BET，而非执行端使用的开云/尖盘，存在数据源分布差。
3. 使用收盘盘口及收盘赔率进行历史评估，是假设临场可成交的基准测试；周末/临场伤停变化未覆盖。
4. 本次只跑了现行 NBA 模型，没有通过调参或换门禁“凑”通过；若继续研究，应先补齐伤停/首发和跨盘口数据，并用独立赛季复验。
