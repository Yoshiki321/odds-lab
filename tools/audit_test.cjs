"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { readBook, updateBook, finishReservation, receiptState, reconcileRows } = require("./order_ledger.cjs");
const { calcSettledPnl } = require("./ky_settle_ledger.cjs");
const { residualQuote } = require("./residual_inference.cjs");
const { evaluateSignalGate, evaluatePaperQuote } = require("./ky_signal_gate.cjs");
const { teamMatch } = require("./match_crosswalk.cjs");
const { sizeCandidates } = require("./ky_auto_executor.cjs");
const { evaluateCrossBookEdge } = require("./ky_sharp_scan.cjs");

test("回执须同时满足业务成功、订单号和有效状态", () => {
  const ok = { code: "0000000" };
  const receipt = { orderDetailRespList: [{ orderNo: "1234567891234567", orderStatusCode: 1 }] };
  assert.equal(receiptState(200, ok, receipt).state, "accepted");
  for (const args of [[500, ok, receipt], [200, null, null], [200, ok, {}], [200, ok, { orderDetailRespList: [{}] }],
    [200, ok, { orderDetailRespList: [{ orderNo: 123, orderStatusCode: 99 }] }]]) {
    assert.equal(receiptState(...args).state, "unknown");
  }
  const refused = { code: "ERROR", success: false };
  assert.equal(receiptState(200, refused, refused).state, "rejected");
});

test("对象账本保留历史与元数据，超时保留在途，损坏拒写", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "odds-test-")), "orders.json");
  const row = { status: "open", amount: 20, at: new Date().toISOString(), betNo: "a" };
  fs.writeFileSync(file, JSON.stringify({ orders: [row], version: 3 }));
  updateBook(rows => rows.push({ ...row, decisionId: "x", receiptState: "unknown", betNo: null }), file);
  assert.equal(finishReservation("x", { state: "unknown" }, file).status, "open");
  assert.equal(JSON.parse(fs.readFileSync(file)).version, 3);
  assert.deepEqual(readBook(file).rows[0], row);
  assert.equal(readBook(file).rows.length, 2);
  fs.writeFileSync(file, "{}");
  assert.throws(() => updateBook(() => {}, file));
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
});

test("对账精确匹配第二条明细，未知码不释放，重复结算幂等", () => {
  const rows = [{ betNo: "b", amount: 20, odds: 2, status: "open" }];
  const records = [{ orderStatus: 1, profitAmount: 888, detailList: [{ betNo: "a", betResult: 4 }, { betNo: "b", betResult: 99 }] }];
  assert.equal(reconcileRows(rows, records, calcSettledPnl), 0);
  assert.equal(rows[0].status, "open");
  records[0].detailList[1].betResult = 6;
  assert.equal(reconcileRows(rows, records, calcSettledPnl), 1);
  assert.equal(rows[0].pnl, -10);
  assert.equal(reconcileRows(rows, records, calcSettledPnl), 0);
});

test("三态净收益、跨线折减与滑价共用一套门禁", () => {
  const nowMs = Date.now();
  const candidate = { odds: 2, confirmOdds30s: 2, modelProb: 0.42, pPush: 0.2, kickoffMs: nowMs + 3600000 };
  const args = { nowMs, minEv: 0.01, model: { generatedAt: nowMs, verified: true, oosBeatsBaseline: true }, candidate };
  const gate = evaluateSignalGate(args);
  assert.ok(gate.isSignal && Math.abs(gate.ev - 0.04) < 1e-9);
  candidate.haircut = 0.008;
  assert.ok(Math.abs(evaluatePaperQuote(args).ev - 0.032) < 1e-9);
  candidate.confirmOdds30s = 1.92;
  assert.equal(evaluateSignalGate(args).isSignal, false);
  candidate.confirmOdds30s = null;
  assert.equal(evaluatePaperQuote(args).ok, false);
});

test("同线有退本可能时，缺少分布不得假定走水率为零", () => {
  const nowMs = Date.now();
  const r = evaluateCrossBookEdge({sport:"football",market:"ah",side:"主",line:0,odds:2},
    {sport:"football", updatedMs:nowMs, spread:{line:0, fairProbs:[0.51,0.49]}}, {nowMs});
  assert.equal(r.ok, false);
  assert.ok(Math.abs(r.conditionalEvPct - 2) < 1e-8, JSON.stringify(r));
});

