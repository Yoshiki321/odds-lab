"use strict";
// 每小时：任务健康、调度器心跳、额度、账本告警、数据新鲜度。
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const c = require("./common.cjs");
const { pickSport } = require("./scheduler.cjs");

const TASK = "health-check";
// 任务 -> 允许的最大间隔（分钟）
const REGISTRY = {
  "refresh-schedule": 8 * 60,
  scheduler: 45,
  "shadow-record": 4 * 60,
  "admission-check": 90,
  "settlement-check": 90,
  "training-check": 30 * 60,
  "weekly-retrain": 8 * 24 * 60,
  "nightly-attribution": 30 * 60,
  "daily-update": 30 * 60,
  "daily-report": 12 * 60,
  "health-check": 3 * 60,
};
// 既有旧脚本任务没有本目录健康文件，用日志/状态文件更新时间检查
const EXTERNALS = [
  { task: "登录严查守护(2min)", file: path.join(c.LOGS, "login-watch.log"), maxGapMin: 10 },
  { task: "快照采集守护(5min)", file: path.join(c.EXP, "snapshots", "_state.json"), maxGapMin: 30 },
  { task: "数据拉取 10:00", file: path.join(c.LOGS, "daily-fetch.log"), maxGapMin: 26 * 60 },
  { task: "NBA 伤停 07:00", file: path.join(c.LOGS, "nba-injury.log"), maxGapMin: 26 * 60 },
];

function shadowTargetExists(events, now) {
  return Boolean(pickSport((events || []).filter((e) => e.kickoffMs > now && e.kickoffMs < now + 12 * 3600e3)));
}

function toast(title, msg) {
  try {
    if (c.exists(path.join(c.REPO, "tools", "ky_toast.cjs"))) c.run(process.execPath, ["tools/ky_toast.cjs", title, msg], { timeout: 30000 });
  } catch {}
}

function main() {
  const lock = c.acquireLock("health-check", 30 * 60e3);
  if (!lock) return 0;
  try {
    const now = Date.now();
    const issues = [];
    const tasks = [];
    const shadowTarget = shadowTargetExists(c.loadEvents(), now);
    for (const [task, maxGap] of Object.entries(REGISTRY)) {
      const h = c.readJson(path.join(c.STATE, "health", task + ".json"), null);
      if (!h) { tasks.push({ task, state: "未运行", lastAt: null }); continue; }
      const ageMin = +((now - Date.parse(h.at)) / 60000).toFixed(1);
      const stale = ageMin > maxGap * 2.5;
      const failing = Number(h.consecutiveFailures || 0) >= 2;
      const noShadowTarget = task === "shadow-record" && !shadowTarget;
      tasks.push({
        task,
        state: stale ? (noShadowTarget ? "无需运行" : "超时未运行") : failing ? "连续失败" : h.outcome,
        ageMin, lastOkAt: h.lastOkAt,
        message: noShadowTarget && stale ? "未来 12 小时无可识别赛事，赛程驱动影子扫描不触发" : task === TASK ? "本轮运行中" : h.message,
      });
      // 健康检查不能把自己的历史失败计入本轮问题，否则失败计数会自锁、永远无法恢复。
      if (task === TASK) continue;
      if (stale && !noShadowTarget) issues.push(`${task} 超过 ${Math.round(maxGap * 2.5)} 分钟未运行（上次 ${ageMin} 分钟前）`);
      if (failing) {
        const detail = `：${String(h.message || "").replace(/\s+/g, " ").slice(0, 240)}`;
        issues.push(`${task} 连续失败 ${h.consecutiveFailures} 次${detail}`);
      }
    }
    for (const e of EXTERNALS) {
      let ageMin = null;
      try { ageMin = +((now - fs.statSync(e.file).mtimeMs) / 60000).toFixed(1); } catch {}
      tasks.push({ task: e.task, state: ageMin == null ? "日志缺失" : ageMin > e.maxGapMin ? "超时未更新" : "ok", ageMin });
      if (ageMin == null) issues.push(`${e.task} 缺少日志/状态文件`);
      else if (ageMin > e.maxGapMin) issues.push(`${e.task} 已 ${Math.round(ageMin)} 分钟未更新`);
    }
    const hb = c.readJson(path.join(c.STATE, "scheduler_heartbeat.json"), null);
    const hbAge = hb ? (now - Date.parse(hb.at)) / 60000 : Infinity;
    if (hbAge > 45) issues.push(`调度器心跳超过 45 分钟（${Number.isFinite(hbAge) ? hbAge.toFixed(0) : "无记录"}）`);
    const ledgerAlert = c.readJson(path.join(c.STATE, "LEDGER_ALERT.json"), null);
    if (ledgerAlert?.active) issues.push("账本告警：" + ledgerAlert.message);
    const pause = c.readJson(path.join(c.STATE, "PAUSE_REQUEST.json"), null);
    if (pause && pause.active !== false) issues.push("暂停标记生效：" + (pause.reason || ""));
    const quota = c.latestQuota();
    const plan = c.quotaPlan(quota.remaining, c.avgDailyCredits() ?? 1, c.avgCreditPerRun() ?? 1);
    if (plan.known && plan.stopPaidRequests) issues.push(`API 额度 ${quota.remaining} 已到保留线，付费请求应停止`);
    let snapAge = null;
    try { snapAge = +((now - fs.statSync(path.join(c.EXP, "snapshots", "_state.json")).mtimeMs) / 60000).toFixed(0); } catch {}
    if (snapAge != null && snapAge > 30) issues.push(`快照状态文件 ${snapAge} 分钟未更新`);

    const fingerprint = crypto.createHash("sha1").update(issues.join("|")).digest("hex").slice(0, 16);
    const prev = c.readJson(path.join(c.STATE, "health_alerts.json"), {});
    const out = {
      at: new Date().toISOString(), atBJ: c.bj(), fingerprint, issues,
      tasks, schedulerHeartbeatAgeMin: Number.isFinite(hbAge) ? +hbAge.toFixed(1) : null,
      quota: { ...quota, plan }, snapshotAgeMin: snapAge,
    };
    c.writeJson(path.join(c.STATE, "HEALTH_LATEST.json"), out);
    c.writeJson(path.join(c.STATE, "health_alerts.json"), { fingerprint, at: out.at, issues });
    if (issues.length && prev.fingerprint !== fingerprint) toast("Odds-Lab 自动化告警", issues.slice(0, 2).join("；"));
    c.log(TASK, issues.length ? "warn" : "info", issues.length ? `发现问题 ${issues.length} 项` : "全部健康", { issues });
    c.setHealth(TASK, issues.length ? "fail" : "ok", issues.length ? issues.slice(0, 3).join("；") : "全部健康", { issues: issues.length });
    return 0;
  } finally {
    lock.release();
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { REGISTRY, EXTERNALS, shadowTargetExists, main };
