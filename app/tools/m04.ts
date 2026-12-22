/** 改投必须使用亚盘自身的线位及方向报价。 */
import { fairProbForPick, asianProb } from './ev-fit.ts';

export interface M04Input {
  score: number;
  line: number;
  market: 'HAD' | 'HHAD';
  side: 'H' | 'A';
  jcOdds: number;
  europe: { home: number; draw: number; away: number } | null;
  asianLine: number | null;
  settleOdds: number | null;
  hoursToKickoff: number | null;
}

export interface M04Decision {
  eligible: boolean;
  reason: string;
  jcEv: number | null;
  settleEv: number | null;
  fairProb: number | null;
  pushProb: number | null;
}

const valid = (n: number | null): n is number => n != null && Number.isFinite(n) && n > 1;

/** Pure gate shared by open/close workflows; it never places a bet. */
export function evaluateM04(i: M04Input): M04Decision {
  const noPush = { jcEv: null, settleEv: null, fairProb: null, pushProb: null } as const;
  if (i.score < 48) return { eligible: false, reason: 'score<48', ...noPush };
  if (i.hoursToKickoff == null || i.hoursToKickoff < 0.5 || i.hoursToKickoff > 8)
    return { eligible: false, reason: 'R5时间窗外', ...noPush };
  if (!valid(i.jcOdds)) return { eligible: false, reason: '竞彩赔率缺失', ...noPush };
  if (!i.europe || !valid(i.europe.home) || !valid(i.europe.draw) || !valid(i.europe.away))
    return { eligible: false, reason: '独立欧赔缺失', ...noPush };

  const raw = { home: 1 / i.europe.home, draw: 1 / i.europe.draw, away: 1 / i.europe.away };
  const z = raw.home + raw.draw + raw.away;
  const fair = { home: raw.home / z, draw: raw.draw / z, away: raw.away / z };
  const p = fairProbForPick(fair, i.side, i.market, i.line);
  if (p == null) return { eligible: false, reason: '公平概率计算失败', ...noPush };
  const jcEv = p * i.jcOdds - 1;
  const ah = asianProb(fair, i.side, i.asianLine);
  const push = ah?.push ?? null;
  const settleEv = ah && valid(i.settleOdds) ? ah.win * i.settleOdds + ah.push - 1 : null;
  if (jcEv > 0) return { eligible: false, reason: '竞彩本身正EV，无需改投', jcEv, settleEv, fairProb: p, pushProb: push };
  if (!ah) return { eligible: false, reason: '亚盘线位缺失或拟合失败', jcEv, settleEv, fairProb: p, pushProb: null };
  if (settleEv == null) return { eligible: false, reason: '欧亚结算赔率缺失', jcEv, settleEv, fairProb: p, pushProb: push };
  if (settleEv <= 0) return { eligible: false, reason: '欧亚结算仍为负EV', jcEv, settleEv, fairProb: p, pushProb: push };
  return { eligible: true, reason: 'M-04欧亚改投通过', jcEv, settleEv, fairProb: p, pushProb: push };
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('m04.ts')) {
  const d = evaluateM04({ score: 48, line: 0, market: 'HAD', side: 'A', jcOdds: 1.36,
    europe: { home: 6.5, draw: 4, away: 1.53 }, asianLine: 0, settleOdds: 1.8, hoursToKickoff: 4 });
  if (!d.eligible || d.jcEv == null || d.jcEv >= 0 || d.settleEv == null || d.settleEv < 0) throw new Error(JSON.stringify(d));
  console.log(`M-04 self-check OK: jcEV=${((d.jcEv as number) * 100).toFixed(1)}%, settleEV=${((d.settleEv as number) * 100).toFixed(1)}%`);
  // 让+1 亚盘走水回归：旧式 p×odds−1 显示 −23% 关闸，加回走水项后应转正开闸
  const g = evaluateM04({ score: 55, line: 1, market: 'HHAD', side: 'A', jcOdds: 1.75,
    europe: { home: 3.4, draw: 3.3, away: 2.1 }, asianLine: 1, settleOdds: 3.9, hoursToKickoff: 4 });
  const legacy = (g.fairProb ?? 0) * 3.9 - 1;
  if (!g.eligible || g.pushProb == null || g.pushProb <= 0 || legacy >= 0 || (g.settleEv ?? -1) < 0)
    throw new Error('M-04 push regression failed: ' + JSON.stringify(g));
  console.log(`M-04 push regression OK: legacy=${(legacy * 100).toFixed(1)}% → fixed=${((g.settleEv ?? 0) * 100).toFixed(1)}% (push=${g.pushProb})`);
}