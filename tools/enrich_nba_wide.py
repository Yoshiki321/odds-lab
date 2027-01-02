#!/usr/bin/env python3
"""
tools/enrich_nba_wide.py — 零前视泄漏 NBA 宽表增强器（ESPN 赛前伤停 + 软庄/次尖盘双基线）

铁律（严防前视泄漏与数据污染）：
  1. ESPN 伤停匹配：仅接受 fetchedAtUtc < kickoff_utc 的赛前快照；
     优先按 event_id 精确命中未完赛赛事（injury_source="event_pregame"），
     其次按 (home, away) + |kickoff_diff| <= 30min 命中，
     最后降级为 36h 内球队级最新赛前伤停（injury_source="team_recent_pregame"）。
     绝不使用开赛后或赛后抓取的伤停快照。
  2. 第二基线赔率（odds_spread_soft）：仅从 atMs < kickoff_utc 的 best_prices_*.jsonl 中
     提取同盘口线（|line - spread_line| < 1e-6）的软庄或次级庄家赔率，供 train_nba_model.py
     双基线反作弊 OOS 门禁校验。

用法：
  python3 tools/enrich_nba_wide.py --self-test
  python3 tools/enrich_nba_wide.py \
    --input oddslab-auto/data/nba_wide.jsonl \
    --espn-dir data/free_sources \
    --best-prices-dir data/experiment_survival_100/eval_logs \
    --output oddslab-auto/data/nba_wide_enriched.jsonl
"""

import argparse
import glob
import json
import math
import os
import re
from datetime import datetime, timezone

SOFT_BOOK_PRIORITY = (
    "bet365",
    "draftkings",
    "fanduel",
    "betmgm",
    "bovada",
    "williamhill_us",
    "matchbook",
    "lowvig",
    "betonlineag",
)


def parse_utc_ms(ts) -> float | None:
    if ts is None:
        return None
    if isinstance(ts, (int, float)) and math.isfinite(ts):
        return float(ts)
    s = str(ts).strip()
    if not s:
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp() * 1000.0
    except Exception:
        return None


def norm_team(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "", str(name or "").lower())
    if s == "laclippers":
        return "losangelesclippers"
    if s == "lalakers":
        return "losangeleslakers"
    return s


def score_players(players) -> tuple[float, int]:
    if not isinstance(players, list):
        return 0.0, 0
    score = 0.0
    out_cnt = 0
    for p in players:
        st = str((p or {}).get("status", "")).lower()
        if "out" in st:
            score += 1.0
            out_cnt += 1
        elif "doubtful" in st:
            score += 0.7
        elif "questionable" in st or "day-to-day" in st:
            score += 0.3
    return round(score, 2), out_cnt


def load_espn_docs(espn_dir: str) -> list[dict]:
    if not espn_dir or not os.path.isdir(espn_dir):
        return []
    docs = []
    for fp in sorted(glob.glob(os.path.join(espn_dir, "espn_nba_*.json"))):
        try:
            with open(fp, "r", encoding="utf-8") as f:
                d = json.load(f)
            fms = parse_utc_ms(d.get("fetchedAtUtc"))
            if fms is not None and isinstance(d.get("events"), list):
                docs.append({"fetchedMs": fms, "fetchedAtUtc": d["fetchedAtUtc"], "events": d["events"]})
        except Exception:
            continue
    docs.sort(key=lambda x: x["fetchedMs"], reverse=True)
    return docs


