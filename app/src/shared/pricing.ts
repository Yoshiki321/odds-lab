/**
 * pricing.ts — Odds-Lab 统一定价、去水、Dixon-Coles 联合拟合、精确 EV、收缩凯利与 CLV 计算内核（SSOT，与 tools/pricing.cjs 同构）
 */

export interface DevigResult {
  probs: number[];
  overround: number;
  method: 'power' | 'proportional' | 'shin' | 'conservative_min_power_shin';
  exponent?: number;
  z?: number;
  powerProbs?: number[];
  shinProbs?: number[];
}

function validOddsList(odds: number[]): boolean {
  return Array.isArray(odds) && odds.length >= 2 && odds.every((o) => Number.isFinite(o) && o > 1);
}

export function devigProportional(odds: number[]): DevigResult | null {
  if (!validOddsList(odds)) return null;
  const inv = odds.map((o) => 1 / o);
  const sum = inv.reduce((s, x) => s + x, 0);
  if (!(sum > 0)) return null;
  return {
    probs: inv.map((x) => x / sum),
    overround: +(sum - 1).toFixed(6),
    method: 'proportional',
  };
}

export function devigPower(odds: number[]): DevigResult | null {
  if (!validOddsList(odds)) return null;
  const inv = odds.map((o) => 1 / o);
  const sum1 = inv.reduce((s, x) => s + x, 0);
  if (Math.abs(sum1 - 1) < 1e-9) {
    return { probs: inv, overround: 0, method: 'power', exponent: 1 };
  }
  let lo = 0.01;
  let hi = 20.0;
  const evalSum = (k: number) => inv.reduce((s, x) => s + Math.pow(x, k), 0);
  if (evalSum(lo) < 1 || evalSum(hi) > 1) return devigProportional(odds);
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    if (evalSum(mid) > 1) lo = mid;
    else hi = mid;
  }
  const k = (lo + hi) / 2;
  const raw = inv.map((x) => Math.pow(x, k));
  const norm = raw.reduce((s, x) => s + x, 0);
  return {
    probs: raw.map((x) => x / norm),
    overround: +(sum1 - 1).toFixed(6),
    method: 'power',
    exponent: +k.toFixed(6),
  };
}

export function devigShin(odds: number[]): DevigResult | null {
  if (!validOddsList(odds)) return null;
  const inv = odds.map((o) => 1 / o);
  const sum1 = inv.reduce((s, x) => s + x, 0);
  if (Math.abs(sum1 - 1) < 1e-9) return { probs: inv, overround: 0, method: 'shin', z: 0 };
  if (sum1 < 1) return devigProportional(odds);
  const probsForZ = (z: number) => inv.map((x) => (Math.sqrt(z * z + (4 * (1 - z) * x * x) / sum1) - z) / (2 * (1 - z)));
  let lo = 1e-9;
  let hi = 0.999999;
  for (let i = 0; i < 64; i++) {
    const mid = 0.5 * (lo + hi);
    const s = probsForZ(mid).reduce((a, b) => a + b, 0);
    if (s > 1) lo = mid;
    else hi = mid;
  }
  const z = 0.5 * (lo + hi);
  const raw = probsForZ(z);
  const norm = raw.reduce((a, b) => a + b, 0);
  return { probs: raw.map((p) => p / norm), overround: +(sum1 - 1).toFixed(6), method: 'shin', z: +z.toFixed(6) };
}

export function devigConservative(odds: number[]): DevigResult | null {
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
    method: 'conservative_min_power_shin',
  };
}

export interface ThreeWayOutcomeProb {
  pWin: number;
  pPush: number;
  pLose: number;
}

export function calcThreeStateEV(p: ThreeWayOutcomeProb, execOdds: number): number | null {
  if (!Number.isFinite(execOdds) || execOdds <= 1) return null;
  const sum = p.pWin + p.pPush + p.pLose;
  if (!Number.isFinite(sum) || Math.abs(sum - 1) > 1e-4) return null;
  return p.pWin * (execOdds - 1) - p.pLose;
}

export function calcHandicapOrTotalEV(
  line: number,
  execOdds: number,
  probAtLine: (halfOrIntLine: number) => ThreeWayOutcomeProb | null,
): number | null {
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

export function calcBinaryEV(modelProb: number, execOdds: number): number | null {
  if (!Number.isFinite(modelProb) || modelProb <= 0 || modelProb >= 1) return null;
  if (!Number.isFinite(execOdds) || execOdds <= 1) return null;
  return modelProb * execOdds - 1;
}

export function fractionalKelly(
  ev: number,
  execOdds: number,
  fraction = 0.25,
  minEv = 0.025,
  maxCap = 0.10,
): number {
  if (!Number.isFinite(ev) || !Number.isFinite(execOdds) || execOdds <= 1) return 0;
  if (ev <= minEv) return 0;
  const b = execOdds - 1;
  const raw = (ev / b) * fraction;
  return Math.max(0, Math.min(maxCap, raw));
}

export function shrunkKelly(
  ev: number,
  execOdds: number,
  stdErr = 0,
  zScore = 1.0,
  fraction = 0.25,
  minEv = 0.025,
  maxCap = 0.10,
): number {
  if (!Number.isFinite(ev) || !Number.isFinite(execOdds) || execOdds <= 1) return 0;
  const se = Number.isFinite(stdErr) && stdErr > 0 ? stdErr : 0;
  const z = Number.isFinite(zScore) && zScore > 0 ? zScore : 0;
  return fractionalKelly(ev - z * se * execOdds, execOdds, fraction, minEv, maxCap);
}

export function scaleConcurrentStakes(stakes: number[], maxWindowExposure = 0.15): number[] {
  if (!Array.isArray(stakes) || !stakes.length) return [];
  const clean = stakes.map((s) => (Number.isFinite(s) && s > 0 ? s : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  if (!(maxWindowExposure > 0) || total <= maxWindowExposure) return clean;
  const ratio = maxWindowExposure / total;
  return clean.map((s) => +(s * ratio).toFixed(6));
}

export function calcCLV(execOdds: number, closingFairProb: number): number | null {
  if (!Number.isFinite(execOdds) || execOdds <= 1) return null;
  if (!Number.isFinite(closingFairProb) || closingFairProb <= 0 || closingFairProb >= 1) return null;
  return +(closingFairProb * execOdds - 1).toFixed(6);
}
