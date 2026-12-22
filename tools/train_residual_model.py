#!/usr/bin/env python3
"""
tools/train_residual_model.py — Odds-Lab 足球“市场先验 + Dixon-Coles 残差”训练与 Walk-Forward 验证器

核心架构（零第三方依赖，纯 Python 3 标准库）：
  1. 市场先验：对 1X2 / 亚盘盘口使用幂函数去水（Power Method）消除热门-冷门偏差，得 p_mkt。
  2. 统计底座：带时间衰减（半衰期 180 天）+ 对手强度迭代修正 + 按日缓存的 Dixon-Coles 泊松分布，得 p_stat。
  3. 残差融合：在 logit 空间用带 L2 正则的精确牛顿法（IRLS）预测增量偏差：
       logit(p_hat) = w0 * logit(p_mkt) + w1 * (logit(p_stat) - logit(p_mkt)) + w2 * delta_line + w3 * fatigue + b
  4. 概率校准：在严格历史验证窗口上做温度缩放（Temperature Scaling，零泄露）防止过度自信。
  5. 样本外准入（Fail-Closed）：
       - 仅用物理已完赛历史（零同日泄露），实时计算休整天数疲劳差（rest_h - rest_a）
       - 按比赛日做 Block Bootstrap 95% 置信区间
       - 只有同时满足 n >= 300 且 Brier 95% CI 上界 < 0（显著优于市场基线），才写 verified=True；
         否则一律 verified=False，信号门保持关闭。

用法：
  python3 tools/train_residual_model.py --self-test
  python3 tools/train_residual_model.py --football-data data/football_data.jsonl [--target home|ah]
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
HALF_LIFE_DAYS = 180.0
MIN_VERIFY_SAMPLES = 300
# 分层对角 L2 正则：[w_mkt, w_stat_diff, w_delta_logit, w_fatigue, w_sot_diff, bias]
# 强锚定市场先验与高噪项，适度释放经过尺度对齐的尖软盘 logit 分歧与射正净差
DEFAULT_L2_VEC = [500.0, 400.0, 8.0, 300.0, 200.0, 500.0]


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


def devig_power(odds):
    """幂函数去水：求 k > 0 使 sum((1/O_i)^k) = 1"""
    if not odds or any(not math.isfinite(o) or o <= 1.0 for o in odds):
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


def poisson_pmf(k: int, lam: float) -> float:
    return math.exp(-lam) * (lam ** k) / math.factorial(k)


def dixon_coles_matrix(lam_h: float, lam_a: float, rho: float = -0.10, max_goals: int = 10):
    """生成归一化 Dixon-Coles 比分概率矩阵"""
    lh = max(0.05, lam_h)
    la = max(0.05, lam_a)
    ph = [poisson_pmf(i, lh) for i in range(max_goals + 1)]
    pa = [poisson_pmf(j, la) for j in range(max_goals + 1)]
    mat = [[0.0] * (max_goals + 1) for _ in range(max_goals + 1)]
    z = 0.0
    for i in range(max_goals + 1):
        for j in range(max_goals + 1):
            tau = 1.0
            if i == 0 and j == 0:
                tau = 1.0 - lh * la * rho
            elif i == 0 and j == 1:
                tau = 1.0 + lh * rho
            elif i == 1 and j == 0:
                tau = 1.0 + la * rho
            elif i == 1 and j == 1:
                tau = 1.0 - rho
            p = max(0.0, ph[i] * pa[j] * tau)
            mat[i][j] = p
            z += p
    if z > 0:
        for i in range(max_goals + 1):
            for j in range(max_goals + 1):
                mat[i][j] /= z
    return mat


def dixon_coles_1x2(lam_h: float, lam_a: float, rho: float = -0.10, max_goals: int = 10):
    """带低比分相关性修正的 Dixon-Coles 胜平负概率"""
    mat = dixon_coles_matrix(lam_h, lam_a, rho, max_goals)
    p_h = p_d = p_a = 0.0
    for i in range(max_goals + 1):
        for j in range(max_goals + 1):
            if i > j:
                p_h += mat[i][j]
            elif i == j:
                p_d += mat[i][j]
            else:
                p_a += mat[i][j]
    z = p_h + p_d + p_a
    if z <= 0:
        return (1 / 3, 1 / 3, 1 / 3)
    return (p_h / z, p_d / z, p_a / z)


def dixon_coles_ah_cover_prob(lam_h: float, lam_a: float, line: float, rho: float = -0.10, max_goals: int = 10):
    """Dixon-Coles 主队让球线条件胜率（扣除走水后 pWin / (pWin + pLose)，支持四分之一盘 50/50 拆盘）"""
    mat = dixon_coles_matrix(lam_h, lam_a, rho, max_goals)
    scaled = round(line * 4)
    lines = [line - 0.25, line + 0.25] if (scaled % 2 != 0) else [line]
    p_win = p_lose = 0.0
    for L in lines:
        w = l = 0.0
        for i in range(max_goals + 1):
            for j in range(max_goals + 1):
                diff = (i - j) + L
                if diff > 1e-9:
                    w += mat[i][j]
                elif diff < -1e-9:
                    l += mat[i][j]
        p_win += w / len(lines)
        p_lose += l / len(lines)
    denom = p_win + p_lose
    return clip(p_win / denom) if denom > 1e-6 else 0.5


class TimeDecayedTeamRatings:
    """时间衰减（半衰期 180 天）+ 对手强度迭代修正 + 按日缓存的分主客场攻防强度估计"""

    def __init__(self, half_life_days: float = HALF_LIFE_DAYS, shrink_k: float = 8.0, iters: int = 3):
        self.decay = math.log(2.0) / half_life_days
        self.shrink_k = shrink_k
        self.iters = iters
        self.matches = []  # (day_num, h_id, a_id, hg, ag)
        self.sot_matches = []  # (day_num, h_id, a_id, hst, ast)
        self._cache_day = None
        self._cache_len = -1
        self._cache_state = None
        self._sot_cache_day = None
        self._sot_cache_len = -1
        self._sot_cache_state = None

    def add(self, day_num: float, h_id: str, a_id: str, hg: int, ag: int, hst=None, ast=None):
        self.matches.append((day_num, h_id, a_id, hg, ag))
        if hst is not None and ast is not None:
            try:
                fh, fa = float(hst), float(ast)
                if math.isfinite(fh) and math.isfinite(fa) and fh >= 0 and fa >= 0:
                    self.sot_matches.append((day_num, h_id, a_id, fh, fa))
            except (TypeError, ValueError):
                pass

    def _fit_for_day(self, cur_day: float):
        if self._cache_day == cur_day and self._cache_len == len(self.matches) and self._cache_state is not None:
            return self._cache_state

        w_tot = h_tot = a_tot = 0.0
        active = []
        for d, hid, aid, hg, ag in self.matches:
            dt = cur_day - d
            if dt <= 0:
                continue
            w = math.exp(-self.decay * dt)
            w_tot += w
            h_tot += w * hg
            a_tot += w * ag
            active.append((w, hid, aid, hg, ag))

        if w_tot < 5.0:
            self._cache_day = cur_day
            self._cache_len = len(self.matches)
            self._cache_state = None
            return None

        lg_h = max(0.4, h_tot / w_tot)
        lg_a = max(0.4, a_tot / w_tot)
        k = self.shrink_k

        # 迭代对手强度修正：进攻按对手防守加权，防守按对手进攻加权
        off_h = defaultdict(lambda: 1.0)
        def_h = defaultdict(lambda: 1.0)
        off_a = defaultdict(lambda: 1.0)
        def_a = defaultdict(lambda: 1.0)

        for _ in range(self.iters):
            num_oh, den_oh = defaultdict(float), defaultdict(float)
            num_dh, den_dh = defaultdict(float), defaultdict(float)
            num_oa, den_oa = defaultdict(float), defaultdict(float)
            num_da, den_da = defaultdict(float), defaultdict(float)
            for w, hid, aid, hg, ag in active:
                num_oh[hid] += w * hg
                den_oh[hid] += w * lg_h * def_a[aid]
                num_dh[hid] += w * ag
                den_dh[hid] += w * lg_a * off_a[aid]
                num_oa[aid] += w * ag
                den_oa[aid] += w * lg_a * def_h[hid]
                num_da[aid] += w * hg
                den_da[aid] += w * lg_h * off_h[hid]
            for tid in set(den_oh.keys()) | set(den_dh.keys()):
                off_h[tid] = max(0.25, min(3.5, (num_oh[tid] + k * lg_h) / (den_oh[tid] + k * lg_h)))
                def_h[tid] = max(0.25, min(3.5, (num_dh[tid] + k * lg_a) / (den_dh[tid] + k * lg_a)))
            for tid in set(den_oa.keys()) | set(den_da.keys()):
                off_a[tid] = max(0.25, min(3.5, (num_oa[tid] + k * lg_a) / (den_oa[tid] + k * lg_a)))
                def_a[tid] = max(0.25, min(3.5, (num_da[tid] + k * lg_h) / (den_da[tid] + k * lg_h)))

        self._cache_day = cur_day
        self._cache_len = len(self.matches)
        self._cache_state = (lg_h, lg_a, off_h, def_h, off_a, def_a)
        return self._cache_state

    def predict_lambdas(self, cur_day: float, h_id: str, a_id: str):
        st = self._fit_for_day(cur_day)
        if st is None:
            return (1.45, 1.15)
        lg_h, lg_a, off_h, def_h, off_a, def_a = st
        lam_h = max(0.15, min(4.5, lg_h * off_h[h_id] * def_a[a_id]))
        lam_a = max(0.15, min(4.5, lg_a * off_a[a_id] * def_h[h_id]))
        return (lam_h, lam_a)

    def predict_1x2(self, cur_day: float, h_id: str, a_id: str):
        st = self._fit_for_day(cur_day)
        if st is None:
            return (0.45, 0.27, 0.28)
        lam_h, lam_a = self.predict_lambdas(cur_day, h_id, a_id)
        return dixon_coles_1x2(lam_h, lam_a)

    def predict_sot_diff(self, cur_day: float, h_id: str, a_id: str) -> float:
        """零泄漏时间衰减射正净差（替代 Understat npxG 的免费基本面信号，缺省返回 0.0）"""
        if len(self.sot_matches) < 20:
            return 0.0
        if self._sot_cache_day != cur_day or self._sot_cache_len != len(self.sot_matches):
            num = defaultdict(float)
            den = defaultdict(float)
            for d, hid, aid, hst, ast in self.sot_matches:
                dt = cur_day - d
                if dt <= 0:
                    continue
                w = math.exp(-self.decay * dt)
                diff = hst - ast
                num[hid] += w * diff
                den[hid] += w
                num[aid] -= w * diff
                den[aid] += w
            self._sot_cache_day = cur_day
            self._sot_cache_len = len(self.sot_matches)
            self._sot_cache_state = (num, den)
        num, den = self._sot_cache_state
        # 贝叶斯收缩（k=6）并缩放到 ~[-1, 1] 量级
        rh = num[h_id] / (den[h_id] + 6.0)
        ra = num[a_id] / (den[a_id] + 6.0)
        return max(-2.5, min(2.5, (rh - ra) / 4.0))


def _solve_linear_system(A, b):
    """高斯消元（列主元）求解小型线性方程组 Ax = b"""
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


def fit_l2_logistic(X: list, y: list, l2=None, lr: float = 0.05, steps: int = 25, weights: list[float] | None = None) -> list[float]:
    """
    带分层对角 L2 正则的残差逻辑回归（IRLS / 阻尼牛顿法，以第 0 维 logit(p_mkt) 锚定先验 w0=1.0）。
    惩罚项对 0.5 * sum_j l2_j * (theta_j - prior_j)^2 施加收缩：样本不足时自动退回市场概率。
    """
    if not X:
        return [1.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    dim = len(X[0])
    p_dim = dim + 1  # 最后一维为截距 b
    if l2 is None:
        l2_vec = DEFAULT_L2_VEC[:p_dim] if len(DEFAULT_L2_VEC) >= p_dim else (DEFAULT_L2_VEC + [300.0] * (p_dim - len(DEFAULT_L2_VEC)))
    elif isinstance(l2, (list, tuple)):
        l2_vec = [float(v) for v in l2[:p_dim]] + [300.0] * max(0, p_dim - len(l2))
    else:
        l2_vec = [float(l2)] * p_dim

    theta = [0.0] * p_dim
    theta[0] = 1.0  # 市场先验锚点
    prior = [0.0] * p_dim
    prior[0] = 1.0

    for _ in range(steps):
        g = [l2_vec[j] * (theta[j] - prior[j]) for j in range(p_dim)]
        H = [[l2_vec[i] if i == j else 0.0 for j in range(p_dim)] for i in range(p_dim)]
        for row, (xi, yi) in enumerate(zip(X, y)):
            weight = weights[row] if weights is not None else 1.0
            xv = list(xi) + [1.0]
            z = sum(theta[j] * xv[j] for j in range(p_dim))
            p = sigmoid(z)
            err = weight * (p - yi)
            w_var = weight * max(1e-6, p * (1.0 - p))
            for i in range(p_dim):
                g[i] += err * xv[i]
                for j in range(i, p_dim):
                    H[i][j] += w_var * xv[i] * xv[j]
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


def predict_residual_logit(params, x):
    w, b = params[:-1], params[-1]
    return b + sum(wj * xj for wj, xj in zip(w, x))


def predict_residual(params, x, temperature: float = 1.0):
    z = predict_residual_logit(params, x)
    return sigmoid(z / max(0.25, temperature))


def fit_temperature(logits_list: list, y_list: list, prior_strength: float = 8.0, weights: list[float] | None = None) -> float:
    """在严格历史验证集上搜索带先验正则（锚向 T=1.0）的温度缩放 T in [0.70, 2.00]，防止小样本过拟合"""
    if len(logits_list) < 40:
        return 1.0
    best_t, best_obj = 1.0, float("inf")
    for k in range(70, 201, 5):
        t = k / 100.0
        ll = 0.0
        for row, (z, y) in enumerate(zip(logits_list, y_list)):
            weight = weights[row] if weights is not None else 1.0
            p = clip(sigmoid(z / t))
            ll -= weight * (y * math.log(p) + (1.0 - y) * math.log(1.0 - p))
        obj = ll + prior_strength * ((t - 1.0) ** 2)
        if obj < best_obj:
            best_obj, best_t = obj, t
    return best_t


def block_bootstrap_ci(records_by_date: dict, n_boot: int = 1000, seed: int = 42) -> tuple[float, float] | None:
    """按比赛日聚类做 Block Bootstrap，返回模型 Brier - 基线 Brier 的 95% CI"""
    dates = sorted(records_by_date.keys())
    if len(dates) < 2:
        return None
    rng = random.Random(seed)
    diffs = []
    for _ in range(n_boot):
        m_sum = b_sum = cnt = 0.0
        for _d in range(len(dates)):
            chosen = rng.choice(dates)
            for pm, pb, y, weight in records_by_date[chosen]:
                m_sum += weight * (pm - y) ** 2
                b_sum += weight * (pb - y) ** 2
                cnt += weight
        if cnt > 0:
            diffs.append((m_sum - b_sum) / cnt)
    diffs.sort()
    return (round(diffs[int(0.025 * len(diffs))], 6), round(diffs[int(0.975 * len(diffs))], 6))


def ah_exposure(margin: int, line: float) -> float:
    """条件胜率只对未退回的本金计分，四分之一盘两腿各占一半。"""
    diff = abs(margin + line)
    return 0.0 if diff == 0 else 0.5 if diff == 0.25 else 1.0


def evaluate_walk_forward(samples: list[dict], target: str = "home") -> dict:
    """
    samples: 按时间升序排列的列表，每项为：
      { date, day_num, h_id, a_id, hg, ag, odds_1x2: [oh,od,oa], ah_line?, odds_ah?: [oh,oa], delta_line, fatigue, clv }
    target:
      - "home": 1X2 主胜二分类 (hg > ag)
      - "ah": 亚盘主队让球胜（自动跳过整盘走水场次）
    """
    ratings = TimeDecayedTeamRatings()
    hist_weights: list[float] = []
    val_weights: list[float] = []
    invalid_lines = 0
    alt_weight = alt_model_brier = 0.0
    X_hist, y_hist = [], []
    val_logits, val_y = [], []
    by_date = defaultdict(list)
    by_date_alt = defaultdict(list)
    m_brier = b_brier = alt_b_brier = m_ll = b_ll = 0.0
    clvs = []
    n_eval = 0
    n_eval_alt = 0
    latest_params = [1.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    latest_temp = 1.0

    # 按日期分批（同日不互用，杜绝同日泄露）
    grouped = defaultdict(list)
    for s in samples:
        grouped[s["date"]].append(s)

    for day in sorted(grouped.keys()):
        day_items = grouped[day]
        # 仅在积累足够历史后拟合残差参数与温度缩放（严格使用历史验证集，零泄露）
        ready = len(X_hist) >= 60
        if ready:
            latest_params = fit_l2_logistic(X_hist, y_hist, l2=DEFAULT_L2_VEC, weights=hist_weights)
            latest_temp = fit_temperature(val_logits, val_y, weights=val_weights)

        for s in day_items:
            weight = 1.0
            p_alt = None
            if target == "ah":
                if s.get("ah_line") is None:
                    continue
                ah_line = s["ah_line"]
                if not isinstance(ah_line, (int, float)) or not math.isfinite(ah_line) or abs(ah_line) > 10 or ah_line * 4 % 1:
                    invalid_lines += 1
                    continue
                if not s.get("odds_ah"):
                    continue
                diff = s["hg"] - s["ag"] + ah_line
                weight = ah_exposure(s["hg"] - s["ag"], ah_line)
                if not weight:
                    continue
                p_ah_vec = devig_power(s["odds_ah"])
                if not p_ah_vec:
                    continue
                p_mkt = clip(p_ah_vec[0])
                if s.get("odds_ah_soft"):
                    p_alt_vec = devig_power(s["odds_ah_soft"])
                    if p_alt_vec:
                        p_alt = clip(p_alt_vec[0])
                lam_h, lam_a = ratings.predict_lambdas(s["day_num"], s["h_id"], s["a_id"])
                p_stat = dixon_coles_ah_cover_prob(lam_h, lam_a, ah_line)
                y = 1.0 if diff > 0 else 0.0
            else:
                p_mkt_vec = devig_power(s["odds_1x2"])
                if not p_mkt_vec:
                    continue
                p_mkt = clip(p_mkt_vec[0])
                if s.get("odds_1x2_soft"):
                    p_alt_vec = devig_power(s["odds_1x2_soft"])
                    if p_alt_vec:
                        p_alt = clip(p_alt_vec[0])
                p_stat = clip(ratings.predict_1x2(s["day_num"], s["h_id"], s["a_id"])[0])
                y = 1.0 if s["hg"] > s["ag"] else 0.0

            if target == "ah":
                d_logit = float(s.get("ah_delta_logit", 0.0))
            else:
                if s.get("delta_logit") is not None:
                    d_logit = float(s["delta_logit"])
                else:
                    # 兼容旧数据集（仅有概率空间 delta_line = p_sharp - p_soft）：近似换算到 logit(p_soft)-logit(p_sharp)
                    d_logit = -4.0 * float(s.get("delta_line", 0.0))
            sot_diff = ratings.predict_sot_diff(s["day_num"], s["h_id"], s["a_id"])
            x = [logit(p_mkt), logit(p_stat) - logit(p_mkt), d_logit, float(s.get("fatigue", 0.0)), sot_diff]
            if ready:
                raw_z = predict_residual_logit(latest_params, x)
                p_mod = clip(sigmoid(raw_z / latest_temp))
                m_brier += weight * (p_mod - y) ** 2
                b_brier += weight * (p_mkt - y) ** 2
                m_ll -= weight * (y * math.log(p_mod) + (1.0 - y) * math.log(1.0 - p_mod))
                b_ll -= weight * (y * math.log(p_mkt) + (1.0 - y) * math.log(1.0 - p_mkt))
                by_date[day].append((p_mod, p_mkt, y, weight))
                if p_alt is not None:
                    alt_b_brier += weight * (p_alt - y) ** 2
                    by_date_alt[day].append((p_mod, p_alt, y, weight))
                    alt_weight += weight
                    alt_model_brier += weight * (p_mod - y) ** 2
                    n_eval_alt += 1
                val_weights.append(weight)
                val_logits.append(raw_z)
                val_y.append(y)
                if target == "home" and s.get("clv") is not None:
                    clvs.append(float(s["clv"]))
                n_eval += 1

            hist_weights.append(weight)
            X_hist.append(x)
            y_hist.append(y)

        # 当日全部预测完毕后，才将完赛比分写入球队评分底座（零同日泄露）
        for s in day_items:
            ratings.add(s["day_num"], s["h_id"], s["a_id"], s["hg"], s["ag"], s.get("hst"), s.get("ast"))

    if len(X_hist) >= 60:
        latest_params = fit_l2_logistic(X_hist, y_hist, l2=DEFAULT_L2_VEC, weights=hist_weights)
        latest_temp = fit_temperature(val_logits, val_y, weights=val_weights)
    mass = sum(val_weights)
    ci95 = block_bootstrap_ci(by_date) if n_eval > 0 else None
    alt_ci95 = block_bootstrap_ci(by_date_alt) if n_eval_alt > 0 else None
    mean_m_brier = round(m_brier / mass, 6) if n_eval else None
    mean_b_brier = round(b_brier / mass, 6) if n_eval else None
    mean_alt_brier = round(alt_b_brier / alt_weight, 6) if n_eval_alt else None
    mean_m_ll = round(m_ll / mass, 6) if n_eval else None
    mean_b_ll = round(b_ll / mass, 6) if n_eval else None
    # 防“抄更准盘口伪通过”双基线门禁：必须同时显著跑赢主基线与全部输入盘口（如 B365）
    beats_primary = bool(n_eval >= MIN_VERIFY_SAMPLES and ci95 is not None and ci95[1] < 0.0)
    beats_alt = bool(n_eval_alt >= MIN_VERIFY_SAMPLES and alt_ci95 is not None and alt_ci95[1] < 0.0)
    beats = bool(beats_primary and beats_alt)

    return {
        "model": f"football_residual_{target}_v2" if target != "home" else "football_residual_v1",
        "target": target,
        "featureVersion": "football-residual-v3",
        "effectiveStake": mass,
        "invalidLines": invalid_lines,
        "nEvalAlt": n_eval_alt,
        "generatedAt": int(time.time() * 1000),
        "generatedAtIso": datetime.now(timezone.utc).isoformat(),
        "nEval": n_eval,
        "minRequiredSamples": MIN_VERIFY_SAMPLES,
        "modelBrier": mean_m_brier,
        "baselineBrier": mean_b_brier,
        "brierDiff": round(mean_m_brier - mean_b_brier, 6) if n_eval else None,
        "brierDiffCi95": ci95,
        "altBaselineBrier": mean_alt_brier,
        "altBrierDiff": round((alt_model_brier - alt_b_brier) / alt_weight, 6) if (n_eval and mean_alt_brier is not None) else None,
        "altBrierDiffCi95": alt_ci95,
        "modelLogLoss": mean_m_ll,
        "baselineLogLoss": mean_b_ll,
        "meanClv": round(sum(clvs) / len(clvs), 6) if clvs else None,
        "temperature": round(latest_temp, 3),
        "oosBeatsBaseline": beats,
        "verified": beats,  # Fail-Closed：仅 n>=300 且 95%CI 上界 < 0 才置 True
        "weights": {
            "w_mkt": round(latest_params[0], 12),
            "w_stat_diff": round(latest_params[1], 12),
            "w_delta_logit": round(latest_params[2], 12),
            "w_fatigue": round(latest_params[3], 12),
            "w_sot_diff": round(latest_params[4], 12),
            "bias": round(latest_params[5], 12),
        },
    }


def run_self_test():
    """用合成零泄露数据验证 Walk-Forward、IRLS、温度缩放、对手强度修正与 Fail-Closed 门禁"""
    rng = random.Random(20261121)
    teams = [f"T{i}" for i in range(16)]
    samples = []
    # 生成 120 场合成比赛（低于 300 场门槛，应触发 Fail-Closed verified=False）
    for idx in range(120):
        day_num = float(idx // 3)
        date = f"2026-{(1 + int(day_num) // 28):02d}-{(1 + int(day_num) % 28):02d}"
        h, a = rng.sample(teams, 2)
        p_true = clip(rng.uniform(0.25, 0.70))
        # 市场报价带 5% 抽水
        oh = 1.0 / (p_true * 1.05)
        od = 3.4
        oa = 1.0 / (max(0.1, (1.0 - p_true - 1.0 / od)) * 1.05)
        hg = 2 if rng.random() < p_true else 0
        ag = 1 if hg == 0 else 0
        samples.append({
            "date": date, "day_num": day_num, "h_id": h, "a_id": a,
            "hg": hg, "ag": ag, "odds_1x2": [oh, od, oa],
            "ah_line": -0.5, "odds_ah": [1.92, 1.92],
            "delta_line": rng.uniform(-0.2, 0.2), "fatigue": rng.uniform(-1, 1),
        })

    rep = evaluate_walk_forward(samples, target="home")
    assert rep["nEval"] == 60, f"expected 60 eval samples, got {rep['nEval']}"
    assert rep["verified"] is False, "Fail-Closed broken: n<300 must not be verified!"
    assert rep["brierDiffCi95"] is not None, "Expected valid block bootstrap CI"
    assert 0.5 <= rep["temperature"] <= 3.0, f"unexpected temperature {rep['temperature']}"

    rep_ah = evaluate_walk_forward(samples, target="ah")
    assert rep_ah["nEval"] == 60, f"expected 60 AH eval samples, got {rep_ah['nEval']}"
    assert rep_ah["verified"] is False, "AH Fail-Closed broken"
    print("SELF-TEST PASSED:", json.dumps(rep, ensure_ascii=False))


def load_football_data_jsonl(path: str):
    """将 fetch_football_data.py 产出的免费欧亚盘口 JSONL 转为 Walk-Forward 训练样本（含真实休整天数疲劳差）"""
    raw_rows = []
    base_dt = datetime(2020, 1, 1)
    with open(path, encoding="utf8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            r = json.loads(line)
            if r.get("hg") is None or r.get("ag") is None:
                continue
            sharp = r.get("sharpOpen1x2") or r.get("softOpen1x2")
            if not sharp:
                continue
            dt = datetime.strptime(r["date"], "%Y-%m-%d")
            day_num = float((dt - base_dt).days)
            raw_rows.append((day_num, r, sharp))

    raw_rows.sort(key=lambda x: x[0])
    last_played = {}
    samples = []
    for day_num, r, sharp in raw_rows:
        h_id = f"{r['leagueCode']}:{r['home']}"
        a_id = f"{r['leagueCode']}:{r['away']}"
        rest_h = min(14.0, day_num - last_played[h_id]) if h_id in last_played else 7.0
        rest_a = min(14.0, day_num - last_played[a_id]) if a_id in last_played else 7.0
        fatigue = round((rest_h - rest_a) / 7.0, 4)

        # 计算 Sharp-Soft 初盘在 logit 空间的分歧（logit(p_soft) - logit(p_sharp)）
        p_sharp = devig_power(sharp)
        p_soft = devig_power(r["softOpen1x2"]) if r.get("softOpen1x2") else None
        delta_line = (p_sharp[0] - p_soft[0]) if (p_sharp and p_soft) else 0.0
        delta_logit = (logit(p_soft[0]) - logit(p_sharp[0])) if (p_sharp and p_soft) else 0.0

        sharp_ah = r.get("sharpOpenAh") or r.get("ahOpen")
        soft_ah = r.get("softOpenAh")
        p_sharp_ah = devig_power(sharp_ah) if sharp_ah else None
        p_soft_ah = devig_power(soft_ah) if soft_ah else None
        ah_delta_logit = (logit(p_soft_ah[0]) - logit(p_sharp_ah[0])) if (p_sharp_ah and p_soft_ah) else 0.0

        # 计算盲买软盘初盘主胜相对收盘尖盘的净抽水（非模型策略 CLV）
        clv = None
        if r.get("sharpClose1x2") and r.get("softOpen1x2"):
            p_close = devig_power(r["sharpClose1x2"])
            if p_close:
                clv = p_close[0] * r["softOpen1x2"][0] - 1.0
        samples.append({
            "date": r["date"],
            "day_num": day_num,
            "h_id": h_id,
            "a_id": a_id,
            "hg": int(r["hg"]),
            "ag": int(r["ag"]),
            "hst": r.get("hst"),
            "ast": r.get("ast"),
            "odds_1x2": sharp,
            "odds_1x2_soft": r.get("softOpen1x2"),
            "ah_line": r.get("ahLine"),
            "odds_ah": sharp_ah,
            "odds_ah_soft": soft_ah,
            "delta_line": delta_line,
            "delta_logit": delta_logit,
            "ah_delta_logit": ah_delta_logit,
            "fatigue": fatigue,
            "clv": clv,
        })
        last_played[h_id] = day_num
        last_played[a_id] = day_num
    return samples


def main():
    ap = argparse.ArgumentParser(description="Odds-Lab 残差模型训练与 Walk-Forward 验证器")
    ap.add_argument("--self-test", action="store_true", help="运行合成数据自检")
    ap.add_argument("--football-data", default="", help="输入 fetch_football_data.py 生成的 JSONL 路径")
    ap.add_argument("--target", choices=["home", "ah"], default="home", help="训练目标：home(1X2主胜) 或 ah(亚盘让球)")
    ap.add_argument("--out", default="data/experiment_survival_100/model/football_residual_v1.json")
    args = ap.parse_args()
    if args.self_test:
        run_self_test()
        return
    if args.football_data:
        samples = load_football_data_jsonl(args.football_data)
        rep = evaluate_walk_forward(samples, target=args.target)
        rep["dataset"] = args.football_data
        rep["totalLoaded"] = len(samples)
        os.makedirs(os.path.dirname(args.out), exist_ok=True)
        with open(args.out, "w", encoding="utf8") as f:
            json.dump(rep, f, ensure_ascii=False, indent=2)
        print(json.dumps(rep, ensure_ascii=False, indent=2))
        return
    print("请传入 --self-test 或 --football-data <jsonl> 运行训练与 Walk-Forward 验证。")


if __name__ == "__main__":
    main()
