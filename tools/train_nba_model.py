#!/usr/bin/env python3
"""
tools/train_nba_model.py — Odds-Lab NBA“市场先验 + 正态分差/背靠背/伤停残差”训练与 Walk-Forward 验证器

设计原则（吸取历史篮球 v1/v2 Brier 0.2723/0.2800 劣于市场基线 0.2498 的教训）：
  1. 绝不从零猜比分：以低水市场让分盘/独赢 Power 去水概率 p_mkt 为先验锚点。
  2. 统计底座：时间衰减（半衰期 60 天）对手强度修正净效率分差 μ_stat，经正态分布 Φ((μ_stat + line) / 12.5) 推导 p_stat。
  3. NBA 专属增量特征：
       - delta_line : 尖盘-软盘初盘或盘口移动差
       - b2b_diff   : 背靠背疲劳差（主队背靠背=-1，客队背靠背=+1，两者均有或均无=0）
       - injury_diff: ESPN 伤停加权差（客队伤停分 - 主队伤停分）
  4. 优化器与校准：精确 L2 阻尼牛顿法（IRLS）+ 零泄露先验正则温度缩放（T in [0.70, 2.00]）。
  5. Fail-Closed 样本外准入：
       - 仅在 n >= 300 且按比赛日 Block Bootstrap Brier 差 95% CI 上界 < 0 时输出 verified=True；
       - 输出至 data/experiment_survival_100/model/basketball_verified.json（供 ky_signal_gate 与 ky_auto_executor 读取）。

用法：
  python3 tools/train_nba_model.py --self-test
  python3 tools/train_nba_model.py --dataset data/experiment_survival_100/dataset/nba_wide.jsonl
"""

import argparse
import json
import math
import os
import random
import time
from collections import defaultdict
from datetime import datetime, timezone

EPS = 1e-6
HALF_LIFE_DAYS = 60.0
NBA_SIGMA = 12.5
MIN_VERIFY_SAMPLES = 300
# 分层对角 L2 正则：[w_mkt, w_stat_diff, w_delta_line, w_b2b, w_injury, bias]
# 强锚定市场先验与截距，防止 15.0 弱正则在收盘让分上过拟合噪声导致温度飙升
DEFAULT_NBA_L2_VEC = [500.0, 400.0, 150.0, 200.0, 200.0, 500.0]


def clip(p: float, lo: float = EPS, hi: float = 1.0 - EPS) -> float:
    return max(lo, min(hi, p))


def logit(p: float) -> float:
    p = clip(p)
    return math.log(p / (1.0 - p))


def sigmoid(z: float) -> float:
    if z >= 0:
        ez = math.exp(-z)
        return 1.0 / (1.0 + ez)
    ez = math.exp(z)
    return ez / (1.0 + ez)


def normal_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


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


