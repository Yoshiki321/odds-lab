/**
 * tools/pipeline_test.cjs — Odds-Lab 核心定价、跨源对齐、信号门禁、结算口径与 CLV 审计全链路测试
 */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  devigProportional,
  devigPower,
  calcThreeStateEV,
  calcHandicapOrTotalEV,
  calcBinaryEV,
  devigShin,
  devigConservative,
  fractionalKelly,
  shrunkKelly,
  scaleConcurrentStakes,
  calcCLV,
  dcScoreMatrix,
  dc1x2FromMatrix,
  dcTotalProbs,
  fitDixonColesJoint,
  normalCdf,
  normalInvCdf,
  nbaMuFromMoneyline,
  nbaSpreadProbs,
  nbaTotalProbs,
} = require("./pricing.cjs");
const nbaScan = require("./ky_nba_scan.cjs");
const { alignMatch, teamMatch, buildCanonicalId } = require("./match_crosswalk.cjs");
const { evaluateSignalGate } = require("./ky_signal_gate.cjs");
const { parseKaiyunLine, computeClvPairs, renderAuditMarkdown } = require("./weekly_audit.cjs");
const { calcSettledPnl } = require("./ky_settle_ledger.cjs");
const { coverProb } = require("./ky_ev_scan.cjs");
const { isAuthError } = require("./ky_snapshot_collector.cjs");
const auth = require("./ky_api_auth.cjs");
const autoExec = require("./ky_auto_executor.cjs");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

// 1. Power devig vs Proportional devig on skewed 1X2
test("Power去水消除冷门偏差且概率和为1", () => {
  const prop = devigProportional([1.35, 5.0, 9.0]);
  const pwr = devigPower([1.35, 5.0, 9.0]);
  assert.ok(prop && pwr);
  assert.ok(Math.abs(pwr.probs.reduce((a, b) => a + b, 0) - 1) < 1e-6);
  // Power method assigns higher prob to favorite and lower prob to longshot than proportional
  assert.ok(pwr.probs[0] > prop.probs[0]);
  assert.ok(pwr.probs[2] < prop.probs[2]);
});

// 2. Integer Asian Handicap / Over-Under EV (push returns stake -> 0 net)
test("整盘走水精确EV计算", () => {
  const ev = calcThreeStateEV({ pWin: 0.45, pPush: 0.20, pLose: 0.35 }, 1.90);
  // 0.45 * 0.90 - 0.35 = 0.405 - 0.35 = +0.055
  assert.ok(Math.abs(ev - 0.055) < 1e-9);
});

// 3. Quarter-line (-0.75) exact 50/50 split EV
test("四分之一盘(-0.75)精确50/50拆盘EV", () => {
  const dist = {
    "-1": { pWin: 0.35, pPush: 0.25, pLose: 0.40 },
    "-0.5": { pWin: 0.60, pPush: 0.0, pLose: 0.40 },
  };
  const ev = calcHandicapOrTotalEV(-0.75, 1.90, (L) => dist[String(L)] || null);
  const evLo = 0.35 * 0.90 - 0.40; // -0.085
  const evHi = 0.60 * 0.90 - 0.40; // +0.14
  assert.ok(Math.abs(ev - 0.5 * (evLo + evHi)) < 1e-9);
  assert.equal(calcHandicapOrTotalEV(-0.3, 1.90, () => null), null); // invalid step rejected
});

// 4. Fractional Kelly with 2.5% EV cushion & 10% cap
test("1/4凯利安全垫与上限封顶", () => {
  assert.equal(fractionalKelly(0.02, 2.0, 0.25, 0.025, 0.10), 0); // below 2.5% minEv -> 0
  const f = fractionalKelly(0.08, 2.0, 0.25, 0.025, 0.10);
  assert.ok(Math.abs(f - 0.02) < 1e-9);
  assert.equal(fractionalKelly(0.80, 2.0, 0.25, 0.025, 0.10), 0.10); // capped at 10%
});

// 5. CLV calculation
test("CLV收盘价价值计算", () => {
  const clv = calcCLV(2.10, 0.50); // +5% CLV
  assert.ok(Math.abs(clv - 0.05) < 1e-6);
});

// 6. Crosswalk alignment: alias hit, youth team rejection, >30min rejection, ambiguity rejection
test("跨源对齐：别名命中、拒梯队误配、拒超时、拒歧义", () => {
  const ko = Date.parse("2026-11-22T20:00:00+08:00");
  assert.equal(teamMatch("曼城", "Manchester City"), true);
  assert.equal(teamMatch("曼城", "曼城U21"), false);
  const res1 = alignMatch(
    { home: "曼城", away: "阿森纳", kickoffMs: ko },
    [{ id: "jc1", home: "曼彻斯特城", away: "阿仙奴", kickoffMs: ko + 10 * 60000 }],
  );
  assert.equal(res1.status, "matched");
  assert.equal(res1.match.id, "jc1");

  const resLate = alignMatch(
    { home: "曼城", away: "阿森纳", kickoffMs: ko },
    [{ id: "jc1", home: "曼城", away: "阿森纳", kickoffMs: ko + 45 * 60000 }],
  );
  assert.equal(resLate.status, "unmatched");

  const resAmb = alignMatch(
    { home: "曼城", away: "阿森纳", kickoffMs: ko },
    [
      { id: "jc1", home: "曼城", away: "阿森纳", kickoffMs: ko },
      { id: "jc2", home: "曼彻斯特城", away: "阿仙奴", kickoffMs: ko + 5 * 60000 },
    ],
  );
  assert.equal(resAmb.status, "ambiguous");
  assert.ok(buildCanonicalId(ko, "曼城", "阿森纳").includes("vs"));
});

