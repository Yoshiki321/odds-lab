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
