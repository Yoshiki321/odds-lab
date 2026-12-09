# Odds-Lab 训练宽表与 CLV 赛后归因报告（2026-12-08）

## 1. 训练数据宽表覆盖度
- 零泄漏训练宽表样本数：**1570** 场
- 含亚盘主线特征：**1570** 场｜含 Understat npxG 特征：**0** 场｜休整天数疲劳差：**100%**
- 开云快照累计：`mainOk=0` · `closingOk=0` · `missing=0`

## 2. 决策 CLV 归因分布（用于指导下一轮算法调优）
- 总跟踪决策数：**0** 笔
- `GOOD_BET_WON`（打赢收盘且盈利）：**0**
- `GOOD_BET_UNLUCKY`（打赢收盘但爆冷，正常方差勿乱调参）：**0**
- `LUCKY_BAD_BET`（未打赢收盘靠运气赢，警惕高估 EV）：**0**
- `BAD_BET_LATE_INFO`（临场逆向移盘/漏首发伤停）：**0**
- `BAD_BET_MODEL_BIAS`（系统性模型定价偏差，首要迭代目标）：**0**
- `PUSH_OR_PENDING` / `NO_CLOSING_CLV`：**0**