// 7. Signal gate: +30s slippage conservative odds, suspended block, minEv=2.5%, time window
test("五门禁：+30s滑点保守价、封盘拦截、最小EV门槛与时间窗", () => {
  const now = Date.now();
  const okModel = { verified: true, generatedAt: now - 5000, oosBeatsBaseline: true };
  // Passing candidate
  const pass = evaluateSignalGate({
    model: okModel,
    candidate: { kickoffMs: now + 2 * 3600e3, predictMs: now, modelProb: 0.56, odds: 1.95, confirmOdds30s: 1.90, kyLine: -0.5, jcLine: -0.5 },
    nowMs: now,
  });
  // effOdds = min(1.95, 1.90) = 1.90 -> EV = 0.56 * 1.90 - 1 = +6.4% > 2.5%
  assert.equal(pass.isSignal, true);
  assert.ok(pass.kellyFrac > 0);

  // Slippage drops EV below 2.5%
  const slipFail = evaluateSignalGate({
    model: okModel,
    candidate: { kickoffMs: now + 2 * 3600e3, predictMs: now, modelProb: 0.55, odds: 1.95, confirmOdds30s: 1.85, kyLine: -0.5, jcLine: -0.5 },
    nowMs: now,
  });
  // effOdds = 1.85 -> EV = 0.55 * 1.85 - 1 = +1.75% <= 2.5%
  assert.equal(slipFail.isSignal, false);

  // Suspended market blocked
  const susp = evaluateSignalGate({
    model: okModel,
    candidate: { kickoffMs: now + 2 * 3600e3, predictMs: now, modelProb: 0.60, odds: 2.0, isSuspended: true },
    nowMs: now,
  });
  assert.equal(susp.isSignal, false);
});

// 8. Weekly audit CLV pairing (1X2)
test("周度CLV审计配对与报告渲染", () => {
  const mockState = {
    mainOk: { "1001": { endBJ: "2026-11-21 19:28:00", odds: { h: 2.15, d: 3.40, a: 3.50 } } },
    closingOk: { "1001": { endBJ: "2026-11-21 19:58:00", odds: { h: 1.95, d: 3.50, a: 4.00 } } },
  };
  const pairs = computeClvPairs(mockState);
  assert.equal(pairs.length, 1);
  assert.ok(pairs[0].clvH > 0, "expected positive CLV when T-30 odds 2.15 > closing 1.95");
  const md = renderAuditMarkdown(pairs, "2026-11-21");
  assert.ok(md.includes("配对样本数") && md.includes("还差 299 场"));
});

// 9. Kaiyun slash-format quarter line parsing
test("开云斜杠四分之一盘解析", () => {
  assert.equal(parseKaiyunLine("-0/0.5"), -0.25);
  assert.equal(parseKaiyunLine("-0.5/1"), -0.75);
  assert.equal(parseKaiyunLine("0.5/1"), 0.75);
  assert.equal(parseKaiyunLine("-1/1.5"), -1.25);
  assert.equal(parseKaiyunLine("2/2.5"), 2.25);
  assert.equal(parseKaiyunLine("2.5/3"), 2.75);
  assert.equal(parseKaiyunLine("0"), 0);
  assert.equal(parseKaiyunLine("-1.5"), -1.5);
  assert.equal(parseKaiyunLine(""), null);
});

// 10. Weekly audit AH & OU same-line CLV + line-movement tracking
test("周度CLV审计：亚盘(AH)与大小球(OU)同线CLV及移盘区分", () => {
  const mockState = {
    mainOk: {
      "2001": {
        endBJ: "2026-12-08 19:28:00",
        odds: {
          h: 2.10, d: 3.30, a: 3.40,
          ah: { line: "-0.5/1", h: 2.04, a: 1.86 },
          ou: { line: "2.5/3", over: 1.98, under: 1.92 },
        },
      },
      "2002": {
        endBJ: "2026-12-08 19:28:00",
        odds: {
          h: 2.10, d: 3.30, a: 3.40,
          ah: { line: "-0/0.5", h: 1.95, a: 1.95 },
          ou: { line: "2/2.5", over: 1.90, under: 2.00 },
        },
      },
    },
    closingOk: {
      "2001": {
        endBJ: "2026-12-08 19:58:00",
        odds: {
          h: 2.05, d: 3.30, a: 3.50,
          ah: { line: "-0.5/1", h: 1.88, a: 2.02 },
          ou: { line: "2.5/3", over: 1.85, under: 2.05 },
        },
      },
      "2002": {
        endBJ: "2026-12-08 19:58:00",
        odds: {
          h: 2.05, d: 3.30, a: 3.50,
          ah: { line: "-0.5", h: 2.00, a: 1.90 }, // line moved
          ou: { line: "2.5", over: 2.02, under: 1.88 }, // line moved
        },
      },
    },
  };
  const pairs = computeClvPairs(mockState);
  assert.equal(pairs.length, 2);
  const p1 = pairs.find((p) => p.mid === "2001");
  const p2 = pairs.find((p) => p.mid === "2002");
  assert.equal(p1.ah.lineMoved, false);
  assert.ok(p1.ah.clvA > 0, "AH home odds 2.04 vs closing 1.88 should be +CLV");
  assert.ok(p1.ou.clvA > 0, "OU over odds 1.98 vs closing 1.85 should be +CLV");
  assert.equal(p2.ah.lineMoved, true);
  assert.equal(p2.ou.lineMoved, true);
  const md = renderAuditMarkdown(pairs, "2026-12-08");
  assert.ok(md.includes("亚盘（AH）同线样本：**1/2** 场（移盘 1 场）"));
  assert.ok(md.includes("大小球（OU）同线样本：**1/2** 场（移盘 1 场）"));
});

// 11. Settlement PnL calculation (including push=2, cancel=7/8, lose-half=6, official backAmount)
test("账本结算盈亏口径（含走水/退本/输半与官方派彩优先）", () => {
  assert.equal(calcSettledPnl(10, 2.05, 4, null), 10.5);
  assert.equal(calcSettledPnl(10, 2.05, 3, null), -10);
  assert.equal(calcSettledPnl(10, 2.05, 5, null), 5.25);
  assert.equal(calcSettledPnl(10, 2.05, 6, null), -5);
  assert.equal(calcSettledPnl(10, 2.05, 2, null), 0); // 走水退本
  assert.equal(calcSettledPnl(10, 2.05, 7, null), 0); // 取消退本
  assert.equal(calcSettledPnl(10, 2.05, 4, 20.4), 10.4); // 官方派彩优先
});