test("跨梯队匹配和最低额覆盖比例上限均被拦截", () => {
  for (const name of ["Arsenal Women", "Arsenal U19", "Arsenal B"]) assert.equal(teamMatch("Arsenal", name), false);
  assert.equal(teamMatch("Chelsea U19", "Chelsea U21"), false);
  const risk = { singleMin: 20, singleMax: 100, dailyMaxRisk: 100, maxConcurrentOpenRisk: 100, experimentMaxLoss: 100 };
  const quotes = [{ev:4, odds:2.08},{ev:3, odds:2}];
  const metrics = { dailyStake:0, openRisk:0, realizedLoss:0 };
  assert.equal(sizeCandidates(quotes,{bankroll:100,risk,metrics}).length,0);
  const sized = sizeCandidates(quotes,{bankroll:200,risk,metrics});
  assert.deepEqual(sized.map(x => x.actualFrac), [0.1]);
});

test("推断绑定目标与输入版本，权重、温度及方向确实改变结果", () => {
  const now = Date.now();
  const model = { model:"football_residual_ah_v2", target:"ah", featureVersion:"football-residual-v3", generatedAt:now,
    temperature:2, weights:{w_mkt:1,w_stat_diff:0,w_delta_logit:0,w_fatigue:0,w_sot_diff:0,bias:0} };
  const offer = {sport:"football",mid:"123",line:0,kickoffMs:now+3600000,side:"主",pPush:0.2,odds:2};
  const f = {mid:"123",line:0,pPush:0.2,kickoffMs:offer.kickoffMs,asOfMs:now,target:"ah",featureVersion:model.featureVersion,x:[2*Math.log(3),0,0,0,0]};
  assert.ok(Math.abs(residualQuote(model,offer,f,now).pWin-0.6)<1e-10);
  assert.ok(Math.abs(residualQuote(model,{...offer,side:"客"},f,now).pWin-0.2)<1e-10);
  model.weights.w_mkt = 0;
  assert.equal(residualQuote(model,offer,f,now).pWin,0.4);
  for (const change of [{target:"home"},{line:1},{mid:"456"},{asOfMs:now+1},{featureVersion:"old"},{x:[0]}]) {
    assert.equal(residualQuote(model,offer,{...f,...change},now),null);
  }
});

test("过期且无存活进程的残留账本锁自动回收，执行器支持透传 full-markets 与 paper-bankroll", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odds-lock-"));
  const file = path.join(dir, "orders.json");
  const lock = file + ".lock";
  fs.writeFileSync(file, JSON.stringify([{ status: "open", amount: 20, at: new Date().toISOString(), betNo: "k1" }]));
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, at: Date.now() - 120_000 }));
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, past, past);
  const len = updateBook(rows => rows.length, file);
  assert.equal(len, 1);
  assert.equal(fs.existsSync(lock), false);

  const { parseCliArgs, sanitizeAuditError, computePaperBalance } = require("./ky_auto_executor.cjs");
  const parsed = parseCliArgs(["--mode", "paper", "--strategy", "sharp", "--full-markets", "--paper-bankroll", "500"]);
  assert.equal(parsed.fullMarkets, true);
  assert.equal(parsed.paperBankroll, 500);

  // 存活进程的旧锁不得被误删（防 TOCTOU 误删）
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 120_000 }));
  fs.utimesSync(lock, past, past);
  assert.throws(() => updateBook(rows => rows.length, file), /账本写锁被占用/);
  fs.unlinkSync(lock);

  // 审计错误脱敏与模拟盘余额跨运行累计
  const leaked = 'ERR Authorization: Bearer secret_jwt_123 Authorization: Basic dXNlcjpwYXNz {"checkid":"ck999","token":"tk888"} https://a.b/?apiKey=key777&ok=1';
  const clean = sanitizeAuditError(leaked);
  assert.doesNotMatch(clean, /secret_jwt_123|dXNlcjpwYXNz|ck999|tk888|key777/);
  assert.match(clean, /\[REDACTED\]/);

  // Digest 是多字段参数段，必须整段遮掉，不能只遮 scheme 后的第一个词
  const digestLeak = 'Authorization: Digest username="Mufasa", realm="test", nonce="abc123", uri="/dir/index.html", response="deadbeef", cnonce="xyz", opaque="opq"';
  const digestClean = sanitizeAuditError(digestLeak);
  assert.equal(digestClean, "Authorization: Digest [REDACTED]");
  assert.doesNotMatch(digestClean, /Mufasa|abc123|deadbeef|xyz|opq|username=|nonce=|response=|cnonce=|opaque=/);
  assert.doesNotMatch(digestClean, /\]\]/);
  const proxyDigest = sanitizeAuditError('proxy-authorization: digest username="u1", nonce="n1", response="r1"');
  assert.doesNotMatch(proxyDigest, /u1|n1|r1|username=|nonce=|response=/);
  assert.match(proxyDigest, /\[REDACTED\]/);
  const mixed = sanitizeAuditError('Authorization: Bearer secret_jwt_123 Authorization: Digest username="Mufasa", nonce="abc123", response="deadbeef"');
  assert.doesNotMatch(mixed, /secret_jwt_123|Mufasa|abc123|deadbeef/);
  assert.doesNotMatch(sanitizeAuditError("digest: match summary"), /\[REDACTED\]/);

  assert.equal(computePaperBalance(200, { realizedPnl: 35.5, openRisk: 40 }), 195.5);
  assert.equal(computePaperBalance(200, { realizedPnl: -180, openRisk: 50 }), 0);
});

