/**
 * tools/pricing.cjs — Odds-Lab 统一定价、去水、Dixon-Coles 联合拟合、精确 EV、收缩凯利与 CLV 内核（SSOT）
 *
 * 覆盖：
 *  1) Power 去水 + Shin 去水（修正热门-冷门与内幕资金偏差）+ 保守去水
 *  2) Dixon-Coles 低比分修正泊松矩阵 + 1X2 & 大小球(OU) 联合快速拟合 (λh, λa)
 *  3) 亚盘整/半/四分之一盘与大小球精确三态概率与 EV
 *  4) 1/4 凯利 + 不确定性收缩凯利（Uncertainty-Shrunk Kelly）+ 并发组合敞口缩放
 *  5) CLV（收盘价价值，含同线与跨线折算）
 */
"use strict";

function validOddsList(odds) {
  return Array.isArray(odds) && odds.length >= 2 && odds.every((o) => Number.isFinite(o) && o > 1);
}

function devigProportional(odds) {
  if (!validOddsList(odds)) return null;
  const inv = odds.map((o) => 1 / o);
  const sum = inv.reduce((s, x) => s + x, 0);
  if (!(sum > 0)) return null;
  return { probs: inv.map((x) => x / sum), overround: +(sum - 1).toFixed(6), method: "proportional" };
}

function devigPower(odds) {
  if (!validOddsList(odds)) return null;
  const inv = odds.map((o) => 1 / o);
  const sum1 = inv.reduce((s, x) => s + x, 0);
  if (Math.abs(sum1 - 1) < 1e-9) return { probs: inv, overround: 0, method: "power", exponent: 1 };
  let lo = 0.01, hi = 20.0;
  const evalSum = (k) => inv.reduce((s, x) => s + Math.pow(x, k), 0);
  if (evalSum(lo) < 1 || evalSum(hi) > 1) return devigProportional(odds);
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    if (evalSum(mid) > 1) lo = mid;
    else hi = mid;
  }
  const k = (lo + hi) / 2;
  const raw = inv.map((x) => Math.pow(x, k));
  const norm = raw.reduce((s, x) => s + x, 0);
  return { probs: raw.map((x) => x / norm), overround: +(sum1 - 1).toFixed(6), method: "power", exponent: +k.toFixed(6) };
}

/**
 * Shin 去水法：求解内幕资金占比 z in (0, 1) 使 sum(p_i(z)) = 1
 * 其中 p_i(z) = (sqrt(z^2 + 4*(1-z)*inv_i^2 / S) - z) / (2*(1-z))
 */
function devigShin(odds) {
  if (!validOddsList(odds)) return null;
  const inv = odds.map((o) => 1 / o);
  const sum1 = inv.reduce((s, x) => s + x, 0);
  if (Math.abs(sum1 - 1) < 1e-9) return { probs: inv, overround: 0, method: "shin", z: 0 };
  if (sum1 < 1) return devigProportional(odds);
  const probsForZ = (z) => inv.map((x) => (Math.sqrt(z * z + (4 * (1 - z) * x * x) / sum1) - z) / (2 * (1 - z)));
  let lo = 1e-9, hi = 0.999999;
  for (let i = 0; i < 64; i++) {
    const mid = 0.5 * (lo + hi);
    const s = probsForZ(mid).reduce((a, b) => a + b, 0);
    if (s > 1) lo = mid;
    else hi = mid;
  }
  const z = 0.5 * (lo + hi);
  const raw = probsForZ(z);
  const norm = raw.reduce((a, b) => a + b, 0);
  return { probs: raw.map((p) => p / norm), overround: +(sum1 - 1).toFixed(6), method: "shin", z: +z.toFixed(6) };
}

/** 保守去水：同时计算 Power 与 Shin，每个方向取两者较小概率（防高估冷门/热门 EV） */
function devigConservative(odds) {
  const pwr = devigPower(odds);
  const sh = devigShin(odds);
  if (!pwr && !sh) return null;
  if (!pwr) return sh;
  if (!sh) return pwr;
  return {
    probs: pwr.probs.map((p, i) => Math.min(p, sh.probs[i])),
    powerProbs: pwr.probs,
    shinProbs: sh.probs,
    overround: pwr.overround,
    method: "conservative_min_power_shin",
  };
}

function calcThreeStateEV(p, execOdds) {
  if (!p || !Number.isFinite(execOdds) || execOdds <= 1) return null;
  if (![p.pWin, p.pPush, p.pLose].every(x => Number.isFinite(x) && x >= 0 && x <= 1)) return null;
  const sum = p.pWin + p.pPush + p.pLose;
  if (!Number.isFinite(sum) || Math.abs(sum - 1) > 1e-4) return null;
  return p.pWin * (execOdds - 1) - p.pLose;
}

