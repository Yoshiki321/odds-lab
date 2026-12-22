#!/usr/bin/env python3
"""
tools/build_training_dataset.py — Odds-Lab 零泄漏训练宽表构建器 & CLV 赛后归因复盘引擎

职责：
  1. 汇聚多源赛前数据（开云双窗口快照、Football-Data 尖盘、Understat xG、ESPN 伤停/首发）与脱敏模拟/实盘决策记录
  2. 强制零泄漏校验（as_of_utc < kickoff_utc），按球队历史日期实时计算休整天数差（fatigue）
  3. 产出标准化训练宽表 data/experiment_survival_100/dataset/training_wide.jsonl（可直接喂给 train_residual_model.py）
  4. 按收盘 CLV + 结算盈亏对每笔决策做 5 类科学归因：
       - GOOD_BET_WON      : CLV > 0 且盈利（逻辑与结果双正）
       - GOOD_BET_UNLUCKY  : CLV > 0 但亏损（打赢收盘价，属正常方差，严禁乱调参）
       - LUCKY_BAD_BET     : CLV <= 0 但盈利（靠运气赢钱，需警惕模型高估 EV）
       - BAD_BET_LATE_INFO : CLV <= -3% 且逆向移盘导致亏损（漏掉了临场首发/伤停/资金流）
       - BAD_BET_MODEL_BIAS: CLV <= 0 且亏损（系统性定价偏差，算法迭代首要修复对象）
  5. 输出每周脱敏归因复盘报告 data/experiment_survival_100/reports/attribution_report_<date>.md

用法：
  python3 tools/build_training_dataset.py --self-test
  python3 tools/build_training_dataset.py [--football-data <jsonl>] [--out-dataset <jsonl>] [--out-report <md>]
"""

import argparse
import subprocess
import glob
import json
import math
import os
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
EXP = os.path.join(ROOT, "data", "experiment_survival_100")
DEFAULT_STATE = os.path.join(EXP, "snapshots", "_state.json")
FALLBACK_STATE = os.path.join(ROOT, "data", "shared_telemetry", "latest_state_summary.json")
DEFAULT_PAPER_LEDGER = os.path.join(EXP, "virtual", "auto_paper_ledger.json")
DEFAULT_DATASET_OUT = os.path.join(EXP, "dataset", "training_wide.jsonl")
DEFAULT_REPORT_DIR = os.path.join(EXP, "reports")
BJ_TZ = timezone(timedelta(hours=8))


def _logit(p: float) -> float:
    p = max(1e-6, min(1.0 - 1e-6, p))
    return math.log(p / (1.0 - p))


def devig_power(odds):
    if not odds or len(odds) < 2 or any(not math.isfinite(o) or o <= 1.0 for o in odds):
        return None
    inv = [1.0 / o for o in odds]
    s1 = sum(inv)
    if abs(s1 - 1.0) < 1e-9:
        return inv
    lo, hi = 0.01, 20.0
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        if sum(x ** mid for x in inv) > 1.0:
            lo = mid
        else:
            hi = mid
    k = 0.5 * (lo + hi)
    raw = [x ** k for x in inv]
    z = sum(raw)
    return [x / z for x in raw]


def parse_kaiyun_line(raw):
    if raw is None:
        return None
    if isinstance(raw, (int, float)):
        return float(raw) if math.isfinite(raw) else None
    s = str(raw).strip()
    if not s:
        return None
    if "/" in s:
        sign = -1.0 if s.startswith("-") else 1.0
        parts = s.lstrip("+-").split("/")
        if len(parts) != 2:
            return None
        try:
            a, b = abs(float(parts[0].strip())), abs(float(parts[1].strip()))
        except ValueError:
            return None
        return round(sign * (a + b) / 2.0, 4)
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except ValueError:
        return None


def norm_team(name: str) -> str:
    return "".join(ch.lower() for ch in str(name or "") if ch.isalnum() or "\u4e00" <= ch <= "\u9fff")