test("跨庄单场盘口拉取：0401038 限流退避重试恢复，0401013 会话失效立即熔断", async () => {
  const { fetchMatchBaseWithRetry } = require("./ky_sharp_scan.cjs");
  let calls = 0;
  const recovered = await fetchMatchBaseWithRetry(async () => {
    calls++;
    if (calls < 3) return JSON.stringify({ code: "0401038", msg: "当前访问人数过多" });
    return JSON.stringify({ code: "0000000", data: [{ mid: "5988101", mgt: Date.now() + 3600e3 }] });
  }, { maxTries: 3, sleepFn: async () => {} });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.attempts, 3);
  assert.equal(recovered.base.mid, "5988101");

  let expiredCalls = 0;
  const expired = await fetchMatchBaseWithRetry(async () => {
    expiredCalls++;
    return JSON.stringify({ code: "0401013", msg: "session expired" });
  }, { maxTries: 3, sleepFn: async () => {} });
  assert.equal(expired.ok, false);
  assert.equal(expired.fatal, true);
  assert.equal(expired.reason, "ky_session_expired_0401013");
  assert.equal(expiredCalls, 1);
});

test("10. fetchMatchBaseWithRetry 契约护栏：非函数入参立即抛 TypeError 且各扫描器调用签名一致", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { fetchMatchBaseWithRetry } = require("./ky_sharp_scan.cjs");
  await assert.rejects(
    () => fetchMatchBaseWithRetry({ url: "bad" }, "5988098"),
    (err) => err instanceof TypeError && /fetchOnce/.test(err.message)
  );
  for (const fn of ["ky_sharp_scan.cjs", "ky_ev_scan.cjs", "ky_nba_scan.cjs"]) {
    const src = fs.readFileSync(path.join(__dirname, fn), "utf8");
    const calls = [...src.matchAll(/(?<!function\s)fetchMatchBaseWithRetry\(([^\n]+)/g)];
    assert.ok(calls.length >= 1, `${fn} should call fetchMatchBaseWithRetry`);
    for (const m of calls) {
      assert.match(m[1].trim(), /^(?:async\s*)?\(\)\s*=>/, `${fn} call site must pass closure: ${m[1].trim()}`);
    }
  }
});

test("11. match_crosswalk 变音符号与 2026-27 五大联赛球队对齐回归", () => {
  const { alignMatch } = require("./match_crosswalk.cjs");
  const t0 = Date.parse("2027-01-02T15:00:00Z");
  const pool = [
    { home: "Arsenal", away: "Ipswich Town", kickoffMs: t0 },
    { home: "Rayo Vallecano", away: "Atlético Madrid", kickoffMs: t0 },
    { home: "Atalanta BC", away: "Torino", kickoffMs: t0 },
    { home: "Brest", away: "Paris Saint Germain", kickoffMs: t0 },
    { home: "Levante", away: "Valencia", kickoffMs: t0 },
  ];
  assert.equal(alignMatch({ home: "阿森纳", away: "伊普斯维奇", kickoffMs: t0 }, pool).status, "matched");
  assert.equal(alignMatch({ home: "巴列卡诺", away: "马德里竞技", kickoffMs: t0 }, pool).status, "matched");
  assert.equal(alignMatch({ home: "亚特兰大", away: "都灵", kickoffMs: t0 }, pool).status, "matched");
  assert.equal(alignMatch({ home: "布雷斯特", away: "巴黎圣日耳曼", kickoffMs: t0 }, pool).status, "matched");
  assert.equal(alignMatch({ home: "莱万特", away: "瓦伦西亚", kickoffMs: t0 }, pool).status, "matched");
});