function calcHandicapOrTotalEV(line, execOdds, probAtLine) {
  if (!Number.isFinite(line) || !Number.isFinite(execOdds) || execOdds <= 1) return null;
  const scaled = Math.round(line * 4);
  if (Math.abs(line * 4 - scaled) > 1e-6) return null;
  if (scaled % 2 !== 0) {
    const lo = probAtLine(line - 0.25);
    const hi = probAtLine(line + 0.25);
    if (!lo || !hi) return null;
    const evLo = calcThreeStateEV(lo, execOdds);
    const evHi = calcThreeStateEV(hi, execOdds);
    if (evLo == null || evHi == null) return null;
    return 0.5 * evLo + 0.5 * evHi;
  }
  const single = probAtLine(line);
  if (!single) return null;
  return calcThreeStateEV(single, execOdds);
}

function calcBinaryEV(modelProb, execOdds) {
  if (!Number.isFinite(modelProb) || modelProb <= 0 || modelProb >= 1) return null;
  if (!Number.isFinite(execOdds) || execOdds <= 1) return null;
  return modelProb * execOdds - 1;
}

function fractionalKelly(ev, execOdds, fraction = 0.25, minEv = 0.025, maxCap = 0.10) {
  if (!Number.isFinite(ev) || !Number.isFinite(execOdds) || execOdds <= 1) return 0;
  if (ev <= minEv) return 0;
  const raw = (ev / (execOdds - 1)) * fraction;
  return Math.max(0, Math.min(maxCap, raw));
}

/**
 * 不确定性收缩凯利（Uncertainty-Shrunk Kelly）：
 * 先按概率估计标准误 stdErr 扣除保守安全边际（zScore * stdErr * execOdds），再算 1/4 凯利
 */
function shrunkKelly(ev, execOdds, stdErr = 0, zScore = 1.0, fraction = 0.25, minEv = 0.025, maxCap = 0.10) {
  if (!Number.isFinite(ev) || !Number.isFinite(execOdds) || execOdds <= 1) return 0;
  const se = Number.isFinite(stdErr) && stdErr > 0 ? stdErr : 0;
  const z = Number.isFinite(zScore) && zScore > 0 ? zScore : 0;
  const conservativeEv = ev - z * se * execOdds;
  return fractionalKelly(conservativeEv, execOdds, fraction, minEv, maxCap);
}

/**
 * 并发组合敞口等比缩放：同一时间窗多场并发下注时，若总建议占比超过 maxWindowExposure 则等比压缩
 */
function scaleConcurrentStakes(stakes, maxWindowExposure = 0.15) {
  if (!Array.isArray(stakes) || !stakes.length) return [];
  const clean = stakes.map((s) => (Number.isFinite(s) && s > 0 ? s : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  if (!(maxWindowExposure > 0) || total <= maxWindowExposure) return clean;
  const ratio = maxWindowExposure / total;
  return clean.map((s) => +(s * ratio).toFixed(6));
}

function calcCLV(execOdds, closingFairProb) {
  if (!Number.isFinite(execOdds) || execOdds <= 1) return null;
  if (!Number.isFinite(closingFairProb) || closingFairProb <= 0 || closingFairProb >= 1) return null;
  return +(closingFairProb * execOdds - 1).toFixed(6);
}

// ============================================================
// Dixon-Coles 矩阵与 1X2 + 大小球(OU) 联合快速拟合
// ============================================================
function poissonVec(lam, maxGoals = 12) {
  const L = Math.max(0.05, lam);
  const v = new Array(maxGoals + 1);
  v[0] = Math.exp(-L);
  for (let k = 1; k <= maxGoals; k++) v[k] = (v[k - 1] * L) / k;
  return v;
}

function dcScoreMatrix(lamH, lamA, rho = -0.10, maxGoals = 12) {
  const ph = poissonVec(lamH, maxGoals);
  const pa = poissonVec(lamA, maxGoals);
  const mat = new Array(maxGoals + 1);
  let total = 0;
  for (let i = 0; i <= maxGoals; i++) {
    const row = new Array(maxGoals + 1);
    for (let j = 0; j <= maxGoals; j++) {
      let tau = 1.0;
      if (i === 0 && j === 0) tau = 1.0 - lamH * lamA * rho;
      else if (i === 0 && j === 1) tau = 1.0 + lamH * rho;
      else if (i === 1 && j === 0) tau = 1.0 + lamA * rho;
      else if (i === 1 && j === 1) tau = 1.0 - rho;
      const p = Math.max(0, ph[i] * pa[j] * tau);
      row[j] = p;
      total += p;
    }
    mat[i] = row;
  }
  if (total > 0) {
    for (let i = 0; i <= maxGoals; i++) {
      for (let j = 0; j <= maxGoals; j++) mat[i][j] /= total;
    }
  }
  return mat;
}

function dc1x2FromMatrix(mat) {
  let h = 0, d = 0, a = 0;
  const n = mat.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i > j) h += mat[i][j];
      else if (i === j) d += mat[i][j];
      else a += mat[i][j];
    }
  }
  return { h, d, a };
}

