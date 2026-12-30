"use strict";
// 每 6 小时刷新未来赛程与公开参考盘口（全部免费接口）。
// 00:05 / 06:05 / 12:05 / 18:05 北京时间由 automation 触发。
const fs = require("node:fs");
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "refresh-schedule";

function deriveTodayFromLatest() {
  const src = path.join(c.REPO, "data", "odds", "_latest", "football_all.json");
  const j = c.readJson(src, null);
  if (!j || !j.value) return { ok: false, reason: "缺少 football_all 最新盘口" };
  const matches = [];
  for (const blk of j.value.matchInfoList || []) {
    for (const m of blk.subMatchList || []) {
      const poolStatus = {};
      for (const p of m.poolList || []) poolStatus[p.poolCode] = p.single;
      matches.push({
        matchId: String(m.matchId),
        num: m.matchNumStr || m.matchNum,
        league: m.leagueAbbName,
        home: m.homeTeamAbbName,
        away: m.awayTeamAbbName,
        matchDate: m.matchDate,
        matchTime: m.matchTime,
        had: m.had || null,
        hhad: m.hhad || null,
        single: poolStatus,
        poolList: m.poolList || [],
        vote: m.vote || {},
      });
    }
  }
  const day = new Date().toISOString().slice(0, 10); // 与 fetch_today_odds.js 一致：UTC 日期
  const payload = { fetchedAt: new Date().toISOString(), matches, source: "derived from data/odds/_latest/football_all.json (无重复请求)" };
  const dir = path.join(c.REPO, "data", "today");
  fs.mkdirSync(dir, { recursive: true });
  c.writeJson(path.join(dir, `${day}.json`), payload);
  c.writeJson(path.join(dir, "_latest.json"), payload);
  return { ok: true, count: matches.length, day };
}

function main() {
  const pause = c.readJson(path.join(c.STATE, "PAUSE_REQUEST.json"), null);
  if (pause && pause.active !== false && Array.isArray(pause.tasks) && pause.tasks.includes(TASK)) {
    c.log(TASK, "warn", "PAUSE_REQUEST 生效，跳过赛程刷新");
    return 0;
  }
  const lock = c.acquireLock("refresh-schedule", 20 * 60e3);
  if (!lock) { c.log(TASK, "warn", "上一轮仍在运行，跳过"); return 0; }
  try {
    const actions = [];
    const fx = c.run("python", ["tools/fetch_football_data.py", "--fixtures"], { timeout: 120000 });
    actions.push({ step: "fetch_fixtures", ok: fx.ok, ms: fx.durationMs, err: fx.ok ? null : c.tail(fx.stderr || fx.error || fx.stdout) });
    c.log(TASK, fx.ok ? "info" : "warn", `fixtures ${fx.ok ? "ok" : "failed"} ${fx.durationMs}ms`);

    const odds = c.run(process.execPath, ["scraper.js", "odds"], { timeout: 240000 });
    actions.push({ step: "scrape_odds", ok: odds.ok, ms: odds.durationMs, err: odds.ok ? null : c.tail(odds.stderr || odds.error || odds.stdout) });
    c.log(TASK, odds.ok ? "info" : "error", `scrape odds ${odds.ok ? "ok" : "failed"} ${odds.durationMs}ms`);

    let derived = null;
    if (odds.ok) {
      derived = deriveTodayFromLatest();
      actions.push({ step: "derive_today", ...derived });
      c.log(TASK, derived.ok ? "info" : "warn", `derive today ${derived.ok ? "ok matches=" + derived.count : "failed: " + derived.reason}`);
    }

    const summary = {
      at: new Date().toISOString(), atBJ: c.bj(), actions,
      fixturesOk: fx.ok, oddsOk: odds.ok, todayMatches: derived?.count ?? null,
    };
    c.writeJson(path.join(c.STATE, "refresh_latest.json"), summary);
    if (!odds.ok) {
      c.setHealth(TASK, "fail", "公开盘口刷新失败", { actions });
      return 1;
    }
    c.setHealth(TASK, "ok", `盘口刷新成功，今日 ${derived?.count ?? "?"} 场；fixtures ${fx.ok ? "ok" : "warn"}`, { actions });
    return 0;
  } finally {
    lock.release();
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { deriveTodayFromLatest, main };