class TimeDecayedNbaRatings:
    """时间衰减（半衰期 60 天）对手强度修正 NBA 净效率分差估计器（按日缓存）"""

    def __init__(self, half_life_days: float = HALF_LIFE_DAYS, shrink_k: float = 10.0, iters: int = 3):
        self.decay = math.log(2.0) / half_life_days
        self.shrink_k = shrink_k
        self.iters = iters
        self.games = []  # (day_num, h_id, a_id, margin)
        self._cache_day = None
        self._cache_len = -1
        self._cache_state = None

    def add(self, day_num: float, h_id: str, a_id: str, margin: float):
        self.games.append((day_num, h_id, a_id, margin))

    def _fit_for_day(self, cur_day: float):
        if self._cache_day == cur_day and self._cache_len == len(self.games) and self._cache_state is not None:
            return self._cache_state

        active = []
        w_tot = m_tot = 0.0
        for d, hid, aid, margin in self.games:
            dt = cur_day - d
            if dt <= 0:
                continue
            w = math.exp(-self.decay * dt)
            active.append((w, hid, aid, margin))
            w_tot += w
            m_tot += w * margin

        if w_tot < 5.0:
            self._cache_day = cur_day
            self._cache_len = len(self.games)
            self._cache_state = None
            return None

        hca = max(-2.0, min(6.0, m_tot / w_tot))  # 主场优势（约 2.5 分）
        rating = defaultdict(float)
        k = self.shrink_k
        for _ in range(self.iters):
            num = defaultdict(float)
            den = defaultdict(float)
            for w, hid, aid, margin in active:
                num[hid] += w * (margin - hca + rating[aid])
                den[hid] += w
                num[aid] += w * (-(margin - hca) + rating[hid])
                den[aid] += w
            for tid in den:
                rating[tid] = max(-18.0, min(18.0, num[tid] / (den[tid] + k)))

        self._cache_day = cur_day
        self._cache_len = len(self.games)
        self._cache_state = (hca, rating)
        return self._cache_state

    def predict_cover_prob(self, cur_day: float, h_id: str, a_id: str, spread_line: float) -> float:
        st = self._fit_for_day(cur_day)
        if st is None:
            return 0.5
        hca, rating = st
        mu = hca + rating[h_id] - rating[a_id]
        # 主队赢盘需 margin + spread_line > 0
        return clip(normal_cdf((mu + spread_line) / NBA_SIGMA))


def _solve_linear_system(A, b):
    n = len(b)
    M = [row[:] + [b[i]] for i, row in enumerate(A)]
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(M[r][col]))
        if abs(M[piv][col]) < 1e-12:
            return None
        M[col], M[piv] = M[piv], M[col]
        div = M[col][col]
        for j in range(col, n + 1):
            M[col][j] /= div
        for r in range(n):
            if r == col:
                continue
            factor = M[r][col]
            if factor == 0.0:
                continue
            for j in range(col, n + 1):
                M[r][j] -= factor * M[col][j]
    return [M[i][n] for i in range(n)]