function dcSingleHandicapProbs(mat, line) {
  let pWin = 0, pPush = 0, pLose = 0;
  const n = mat.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const diff = (i - j) + line;
      if (diff > 1e-9) pWin += mat[i][j];
      else if (diff < -1e-9) pLose += mat[i][j];
      else pPush += mat[i][j];
    }
  }
  return { pWin, pPush, pLose };
}

/** 亚盘主队视角精确三态概率（自动识别四分之一盘 50/50 拆盘） */
function dcHandicapProbs(mat, line) {
  if (!Number.isFinite(line)) return null;
  const scaled = Math.round(line * 4);
  if (Math.abs(line * 4 - scaled) > 1e-6) return null;
  if (scaled % 2 !== 0) {
    const lo = dcSingleHandicapProbs(mat, line - 0.25);
    const hi = dcSingleHandicapProbs(mat, line + 0.25);
    return {
      pWin: 0.5 * (lo.pWin + hi.pWin),
      pPush: 0.5 * (lo.pPush + hi.pPush),
      pLose: 0.5 * (lo.pLose + hi.pLose),
    };
  }
  return dcSingleHandicapProbs(mat, line);
}

function dcSingleTotalProbs(mat, line) {
  let pOver = 0, pPush = 0, pUnder = 0;
  const n = mat.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const diff = (i + j) - line;
      if (diff > 1e-9) pOver += mat[i][j];
      else if (diff < -1e-9) pUnder += mat[i][j];
      else pPush += mat[i][j];
    }
  }
  return { pWin: pOver, pPush, pLose: pUnder };
}

/** 大小球大球视角精确三态概率（自动识别四分之一盘 50/50 拆盘） */
function dcTotalProbs(mat, line) {
  if (!Number.isFinite(line)) return null;
  const scaled = Math.round(line * 4);
  if (Math.abs(line * 4 - scaled) > 1e-6) return null;
  if (scaled % 2 !== 0) {
    const lo = dcSingleTotalProbs(mat, line - 0.25);
    const hi = dcSingleTotalProbs(mat, line + 0.25);
    return {
      pWin: 0.5 * (lo.pWin + hi.pWin),
      pPush: 0.5 * (lo.pPush + hi.pPush),
      pLose: 0.5 * (lo.pLose + hi.pLose),
    };
  }
  return dcSingleTotalProbs(mat, line);
}

/**
 * 联合 1X2 + 大小球(OU) 的 Dixon-Coles 快速坐标下降拟合器：
 * - fair1x2: [pH, pD, pA]（去水后三项公平概率）
 * - ouTarget: 可选 { line, pOver }（大小球线位与去水大球条件概率 pOver/(pOver+pUnder)）
 * - 相比暴力 1666 网格搜索提速 ~20x，且联合 OU 后同时锁定净胜球差与总进球强度
 */
function fitDixonColesJoint(fair1x2, ouTarget = null, rho = -0.10) {
  if (!Array.isArray(fair1x2) || fair1x2.length !== 3) return null;
  const [pH, pD, pA] = fair1x2;
  if (!(pH > 0 && pD > 0 && pA > 0)) return null;
  const hasOu = !!(ouTarget && Number.isFinite(ouTarget.line) && Number.isFinite(ouTarget.pOver) && ouTarget.pOver > 0 && ouTarget.pOver < 1);

  const lossOf = (lh, la) => {
    const mat = dcScoreMatrix(lh, la, rho, 10);
    const m1 = dc1x2FromMatrix(mat);
    let loss = (m1.h - pH) ** 2 + (m1.d - pD) ** 2 + (m1.a - pA) ** 2;
    if (hasOu) {
      const ou = dcTotalProbs(mat, ouTarget.line);
      if (ou && (ou.pWin + ou.pLose) > 1e-6) {
        const condOver = ou.pWin / (ou.pWin + ou.pLose);
        loss += 1.5 * ((condOver - ouTarget.pOver) ** 2);
      }
    }
    return loss;
  };

  // 解析初值：总进球锚定 OU 线位（若无则 2.55），主客占比按 (pH + 0.5*pD) 分配
  const totInit = hasOu ? Math.max(1.2, Math.min(4.5, ouTarget.line + (ouTarget.pOver - 0.5) * 1.0)) : 2.55;
  const shareH = Math.max(0.18, Math.min(0.82, pH + 0.5 * pD));
  let bestLh = Math.max(0.15, Math.min(4.2, totInit * shareH));
  let bestLa = Math.max(0.15, Math.min(4.2, totInit * (1 - shareH)));
  let bestLoss = lossOf(bestLh, bestLa);

  // 多尺度模式搜索（Pattern Search）：从粗步长 0.40 指数衰减到 0.005，约 40–60 次评估收敛
  for (const step of [0.40, 0.16, 0.06, 0.02, 0.005]) {
    for (let iter = 0; iter < 15; iter++) {
      let improved = false;
      const dirs = [
        [step, 0], [-step, 0], [0, step], [0, -step],
        [step, step], [-step, -step], [step, -step], [-step, step],
      ];
      for (const [dh, da] of dirs) {
        const nh = Math.max(0.10, Math.min(4.5, bestLh + dh));
        const na = Math.max(0.10, Math.min(4.5, bestLa + da));
        const l = lossOf(nh, na);
        if (l < bestLoss - 1e-12) {
          bestLh = nh;
          bestLa = na;
          bestLoss = l;
          improved = true;
        }
      }
      if (!improved) break;
    }
  }

  return {
    lh: +bestLh.toFixed(4),
    la: +bestLa.toFixed(4),
    rho,
    err: +Math.sqrt(bestLoss).toFixed(6),
    usedOu: hasOu,
  };
}


