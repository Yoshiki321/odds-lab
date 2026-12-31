"use strict";
// 自动化层离线测试：纯函数 + 子进程 dry-run。不访问外部 API，不下单。
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const c = require("./common.cjs");
const { dueStages, pruneDone, pickSport, isNbaEvent } = require("./scheduler.cjs");
const { parseSignals } = require("./shadow-record.cjs");
const { parseJsonLine } = require("./admission-check.cjs");
const { dirtyOutsideAllowed } = require("./daily-update.cjs");
const { paperStats, slotOf, events24h } = require("./daily-report.cjs");
const rf = require("./residual-features.cjs");
const { shadowTargetExists } = require("./health-check.cjs");
const { buildBestPriceArchiveLine } = require(path.join(c.REPO, "tools", "ky_sharp_scan.cjs"));
const { selectProposals } = require("./trial-order.cjs");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("北京时间跨日", () => {
  assert.strictEqual(c.bjDate(Date.UTC(2026, 11, 21, 16, 0)), "2026-12-22");
  assert.strictEqual(c.bj(Date.UTC(2026, 11, 21, 16, 0)), "2026-12-22 00:00:00");
});
test("赛程时间按北京时间解析", () => {
  assert.strictEqual(c.kms("2026-12-22", "14:30:00"), Date.parse("2026-12-22T14:30:00+08:00"));
  assert.ok(Number.isNaN(c.kms("", "")));
});
test("球队名归一化", () => {
  assert.strictEqual(c.normTeam("LA Lakers"), c.normTeam("la-lakers"));
  assert.notStrictEqual(c.normTeam("LA Lakers"), c.normTeam("Boston Celtics"));
});
test("健康检查：无 12 小时内赛事时不误报影子任务超时", () => {
  const now = 1_800_000_000_000;
  assert.strictEqual(shadowTargetExists([{ sport: "nba", league: "美职篮", kickoffMs: now + 24 * 3600e3 }], now), false);
  assert.strictEqual(shadowTargetExists([{ sport: "nba", league: "美职篮", kickoffMs: now + 6 * 3600e3 }], now), true);
  assert.strictEqual(shadowTargetExists([{ sport: "nba", league: "澳篮联", kickoffMs: now + 6 * 3600e3 }], now), false);
  assert.strictEqual(shadowTargetExists([{ sport: "football", league: "英超", kickoffMs: now + 6 * 3600e3 }], now), true);
});
test("全庄家报价归档只保留公开盘口且不含凭据", () => {
  const payload = [{ id: "e1", home_team: "Liverpool", away_team: "Tottenham Hotspur", commence_time: "2026-12-26T15:00:00Z",
    bookmakers: [{ key: "pinnacle", last_update: "2026-12-26T12:00:00Z", markets: [{ key: "spreads", outcomes: [{ name: "Liverpool", price: 1.93, point: -0.5 }] }] }] }];
  const line = buildBestPriceArchiveLine(payload, 1_800_000_000_000, "football", "soccer_epl", "spreads");
  const j = JSON.parse(line);
  assert.strictEqual(j.type, "best_prices");
  assert.strictEqual(j.events.length, 1);
  assert.deepStrictEqual(j.events[0].bookmakers[0].markets[0].outcomes[0], { name: "Liverpool", price: 1.93, point: -0.5 });
  assert.ok(!/apiKey|api_key|token|cookie|authorization/i.test(line));
});
test("小额试水建议只读、按预算与单注上限截断", () => {
  const cfg = { active: true, mode: "small_trial_manual_confirm", singleMin: 5, singleMax: 10, fixedStake: 5,
    dailyMaxStake: 20, maxOpenTrialOrders: 1, autoSubmit: false, requireManualConfirm: true, warning: "风险提示" };
  const now = Date.now();
  const rows = [
    { mid: "1", evPct: -4, odds: 2.0, line: -0.5, side: "主", kickoffMs: now + 3600e3 },
    { mid: "2", evPct: -1.5, odds: 1.9, line: 0, side: "客", kickoffMs: now + 7200e3 },
  ];
  const res = selectProposals(rows, cfg, now, 0, 0);
  assert.strictEqual(res.proposals.length, 1);
  assert.strictEqual(res.proposals[0].mid, "2");
  assert.strictEqual(res.proposals[0].stake, 5);
  assert.strictEqual(res.proposals[0].autoSubmit, false);
  assert.strictEqual(res.proposals[0].requiresManualConfirm, true);
  assert.strictEqual(res.proposals[0].verifiedEdge, false);
  assert.strictEqual(selectProposals(rows, cfg, now, 20, 0).proposals.length, 0);
  assert.strictEqual(selectProposals(rows, cfg, now, 0, 1).proposals.length, 0);
  assert.strictEqual(selectProposals(rows, { ...cfg, autoSubmit: true }, now, 0, 0).ok, false);
});
test("阶段去重与时间窗", () => {
  const now = Date.now();
  const e = { key: "e1", kickoffMs: now + 30 * 60e3, sport: "football" };
  const due = dueStages([e], {}, now);
  assert.deepStrictEqual(due.map((x) => x.stage), ["T-30m"]);
  assert.strictEqual(dueStages([e], { "e1|T-30m": now }, now).length, 0);
  assert.strictEqual(dueStages([{ ...e, kickoffMs: now + 2 * 3600e3 }], {}, now).length, 0);
});
test("阶段记录 72 小时后清理", () => {
  const done = { old: Date.now() - 80 * 3600e3, fresh: Date.now() - 3600e3 };
  pruneDone(done);
  assert.ok(!done.old && done.fresh);
});
test("T-10m 最后一跳兜底", () => {
  const t0 = 1_800_000_000_000;
  const k = t0 + 15 * 60e3;
  const e = { key: "e2", kickoffMs: k, sport: "football" };
  const done30 = { "e2|T-30m": k - 30 * 60e3 };
  const due = dueStages([e], done30, t0);
  assert.deepStrictEqual(due.map((x) => x.stage), ["T-10m"]);
  assert.strictEqual(due[0].fallback, true);
  // 上一跳（距开赛 30 分钟）只触发 T-30m，不提前补采 T-10m
  const prev = dueStages([e], {}, t0 - 15 * 60e3);
  assert.deepStrictEqual(prev.map((x) => x.stage), ["T-30m"]);
  // 真正落在 T-10m 窗口内时不是兜底
  const onTime = dueStages([e], {}, k - 10 * 60e3).find((x) => x.stage === "T-10m");
  assert.ok(onTime && onTime.fallback === false);
  // 已记录则不再重复
  assert.strictEqual(dueStages([e], { ...done30, "e2|T-10m": t0 }, t0).length, 0);
  // 开赛后不再触发
  assert.strictEqual(dueStages([e], {}, k).length, 0);
});
test("残差特征：联赛识别与球队唯一映射", () => {
  assert.strictEqual(rf.leagueFromKaiyun("德甲"), "D1");
  assert.strictEqual(rf.leagueFromKaiyun("意甲"), "I1");
  assert.strictEqual(rf.leagueFromKaiyun("NBA"), null);
  assert.strictEqual(rf.leagueFromSharpKey("soccer_epl:spreads"), "E0");
  assert.strictEqual(rf.leagueFromSharpKey("soccer_uefa_champs_league:spreads"), null);
  const rows = [
    { leagueCode: "D1", home: "Dortmund", away: "Mainz", h_id: "D1:Dortmund", a_id: "D1:Mainz", date: "2024-08-24" },
    { leagueCode: "D1", home: "Mainz", away: "FC Koln", h_id: "D1:Mainz", a_id: "D1:FC Koln", date: "2024-08-31" },
    { leagueCode: "D1", home: "FC Koln", away: "M'gladbach", h_id: "D1:FC Koln", a_id: "D1:M'gladbach", date: "2024-09-07" },
    { leagueCode: "D1", home: "Ein Frankfurt", away: "Dortmund", h_id: "D1:Ein Frankfurt", a_id: "D1:Dortmund", date: "2024-09-14" },
  ];
  const idx = rf.buildTrainingIndex(rows);
  assert.deepStrictEqual(rf.mapTeamToTraining(idx, "D1", "Borussia Dortmund"), { ok: true, name: "Dortmund" });
  assert.deepStrictEqual(rf.mapTeamToTraining(idx, "D1", "1. FC Köln"), { ok: true, name: "FC Koln" });
  assert.deepStrictEqual(rf.mapTeamToTraining(idx, "D1", "Borussia Monchengladbach"), { ok: true, name: "M'gladbach" });
  assert.deepStrictEqual(rf.mapTeamToTraining(idx, "D1", "Eintracht Frankfurt"), { ok: true, name: "Ein Frankfurt" });
  assert.strictEqual(rf.mapTeamToTraining(idx, "D1", "Bayern Munich").ok, false);
  assert.strictEqual(rf.mapTeamToTraining(idx, "E0", "Dortmund").ok, false);
});
test("残差特征：同线同轮报价校验与时效过滤", () => {
  const base = { type: "edge", at: "2026-12-19T14:27:08.248Z", mid: "100", sport: "football", league: "德甲", home: "莱比锡红牛", away: "多特蒙德", kickoff: "2026-12-20 01:30", side: "主", line: -0.75, odds: 2.04, sharpBook: "pinnacle", sharpLine: -0.75, sameLine: true };
  const rows = [base, { ...base, side: "客", odds: 1.86, oppOdds: 2.04 }, { ...base, oppOdds: 1.86 }];
  const ok = rf.dedupeEdgeOffers(rows, "100");
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.info.softOdds, [2.04, 1.86]);
  assert.strictEqual(ok.info.kickoffMs, Date.parse("2026-12-20T01:30:00+08:00"));
  assert.strictEqual(rf.dedupeEdgeOffers(rows.map((r, i) => (i === 0 ? { ...r, sameLine: false } : r)), "100").ok, false);
  assert.strictEqual(rf.dedupeEdgeOffers([...rows, { ...base, odds: 2.1 }], "100").ok, false);
  assert.strictEqual(rf.dedupeEdgeOffers([{ ...base, line: -0.3, sharpLine: -0.3 }, { ...base, side: "客", line: -0.3, sharpLine: -0.3, odds: 1.86, oppOdds: 2.04 }], "100").ok, false);
  assert.strictEqual(rf.dedupeEdgeOffers([base], "100").ok, false);
  const now = 1797690480000;
  const f = { kickoffMs: now + 3600e3, asOfMs: now - 60e3, x: [1, 2, 3, 4, 5] };
  assert.strictEqual(rf.isValidFeature(f, now), true);
  assert.strictEqual(rf.isValidFeature({ ...f, asOfMs: now - 7 * 3600e3 }, now), false);
  assert.strictEqual(rf.isValidFeature({ ...f, kickoffMs: now - 1 }, now), false);
  assert.strictEqual(rf.isValidFeature({ ...f, x: [1, NaN] }, now), false);
  assert.strictEqual(rf.isValidFeature({ ...f, asOfMs: now + 1 }, now), false);
});
test("残差特征：合并只保留新鲜有效条目", () => {
  const now = Date.now();
  const okF = { kickoffMs: now + 3600e3, asOfMs: now - 60e3, x: [0, 0, 0, 0, 0] };
  const out = rf.mergeFeatures({ old: okF, stale: { ...okF, asOfMs: now - 7 * 3600e3 } }, { fresh: okF }, now);
  assert.deepStrictEqual(Object.keys(out).sort(), ["fresh", "old"]);
});
test("影子项目选择", () => {
  assert.strictEqual(pickSport([]), null);
  assert.strictEqual(pickSport([{ sport: "football", league: "英超" }, { sport: "nba", league: "美职篮" }, { sport: "nba", league: "美职篮" }]), "nba");
  assert.strictEqual(pickSport([{ sport: "nba" }]), null);
  const cba = { sport: "nba", league: "澳篮联" };
  assert.strictEqual(isNbaEvent(cba), false);
  assert.strictEqual(pickSport([cba]), null);
  assert.strictEqual(pickSport([cba, { sport: "football", league: "英超" }]), "football");
  assert.strictEqual(isNbaEvent({ sport: "nba", league: "美职篮" }), true);
});
test("额度预算：62 点、单次 0.7 点允许 2 次/天", () => {
  const p = c.quotaPlan(62, 1, 0.7);
  assert.strictEqual(p.maxPaidRunsPerDay, 2);
  assert.strictEqual(p.reserve, 13);
  assert.strictEqual(p.stopPaidRequests, false);
  assert.ok(p.dailyCreditBudget > 0);
  assert.strictEqual(c.quotaPlan(30, 1, 0.7).maxPaidRunsPerDay, 1);
  assert.strictEqual(c.quotaPlan(12, 1, 0.7).stopPaidRequests, true);
  assert.strictEqual(c.quotaPlan(undefined, 1).known, false);
  assert.ok(c.avgDailyCredits() === null || Number.isFinite(c.avgDailyCredits()));
});
test("扫描输出只保留有效信号", () => {
  const out = parseSignals('{"mid":"1","ev":5}\nnot json\n{"mid":"2"}\n{"mid":"3","ev":-2}');
  assert.strictEqual(out.length, 2);
  assert.strictEqual(out[1].mid, "3");
});
test("准入 JSON 行解析", () => {
  assert.deepStrictEqual(parseJsonLine('log\n{"action":"HOLD"}\n'), { action: "HOLD" });
  assert.strictEqual(parseJsonLine(""), null);
});
test("原子写入 JSON", () => {
  const file = path.join(c.DATA, `test-${process.pid}.json`);
  c.writeJson(file, { a: 1 });
  assert.deepStrictEqual(c.readJson(file, null), { a: 1 });
  fs.unlinkSync(file);
});
test("互斥锁拒绝并发并可在释放后重入", () => {
  const name = `test-${process.pid}`;
  const l1 = c.acquireLock(name, 60e3);
  assert.ok(l1);
  assert.strictEqual(c.acquireLock(name, 60e3), null);
  l1.release();
  const l2 = c.acquireLock(name, 60e3);
  assert.ok(l2);
  l2.release();
});
test("敏感字段打码", () => {
  assert.strictEqual(c.mask("abcdef"), "***");
  assert.strictEqual(c.mask("abcdefgh"), "ab***gh");
  assert.ok(!c.mask("supersecrettoken").includes("supersecret"));
});
test("更新前工作区检查返回结构", () => {
  const d = dirtyOutsideAllowed();
  assert.ok(Array.isArray(d.dirty) || d.error);
  if (Array.isArray(d.dirty)) assert.ok(Array.isArray(d.blocked));
});
test("报告统计可读取", () => {
  assert.ok(["08:00", "18:00", "23:50"].includes(slotOf()));
  assert.strictEqual(typeof paperStats().rows, "number");
  const ev = events24h();
  assert.strictEqual(typeof ev.total, "number");
  assert.ok(Array.isArray(ev.bands));
});
test("调度器 dry-run", () => {
  const r = c.run(process.execPath, [path.join(c.AUTO, "scheduler.cjs"), "--dry-run"], { timeout: 90000 });
  assert.strictEqual(r.status, 0, r.stderr);
});
test("影子记录 dry-run 不发起扫描", () => {
  const r = c.run(process.execPath, [path.join(c.AUTO, "shadow-record.cjs"), "--model", "--sport", "football", "--dry-run"], { timeout: 60000 });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('"mode": "model"'), r.stdout);
});

(async () => {
  let pass = 0;
  const fails = [];
  for (const t of tests) {
    try { await t.fn(); pass++; console.log(`PASS ${t.name}`); }
    catch (e) { fails.push({ name: t.name, error: e.message }); console.log(`FAIL ${t.name}: ${e.message}`); }
  }
  console.log(`\nAUTOMATION TESTS ${fails.length ? "FAILED" : "PASSED"} ${pass}/${tests.length}`);
  if (fails.length) { console.log(JSON.stringify(fails, null, 2)); process.exitCode = 1; }
})();