// 12. Security redline hygiene: no hardcoded numeric userId, no hardcoded ALLOW_LIVE_BET bypass
test("安全红线：禁止硬编码平台 userId 与绕过 ALLOW_LIVE_BET 锁", () => {
  const toolsDir = __dirname;
  for (const f of fs.readdirSync(toolsDir)) {
    if (!f.endsWith(".cjs") && !f.endsWith(".js")) continue;
    const src = fs.readFileSync(path.join(toolsDir, f), "utf8");
    assert.doesNotMatch(src, /userId\s*:\s*["']\d{10,}["']|uid\s*=\s*["']\d{10,}["']/, `发现硬编码 userId: ${f}`);
  }
  const autoBetSrc = fs.readFileSync(path.join(toolsDir, "ky_auto_bet.cjs"), "utf8");
  assert.doesNotMatch(autoBetSrc, /ALLOW_LIVE_BET\s*:\s*["']YES_I_CONFIRM["']/, "ky_auto_bet.cjs 不得硬编码注入 ALLOW_LIVE_BET");
});


// 13. ky_ev_scan coverProb quarter-line 50/50 split verification
test("扫盘EV四分之一盘(-0.75)精确50/50拆盘回归", () => {
  const q = coverProb(1.6, 1.1, -0.75);
  const lo = coverProb(1.6, 1.1, -1.0);
  const hi = coverProb(1.6, 1.1, -0.5);
  assert.ok(Math.abs(q.pWin - 0.5 * (lo.pWin + hi.pWin)) < 1e-9, "pWin 必须等于 -1 与 -0.5 的精确均值");
  assert.ok(Math.abs(q.pPush - 0.5 * (lo.pPush + hi.pPush)) < 1e-9, "pPush 必须等于 -1 与 -0.5 的精确均值");
  assert.ok(q.pPush > 0, "-0.75 盘赢半/走水部分 pPush 必须 > 0");
});

// 14. Collector authError vs transient networkError separation
test("采集器区分真实鉴权失效(0401013)与短暂网络抖动", () => {
  assert.equal(isAuthError("0401013", "账户信息已过期,请重新登录"), true);
  assert.equal(isAuthError(null, "无凭据，先 node tools/ky_api_auth.cjs save"), true);
  assert.equal(isAuthError(null, "赛程接口连续失败: fetch failed"), false);
  assert.equal(isAuthError("ETIMEDOUT", "The operation was aborted due to timeout"), false);
});

// 15. Capture scripts must not hardcode api.71vfi7l.com domain
test("凭据抓取脚本禁止硬编码特定 API 域名", () => {
  for (const f of ["ky_capture_current.cjs", "ky_manual_capture.cjs", "ky_probe_session.cjs", "ky_capture_full.cjs", "ky_capture_noreload.cjs"]) {
    const s = fs.readFileSync(path.join(__dirname, f), "utf8");
    assert.doesNotMatch(s, /https?:\/\/api\.71vfi7l\.com/i, `${f} 不得硬编码 api.71vfi7l.com`);
  }
});


// 16. ky_api_auth getUserId precedence & atomicWrite round-trip
test("凭据模块 getUserId 优先级与 atomicWrite 原子写盘", () => {
  const origEnv = process.env.KY_USER_ID;
  try {
    delete process.env.KY_USER_ID;
    assert.equal(auth.getUserId({ userId: "111222333" }), "111222333");
    assert.equal(
      auth.getUserId({ templates: { getOrderListPB: { post: JSON.stringify({ userId: "444555666" }) } } }),
      "444555666",
    );
    process.env.KY_USER_ID = "777888999";
    assert.equal(auth.getUserId({ userId: "111222333" }), "777888999");
    delete process.env.KY_USER_ID;
    assert.throws(() => auth.getUserId({ templates: {} }), /缺少平台 userId/);
  } finally {
    if (origEnv === undefined) delete process.env.KY_USER_ID;
    else process.env.KY_USER_ID = origEnv;
  }
  const tmpFile = path.join(__dirname, "..", "data", "experiment_survival_100", "runtime", `_atomic_test_${process.pid}.json`);
  try {
    auth.atomicWrite(tmpFile, JSON.stringify({ ok: true }));
    assert.deepEqual(JSON.parse(fs.readFileSync(tmpFile, "utf8")), { ok: true });
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});


// 17. Shin devig & conservative min(Power, Shin)
test("Shin去水与保守去水（Power/Shin取小）", () => {
  const sh = devigShin([1.35, 5.0, 9.0]);
  const cons = devigConservative([1.35, 5.0, 9.0]);
  assert.ok(sh && cons);
  assert.ok(Math.abs(sh.probs.reduce((a, b) => a + b, 0) - 1) < 1e-6);
  assert.ok(sh.z > 0 && sh.z < 0.2);
  for (let i = 0; i < 3; i++) {
    assert.ok(cons.probs[i] <= cons.powerProbs[i] + 1e-12);
    assert.ok(cons.probs[i] <= cons.shinProbs[i] + 1e-12);
  }
});

// 18. Joint 1X2 + OU Dixon-Coles solver
test("联合1X2+大小球Dixon-Coles快速拟合精确还原总进球与胜平负", () => {
  // 用真实 Dixon-Coles 分布生成目标 1X2 与 OU，验证拟合器精确反演 (λh, λa)
  const trueMat = dcScoreMatrix(1.85, 1.35, -0.10, 12);
  const true1x2 = dc1x2FromMatrix(trueMat);
  const trueOu = dcTotalProbs(trueMat, 3.0);
  const pOverTrue = trueOu.pWin / (trueOu.pWin + trueOu.pLose);
  const fit = fitDixonColesJoint([true1x2.h, true1x2.d, true1x2.a], { line: 3.0, pOver: pOverTrue }, -0.10);
  assert.ok(fit && fit.usedOu);
  assert.ok(fit.err < 0.005, `精确反演误差过大: ${fit.err}`);
  assert.ok(Math.abs(fit.lh - 1.85) < 0.02 && Math.abs(fit.la - 1.35) < 0.02, `反演 λ 偏差: (${fit.lh}, ${fit.la})`);
  // 同一 1X2 下，高大小球盘应显著拉高总进球强度 λh + λa
  const lowOu = fitDixonColesJoint([0.46, 0.28, 0.26], { line: 2.0, pOver: 0.48 }, -0.10);
  const highOu = fitDixonColesJoint([0.46, 0.28, 0.26], { line: 3.5, pOver: 0.52 }, -0.10);
  assert.ok(highOu.lh + highOu.la > lowOu.lh + lowOu.la + 0.8, "高大小球盘应显著拉高总进球强度 λh+λa");
});

// 19. Weekly audit cross-line CLV for moved AH/OU lines
test("周度CLV审计：移盘场次跨线折算CLV覆盖100%样本", () => {
  const mockState = {
    mainOk: {
      "3001": {
        endBJ: "2026-12-08 19:28:00",
        odds: {
          h: 2.10, d: 3.30, a: 3.40,
          ah: { line: "-0/0.5", h: 1.98, a: 1.88 },
          ou: { line: "2.5", over: 2.05, under: 1.80 },
        },
      },
    },
    closingOk: {
      "3001": {
        endBJ: "2026-12-08 19:58:00",
        odds: {
          h: 1.85, d: 3.50, a: 4.20,
          ah: { line: "-0.5/1", h: 2.02, a: 1.84 }, // 主队盘口走深，T-30 买主队 -0/0.5 应大幅 +CLV
          ou: { line: "2.5/3", over: 1.92, under: 1.94 }, // 大小球走高，T-30 买大 2.5 应 +CLV
        },
      },
    },
  };
  const pairs = computeClvPairs(mockState);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].ah.lineMoved, true);
  assert.equal(pairs[0].ah.crossLine, true);
  assert.ok(pairs[0].ah.clvA > 0, `期望主队跨线 CLV > 0，实际 ${pairs[0].ah.clvA}`);
  assert.equal(pairs[0].ou.crossLine, true);
  assert.ok(pairs[0].ou.clvA > 0, `期望大球跨线 CLV > 0，实际 ${pairs[0].ou.clvA}`);
  const md = renderAuditMarkdown(pairs, "2026-12-08");
  assert.ok(md.includes("含移盘跨线折算（1 场）"));
});

// 20. Uncertainty-shrunk Kelly & concurrent portfolio scaling
test("不确定性收缩凯利与并发组合敞口等比缩放", () => {
  const raw = fractionalKelly(0.08, 2.0, 0.25, 0.025, 0.10);
  const shrunk = shrunkKelly(0.08, 2.0, 0.02, 1.0, 0.25, 0.025, 0.10);
  assert.ok(shrunk > 0 && shrunk < raw, "加入标准误后凯利仓位必须严格收缩");
  const blocked = shrunkKelly(0.05, 2.0, 0.02, 1.5, 0.25, 0.025, 0.10);
  assert.equal(blocked, 0, "扣除不确定性后低于安全垫应降为0");
  const scaled = scaleConcurrentStakes([0.08, 0.08, 0.08], 0.12);
  assert.ok(Math.abs(scaled.reduce((a, b) => a + b, 0) - 0.12) < 1e-6);
  assert.ok(Math.abs(scaled[0] - 0.04) < 1e-6);
});


// 21. Auto-executor risk metrics (consecutive losses ignoring push=0, Beijing daily stake)
test("自动下注风控指标：连亏计数跳过走水、当日敞口与同场去重", () => {
  const ledger = [
    { mid: "m1", at: "2026-12-08T01:00:00Z", settledAt: "2026-12-08T03:00:00Z", amount: 10, status: "settled", pnl: 9 },
    { mid: "m2", at: "2026-12-08T02:00:00Z", settledAt: "2026-12-08T04:00:00Z", amount: 10, status: "settled", pnl: -10 },
    { mid: "m3", at: "2026-12-08T03:00:00Z", settledAt: "2026-12-08T05:00:00Z", amount: 10, status: "settled", pnl: 0 }, // 走水不打断连亏
    { mid: "m4", at: "2026-12-08T04:00:00Z", settledAt: "2026-12-08T06:00:00Z", amount: 10, status: "settled", pnl: -10 },
    { mid: "m5", at: "2026-12-08T05:00:00Z", amount: 10, status: "open", pnl: null },
  ];
  const m = autoExec.computeRiskMetrics(ledger, "2026-12-08");
  assert.equal(m.consecutiveLosses, 2);
  assert.equal(m.openRisk, 10);
  assert.equal(m.dailyStake, 50);
  assert.equal(m.dailyLoss, 11); // +9 - 10 + 0 - 10 = -11
  assert.equal(m.seenMids.has("m5"), true);
});

// 22. Auto-executor circuit breakers (KILL_SWITCH, consecutiveLoss, LIVE double-lock vs PAPER)
test("自动下注三态熔断器：物理开关、连亏止损与实盘双锁拦截", () => {
  const risk = { singleMin: 10, singleMax: 50, maxConcurrentOpenRisk: 30, dailyMaxRisk: 100, experimentMaxLoss: 100 };
  const okMetrics = { openRisk: 0, dailyStake: 0, dailyLoss: 0, realizedLoss: 0, consecutiveLosses: 0 };

  // PAPER 模式默认放行
  const pOk = autoExec.checkCircuitBreakers({ mode: "paper", killSwitchActive: false, risk, metrics: okMetrics, balance: 100 });
  assert.equal(pOk.ok, true);

  // 物理熔断开关拦截所有模式
  const ks = autoExec.checkCircuitBreakers({ mode: "paper", killSwitchActive: true, risk, metrics: okMetrics, balance: 100 });
  assert.equal(ks.ok, false);

  // 连亏 3 笔触发熔断
  const cl = autoExec.checkCircuitBreakers({ mode: "paper", killSwitchActive: false, risk, metrics: { ...okMetrics, consecutiveLosses: 3 }, balance: 100 });
  assert.equal(cl.ok, false);

  // LIVE 模式缺少 ALLOW_LIVE_BET 或未验证模型均被硬拦截
  const liveNoEnv = autoExec.checkCircuitBreakers({
    mode: "live", killSwitchActive: false, allowLiveEnv: "", model: { verified: true, oosBeatsBaseline: true },
    risk, metrics: okMetrics, balance: 100,
  });
  assert.equal(liveNoEnv.ok, false);

  const liveUnverified = autoExec.checkCircuitBreakers({
    mode: "live", killSwitchActive: false, allowLiveEnv: "YES_I_CONFIRM", model: { verified: false, oosBeatsBaseline: false },
    risk, metrics: okMetrics, balance: 100,
  });
  assert.equal(liveUnverified.ok, false);

  const livePass = autoExec.checkCircuitBreakers({
    mode: "live", killSwitchActive: false, allowLiveEnv: "YES_I_CONFIRM", model: { verified: true, oosBeatsBaseline: true },
    risk, metrics: okMetrics, balance: 100,
  });
  assert.equal(livePass.ok, true);
});

// 23. Auto-executor shrunk-Kelly + concurrent exposure sizing
test("自动下注注码分配：收缩凯利与剩余风控预算硬封顶", () => {
  const risk = { singleMin: 10, singleMax: 50, maxConcurrentOpenRisk: 30, dailyMaxRisk: 100, experimentMaxLoss: 100 };
  const metrics = { openRisk: 10, dailyStake: 10, realizedLoss: 0 };
  const sized = autoExec.sizeCandidates(
    [
      { mid: "a", ev: 8.0, odds: 2.0 },
      { mid: "b", ev: 7.0, odds: 1.95 },
      { mid: "c", ev: 6.5, odds: 2.05 },
    ],
    { bankroll: 200, risk, metrics, maxBetsPerRun: 2 },
  );
  assert.ok(sized.length >= 1 && sized.length <= 2);
  const totalStake = sized.reduce((s, x) => s + x.stake, 0);
  assert.ok(totalStake <= 20, `总注额 ${totalStake} 超过剩余在途预算 20`);
});

// 24. Auto-executor static safety redline check
test("自动下注编排器安全红线：禁止硬编码 ALLOW_LIVE_BET 绕过", () => {
  const src = fs.readFileSync(path.join(__dirname, "ky_auto_executor.cjs"), "utf8");
  assert.doesNotMatch(src, /ALLOW_LIVE_BET\s*:\s*["']YES_I_CONFIRM["']/);
});


// 25. Decision explain snapshot generation
test("自动下注决策可解释快照 decisionExplain 结构完整", () => {
  const ex = autoExec.buildDecisionExplain({ pH: 0.48, pD: 0.27, pA: 0.25, lh: 1.65, la: 1.05, usedOu: true, fitErr: 0.004, pWin: 0.56, pPush: 0.12, ev: 5.2, kellyFrac: 0.015, odds: 1.98 }, 1.96);
  assert.equal(ex.dcLambdas.usedOu, true);
  assert.equal(ex.slippageDelta, -0.02);
  assert.ok(Math.abs(ex.modelProb.pLose - 0.32) < 1e-6);
  assert.ok(ex.rationale.includes("+OU"));
});


// 26. NBA Normal CDF/InvCDF & Spread continuity correction
test("NBA正态分差定价：逆分布精确往返与整数盘走水连续性修正", () => {
  const z = normalInvCdf(0.75);
  assert.ok(Math.abs(normalCdf(z) - 0.75) < 1e-6);
  const mu = nbaMuFromMoneyline(0.70, 12.5);
  assert.ok(mu > 6.0 && mu < 7.2, `期望 μ≈6.55，实际 ${mu}`);
  const intSp = nbaSpreadProbs(mu, -6, 12.5);
  const halfSp = nbaSpreadProbs(mu, -6.5, 12.5);
  assert.ok(intSp.pPush > 0.02, "整数让分盘 -6 必须有正走水概率");
  assert.equal(halfSp.pPush, 0, "半分让分盘 -6.5 走水概率必为 0");
  assert.ok(Math.abs(intSp.pWin + intSp.pPush + intSp.pLose - 1) < 1e-6);
});

// 27. NBA Total points probs
test("NBA大小分正态定价：整数总分走水与半分零走水", () => {
  const intTot = nbaTotalProbs(220, 220, 18.5);
  const halfTot = nbaTotalProbs(220, 220.5, 18.5);
  assert.ok(intTot.pPush > 0.01 && Math.abs(intTot.pWin - intTot.pLose) < 1e-6);
  assert.equal(halfTot.pPush, 0);
});

// 28. NBA scan spread EV & ESPN injury scoring
test("NBA扫盘EV核算与ESPN伤停加权打分", () => {
  const ev = nbaScan.evaluateNbaSpread(1.45, 2.85, -6.5, 1.95, 1.91, 12.5);
  assert.ok(ev && ev.mu > 4 && ev.home.ev !== null && ev.away.ev !== null);
  const injScore = nbaScan.scoreTeamInjury([
    { name: "Player A", status: "Out" },
    { name: "Player B", status: "Doubtful" },
    { name: "Player C", status: "Questionable" },
  ]);
  assert.equal(injScore, 2.0);
});

// 29. Auto-executor NBA CLI parsing & decisionExplain
test("自动下注编排器 NBA 模式参数解析与决策解释快照", () => {
  const cli = autoExec.parseCliArgs(["--mode", "paper", "--sport", "nba", "--hours", "12"]);
  assert.equal(cli.mode, "paper");
  assert.equal(cli.sport, "nba");
  assert.equal(cli.hours, 12);
  const ex = autoExec.buildDecisionExplain({ sport: "nba", pHomeMl: 0.68, muSpread: 5.85, totalLine: 224.5, pWin: 0.54, pPush: 0, ev: 4.1, kellyFrac: 0.012, odds: 1.94 }, 1.93);
  assert.equal(ex.sport, "nba");
  assert.ok(ex.rationale.includes("NBA独赢去水反推分差"));
});

// 30. Football deep-handicap & DC fitErr quality gate (blocks archived false-positive -2.75 / -2.25 signals)
test("足球深盘与DC拟合质量门控：拦截极端深盘虚假EV，放行正常主流盘口", () => {
  const { evaluateFootballQualityGate } = require("./ky_ev_scan.cjs");
  // 复现 2026-12-09 归档虚拟账里的英伊北甲 -2.75 虚假 +9.54% EV 信号
  const deepBad = evaluateFootballQualityGate({
    league: "英伊北甲", tier: false, line: -2.75, fitErr: 0.01467, pH: 0.914, pA: 0.03,
  });
  assert.equal(deepBad.ok, false);
  assert.ok(deepBad.reasons.length >= 3, "应同时触发深盘、拟合误差与极端强弱悬殊拦截");

  // 正常主流盘口应放行
  const normalOk = evaluateFootballQualityGate({
    league: "英超", tier: true, line: -0.75, fitErr: 0.0032, pH: 0.62, pA: 0.16,
  }, { tierOnly: true });
  assert.equal(normalOk.ok, true);
  assert.equal(normalOk.reasons.length, 0);

  // 开启 --tier-only 时非主流联赛即使浅盘也拦截
  const minorBlocked = evaluateFootballQualityGate({
    league: "卢旺达联", tier: false, line: -0.5, fitErr: 0.002, pH: 0.58, pA: 0.20,
  }, { tierOnly: true });
  assert.equal(minorBlocked.ok, false);
});

// 31. Auto-executor cross-market target binding (home 1X2 verified model MUST NOT unlock AH live bets)
test("自动下注跨玩法防错门禁：独赢(home)模型通过验证严禁放行亚盘(ah)实单", () => {
  const risk = { singleMin: 10, singleMax: 50, maxConcurrentOpenRisk: 30, dailyMaxRisk: 100, experimentMaxLoss: 100 };
  const okMetrics = { openRisk: 0, dailyStake: 0, dailyLoss: 0, realizedLoss: 0, consecutiveLosses: 0 };
  const homeModel = { target: "home", verified: true, oosBeatsBaseline: true };
  const blocked = autoExec.checkCircuitBreakers({
    mode: "live", killSwitchActive: false, allowLiveEnv: "YES_I_CONFIRM",
    model: homeModel, expectedTarget: "ah", risk, metrics: okMetrics, balance: 200,
  });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.reasons.some((r) => r.includes("模型玩法不匹配")), `应拦截跨玩法放行: ${blocked.reasons.join("; ")}`);

  const ahModel = { target: "ah", verified: true, oosBeatsBaseline: true };
  const allowed = autoExec.checkCircuitBreakers({
    mode: "live", killSwitchActive: false, allowLiveEnv: "YES_I_CONFIRM",
    model: ahModel, expectedTarget: "ah", risk, metrics: okMetrics, balance: 200,
  });
  assert.equal(allowed.ok, true);
});

// 32. Cross-book sharp scanner: same-line Pinnacle vs Kaiyun slow-book EV & bad-tick sanity cap
test("跨庄尖盘比价：同线Pinnacle保守去水EV核算与异常超高EV坏点熔断", () => {
  const sharpScan = require("./ky_sharp_scan.cjs");
  const nowMs = Date.now();
  const sharpEvent = sharpScan.extractSharpFromOddsApiEvent({
    home_team: "Arsenal",
    away_team: "Chelsea",
    commence_time: new Date(nowMs + 2 * 3600e3).toISOString(),
    bookmakers: [
      {
        key: "pinnacle",
        last_update: new Date(nowMs - 30_000).toISOString(),
        markets: [
          { key: "h2h", outcomes: [{ name: "Arsenal", price: 1.80 }, { name: "Draw", price: 3.70 }, { name: "Chelsea", price: 4.50 }] },
          { key: "spreads", outcomes: [{ name: "Arsenal", point: -0.5, price: 1.80 }, { name: "Chelsea", point: 0.5, price: 2.12 }] },
          { key: "totals", outcomes: [{ name: "Over", point: 2.5, price: 1.92 }, { name: "Under", point: 2.5, price: 1.96 }] },
        ],
      },
    ],
  }, "football");
  assert.ok(sharpEvent && sharpEvent.sharpBook === "pinnacle" && sharpEvent.spread);

  // 开云慢盘滞留在主 -0.5 @1.94（Pinnacle 已拉低到 1.80）-> 真实跨庄 +EV
  const good = sharpScan.evaluateCrossBookEdge(
    { sport: "football", market: "ah", side: "主", line: -0.5, odds: 1.94 },
    sharpEvent,
    { minEv: 0.025, nowMs }
  );
  assert.equal(good.ok, true);
  assert.equal(good.sameLine, true);
  assert.ok(good.ev >= 4.0 && good.ev <= 7.0, `期望净EV在4%~7%，实际 ${good.ev}%`);

  // 异常超高赔率 @2.60（+40% EV，疑似坏点/主客反挂）必须触发 sanity 熔断
  const badTick = sharpScan.evaluateCrossBookEdge(
    { sport: "football", market: "ah", side: "主", line: -0.5, odds: 2.60 },
    sharpEvent,
    { minEv: 0.025, nowMs }
  );
  assert.equal(badTick.ok, false);
  assert.ok(badTick.reason.includes("异常超高EV熔断"));
});

// 33. Cross-book sharp scanner: cross-line lagging book (NBA Pinnacle -6.5 vs Kaiyun -5.5)
test("跨庄尖盘移盘滞后：NBA Pinnacle已走深至-6.5、开云滞留-5.5的跨线正态映射+EV", () => {
  const sharpScan = require("./ky_sharp_scan.cjs");
  const nowMs = Date.now();
  const nbaSharp = sharpScan.extractSharpFromOddsApiEvent({
    home_team: "Boston Celtics",
    away_team: "Atlanta Hawks",
    commence_time: new Date(nowMs + 3 * 3600e3).toISOString(),
    bookmakers: [
      {
        key: "pinnacle",
        last_update: new Date(nowMs - 20_000).toISOString(),
        markets: [
          { key: "spreads", outcomes: [{ name: "Boston Celtics", point: -6.5, price: 1.93 }, { name: "Atlanta Hawks", point: 6.5, price: 1.95 }] },
        ],
      },
    ],
  }, "nba");
  const edge = sharpScan.evaluateCrossBookEdge(
    { sport: "nba", market: "spread", side: "主", line: -5.5, odds: 1.95 },
    nbaSharp,
    { minEv: 0.02, nowMs }
  );
  assert.equal(edge.ok, true);
  assert.equal(edge.sameLine, false);
  assert.equal(edge.method, "cross_line_nba_normal");
  assert.ok(edge.ev >= 2.0 && edge.ev <= 8.0, `期望NBA滞后1分净EV在2%~8%，实际 ${edge.ev}%`);
});

// 34. Crosswalk alignment for Chinese Kaiyun NBA/football vs English Pinnacle names + sharp explain snapshot
test("跨源队名对齐（开云中文 vs Pinnacle英文）与跨庄策略决策解释快照", () => {
  const { alignMatch } = require("./match_crosswalk.cjs");
  const ko = Date.now() + 3600e3;
  const al = alignMatch(
    { kickoffMs: ko, home: "波士顿凯尔特人", away: "亚特兰大老鹰" },
    [{ kickoffMs: ko + 5 * 60_000, home: "Boston Celtics", away: "Atlanta Hawks" }]
  );
  assert.equal(al.status, "matched");
  const cli = autoExec.parseCliArgs(["--mode", "shadow", "--sport", "all", "--strategy", "sharp"]);
  assert.equal(cli.strategy, "sharp");
  const ex = autoExec.buildDecisionExplain({
    strategy: "sharp", sport: "nba", sharpBook: "pinnacle", sharpLine: -6.5, line: -5.5,
    sameLine: false, pWin: 0.538, pPush: 0, ev: 4.4, kellyFrac: 0.011, odds: 1.95,
  }, 1.94);
  assert.equal(ex.strategy, "sharp");
  assert.ok(ex.rationale.includes("跨庄尖盘对照"));
});

// 35. Sharp scanner active-league pre-filter (saves 12x~24x Odds API credits)
test("跨庄尖盘按需省点预筛：仅提取有正赛的联赛key，过滤青年队/女足且空赛程0扣点", () => {
  const { detectActiveOddsApiSports } = require("./ky_sharp_scan.cjs");
  const mockKy = [
    { csid: "1", tnjc: "欧冠" },
    { csid: "1", tnjc: "欧冠U19" },       // 青年队应忽略
    { csid: "1", tnjc: "西女甲" },         // 女足应忽略
    { csid: "1", tnjc: "卢旺达联" },       // 非目标联赛应忽略
    { csid: "2", tnjc: "NBA" },
    { csid: "2", tnjc: "NBA发展联盟" },    // 发展联盟应忽略
  ];
  const active = detectActiveOddsApiSports(mockKy, "all");
  const keys = active.map((x) => x.key).sort();
  assert.deepEqual(keys, ["basketball_nba", "soccer_uefa_champs_league"]);
  // 无目标联赛赛程时必须返回空数组（0 次 API 调用 = 0 扣点）
  assert.deepEqual(detectActiveOddsApiSports([{ csid: "1", tnjc: "英伊北甲" }], "all"), []);
});

// 36. Sharp scanner empirical guardrails (797-pair CLV audit): Kaiyun margin cap & low-odds EV premium
test("跨庄尖盘水钱与低水风控门禁：高水钱(>5%)拦截、低水(<1.78)叠加+1%净EV门槛", () => {
  const sharpScan = require("./ky_sharp_scan.cjs");
  const nowMs = Date.now();
  const sharpEvent = sharpScan.extractSharpFromOddsApiEvent({
    home_team: "Inter",
    away_team: "Napoli",
    commence_time: new Date(nowMs + 2 * 3600e3).toISOString(),
    bookmakers: [
      {
        key: "pinnacle",
        last_update: new Date(nowMs - 20_000).toISOString(),
        markets: [
          // 主队公允概率约 0.598（对应公平赔率 ~1.67）
          { key: "spreads", outcomes: [{ name: "Inter", point: -0.5, price: 1.64 }, { name: "Napoli", point: 0.5, price: 2.38 }] },
        ],
      },
    ],
  }, "football");
  assert.ok(sharpEvent && sharpEvent.spread);

  // 1) 开云高水钱盘口（1/1.94 + 1/1.80 - 1 = 7.10% > 5.0%）必须被硬拦截
  const highMargin = sharpScan.evaluateCrossBookEdge(
    { sport: "football", market: "ah", side: "主", line: -0.5, odds: 1.94, oppOdds: 1.80 },
    sharpEvent,
    { minEv: 0.025, nowMs }
  );
  assert.equal(highMargin.ok, false);
  assert.ok(highMargin.reason.includes("开云盘口水钱过高"));
  assert.ok(highMargin.kyMarginPct > 5.0);

  // 2) 低水侧（< 1.78）：@1.72 相对 ~0.598 胜率净EV约 +2.8%，超过常规 2.5% 但低于低水加严门槛 3.5%，应被拦截
  const lowOddsBlocked = sharpScan.evaluateCrossBookEdge(
    { sport: "football", market: "ah", side: "主", line: -0.5, odds: 1.72, oppOdds: 2.25 },
    sharpEvent,
    { minEv: 0.025, nowMs }
  );
  assert.equal(lowOddsBlocked.ok, false);
  assert.ok(lowOddsBlocked.reason.includes("低水加严"));
  assert.equal(lowOddsBlocked.effectiveMinEvPct, 3.5);

  // 3) 低水侧当净EV达到 >= 3.5% 且水钱 <= 5% 时放行（@1.75 净EV约 +4.6%，水钱 1/1.75+1/2.18-1 = 3.02%）
  const lowOddsPass = sharpScan.evaluateCrossBookEdge(
    { sport: "football", market: "ah", side: "主", line: -0.5, odds: 1.75, oppOdds: 2.18 },
    sharpEvent,
    { minEv: 0.025, nowMs }
  );
  assert.equal(lowOddsPass.ok, true);
  assert.ok(lowOddsPass.kyMarginPct <= 5.0);
  assert.equal(lowOddsPass.effectiveMinEvPct, 3.5);
});

// 37. Sharp scanner waterGap telemetry, optional maxWaterGap hard-block, & auto-executor passthrough
test("跨庄尖盘水位差记录、可选极端低水硬拦截与执行器参数透传", () => {
  const sharpScan = require("./ky_sharp_scan.cjs");
  const nowMs = Date.now();
  const sharpEvent = sharpScan.extractSharpFromOddsApiEvent({
    home_team: "Arsenal",
    away_team: "Chelsea",
    commence_time: new Date(nowMs + 2 * 3600e3).toISOString(),
    bookmakers: [
      {
        key: "pinnacle",
        last_update: new Date(nowMs - 20_000).toISOString(),
        markets: [
          { key: "spreads", outcomes: [{ name: "Arsenal", point: -0.5, price: 1.72 }, { name: "Chelsea", point: 0.5, price: 2.24 }] },
        ],
      },
    ],
  }, "football");

  // 开启 --max-water-gap 0.30 时，低水侧 gap=0.32 必须被硬拦截
  const blocked = sharpScan.evaluateCrossBookEdge(
    { sport: "football", market: "ah", side: "主", line: -0.5, odds: 1.78, oppOdds: 2.10 },
    sharpEvent,
    { minEv: 0.02, maxWaterGap: 0.30, nowMs }
  );
  assert.equal(blocked.ok, false);
  assert.ok(blocked.reason.includes("开云极端低水山顶拦截"));
  assert.equal(blocked.waterGap, 0.32);

  // 高水逆向侧即使 gap=0.72 也不触发低水山顶拦截
  const highSide = sharpScan.evaluateCrossBookEdge(
    { sport: "football", market: "ah", side: "客", line: -0.5, odds: 2.38, oppOdds: 1.66 },
    sharpEvent,
    { minEv: 0.02, maxWaterGap: 0.30, nowMs }
  );
  assert.equal(highSide.ok, true);
  assert.equal(highSide.waterGap, 0.72);

  // 执行器 CLI 透传 --max-margin / --max-water-gap 且决策解释保留 kyMarginPct / waterGap
  const cli = autoExec.parseCliArgs(["--mode", "shadow", "--strategy", "sharp", "--max-margin", "0.045", "--max-water-gap", "0.30"]);
  assert.equal(cli.maxKyMargin, 0.045);
  assert.equal(cli.maxWaterGap, 0.30);
  const ex = autoExec.buildDecisionExplain({
    strategy: "sharp", sport: "football", sharpBook: "pinnacle", sharpLine: -0.5, line: -0.5,
    sameLine: true, kyMarginPct: 3.12, waterGap: 0.08, pWin: 0.56, pPush: 0, ev: 4.5, kellyFrac: 0.01, odds: 1.90,
  }, 1.90);
  assert.equal(ex.kyMarginPct, 3.12);
  assert.equal(ex.waterGap, 0.08);
});

// 38. Sharp strategy pre-match time window alignment (15min floor vs model 30min floor)
test("跨庄策略赛前时间窗对齐：sharp默认15min放行29.9min临场信号，model保持30min", () => {
  const gate = require("./ky_signal_gate.cjs");
  const cliSharp = autoExec.parseCliArgs(["--mode", "live", "--strategy", "sharp"]);
  assert.equal(cliSharp.minRemainMin, 15);

  const cliModel = autoExec.parseCliArgs(["--mode", "paper", "--strategy", "model"]);
  assert.equal(cliModel.minRemainMin, 30);

  const cliCustom = autoExec.parseCliArgs(["--mode", "shadow", "--strategy", "sharp", "--min-remain-min", "20"]);
  assert.equal(cliCustom.minRemainMin, 20);

  // 复现 12-21 07:30:05 老鹰 vs 雷霆（距 08:00 开赛 29.9min）：sharp 15min 窗口应放行，model 30min 窗口拦截
  const now = Date.now();
  const model = { verified: true, generatedAt: now - 60_000, oosBeatsBaseline: true };
  const cand = {
    kickoffMs: now + 29.9 * 60_000,
    predictMs: now,
    modelProb: 0.57,
    odds: 1.84,
    confirmOdds30s: 1.84,
    kyLine: -1.5,
    jcLine: -1.5,
  };
  const res30 = gate.evaluateSignalGate({ model, candidate: cand, nowMs: now, minEv: 0.025, minRemainMin: 30 });
  assert.equal(res30.isSignal, false);
  assert.ok(res30.reasons.some((r) => r.includes("[30min, 8h]")));

  const res15 = gate.evaluateSignalGate({ model, candidate: cand, nowMs: now, minEv: 0.025, minRemainMin: 15 });
  assert.equal(res15.isSignal, true, `15min窗口应放行29.9min临场信号: ${res15.reasons.join("; ")}`);
});

// 39. Sizing floor aligned to user-authorized 1% min EV (12-22 05:25 +4.00% / 07:27 +2.95% candidates)
test("最小注无法满足单笔与窗口比例上限时跳过，额度足够时保留最低额", () => {
  const risk = { singleMin: 20, singleMax: 1000000, maxConcurrentOpenRisk: 30, dailyMaxRisk: 100, experimentMaxLoss: 100 };
  const metrics = { openRisk: 0, dailyStake: 0, realizedLoss: 46.85 };
  assert.deepEqual(autoExec.sizeCandidates([{ ev: 4, odds: 2.08 }], { bankroll: 103.15, risk, metrics }), []);
  const opts = { bankroll: 250, risk, metrics };
  const a = autoExec.sizeCandidates([{ mid: "5963161", ev: 4.0, odds: 2.08 }], opts);
  assert.equal(a.length, 1);
  assert.equal(a[0].stake, 20);
  const b = autoExec.sizeCandidates([{ mid: "5963152", ev: 2.95, odds: 2.07 }], opts);
  assert.equal(b.length, 1);
  assert.equal(b[0].stake, 20);
  const c = autoExec.sizeCandidates([{ mid: "edge", ev: 1.0, odds: 2.0 }], opts);
  assert.equal(c.length, 0);
});

// 40. Sharp scanner: response code classification & multi-sharp same-line consensus
test("跨庄扫盘错误码区分(0401038限流/0401013失效)与多尖盘同线低水共识", () => {
  const { parseMatchBaseResponse, extractSharpFromOddsApiEvent } = require("./ky_sharp_scan.cjs");
  const rl = parseMatchBaseResponse(JSON.stringify({ code: "0401038", msg: "当前访问人数过多" }));
  assert.equal(rl.ok, false);
  assert.equal(rl.retryable, true);
  assert.equal(rl.reason, "ky_rate_limited_0401038");

  const exp = parseMatchBaseResponse(JSON.stringify({ code: "0401013", msg: "登录失效" }));
  assert.equal(exp.ok, false);
  assert.equal(exp.fatal, true);
  assert.equal(exp.retryable, false);
  assert.equal(exp.reason, "ky_session_expired_0401013");

  const nowMs = Date.now();
  const ev = extractSharpFromOddsApiEvent({
    home_team: "Cleveland Cavaliers",
    away_team: "LA Clippers",
    commence_time: new Date(nowMs + 3 * 3600e3).toISOString(),
    bookmakers: [
      {
        key: "pinnacle",
        last_update: new Date(nowMs - 10_000).toISOString(),
        markets: [{ key: "spreads", outcomes: [{ name: "Cleveland Cavaliers", point: -11.5, price: 1.95 }, { name: "LA Clippers", point: 11.5, price: 1.95 }] }],
      },
      {
        key: "matchbook",
        last_update: new Date(nowMs - 15_000).toISOString(),
        markets: [{ key: "spreads", outcomes: [{ name: "Cleveland Cavaliers", point: -11.5, price: 1.99 }, { name: "LA Clippers", point: 11.5, price: 1.91 }] }],
      },
      {
        key: "bet365",
        last_update: new Date(nowMs - 15_000).toISOString(),
        markets: [{ key: "spreads", outcomes: [{ name: "Cleveland Cavaliers", point: -11.5, price: 1.50 }, { name: "LA Clippers", point: 11.5, price: 2.50 }] }],
      },
    ],
  }, "nba");
  assert.ok(ev && ev.spread);
  assert.equal(ev.spread.consensusBookCount, 2);
  assert.deepEqual(ev.spread.consensusBooks, ["pinnacle", "matchbook"]);
  assert.equal(ev.spread.book, "consensus(pinnacle+matchbook)");
  assert.ok(ev.spread.fairProbs[0] > 0.485 && ev.spread.fairProbs[0] < 0.501, `unexpected consensus prob ${ev.spread.fairProbs[0]}`);
});

console.log(`\nPIPELINE TESTS PASSED (${passed}/${passed})`);