def load_best_prices_nba(bp_dir: str) -> list[dict]:
    if not bp_dir or not os.path.isdir(bp_dir):
        return []
    snaps = []
    for fp in sorted(glob.glob(os.path.join(bp_dir, "best_prices_*.jsonl"))):
        try:
            with open(fp, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    rec = json.loads(line)
                    if rec.get("sport") != "nba" and rec.get("sportKey") != "basketball_nba":
                        continue
                    at_ms = parse_utc_ms(rec.get("atMs") or rec.get("at"))
                    if at_ms is None:
                        continue
                    for ev in rec.get("events") or []:
                        k_ms = parse_utc_ms(ev.get("commence_time"))
                        if k_ms is None or at_ms >= k_ms:
                            continue
                        snaps.append({
                            "atMs": at_ms,
                            "kickoffMs": k_ms,
                            "home": norm_team(ev.get("home") or ev.get("home_team")),
                            "away": norm_team(ev.get("away") or ev.get("away_team")),
                            "homeRaw": ev.get("home") or ev.get("home_team") or "",
                            "awayRaw": ev.get("away") or ev.get("away_team") or "",
                            "bookmakers": ev.get("bookmakers") or [],
                        })
        except Exception:
            continue
    snaps.sort(key=lambda x: x["atMs"], reverse=True)
    return snaps


def match_espn_injury_for_row(row: dict, espn_docs: list[dict]) -> dict | None:
    kickoff_ms = parse_utc_ms(row.get("kickoff_utc"))
    if kickoff_ms is None or not espn_docs:
        return None
    eid = str(row.get("event_id") or "").strip()
    h_norm = norm_team(row.get("home"))
    a_norm = norm_team(row.get("away"))
    valid_docs = [d for d in espn_docs if d["fetchedMs"] < kickoff_ms]
    if not valid_docs:
        return None

    # 1) 赛事级赛前精确匹配
    for doc in valid_docs:
        for ev in doc["events"]:
            if str(ev.get("status") or "").upper() == "STATUS_FINAL":
                continue
            ev_id = str(ev.get("eventId") or "").strip()
            ev_k = parse_utc_ms(ev.get("kickoffUtc"))
            id_hit = bool(eid and ev_id and eid == ev_id)
            team_hit = (
                ev_k is not None
                and abs(ev_k - kickoff_ms) <= 30 * 60_000
                and norm_team(ev.get("home")) == h_norm
                and norm_team(ev.get("away")) == a_norm
            )
            if id_hit or team_hit:
                inj_list = ev.get("injuries") or []
                h_blk = next((b for b in inj_list if norm_team(b.get("team")) == h_norm), None)
                a_blk = next((b for b in inj_list if norm_team(b.get("team")) == a_norm), None)
                h_score, h_out = score_players(h_blk.get("players") if h_blk else [])
                a_score, a_out = score_players(a_blk.get("players") if a_blk else [])
                return {
                    "home_injury_score": h_score,
                    "away_injury_score": a_score,
                    "injury_diff": round(a_score - h_score, 2),
                    "home_out_count": h_out,
                    "away_out_count": a_out,
                    "injury_source": "event_pregame",
                    "injury_fetched_at_utc": doc["fetchedAtUtc"],
                }

    # 2) 球队级 36h 内最近赛前快照回退
    max_age_ms = 36 * 3600_000
    h_rec = a_rec = None
    for doc in valid_docs:
        if kickoff_ms - doc["fetchedMs"] > max_age_ms:
            continue
        for ev in doc["events"]:
            for blk in ev.get("injuries") or []:
                t_norm = norm_team(blk.get("team"))
                if h_rec is None and t_norm == h_norm:
                    h_rec = (*score_players(blk.get("players")), doc["fetchedAtUtc"])
                if a_rec is None and t_norm == a_norm:
                    a_rec = (*score_players(blk.get("players")), doc["fetchedAtUtc"])
        if h_rec is not None and a_rec is not None:
            break
    if h_rec is not None and a_rec is not None:
        return {
            "home_injury_score": h_rec[0],
            "away_injury_score": a_rec[0],
            "injury_diff": round(a_rec[0] - h_rec[0], 2),
            "home_out_count": h_rec[1],
            "away_out_count": a_rec[1],
            "injury_source": "team_recent_pregame",
            "injury_fetched_at_utc": h_rec[2],
        }
    return None


def match_soft_spread_for_row(row: dict, bp_snaps: list[dict]) -> dict | None:
    kickoff_ms = parse_utc_ms(row.get("kickoff_utc"))
    spread_line = row.get("spread_line")
    if kickoff_ms is None or spread_line is None or not bp_snaps:
        return None
    target_line = float(spread_line)
    h_norm = norm_team(row.get("home"))
    a_norm = norm_team(row.get("away"))
    primary_provider = str(row.get("provider") or "").lower().replace(" ", "")

    for snap in bp_snaps:
        if snap["atMs"] >= kickoff_ms:
            continue
        if abs(snap["kickoffMs"] - kickoff_ms) > 30 * 60_000:
            continue
        if snap["home"] != h_norm or snap["away"] != a_norm:
            continue
        by_key = {str(b.get("key") or "").lower(): b for b in snap["bookmakers"]}
        for bk in SOFT_BOOK_PRIORITY:
            if bk == primary_provider or bk not in by_key:
                continue
            sp = next((m for m in (by_key[bk].get("markets") or []) if m.get("key") == "spreads"), None)
            if not sp:
                continue
            outs = sp.get("outcomes") or []
            ho = next((o for o in outs if norm_team(o.get("name")) == h_norm), None)
            ao = next((o for o in outs if norm_team(o.get("name")) == a_norm), None)
            if not ho or not ao:
                continue
            try:
                pt = float(ho["point"])
                oh = float(ho["price"])
                oa = float(ao["price"])
            except Exception:
                continue
            if abs(pt - target_line) < 1e-6 and oh > 1.01 and oa > 1.01:
                return {"odds_spread_soft": [oh, oa], "soft_book": bk}
    return None


def enrich_rows(rows: list[dict], espn_docs: list[dict], bp_snaps: list[dict]) -> tuple[list[dict], dict]:
    out = []
    stats = {
        "total": len(rows),
        "injuryEventPregame": 0,
        "injuryTeamRecentPregame": 0,
        "softBaselineMatched": 0,
    }
    for row in rows:
        r = dict(row)
        inj = match_espn_injury_for_row(r, espn_docs)
        if inj:
            r.update(inj)
            if inj["injury_source"] == "event_pregame":
                stats["injuryEventPregame"] += 1
            else:
                stats["injuryTeamRecentPregame"] += 1
        soft = match_soft_spread_for_row(r, bp_snaps)
        if soft:
            r.update(soft)
            stats["softBaselineMatched"] += 1
        out.append(r)
    return out, stats


def self_test():
    # 1) 赛后抓取的 ESPN 快照必须被零泄漏拦截
    row_past = {
        "date": "2027-01-01",
        "event_id": "401910235",
        "home": "Washington Wizards",
        "away": "San Antonio Spurs",
        "kickoff_utc": "2027-01-01T22:00Z",
        "spread_line": 9.0,
        "provider": "pinnacle",
    }
    post_game_doc = [{
        "fetchedMs": parse_utc_ms("2027-01-02T13:39:07Z"),
        "fetchedAtUtc": "2027-01-02T13:39:07Z",
        "events": [{
            "eventId": "401910235",
            "kickoffUtc": "2027-01-01T22:00Z",
            "status": "STATUS_FINAL",
            "home": "Washington Wizards",
            "away": "San Antonio Spurs",
            "injuries": [
                {"team": "Washington Wizards", "players": [{"status": "Out"}, {"status": "Day-To-Day"}]},
                {"team": "San Antonio Spurs", "players": [{"status": "Out"}]},
            ],
        }],
    }]
    assert match_espn_injury_for_row(row_past, post_game_doc) is None, "post-kickoff ESPN doc MUST be rejected"

    # 2) 严格赛前快照必须精确命中并计算 injury_diff = away - home
    pre_game_doc = [{
        "fetchedMs": parse_utc_ms("2027-01-01T20:00:00Z"),
        "fetchedAtUtc": "2027-01-01T20:00:00Z",
        "events": [{
            "eventId": "401910235",
            "kickoffUtc": "2027-01-01T22:00Z",
            "status": "STATUS_SCHEDULED",
            "home": "Washington Wizards",
            "away": "San Antonio Spurs",
            "injuries": [
                {"team": "Washington Wizards", "players": [{"status": "Out"}, {"status": "Day-To-Day"}]},
                {"team": "San Antonio Spurs", "players": [{"status": "Out"}, {"status": "Out"}, {"status": "Doubtful"}]},
            ],
        }],
    }]
    hit = match_espn_injury_for_row(row_past, pre_game_doc)
    assert hit is not None and hit["injury_source"] == "event_pregame"
    assert hit["home_injury_score"] == 1.3 and hit["away_injury_score"] == 2.7
    assert hit["injury_diff"] == 1.4

    # 3) 软庄/次级庄家赛前同线匹配
    bp_snaps = [{
        "atMs": parse_utc_ms("2027-01-01T21:30:00Z"),
        "kickoffMs": parse_utc_ms("2027-01-01T22:00:00Z"),
        "home": norm_team("Washington Wizards"),
        "away": norm_team("San Antonio Spurs"),
        "bookmakers": [{
            "key": "matchbook",
            "markets": [{
                "key": "spreads",
                "outcomes": [
                    {"name": "Washington Wizards", "point": 9.0, "price": 1.96},
                    {"name": "San Antonio Spurs", "point": -9.0, "price": 1.94},
                ],
            }],
        }],
    }]
    soft = match_soft_spread_for_row(row_past, bp_snaps)
    assert soft == {"odds_spread_soft": [1.96, 1.94], "soft_book": "matchbook"}
    print("ENRICH_NBA_WIDE SELF-TEST PASSED")


def main():
    ap = argparse.ArgumentParser(description="零前视泄漏 NBA 宽表增强器（ESPN 伤停 + 软庄双基线）")
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--input", default="ops/oddslab-auto/data/nba_wide.jsonl")
    ap.add_argument("--espn-dir", default="data/free_sources")
    ap.add_argument("--best-prices-dir", default="data/experiment_survival_100/eval_logs")
    ap.add_argument("--output", default="")
    args = ap.parse_args()

    if args.self_test:
        self_test()
        return

    with open(args.input, "r", encoding="utf-8") as f:
        rows = [json.loads(line) for line in f if line.strip()]
    espn_docs = load_espn_docs(args.espn_dir)
    bp_snaps = load_best_prices_nba(args.best_prices_dir)
    enriched, stats = enrich_rows(rows, espn_docs, bp_snaps)
    out_path = args.output or args.input
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        for r in enriched:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(json.dumps({"ok": True, "output": out_path, **stats}, ensure_ascii=False))


if __name__ == "__main__":
    main()
