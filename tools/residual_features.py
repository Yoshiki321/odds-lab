"""由已对齐的赛前盘口和严格早于决策日的历史生成残差特征。"""
import argparse
import json
import math
import os
import time
from statistics import NormalDist
from datetime import date, datetime, timezone
from pathlib import Path

import train_nba_model as nba
import train_residual_model as fb


def build_features(event: dict, history: list[dict], now_ms: int) -> dict:
    target = event["target"]
    kickoff, observed = event["kickoffMs"], event["asOfMs"]
    if target not in ("home", "ah", "spread") or not 0 < observed <= now_ms < kickoff:
        raise ValueError("预测目标或时间错误")
    line = event["line"]
    if not math.isfinite(line) or (line * (4 if target == "ah" else 2)) % 1:
        raise ValueError("盘口步长错误")
    home, away = event["h_id"], event["a_id"]
    cutoff = min(event["date"], datetime.fromtimestamp(observed / 1000, timezone.utc).date().isoformat())
    past = [r for r in history if r["date"] < cutoff]
    teams = {t for r in past for t in (r["h_id"], r["a_id"])}
    if home == away or home not in teams or away not in teams:
        raise ValueError("球队标识未对齐")
    push = 0.0
    if target in ("home", "ah"):
        day = (date.fromisoformat(event["date"]) - date(2020, 1, 1)).days
        ratings = fb.TimeDecayedTeamRatings()
        last = {}
        for r in past:
            ratings.add(r["day_num"], r["h_id"], r["a_id"], r["hg"], r["ag"], r.get("hst"), r.get("ast"))
            last[r["h_id"]] = last[r["a_id"]] = r["day_num"]
        home_market = target == "home"
        sharp = fb.devig_power(event["odds_1x2" if home_market else "odds_ah"])
        soft = fb.devig_power(event["odds_1x2_soft" if home_market else "odds_ah_soft"])
        count = 3 if home_market else 2
        if not sharp or not soft or len(sharp) != count or len(soft) != count:
            raise ValueError("需要同线双基线")
        m = fb.logit(sharp[0])
        if home_market:
            if line != 0:
                raise ValueError("独赢线位必须为零")
            stat = ratings.predict_1x2(day, home, away)[0]
        else:
            lambdas = ratings.predict_lambdas(day, home, away)
            stat = fb.dixon_coles_ah_cover_prob(*lambdas, line)
            matrix = fb.dixon_coles_matrix(*lambdas)
            push = sum(p * (1 - fb.ah_exposure(i - j, line))
                       for i, row in enumerate(matrix) for j, p in enumerate(row))
        fatigue = round((min(14, day - last[home]) - min(14, day - last[away])) / 7.0, 4)
        x = [m, fb.logit(stat) - m, fb.logit(soft[0]) - m, fatigue, ratings.predict_sot_diff(day, home, away)]
        version = "football-residual-v3"
    else:
        ratings = nba.TimeDecayedNbaRatings()
        for r in past:
            ratings.add(r["day_num"], r["h_id"], r["a_id"], float(r["home_score"]) - float(r["away_score"]))
        sharp = nba.devig_power(event["odds_spread"])
        if not sharp or len(sharp) != 2:
            raise ValueError("让分报价无效")
        m = nba.logit(sharp[0])
        stat = ratings.predict_cover_prob(event["day_num"], home, away, line)
        if line % 1 == 0:
            normal = NormalDist()
            z = normal.inv_cdf(stat)
            push = normal.cdf(z + 0.5 / nba.NBA_SIGMA) - normal.cdf(z - 0.5 / nba.NBA_SIGMA)
        x = [m, nba.logit(stat) - m, event["delta_line"], event["b2b_diff"], event["injury_diff"]]
        version = "nba-residual-v1"
    if not all(math.isfinite(v) for v in x):
        raise ValueError("非有限特征")
    return dict(mid=str(event["mid"]), target=target, line=line, featureVersion=version, pPush=push,
                asOfMs=observed, kickoffMs=kickoff, x=x)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("events", type=Path)
    parser.add_argument("--football", default="data/experiment_survival_100/dataset/training_wide.jsonl")
    parser.add_argument("--nba", type=Path)
    parser.add_argument("--out", type=Path, default=Path("data/experiment_survival_100/runtime/residual_features.json"))
    args = parser.parse_args()
    football = fb.load_football_data_jsonl(args.football)
    basketball = sorted([json.loads(s) for s in args.nba.read_text(encoding="utf8").splitlines() if s.strip()],
                        key=lambda r: r["date"]) if args.nba else []
    now = int(time.time() * 1000)
    output = {}
    for event in json.loads(args.events.read_text(encoding="utf8")):
        mid = str(event["mid"])
        if mid in output:
            raise ValueError("场次映射不唯一")
        output[mid] = build_features(event, basketball if event["target"] == "spread" else football, now)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    tmp = args.out.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(output, allow_nan=False), encoding="utf8")
    os.replace(tmp, args.out)


if __name__ == "__main__":
    main()