test("12. ky_nba_scan 质量门拦截深盘尾部与极端强弱悬殊", () => {
  const { evaluateNbaQualityGate } = require("./ky_nba_scan.cjs");
  const deep = evaluateNbaQualityGate({ line: -11.5, pHomeMl: 0.852 });
  assert.equal(deep.ok, false);
  assert.ok(deep.reasons.length === 2);
  const normal = evaluateNbaQualityGate({ line: 6.5, pHomeMl: 0.2582 });
  assert.equal(normal.ok, true);
});

test("13. ky_nba_scan ESPN 伤停匹配：零前视泄漏拦截 + event_pregame/team_recent_pregame 分级", () => {
  const { lookupNbaMatchInjury } = require("./ky_nba_scan.cjs");
  const kickoffMs = Date.parse("2027-01-03T01:00:00Z");

  // 1) 赛后抓取的 ESPN 文档必须被拒绝（零前视泄漏）
  const postDoc = {
    fetchedAtUtc: "2027-01-03T04:00:00Z",
    events: [{
      kickoffUtc: "2027-01-03T01:00:00Z",
      status: "STATUS_FINAL",
      home: "Oklahoma City Thunder",
      away: "Utah Jazz",
      injuries: [
        { team: "Oklahoma City Thunder", players: [{ status: "Out" }] },
        { team: "Utah Jazz", players: [{ status: "Out" }, { status: "Out" }] },
      ],
    }],
  };
  const rejected = lookupNbaMatchInjury({ home: "俄克拉荷马城雷霆", away: "犹他爵士", kickoffMs }, [postDoc]);
  assert.equal(rejected.injurySource, "none");
  assert.equal(rejected.injuryDiff, null);

  // 2) 赛前精确赛事匹配
  const preDoc = {
    fetchedAtUtc: "2027-01-02T23:00:00Z",
    events: [{
      kickoffUtc: "2027-01-03T01:00:00Z",
      status: "STATUS_SCHEDULED",
      home: "Oklahoma City Thunder",
      away: "Utah Jazz",
      injuries: [
        { team: "Oklahoma City Thunder", players: [{ status: "Out" }, { status: "Day-To-Day" }] },
        { team: "Utah Jazz", players: [{ status: "Out" }, { status: "Out" }, { status: "Doubtful" }] },
      ],
    }],
  };
  const hit = lookupNbaMatchInjury({ home: "俄克拉荷马城雷霆", away: "犹他爵士", kickoffMs }, [preDoc]);
  assert.equal(hit.injurySource, "event_pregame");
  assert.equal(hit.homeInjuryScore, 1.3);
  assert.equal(hit.awayInjuryScore, 2.7);
  assert.equal(hit.injuryDiff, 1.4);
  assert.equal(hit.homeOutCount, 1);
  assert.equal(hit.awayOutCount, 2);

  // 3) 36h 内球队级赛前快照回退
  const prevNightDoc = {
    fetchedAtUtc: "2027-01-02T13:39:07Z",
    events: [{
      kickoffUtc: "2027-01-01T22:00:00Z",
      status: "STATUS_FINAL",
      home: "Washington Wizards",
      away: "San Antonio Spurs",
      injuries: [
        { team: "San Antonio Spurs", players: [{ status: "Out" }, { status: "Day-To-Day" }] },
      ],
    }],
  };
  const fallback = lookupNbaMatchInjury({ home: "圣安东尼奥马刺", away: "犹他爵士", kickoffMs }, [prevNightDoc]);
  assert.equal(fallback.injurySource, "team_recent_pregame");
  assert.equal(fallback.homeInjuryScore, 1.3);
  assert.equal(fallback.awayInjuryScore, null);
  assert.equal(fallback.injuryDiff, null);
});