def load_json_safe(fp, default=None):
    if not fp or not os.path.exists(fp):
        return default
    try:
        with open(fp, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def classify_decision(pnl, closing_clv, line_moved_against: bool = False) -> str:
    """按收盘 CLV + 结算盈亏对单笔决策做科学归因（杜绝结果导向乱调参）"""
    if pnl is None or not math.isfinite(float(pnl)):
        return "PUSH_OR_PENDING"
    pnl_val = float(pnl)
    if abs(pnl_val) < 1e-9:
        return "PUSH_OR_PENDING"
    if closing_clv is None or not math.isfinite(float(closing_clv)):
        return "NO_CLOSING_CLV"
    clv = float(closing_clv)
    if clv > 0:
        return "GOOD_BET_WON" if pnl_val > 0 else "GOOD_BET_UNLUCKY"
    if pnl_val > 0:
        return "LUCKY_BAD_BET"
    if clv <= -0.03 and line_moved_against:
        return "BAD_BET_LATE_INFO"
    return "BAD_BET_MODEL_BIAS"


def build_xg_index(xg_dir: str):
    """从 data/xg/*.json 构建球队近况非点球 xG 净差与运气偏离索引（按球队名归一化）"""
    idx = {}
    if not xg_dir or not os.path.isdir(xg_dir):
        return idx
    for fp in glob.glob(os.path.join(xg_dir, "*.json")):
        data = load_json_safe(fp, {})
        rows = data if isinstance(data, list) else (data.get("teams") or data.get("data") or [])
        if not isinstance(rows, list):
            continue
        for t in rows:
            if not isinstance(t, dict):
                continue
            name = t.get("team") or t.get("title") or t.get("name")
            if not name:
                continue
            npxg = float(t.get("npxG") or t.get("npxg") or t.get("xG") or 0.0)
            npxga = float(t.get("npxGA") or t.get("npxga") or t.get("xGA") or 0.0)
            goals = float(t.get("scored") or t.get("goals") or npxg)
            matches = max(1.0, float(t.get("matches") or t.get("games") or 1.0))
            idx[norm_team(name)] = {
                "npxgd_per_game": round((npxg - npxga) / matches, 4),
                "luck_per_game": round((goals - npxg) / matches, 4),
            }
    return idx


def build_wide_rows(football_data_files, xg_index=None):
    """将 Football-Data JSONL + xG + 休整天数疲劳差合并为零泄漏训练宽表"""
    xg_index = xg_index or {}
    raw_rows = []
    base_dt = datetime(2020, 1, 1)

    for fp in football_data_files:
        if not fp or not os.path.exists(fp):
            continue
        with open(fp, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                if r.get("hg") is None or r.get("ag") is None:
                    continue
                # 零泄漏校验：若存在 asOfUtc 与 kickoffUtc，必须严格 asOfUtc < kickoffUtc
                as_of = r.get("asOfUtc")
                ko_utc = r.get("kickoffUtc")
                if as_of and ko_utc and str(as_of) >= str(ko_utc):
                    continue
                sharp = r.get("sharpOpen1x2") or r.get("softOpen1x2")
                if not sharp:
                    continue
                try:
                    dt = datetime.strptime(r["date"], "%Y-%m-%d")
                except Exception:
                    continue
                raw_rows.append(((dt - base_dt).days, r, sharp))

    raw_rows.sort(key=lambda x: x[0])
    last_played = {}
    wide = []

    for day_num, r, sharp in raw_rows:
        h_id = f"{r.get('leagueCode', 'UNK')}:{r.get('home', '')}"
        a_id = f"{r.get('leagueCode', 'UNK')}:{r.get('away', '')}"
        rest_h = min(14.0, day_num - last_played[h_id]) if h_id in last_played else 7.0
        rest_a = min(14.0, day_num - last_played[a_id]) if a_id in last_played else 7.0
        fatigue = round((rest_h - rest_a) / 7.0, 4)

        p_sharp = devig_power(sharp)
        p_soft = devig_power(r["softOpen1x2"]) if r.get("softOpen1x2") else None
        delta_line = round(p_sharp[0] - p_soft[0], 6) if (p_sharp and p_soft) else 0.0
        delta_logit = round(_logit(p_soft[0]) - _logit(p_sharp[0]), 6) if (p_sharp and p_soft) else 0.0

        sharp_open_ah = r.get("sharpOpenAh") or r.get("ahOpen")
        soft_open_ah = r.get("softOpenAh") or r.get("ahOpen")
        sharp_close_ah = r.get("sharpCloseAh") or r.get("ahClose")
        p_sharp_ah = devig_power(sharp_open_ah) if sharp_open_ah else None
        p_soft_ah = devig_power(soft_open_ah) if soft_open_ah else None
        ah_delta_logit = round(_logit(p_soft_ah[0]) - _logit(p_sharp_ah[0]), 6) if (p_sharp_ah and p_soft_ah) else 0.0

        clv_1x2 = None
        if r.get("sharpClose1x2") and r.get("softOpen1x2"):
            p_close = devig_power(r["sharpClose1x2"])
            if p_close:
                clv_1x2 = round(p_close[0] * r["softOpen1x2"][0] - 1.0, 6)

        h_xg = xg_index.get(norm_team(r.get("home", "")))
        a_xg = xg_index.get(norm_team(r.get("away", "")))
        npxgd_diff = round(h_xg["npxgd_per_game"] - a_xg["npxgd_per_game"], 4) if (h_xg and a_xg) else None
        luck_diff = round(h_xg["luck_per_game"] - a_xg["luck_per_game"], 4) if (h_xg and a_xg) else None

        wide.append({
            "date": r["date"],
            "day_num": float(day_num),
            "leagueCode": r.get("leagueCode", "UNK"),
            "home": r.get("home", ""),
            "away": r.get("away", ""),
            "h_id": h_id,
            "a_id": a_id,
            "hg": int(r["hg"]),
            "ag": int(r["ag"]),
            "sharpOpen1x2": sharp,
            "softOpen1x2": r.get("softOpen1x2"),
            "sharpClose1x2": r.get("sharpClose1x2"),
            "ahLine": r.get("ahLine"),
            "sharpOpenAh": sharp_open_ah,
            "softOpenAh": soft_open_ah,
            "sharpCloseAh": sharp_close_ah,
            "ou25Open": r.get("ou25Open"),
            "hs": r.get("hs"),
            "as": r.get("as"),
            "hst": r.get("hst"),
            "ast": r.get("ast"),
            "delta_line": delta_line,
            "delta_logit": delta_logit,
            "ah_delta_logit": ah_delta_logit,
            "fatigue": fatigue,
            "npxgd_diff": npxgd_diff,
            "luck_diff": luck_diff,
            "clv_1x2": clv_1x2,
        })
        last_played[h_id] = day_num
        last_played[a_id] = day_num

    return wide


def attribute_decisions(ledger_rows: list[dict], state_obj: dict) -> list[dict]:
    """结合快照收盘价为每笔脱敏决策计算收盘 CLV 与归因类别"""
    closing_ok = (state_obj or {}).get("closingOk") or {}
    attributed = []
    requests = []
    for row in ledger_rows or []:
        side = str(row.get("side") or "")
        close = (closing_ok.get(str(row.get("mid"))) or {}).get("odds")
        eligible = row.get("sport", "football") == "football" and (side.startswith(("主", "客")) or side in ("1", "2"))
        requests.append(dict(close=close if eligible else None, line=parse_kaiyun_line(row.get("line")),
                             odds=row.get("odds"), home=side.startswith("主") or side == "1"))
    if not requests:
        return []
    # 复用周报的收盘分布，避免两个语言版本分别定义移盘收益。
    script = os.path.join(os.path.dirname(__file__), "weekly_audit.cjs")
    values = json.loads(subprocess.check_output(["node", script, "--closing-values"],
                                                input=json.dumps(requests, allow_nan=False).encode(), timeout=90))
    for row, closing_clv in zip(ledger_rows, values, strict=True):
        mid = str(row.get("mid") or "")
        c_rec = closing_ok.get(mid)
        c_odds = (c_rec or {}).get("odds") or {}
        line_moved_against = False

        exec_odds = row.get("odds")
        exec_line = parse_kaiyun_line(row.get("line"))
        side_str = str(row.get("side") or "")
        is_home = side_str.startswith("主") or side_str == "1"

        if c_odds.get("ah") and exec_odds and float(exec_odds) > 1.0:
            c_ah = c_odds["ah"]
            c_line = parse_kaiyun_line(c_ah.get("line"))
            if exec_line is not None and c_line is not None and abs(exec_line - c_line) > 1e-6:
                line_moved_against = (c_line > exec_line) if is_home else (c_line < exec_line)

        bucket = classify_decision(row.get("pnl"), closing_clv, line_moved_against)
        attributed.append({
            "mid": mid,
            "event": row.get("event", ""),
            "league": row.get("league", ""),
            "side": side_str,
            "line": exec_line,
            "odds": exec_odds,
            "evPct": row.get("evPct"),
            "pnl": row.get("pnl"),
            "closingClv": closing_clv,
            "lineMovedAgainst": line_moved_against,
            "attribution": bucket,
            "explain": row.get("decisionExplain"),
        })
    return attributed


def render_attribution_markdown(date_str: str, wide_rows, attributed_rows, state_counts):
    counts = Counter(x["attribution"] for x in attributed_rows)
    xg_cov = sum(1 for r in wide_rows if r.get("npxgd_diff") is not None)
    ah_cov = sum(1 for r in wide_rows if r.get("ahLine") is not None)
    ah_odds_cov = sum(1 for r in wide_rows if r.get("sharpOpenAh"))
    sot_cov = sum(1 for r in wide_rows if r.get("hst") is not None and r.get("ast") is not None)

    lines = [
        f"# Odds-Lab 训练宽表与 CLV 赛后归因报告（{date_str}）",
        "",
        "## 1. 训练数据宽表覆盖度",
        f"- 零泄漏训练宽表样本数：**{len(wide_rows)}** 场",
        f"- 含亚盘主线：**{ah_cov}** 场（含亚盘赔率：**{ah_odds_cov}** 场）｜含射正特征(SoT)：**{sot_cov}** 场｜Understat npxG：**{xg_cov}** 场｜休整疲劳差：**100%**",
        f"- 开云快照累计：`mainOk={state_counts.get('mainOk', 0)}` · `closingOk={state_counts.get('closingOk', 0)}` · `missing={state_counts.get('missing', 0)}`",
        "",
        "## 2. 决策 CLV 归因分布（用于指导下一轮算法调优）",
        f"- 总跟踪决策数：**{len(attributed_rows)}** 笔",
        f"- `GOOD_BET_WON`（打赢收盘且盈利）：**{counts['GOOD_BET_WON']}**",
        f"- `GOOD_BET_UNLUCKY`（打赢收盘但爆冷，正常方差勿乱调参）：**{counts['GOOD_BET_UNLUCKY']}**",
        f"- `LUCKY_BAD_BET`（未打赢收盘靠运气赢，警惕高估 EV）：**{counts['LUCKY_BAD_BET']}**",
        f"- `BAD_BET_LATE_INFO`（临场逆向移盘/漏首发伤停）：**{counts['BAD_BET_LATE_INFO']}**",
        f"- `BAD_BET_MODEL_BIAS`（系统性模型定价偏差，首要迭代目标）：**{counts['BAD_BET_MODEL_BIAS']}**",
        f"- `PUSH_OR_PENDING` / `NO_CLOSING_CLV`：**{counts['PUSH_OR_PENDING'] + counts['NO_CLOSING_CLV']}**",
        "",
    ]

    bad_cases = [x for x in attributed_rows if x["attribution"] in ("BAD_BET_MODEL_BIAS", "BAD_BET_LATE_INFO")]
    if bad_cases:
        lines.append("## 3. 重点复盘错题（供下一轮特征/参数迭代）")
        for c in bad_cases[:10]:
            clv_s = f"{c['closingClv'] * 100:.2f}%" if c["closingClv"] is not None else "N/A"
            lines.append(
                f"- `{c['attribution']}`｜{c['league']} {c['event']}｜{c['side']}@{c['odds']}｜预期EV={c['evPct']}%｜收盘CLV={clv_s}｜盈亏={c['pnl']}"
            )
        lines.append("")

    return "\n".join(lines)


def run_self_test():
    # 1. 归因 5 类校验
    assert classify_decision(9.5, 0.04, False) == "GOOD_BET_WON"
    assert classify_decision(-10.0, 0.03, False) == "GOOD_BET_UNLUCKY"
    assert classify_decision(8.0, -0.02, False) == "LUCKY_BAD_BET"
    assert classify_decision(-10.0, -0.05, True) == "BAD_BET_LATE_INFO"
    assert classify_decision(-10.0, -0.02, False) == "BAD_BET_MODEL_BIAS"
    assert classify_decision(0.0, 0.02, False) == "PUSH_OR_PENDING"

    # 2. 零泄漏校验 + 休整天数差 + 报告渲染
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False, encoding="utf-8") as tf:
        tf.write(json.dumps({
            "date": "2026-11-01", "leagueCode": "E0", "home": "Arsenal", "away": "Chelsea",
            "hg": 2, "ag": 1, "sharpOpen1x2": [1.95, 3.5, 4.0], "softOpen1x2": [2.05, 3.4, 3.8],
            "asOfUtc": "2026-11-01T14:00:00Z", "kickoffUtc": "2026-11-01T15:00:00Z",
        }) + "\n")
        # 故意注入一条泄漏样本（asOfUtc >= kickoffUtc），必须被丢弃
        tf.write(json.dumps({
            "date": "2026-11-02", "leagueCode": "E0", "home": "Arsenal", "away": "Liverpool",
            "hg": 1, "ag": 1, "sharpOpen1x2": [2.1, 3.4, 3.5],
            "asOfUtc": "2026-11-02T16:00:00Z", "kickoffUtc": "2026-11-02T15:00:00Z",
        }) + "\n")
        # 4 天后再次出场，检验 fatigue != 0
        tf.write(json.dumps({
            "date": "2026-11-05", "leagueCode": "E0", "home": "Arsenal", "away": "Everton",
            "hg": 3, "ag": 0, "sharpOpen1x2": [1.5, 4.2, 6.5],
            "asOfUtc": "2026-11-05T14:00:00Z", "kickoffUtc": "2026-11-05T15:00:00Z",
        }) + "\n")
        tmp_path = tf.name
    try:
        wide = build_wide_rows([tmp_path], {"arsenal": {"npxgd_per_game": 1.1, "luck_per_game": 0.1}, "everton": {"npxgd_per_game": -0.4, "luck_per_game": -0.2}})
        assert len(wide) == 2, f"泄漏样本未被拦截: len={len(wide)}"
        assert wide[1]["fatigue"] < 0, f"Arsenal 休整4天 vs Everton 7天应为负疲劳差，实际 {wide[1]['fatigue']}"
        assert abs(wide[1]["npxgd_diff"] - 1.5) < 1e-6
    finally:
        os.unlink(tmp_path)

    mock_state = {
        "closingOk": {
            "9001": {"odds": {"h": 1.9, "d": 3.4, "a": 4.0, "ah": {"line": "-0.5", "h": 1.82, "a": 2.08}}}
        }
    }
    attrs = attribute_decisions(
        [{"mid": "9001", "event": "A vs B", "league": "E0", "side": "主-0.5", "line": -0.5, "odds": 1.98, "evPct": 4.2, "pnl": -10}],
        mock_state,
    )
    assert attrs[0]["attribution"] == "GOOD_BET_UNLUCKY", f"got {attrs[0]}"
    md = render_attribution_markdown("2026-12-08", wide, attrs, {"mainOk": 1, "closingOk": 1, "missing": 0})
    assert "GOOD_BET_UNLUCKY" in md
    print("BUILD_TRAINING_DATASET SELF-TEST PASSED")


def main():
    ap = argparse.ArgumentParser(description="Odds-Lab 零泄漏训练宽表构建与 CLV 赛后归因引擎")
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--football-data", nargs="*", default=[])
    ap.add_argument("--out-dataset", default=DEFAULT_DATASET_OUT)
    ap.add_argument("--out-report", default="")
    args = ap.parse_args()

    if args.self_test:
        run_self_test()
        return

    fd_files = list(args.football_data) or glob.glob(os.path.join(ROOT, "data", "football_data", "*.jsonl"))
    xg_index = build_xg_index(os.path.join(ROOT, "data", "xg"))
    wide = build_wide_rows(fd_files, xg_index)

    os.makedirs(os.path.dirname(args.out_dataset), exist_ok=True)
    with open(args.out_dataset, "w", encoding="utf-8") as f:
        for row in wide:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    state_obj = load_json_safe(DEFAULT_STATE) or load_json_safe(FALLBACK_STATE) or {}
    state_counts = {
        "mainOk": len((state_obj.get("mainOk") or {})),
        "closingOk": len((state_obj.get("closingOk") or {})),
        "missing": len((state_obj.get("missing") or {})),
    }
    paper_ledger = load_json_safe(DEFAULT_PAPER_LEDGER, [])
    attributed = attribute_decisions(paper_ledger, state_obj)

    date_str = datetime.now(BJ_TZ).strftime("%Y-%m-%d")
    report_path = args.out_report or os.path.join(DEFAULT_REPORT_DIR, f"attribution_report_{date_str}.md")
    os.makedirs(os.path.dirname(report_path), exist_ok=True)
    md = render_attribution_markdown(date_str, wide, attributed, state_counts)
    with open(report_path, "w", encoding="utf-8") as f:
        f.write(md)
    print(json.dumps({
        "ok": True,
        "wideRows": len(wide),
        "attributedDecisions": len(attributed),
        "dataset": os.path.relpath(args.out_dataset, ROOT),
        "report": os.path.relpath(report_path, ROOT),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