def fit_l2_logistic_irls(X, y, l2=None, steps: int = 25):
    if not X:
        return [1.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    dim = len(X[0])
    p_dim = dim + 1
    if l2 is None:
        l2_vec = DEFAULT_NBA_L2_VEC[:p_dim] if len(DEFAULT_NBA_L2_VEC) >= p_dim else (DEFAULT_NBA_L2_VEC + [300.0] * (p_dim - len(DEFAULT_NBA_L2_VEC)))
    elif isinstance(l2, (list, tuple)):
        l2_vec = [float(v) for v in l2[:p_dim]] + [300.0] * max(0, p_dim - len(l2))
    else:
        l2_vec = [float(l2)] * p_dim

    theta = [0.0] * p_dim
    theta[0] = 1.0
    prior = [0.0] * p_dim
    prior[0] = 1.0

    for _ in range(steps):
        g = [l2_vec[j] * (theta[j] - prior[j]) for j in range(p_dim)]
        H = [[l2_vec[i] if i == j else 0.0 for j in range(p_dim)] for i in range(p_dim)]
        for xi, yi in zip(X, y):
            xv = list(xi) + [1.0]
            z = sum(theta[j] * xv[j] for j in range(p_dim))
            p = sigmoid(z)
            err = p - yi
            wv = max(1e-6, p * (1.0 - p))
            for i in range(p_dim):
                g[i] += err * xv[i]
                for j in range(i, p_dim):
                    H[i][j] += wv * xv[i] * xv[j]
        for i in range(p_dim):
            for j in range(i):
                H[i][j] = H[j][i]
        delta = _solve_linear_system(H, g)
        if delta is None:
            break
        max_step = max(abs(d) for d in delta)
        scale = min(1.0, 2.0 / max_step) if max_step > 2.0 else 1.0
        for j in range(p_dim):
            theta[j] -= scale * delta[j]
        if max_step < 1e-7:
            break
    return theta


def fit_temperature(logits_list, y_list, prior_strength: float = 2.0):
    if len(logits_list) < 40:
        return 1.0
    best_t, best_obj = 1.0, float("inf")
    for k in range(70, 201, 5):
        t = k / 100.0
        ll = 0.0
        for z, y in zip(logits_list, y_list):
            p = clip(sigmoid(z / t))
            ll -= y * math.log(p) + (1.0 - y) * math.log(1.0 - p)
        obj = ll + prior_strength * ((t - 1.0) ** 2)
        if obj < best_obj:
            best_obj, best_t = obj, t
    return best_t


def block_bootstrap_ci(records_by_date, n_boot: int = 1000, seed: int = 42):
    dates = sorted(records_by_date.keys())
    if len(dates) < 2:
        return None
    rng = random.Random(seed)
    diffs = []
    for _ in range(n_boot):
        m_sum = b_sum = cnt = 0.0
        for _d in range(len(dates)):
            chosen = rng.choice(dates)
            for pm, pb, y in records_by_date[chosen]:
                m_sum += (pm - y) ** 2
                b_sum += (pb - y) ** 2
                cnt += 1.0
        if cnt > 0:
            diffs.append((m_sum - b_sum) / cnt)
    diffs.sort()
    return (round(diffs[int(0.025 * len(diffs))], 6), round(diffs[int(0.975 * len(diffs))], 6))


def _nba_season_label(date_str: str) -> str:
    try:
        y, m = int(date_str[:4]), int(date_str[5:7])
        return f"{y}-{str(y + 1)[-2:]}" if m >= 9 else f"{y - 1}-{str(y)[-2:]}"
    except Exception:
        return "unknown"


def evaluate_walk_forward(samples: list[dict], l2=None, require_alt_baseline: bool = True) -> dict:
    ratings = TimeDecayedNbaRatings()
    X_hist, y_hist = [], []
    val_logits, val_y = [], []
    by_date = defaultdict(list)
    by_date_alt = defaultdict(list)
    by_season = defaultdict(lambda: [0.0, 0.0, 0])  # [m_brier_sum, b_brier_sum, n]
    m_brier = b_brier = m_ll = b_ll = 0.0
    alt_m_brier = alt_b_brier = 0.0
    n_eval = 0
    n_eval_alt = 0
    non_zero_delta = non_zero_b2b = non_zero_injury = 0
    latest_params = [1.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    latest_temp = 1.0
    eff_l2 = DEFAULT_NBA_L2_VEC if l2 is None else l2

    grouped = defaultdict(list)
    for s in samples:
        grouped[s["date"]].append(s)

    for day in sorted(grouped.keys()):
        day_items = grouped[day]
        ready = len(X_hist) >= 60
        if ready:
            latest_params = fit_l2_logistic_irls(X_hist, y_hist, l2=eff_l2)
            latest_temp = fit_temperature(val_logits, val_y)

        for s in day_items:
            spread_line = float(s["spread_line"])
            margin = float(s["home_score"]) - float(s["away_score"])
            diff = margin + spread_line
            if abs(diff) < 1e-9:
                continue  # 整数盘走水跳过二分类
            p_vec = devig_power(s["odds_spread"])
            if not p_vec:
                continue
            p_mkt = clip(p_vec[0])
            p_alt = None
            if s.get("odds_spread_soft"):
                p_alt_vec = devig_power(s["odds_spread_soft"])
                if p_alt_vec:
                    p_alt = clip(p_alt_vec[0])
            p_stat = ratings.predict_cover_prob(s["day_num"], s["h_id"], s["a_id"], spread_line)
            dl = float(s.get("delta_line", 0.0))
            b2b = float(s.get("b2b_diff", 0.0))
            inj = float(s.get("injury_diff", 0.0))
            if abs(dl) > 1e-12:
                non_zero_delta += 1
            if abs(b2b) > 1e-12:
                non_zero_b2b += 1
            if abs(inj) > 1e-12:
                non_zero_injury += 1
            x = [logit(p_mkt), logit(p_stat) - logit(p_mkt), dl, b2b, inj]
            y = 1.0 if diff > 0 else 0.0

            if ready:
                raw_z = latest_params[-1] + sum(w * xi for w, xi in zip(latest_params[:-1], x))
                p_mod = clip(sigmoid(raw_z / latest_temp))
                mb = (p_mod - y) ** 2
                bb = (p_mkt - y) ** 2
                m_brier += mb
                b_brier += bb
                m_ll -= y * math.log(p_mod) + (1.0 - y) * math.log(1.0 - p_mod)
                b_ll -= y * math.log(p_mkt) + (1.0 - y) * math.log(1.0 - p_mkt)
                by_date[day].append((p_mod, p_mkt, y))
                season = _nba_season_label(day)
                by_season[season][0] += mb
                by_season[season][1] += bb
                by_season[season][2] += 1
                if p_alt is not None:
                    alt_m_brier += mb
                    alt_b_brier += (p_alt - y) ** 2
                    by_date_alt[day].append((p_mod, p_alt, y))
                    n_eval_alt += 1
                val_logits.append(raw_z)
                val_y.append(y)
                n_eval += 1

            X_hist.append(x)
            y_hist.append(y)

        for s in day_items:
            ratings.add(s["day_num"], s["h_id"], s["a_id"], float(s["home_score"]) - float(s["away_score"]))

    if len(X_hist) >= 60:
        latest_params = fit_l2_logistic_irls(X_hist, y_hist, l2=eff_l2)
        latest_temp = fit_temperature(val_logits, val_y)
    ci95 = block_bootstrap_ci(by_date) if n_eval > 0 else None
    alt_ci95 = block_bootstrap_ci(by_date_alt) if n_eval_alt > 0 else None
    mean_m_brier = round(m_brier / n_eval, 6) if n_eval else None
    mean_b_brier = round(b_brier / n_eval, 6) if n_eval else None
    mean_alt_brier = round(alt_b_brier / n_eval_alt, 6) if n_eval_alt else None
    mean_m_ll = round(m_ll / n_eval, 6) if n_eval else None
    mean_b_ll = round(b_ll / n_eval, 6) if n_eval else None

    # 与足球对齐的双基线防作弊门禁：require_alt_baseline=True 或存在次基线时，必须同时跑赢主/次双基线
    beats_primary = bool(n_eval >= MIN_VERIFY_SAMPLES and ci95 is not None and ci95[1] < 0.0)
    beats_alt = bool(n_eval_alt >= MIN_VERIFY_SAMPLES and alt_ci95 is not None and alt_ci95[1] < 0.0)
    dual_required = bool(require_alt_baseline or n_eval_alt > 0)
    beats = bool(beats_primary and beats_alt) if dual_required else beats_primary

    total_used = len(X_hist)
    season_breakdown = {
        k: {
            "nEval": v[2],
            "modelBrier": round(v[0] / v[2], 6),
            "baselineBrier": round(v[1] / v[2], 6),
            "brierDiff": round((v[0] - v[1]) / v[2], 6),
        }
        for k, v in sorted(by_season.items()) if v[2] > 0
    }

    return {
        "model": "nba_residual_spread_v1",
        "sport": "nba",
        "target": "spread",
        "featureVersion": "nba-residual-v1",
        "generatedAt": int(time.time() * 1000),
        "generatedAtIso": datetime.now(timezone.utc).isoformat(),
        "nEval": n_eval,
        "nEvalAlt": n_eval_alt,
        "dualBaselineRequired": dual_required,
        "minRequiredSamples": MIN_VERIFY_SAMPLES,
        "modelBrier": mean_m_brier,
        "baselineBrier": mean_b_brier,
        "brierDiff": round(mean_m_brier - mean_b_brier, 6) if n_eval else None,
        "brierDiffCi95": ci95,
        "altBaselineBrier": mean_alt_brier,
        "altBrierDiff": round((alt_m_brier - alt_b_brier) / n_eval_alt, 6) if n_eval_alt else None,
        "altBrierDiffCi95": alt_ci95,
        "modelLogLoss": mean_m_ll,
        "baselineLogLoss": mean_b_ll,
        "temperature": round(latest_temp, 3),
        "l2Vec": eff_l2 if isinstance(eff_l2, list) else [float(eff_l2)] * 6,
        "oosBeatsBaseline": beats,
        "verified": beats,  # Fail-Closed：双基线模式下须主/次均 n>=300 且 95%CI 上界 < 0 才置 True
        "featureCoverage": {
            "totalUsed": total_used,
            "nonZeroDeltaLine": non_zero_delta,
            "nonZeroB2b": non_zero_b2b,
            "nonZeroInjury": non_zero_injury,
            "zeroInjuryRatio": round(1.0 - non_zero_injury / total_used, 4) if total_used else 1.0,
        },
        "seasonBreakdown": season_breakdown,
        "weights": {
            "w_mkt": round(latest_params[0], 12),
            "w_stat_diff": round(latest_params[1], 12),
            "w_delta_line": round(latest_params[2], 12),
            "w_b2b": round(latest_params[3], 12),
            "w_injury": round(latest_params[4], 12),
            "bias": round(latest_params[5], 12),
        },
    }


def run_self_test():
    rng = random.Random(20261208)
    teams = [f"NBA_{i}" for i in range(16)]
    samples = []
    for idx in range(120):
        day_num = float(idx // 4)
        date = f"2026-11-{(1 + int(day_num)):02d}"
        h, a = rng.sample(teams, 2)
        spread = rng.choice([-7.5, -4.5, -2.5, 1.5, 4.5, 7.5])
        margin = -spread + rng.gauss(0, NBA_SIGMA)
        samples.append({
            "date": date, "day_num": day_num, "h_id": h, "a_id": a,
            "home_score": round(110 + margin / 2), "away_score": round(110 - margin / 2),
            "spread_line": spread, "odds_spread": [1.91, 1.91],
            "delta_line": rng.uniform(-0.1, 0.1),
            "b2b_diff": rng.choice([-1.0, 0.0, 0.0, 1.0]),
            "injury_diff": rng.uniform(-2.0, 2.0),
        })
    rep = evaluate_walk_forward(samples)
    assert rep["nEval"] >= 55, f"unexpected nEval {rep['nEval']}"
    assert rep["verified"] is False, "NBA Fail-Closed broken: n<300 must stay verified=False"
    assert 0.70 <= rep["temperature"] <= 2.00
    print("NBA SELF-TEST PASSED:", json.dumps(rep, ensure_ascii=False))


def main():
    ap = argparse.ArgumentParser(description="Odds-Lab NBA 市场先验残差模型训练与 Walk-Forward 验证器")
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--dataset", default="", help="NBA 训练 JSONL 路径")
    ap.add_argument("--out", default="data/experiment_survival_100/model/basketball_verified.json")
    args = ap.parse_args()
    if args.self_test:
        run_self_test()
        return
    if args.dataset:
        rows = []
        with open(args.dataset, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    rows.append(json.loads(line))
        rows.sort(key=lambda x: x["date"])
        rep = evaluate_walk_forward(rows)
        rep["dataset"] = args.dataset
        rep["totalLoaded"] = len(rows)
        os.makedirs(os.path.dirname(args.out), exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(rep, f, ensure_ascii=False, indent=2)
        print(json.dumps(rep, ensure_ascii=False, indent=2))
        return
    print("请传入 --self-test 或 --dataset <nba_jsonl> 运行 NBA 模型验证。")


if __name__ == "__main__":
    main()
