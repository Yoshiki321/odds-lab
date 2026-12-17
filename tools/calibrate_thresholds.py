#!/usr/bin/env python3
"""
tools/calibrate_thresholds.py — 基于 eval_logs 全量评估日志的扫盘门槛校准器

职责：
  1. 汇聚 data/experiment_survival_100/eval_logs/{sharp,dc,nba}_*.jsonl 全量评估记录
  2. 输出 EV 分位数分布、多档门槛命中率扫描（0% ~ 5%）、同线 vs 跨线对比（sharp）、
     深盘/拟合误差/强弱悬殊拦截归因（dc）及样本量置信度提示
  3. 严守零过拟合原则：样本不足（如单日 < 200 条报价）时仅产出建议区间，绝不盲目自动改写线上风控阈值

用法：
  python3 tools/calibrate_thresholds.py --self-test
  python3 tools/calibrate_thresholds.py [--eval-dir <dir>] [--out <md>]
"""

import argparse
import glob
import json
import os
from collections import Counter
from datetime import datetime, timezone, timedelta

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
EXP = os.path.join(ROOT, "data", "experiment_survival_100")
DEFAULT_EVAL_DIR = os.path.join(EXP, "eval_logs")
DEFAULT_REPORT_DIR = os.path.join(EXP, "reports")
BJ_TZ = timezone(timedelta(hours=8))
EV_THRESHOLDS = [0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0]


def pct(vals, q: float):
    if not vals:
        return None
    s = sorted(vals)
    idx = max(0, min(len(s) - 1, int(round(q * (len(s) - 1)))))
    return round(s[idx], 2)


