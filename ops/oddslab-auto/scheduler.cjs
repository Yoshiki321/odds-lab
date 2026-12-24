"use strict";
// 每 15 分钟运行：读取本地赛程，只在比赛进入采集阶段时行动。
// 无符合条件的比赛时直接退出；所有写操作幂等、加锁、去重。
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "scheduler";
const WINDOW_MS = 30 * 60e3;
const STAGES = [
  ["T-24h", 24 * 3600e3],
  ["T-6h", 6 * 3600e3],
  ["T-3h", 3 * 3600e3],
  ["T-1h", 3600e3],
  ["T-30m", 30 * 60e3],
  ["T-10m", 10 * 60e3],
];

function dueStages(events, done, now, windowMs = WINDOW_MS) {
  const out = [];
  for (const e of events) {
    for (const [stage, off] of STAGES) {
      const key = `${e.key}|${stage}`;
      if (done[key]) continue;
      const dueAt = e.kickoffMs - off;
      if (now >= dueAt && now < dueAt + windowMs) out.push({ key, stage, dueAt, event: e });
    }
  }
  return out;
}
function pruneDone(done, maxAgeMs = 72 * 3600e3, now = Date.now()) {
  for (const [k, v] of Object.entries(done || {})) if (now - Number(v || 0) > maxAgeMs) delete done[k];
  return done;
}
function isNbaEvent(e) {
  return e.sport === "nba" && /美职篮|NBA/i.test(String(e.league || ""));
}
function pickSport(events) {
  const nba = events.filter(isNbaEvent).length;
  const fb = events.filter((e) => e.sport === "football").length;
  if (!nba && !fb) return null;
  return nba > fb ? "nba" : "football";
}
function parseChildJson(stdout) {
  const lines = String(stdout || "").trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try { return JSON.parse(s); } catch {}
  }
  return null;
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const pause = c.readJson(path.join(c.STATE, "PAUSE_REQUEST.json"), null);
  if (pause && Array.isArray(pause.tasks) && pause.tasks.includes(TASK)) {
    c.log(TASK, "warn", `PAUSE_REQUEST 生效，停止调度：${pause.reason || ""}`);
    return 0;
  }
  const lock = dryRun ? null : c.acquireLock("scheduler", 20 * 60e3);
  if (!dryRun && !lock) { c.log(TASK, "warn", "上一轮仍在运行，跳过"); return 0; }
  try {
    const now = Date.now();
    const stFile = path.join(c.STATE, "schedule_state.json");
    const st = c.readJson(stFile, { done: {} });
    st.done = pruneDone(st.done || {}, 72 * 3600e3, now);
    const events = c.loadEvents().filter((e) => e.kickoffMs > now && e.kickoffMs < now + 48 * 3600e3);
    const due = dueStages(events, st.done, now);
    const actions = [];

    // 1) 到阶段：抓一次公开盘口（同一轮只请求一次，四个接口内部串行）
    if (due.length) {
      const sports = [...new Set(due.map((d) => d.event.sport))].join(",");
      if (dryRun) {
        actions.push({ action: "scrape_odds", dryRun: true, stages: due.map((d) => `${d.event.home}-${d.event.away}:${d.stage}`), sports });
      } else {
        const r = c.run(process.execPath, ["scraper.js", "odds"], { timeout: 240000 });
        actions.push({ action: "scrape_odds", ok: r.ok, ms: r.durationMs, stages: due.length, err: r.ok ? null : c.tail(r.stderr || r.error) });
        if (r.ok) for (const d of due) st.done[d.key] = now;
        else c.log(TASK, "error", `盘口采集失败：${c.tail(r.stderr || r.error)}`);
      }
    }

    // 2) NBA 伤停：12 小时内有 NBA 比赛时最多每小时一次
    const nbaSoon = events.some((e) => isNbaEvent(e) && e.kickoffMs < now + 12 * 3600e3);
    if (nbaSoon && now - Number(st.lastInjury || 0) > 60 * 60e3) {
      if (dryRun) actions.push({ action: "fetch_nba_injury", dryRun: true });
      else {
        const r = c.run("python", ["tools/fetch_espn_intel.py", "--sport", "nba"], { timeout: 180000 });
        st.lastInjury = now;
        actions.push({ action: "fetch_nba_injury", ok: r.ok, ms: r.durationMs, err: r.ok ? null : c.tail(r.stderr || r.error) });
        if (!r.ok) c.log(TASK, "warn", `NBA 伤停抓取失败：${c.tail(r.stderr || r.error)}`);
      }
    }

    // 3) 模型影子观察（免费接口，资金限制与信号记录分离），每小时最多一次
    const sport = pickSport(events.filter((e) => e.kickoffMs < now + 6 * 3600e3));
    if (sport && now - Number(st.lastModelShadow || 0) > 60 * 60e3) {
      if (dryRun) actions.push({ action: "shadow_model", sport, dryRun: true });
      else {
        const r = c.run(process.execPath, [path.join(c.AUTO, "shadow-record.cjs"), "--model", "--sport", sport], { timeout: 600000 });
        st.lastModelShadow = now;
        const j = parseChildJson(r.stdout);
        actions.push({ action: "shadow_model", sport, ok: r.ok, signals: j?.signals ?? null, skipped: j?.skipped ?? null, ms: r.durationMs });
        if (!r.ok) c.log(TASK, "warn", `模型影子失败：${c.tail(r.stderr || r.error)}`);
      }
    }

    // 4) 跨庄影子（付费额度，受配额管理；12 小时内有赛事且距上次尝试 3 小时）
    const sport12 = pickSport(events.filter((e) => e.kickoffMs < now + 12 * 3600e3));
    if (sport12 && now - Number(st.lastSharpAttempt || 0) > 3 * 3600e3) {
      if (dryRun) actions.push({ action: "shadow_sharp", sport: sport12, dryRun: true });
      else {
        const r = c.run(process.execPath, [path.join(c.AUTO, "shadow-record.cjs"), "--sharp", "--sport", sport12], { timeout: 600000 });
        st.lastSharpAttempt = now;
        const j = parseChildJson(r.stdout);
        actions.push({ action: "shadow_sharp", sport: sport12, ok: r.ok, signals: j?.signals ?? null, skipped: j?.skipped ?? null, quota: j?.quota ?? null, ms: r.durationMs });
      }
    }

    if (!dryRun) {
      st.updatedAt = now;
      c.writeJson(stFile, st);
      const hb = {
        at: new Date().toISOString(), atBJ: c.bj(), events48h: events.length,
        dueStages: due.length, actions,
        nextEvent: events.slice().sort((a, b) => a.kickoffMs - b.kickoffMs)[0] || null,
      };
      c.writeJson(path.join(c.STATE, "scheduler_heartbeat.json"), hb);
      c.setHealth(TASK, "ok", actions.length ? `执行 ${actions.map((a) => a.action).join(",")}` : "无到点赛事，空转退出", { actions: actions.length, events: events.length });
      if (actions.length) c.log(TASK, "info", `执行 ${actions.map((a) => a.action).join(",")}`, { actions });
    } else {
      console.log(JSON.stringify({ dryRun: true, events48h: events.length, dueStages: due.length, actions }, null, 2));
    }
    return 0;
  } finally {
    if (lock) lock.release();
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { dueStages, pruneDone, pickSport, isNbaEvent, STAGES, WINDOW_MS };
