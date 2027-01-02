"""离线验证半赢计权、样本外门槛、推断特征和收盘归因。"""
import json
import math
from datetime import date, timedelta
from pathlib import Path
import subprocess
import unittest

import train_residual_model as fb
import train_nba_model as nba
from build_training_dataset import attribute_decisions
from residual_features import build_features


class AlgorithmAudit(unittest.TestCase):
    def test_weighted_validation(self) -> None:
        rows = [dict(date=str(date(2025, 1, 1) + timedelta(i // 10)), day_num=i // 10,
                     h_id="h", a_id="a", hg=2, ag=0, odds_1x2=[2, 3, 4],
                     odds_ah=[1.95, 1.95], ah_line=-0.5) for i in range(380)]
        rep = fb.evaluate_walk_forward(rows, "ah")
        self.assertLess(rep["brierDiffCi95"][1], 0)
        self.assertFalse(rep["verified"])
        rows[-1]["ah_line"] = 1.83
        rows[-2]["ah_line"] = -1.75
        rows[-3]["ah_line"] = -2.25
        rows[-4]["ah_line"] = -2
        rep = fb.evaluate_walk_forward(rows, "ah")
        self.assertEqual((rep["invalidLines"], rep["nEval"], rep["effectiveStake"]), (1, 318, 317))
        self.assertIsNone(rep["meanClv"])
        self.assertEqual(fb.ah_exposure(0, -0.25), 0.5)
        self.assertEqual(fb.ah_exposure(0, 0.25), 0.5)
        self.assertEqual(fb.ah_exposure(0, 0), 0)
        self.assertEqual(fb.ah_exposure(0, 0.5), 1)

    def test_moved_line(self) -> None:
        close = {"closingOk": {"1": {"odds": {"h": 2, "d": 3, "a": 4, "ah": {"line": -0.25, "h": 1.9, "a": 1.9}}}}}
        values = []
        for odds in (1.55, 2.95):
            row = dict(mid="1", side="主", odds=odds, line=-0.5, pnl=-10)
            result = attribute_decisions([row], close)[0]
            self.assertTrue(result["lineMovedAgainst"])
            values.append(result["closingClv"])
        self.assertGreater(values[1], values[0])
        close["closingOk"]["1"]["odds"]["h"] = None
        self.assertIsNone(attribute_decisions([row], close)[0]["closingClv"])

    def test_python_node_parity(self) -> None:
        now = 1735776000000
        event = dict(mid="1", date="2025-01-02", day_num=2, h_id="h", a_id="a", asOfMs=now,
                     kickoffMs=now + 3600000, target="ah", line=-0.5, odds_ah=[1.85, 2.05], odds_ah_soft=[1.9, 1.9],
                     odds_spread=[1.93, 1.91], delta_line=0.05, b2b_diff=1, injury_diff=0.2)
        history = [dict(date="2025-01-01", day_num=1, h_id="h", a_id="a", hg=1, ag=0, home_score=103, away_score=101)]
        for sport in ("football", "nba"):
            event["target"] = "ah" if sport == "football" else "spread"
            features = build_features(event, history, now)
            future = dict(history[0], date=event["date"], hg=99, away_score=200)
            self.assertEqual(build_features(event, history + [future], now), features)
            names = (["w_delta_logit", "w_fatigue", "w_sot_diff"] if sport == "football"
                     else ["w_delta_line", "w_b2b", "w_injury"])
            params = [1, 0.5, 0.1, -0.3, 0.2, -0.07]
            model = dict(model="football_residual_ah_v2" if sport == "football" else "nba_residual_spread_v1",
                         target=event["target"], generatedAt=now, featureVersion=features["featureVersion"],
                         temperature=1.15, weights=dict(zip(["w_mkt", "w_stat_diff", *names, "bias"], params)))
            offer = dict(sport=sport, mid="1", kickoffMs=event["kickoffMs"], side="主", line=-0.5, odds=2, pPush=0)
            script = "const args=JSON.parse(require('node:fs').readFileSync(0,'utf8')); console.log(require('./residual_inference.cjs').residualQuote(...args).pWin)"
            raw = subprocess.check_output(["node", "-e", script], cwd=Path(__file__).parent,
                                          input=json.dumps([model, offer, features, now]).encode())
            expected = fb.predict_residual(params, features["x"], 1.15)
            self.assertTrue(math.isclose(float(raw), expected, abs_tol=1e-12))
        self.assertEqual(nba.evaluate_walk_forward([])["target"], "spread")


    def test_nba_dual_baseline_gate(self) -> None:
        rows = [dict(date=str(date(2025, 11, 1) + timedelta(i // 10)), day_num=float(i // 10),
                     h_id="H", a_id="A", home_score=115, away_score=100,
                     spread_line=-4.5, odds_spread=[1.95, 1.95],
                     delta_line=0.5, b2b_diff=1.0, injury_diff=0.0) for i in range(380)]
        # 缺少次基线(odds_spread_soft)时，默认 dualBaselineRequired=True 必须 Fail-Closed 保持 verified=False
        rep_no_alt = nba.evaluate_walk_forward(rows)
        self.assertTrue(rep_no_alt["dualBaselineRequired"])
        self.assertEqual(rep_no_alt["nEvalAlt"], 0)
        self.assertFalse(rep_no_alt["verified"])
        self.assertEqual(rep_no_alt["featureCoverage"]["zeroInjuryRatio"], 1.0)
        self.assertIn("2025-26", rep_no_alt["seasonBreakdown"])



    def test_espn_multi_day_and_nba_enricher_zero_leakage(self):
        import enrich_nba_wide
        import fetch_espn_intel
        from datetime import datetime, timezone

        # NBA 默认应抓 2 天（今日+明日）避免 07:00/21:30 仅拿到前一日 STATUS_FINAL
        dates = fetch_espn_intel.build_target_dates(
            "nba", now_utc=datetime(2027, 1, 2, 13, 39, tzinfo=timezone.utc)
        )
        self.assertEqual(dates, ["20270102", "20270103"])
        enrich_nba_wide.self_test()


if __name__ == "__main__":
    unittest.main()