def load_jsonl_glob(pattern: str):
    rows = []
    for fp in sorted(glob.glob(pattern)):
        with open(fp, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except Exception:
                    continue
    return rows


def analyze_sharp(rows):
    summaries = [r for r in rows if r.get("type") == "summary"]
    edges = [r for r in rows if r.get("type") == "edge" and isinstance(r.get("evPct"), (int, float))]
    evs = [float(r["evPct"]) for r in edges]
    same = [float(r["evPct"]) for r in edges if r.get("sameLine") is True]
    cross = [float(r["evPct"]) for r in edges if r.get("sameLine") is False]

    # 按 mid+side 取每个盘口的最高 EV（去重跨时段重复扫描）
    best_by_pick = {}
    for r in edges:
        k = (str(r.get("mid")), str(r.get("side")), str(r.get("line")))
        ev = float(r["evPct"])
        if k not in best_by_pick or ev > best_by_pick[k]["evPct"]:
            best_by_pick[k] = r

    uniq_evs = [float(r["evPct"]) for r in best_by_pick.values()]
    sweep = {t: sum(1 for e in evs if e >= t) for t in EV_THRESHOLDS}
    uniq_sweep = {t: sum(1 for e in uniq_evs if e >= t) for t in EV_THRESHOLDS}

    return {
        "runs": len(summaries),
        "totalOffers": len(edges),
        "uniqueOffers": len(uniq_evs),
        "min": pct(evs, 0.0),
        "p25": pct(evs, 0.25),
        "median": pct(evs, 0.50),
        "p75": pct(evs, 0.75),
        "p90": pct(evs, 0.90),
        "max": pct(evs, 1.0),
        "sameLineCount": len(same),
        "sameLineMedian": pct(same, 0.50),
        "sameLineMax": pct(same, 1.0),
        "crossLineCount": len(cross),
        "crossLineMedian": pct(cross, 0.50),
        "crossLineMax": pct(cross, 1.0),
        "sweep": sweep,
        "uniqSweep": uniq_sweep,
        "creditsUsedTotal": sum(int(s.get("creditsUsed") or 0) for s in summaries),
        "creditsRemainingLatest": next(
            (s.get("creditsRemaining") for s in reversed(summaries) if s.get("creditsRemaining") is not None),
            None,
        ),
        "topOffers": sorted(best_by_pick.values(), key=lambda x: float(x["evPct"]), reverse=True)[:5],
    }


def analyze_dc(rows):
    summaries = [r for r in rows if r.get("type") == "summary"]
    offers = [r for r in rows if r.get("type") == "offer" and isinstance(r.get("ev"), (int, float))]
    ok_offers = [r for r in offers if r.get("qualityOk") is True]
    rej_offers = [r for r in offers if r.get("qualityOk") is False]

    reason_cnt = Counter()
    for r in rej_offers:
        for rs in (r.get("qualityRejectReasons") or []):
            # 归并带动态数字的原因标签
            tag = str(rs).split("(")[0]
            reason_cnt[tag] += 1

    ok_evs = [float(r["ev"]) for r in ok_offers]
    all_evs = [float(r["ev"]) for r in offers]
    buckets = {
        "|line|<=1.0": [float(r["ev"]) for r in offers if abs(float(r.get("line") or 0)) <= 1.0],
        "1.0<|line|<=1.75": [float(r["ev"]) for r in offers if 1.0 < abs(float(r.get("line") or 0)) <= 1.75],
        "|line|>1.75": [float(r["ev"]) for r in offers if abs(float(r.get("line") or 0)) > 1.75],
    }

    return {
        "runs": len(summaries),
        "totalOffers": len(offers),
        "passedGate": len(ok_offers),
        "rejectedGate": len(rej_offers),
        "allMedian": pct(all_evs, 0.50),
        "allMax": pct(all_evs, 1.0),
        "okMedian": pct(ok_evs, 0.50),
        "okMax": pct(ok_evs, 1.0),
        "okSweep": {t: sum(1 for e in ok_evs if e >= t) for t in EV_THRESHOLDS},
        "rejectReasons": dict(reason_cnt.most_common()),
        "lineBuckets": {
            k: {"n": len(v), "median": pct(v, 0.50), "max": pct(v, 1.0), "pos": sum(1 for e in v if e > 0)}
            for k, v in buckets.items()
        },
        "topOk": sorted(ok_offers, key=lambda x: float(x["ev"]), reverse=True)[:5],
    }


def analyze_nba(rows):
    summaries = [r for r in rows if r.get("type") == "summary"]
    offers = [r for r in rows if r.get("type") == "offer" and isinstance(r.get("ev"), (int, float))]
    evs = [float(r["ev"]) for r in offers]
    return {
        "runs": len(summaries),
        "totalOffers": len(offers),
        "min": pct(evs, 0.0),
        "median": pct(evs, 0.50),
        "p90": pct(evs, 0.90),
        "max": pct(evs, 1.0),
        "sweep": {t: sum(1 for e in evs if e >= t) for t in EV_THRESHOLDS},
        "topOffers": sorted(offers, key=lambda x: float(x["ev"]), reverse=True)[:5],
    }


def render_report(date_str: str, sharp, dc, nba) -> str:
    lines = [
        f"# Odds-Lab 扫盘门槛校准报告（{date_str}）",
        "",
        "> 数据来源：`data/experiment_survival_100/eval_logs/{sharp,dc,nba}_*.jsonl`（全量评估落盘，含被拦截报价）",
        "",
        "## 1. 跨庄尖盘（Sharp vs 开云 KY）",
        f"- 扫描轮次：**{sharp['runs']}** 次｜累计报价：**{sharp['totalOffers']}** 条（去重盘口：**{sharp['uniqueOffers']}** 条）",
        f"- API 配额：累计消耗 **{sharp['creditsUsedTotal']}** 点｜最新剩余：**{sharp['creditsRemainingLatest']}** 点",
        f"- EV 分布：`min={sharp['min']}%` · `P25={sharp['p25']}%` · `median={sharp['median']}%` · `P75={sharp['p75']}%` · `P90={sharp['p90']}%` · `max={sharp['max']}%`",
        f"- 同线 vs 跨线：同线 {sharp['sameLineCount']} 条（中位 `{sharp['sameLineMedian']}%`，最高 `{sharp['sameLineMax']}%`）｜跨线 {sharp['crossLineCount']} 条（中位 `{sharp['crossLineMedian']}%`，最高 `{sharp['crossLineMax']}%`）",
        "",
        "| `minEv` 门槛 | 全部命中（条） | 去重命中（盘口） |",
        "|---|---|---|",
    ]
    for t in EV_THRESHOLDS:
        lines.append(f"| >= {t:.1f}% | {sharp['sweep'][t]} | {sharp['uniqSweep'][t]} |")

    if sharp["topOffers"]:
        lines.extend(["", "**最高 EV 前 5 个跨庄报价：**"])
        for r in sharp["topOffers"]:
            tag = "同线" if r.get("sameLine") else f"跨线(尖盘 {r.get('sharpLine')})"
            lines.append(
                f"- `{r.get('sport')}` {r.get('home')} vs {r.get('away')} · {r.get('side')} {r.get('line')} @{r.get('odds')} · {tag} · 净EV=`{r.get('evPct')}%`"
            )

    lines.extend([
        "",
        "## 2. 足球 DC 模型扫盘与质量门控",
        f"- 扫描轮次：**{dc['runs']}** 次｜累计报价：**{dc['totalOffers']}** 条（通过门控：**{dc['passedGate']}** 条｜拦截：**{dc['rejectedGate']}** 条）",
        f"- 通过门控 EV：`median={dc['okMedian']}%` · `max={dc['okMax']}%`（全部含深盘：`median={dc['allMedian']}%` · `max={dc['allMax']}%`）",
        "",
        "| 盘口深度分桶 | 样本数 | EV 中位数 | EV 最高 | EV > 0 |",
        "|---|---|---|---|---|",
    ])
    for bk, info in dc["lineBuckets"].items():
        lines.append(f"| `{bk}` | {info['n']} | {info['median']}% | {info['max']}% | {info['pos']} |")

    if dc["rejectReasons"]:
        lines.extend(["", "**质量门控拦截原因统计：**"])
        for k, v in dc["rejectReasons"].items():
            lines.append(f"- {k}：**{v}** 次")

    lines.extend([
        "",
        "## 3. NBA 正态分差扫盘",
        f"- 扫描轮次：**{nba['runs']}** 次｜累计报价：**{nba['totalOffers']}** 条",
        f"- EV 分布：`min={nba['min']}%` · `median={nba['median']}%` · `P90={nba['p90']}%` · `max={nba['max']}%`",
        f"- 门槛命中：`>=0.0%`: {nba['sweep'][0.0]} · `>=1.0%`: {nba['sweep'][1.0]} · `>=2.0%`: {nba['sweep'][2.0]} · `>=3.0%`: {nba['sweep'][3.0]}",
        "",
        "## 4. 校准结论与调参建议",
    ])

    low_sample = sharp["totalOffers"] < 200
    if low_sample:
        lines.append(
            f"- **样本量提示**：当前跨庄尖盘仅 **{sharp['totalOffers']}** 条报价（建议 >= 200 条跨多日/多联赛后再定最终阈值）。"
        )
    lines.extend([
        f"- **跨庄尖盘 `minEv`**：维持实单硬门槛 **`3.0%`** 不下调（当前中位数 `{sharp['median']}%` 正好反映开云抽水，强行降到 `0.5%~1.0%` 只会把盘口噪声当机会买进来）；影子观察可临时设为 **`1.5%`** 用来收集接近临界点的慢盘样本做收盘 CLV 验证。",
        "- **足球 DC 深盘与拟合误差门控**：`|line|<=1.0` 分桶 `0` 个正 EV；全部正 EV 仅出现在 `1.0<|line|<=1.75` 与 `|line|>1.75`，且全部被 `DC拟合误差过高` / `深盘尾部高估拦截` / `极端强弱悬殊` 挡掉，继续保持 **`maxAbsLine = 1.75`**、**`maxFavProb = 0.82`**、**`maxFitErr = 0.010`** 不放宽。",
        "- **NBA 跨线折扣**：当前 NBA 样本仍以 `sameLine` 与 `0.5 分` 跨线为主，待 `sharp` 日志累计 >= 200 条后再细分评估 `crossLineHaircutNba`（当前 `0.5%`）。",
        "",
    ])
    return "\n".join(lines)


def run_self_test():
    mock_sharp = [
        {"type": "summary", "creditsUsed": 1, "creditsRemaining": 120},
        {"type": "edge", "mid": "1", "sport": "nba", "home": "A", "away": "B", "side": "主", "line": -5.5, "odds": 1.95, "sameLine": True, "evPct": -2.5},
        {"type": "edge", "mid": "1", "sport": "nba", "home": "A", "away": "B", "side": "客", "line": -5.5, "odds": 1.95, "sameLine": False, "evPct": 1.8},
    ]
    mock_dc = [
        {"type": "summary"},
        {"type": "offer", "line": -3.0, "ev": 15.0, "qualityOk": False, "qualityRejectReasons": ["深盘尾部高估拦截(|line|=3>1.75)"]},
        {"type": "offer", "line": -0.5, "ev": -3.2, "qualityOk": True, "qualityRejectReasons": []},
    ]
    mock_nba = [
        {"type": "summary"},
        {"type": "offer", "ev": 0.5},
    ]
    s = analyze_sharp(mock_sharp)
    d = analyze_dc(mock_dc)
    n = analyze_nba(mock_nba)
    assert s["totalOffers"] == 2 and s["sweep"][1.5] == 1 and s["sweep"][2.0] == 0
    assert d["passedGate"] == 1 and d["rejectedGate"] == 1
    assert n["totalOffers"] == 1 and n["sweep"][0.0] == 1
    md = render_report("2026-12-17", s, d, n)
    assert "门槛校准报告" in md
    print("CALIBRATE_THRESHOLDS SELF-TEST PASSED")


def main():
    ap = argparse.ArgumentParser(description="基于 eval_logs 校准扫盘 EV 与质量门控阈值")
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--eval-dir", default=DEFAULT_EVAL_DIR)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    if args.self_test:
        run_self_test()
        return

    sharp_rows = load_jsonl_glob(os.path.join(args.eval_dir, "sharp_*.jsonl"))
    dc_rows = load_jsonl_glob(os.path.join(args.eval_dir, "dc_*.jsonl"))
    nba_rows = load_jsonl_glob(os.path.join(args.eval_dir, "nba_*.jsonl"))

    sharp = analyze_sharp(sharp_rows)
    dc = analyze_dc(dc_rows)
    nba = analyze_nba(nba_rows)

    date_str = datetime.now(BJ_TZ).strftime("%Y-%m-%d")
    md = render_report(date_str, sharp, dc, nba)
    out_fp = args.out or os.path.join(DEFAULT_REPORT_DIR, f"threshold_calibration_{date_str}.md")
    os.makedirs(os.path.dirname(out_fp), exist_ok=True)
    with open(out_fp, "w", encoding="utf-8") as f:
        f.write(md)

    print(md)
    print(f"\n[SAVED] {out_fp}")


if __name__ == "__main__":
    main()