// ============================================================
// NBA / 篮球正态分差与总分定价内核（连续性修正 ±0.5 精确走水）
// ============================================================
function erfApprox(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

function normalCdf(x) {
  return 0.5 * (1 + erfApprox(x / Math.SQRT2));
}

/** Acklam 近似求标准正态逆分布函数 Φ⁻¹(p)，精度 < 1e-9 */
function normalInvCdf(p) {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) return null;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0, -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
  const pLow = 0.02425, pHigh = 1 - pLow;
  let q, r;
  if (p < pLow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= pHigh) {
    q = p - 0.5; r = q * q;
    return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/** 由去水主队胜负概率反推 NBA 市场隐含分差均值 μ（默认 σ = 12.5 分） */
function nbaMuFromMoneyline(pHome, sigma = 12.5) {
  const z = normalInvCdf(pHome);
  if (z === null || !Number.isFinite(sigma) || sigma <= 0) return null;
  return +(z * sigma).toFixed(4);
}

/** NBA 让分盘主队视角精确三态概率（整数盘用 ±0.5 连续性修正计算走水概率） */
function nbaSpreadProbs(mu, line, sigma = 12.5) {
  if (!Number.isFinite(mu) || !Number.isFinite(line) || !Number.isFinite(sigma) || sigma <= 0) return null;
  const threshold = -line; // 主队赢盘需 (Score_H - Score_A) > -line
  if (Math.abs(threshold - Math.round(threshold)) < 1e-6) {
    const k = Math.round(threshold);
    const pWin = 1 - normalCdf((k + 0.5 - mu) / sigma);
    const pLose = normalCdf((k - 0.5 - mu) / sigma);
    const pPush = Math.max(0, 1 - pWin - pLose);
    return { pWin, pPush, pLose };
  }
  const pWin = 1 - normalCdf((threshold - mu) / sigma);
  return { pWin, pPush: 0, pLose: 1 - pWin };
}

/** NBA 大小分大球视角精确三态概率（默认总分标准差 σ = 18.5 分） */
function nbaTotalProbs(muTotal, line, sigma = 18.5) {
  if (!Number.isFinite(muTotal) || !Number.isFinite(line) || !Number.isFinite(sigma) || sigma <= 0) return null;
  if (Math.abs(line - Math.round(line)) < 1e-6) {
    const k = Math.round(line);
    const pWin = 1 - normalCdf((k + 0.5 - muTotal) / sigma);
    const pLose = normalCdf((k - 0.5 - muTotal) / sigma);
    const pPush = Math.max(0, 1 - pWin - pLose);
    return { pWin, pPush, pLose };
  }
  const pWin = 1 - normalCdf((line - muTotal) / sigma);
  return { pWin, pPush: 0, pLose: 1 - pWin };
}

module.exports = {
  devigProportional,
  devigPower,
  devigShin,
  devigConservative,
  calcThreeStateEV,
  calcHandicapOrTotalEV,
  calcBinaryEV,
  fractionalKelly,
  shrunkKelly,
  scaleConcurrentStakes,
  calcCLV,
  dcScoreMatrix,
  dc1x2FromMatrix,
  dcHandicapProbs,
  dcTotalProbs,
  fitDixonColesJoint,
  normalCdf,
  normalInvCdf,
  nbaMuFromMoneyline,
  nbaSpreadProbs,
  nbaTotalProbs,
};
