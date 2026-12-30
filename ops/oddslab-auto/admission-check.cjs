"use strict";
// 每 30 分钟：只读实单准入检查，输出 HOLD / MANUAL_REVIEW。绝不创建或提交订单。
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "admission-check";

function parseJsonLine(text) {
  const lines = String(text || "").trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try { return JSON.parse(s); } catch {}
  }
  return null;
}

function toast(title, msg) {
  try {
    if (c.exists(path.join(c.REPO, "tools", "ky_toast.cjs"))) c.run(process.execPath, ["tools/ky_toast.cjs", title, msg], { timeout: 30000 });
  } catch {}
}

function main() {
  const lock = c.acquireLock("admission-check", 10 * 60e3);
  if (!lock) { c.log(TASK, "warn", "上一轮仍在运行，跳过"); return 0; }
  try {
    const prev = c.readJson(path.join(c.STATE, "admission_latest.json"), null);
    const latest = { at: new Date().toISOString(), atBJ: c.bj(), sports: {} };
    let processFailures = 0;
    for (const sport of ["football", "nba"]) {
      const r = c.run(process.execPath, [path.join(c.AUTO, "check-live-ready.cjs"), sport], { timeout: 90000 });
      const report = parseJsonLine(r.stdout);
      const entry = { ok: r.ok, report, err: r.ok ? null : c.tail(r.stderr || r.error || r.stdout) };
      latest.sports[sport] = entry;
      if (!r.ok || !report) processFailures++;
      c.appendJsonl(path.join(c.STATE, "admission_history.jsonl"), { at: latest.at, sport, ...entry });
    }
    c.writeJson(path.join(c.STATE, "admission_latest.json"), latest);

    const manual = Object.entries(latest.sports).filter(([, v]) => v.report?.action === "MANUAL_REVIEW").map(([k]) => k);
    const prevManual = prev ? Object.entries(prev.sports || {}).filter(([, v]) => v.report?.action === "MANUAL_REVIEW").map(([k]) => k) : [];
    if (manual.length && manual.some((s) => !prevManual.includes(s))) {
      c.writeJson(path.join(c.STATE, "ADMISSION_ALERT.json"), { active: true, at: latest.at, sports: manual, reason: "技术条件全部满足，等待人工审核" });
      toast("Odds-Lab 准入待审核", `MANUAL_REVIEW: ${manual.join(", ")}`);
    } else if (!manual.length) {
      c.writeJson(path.join(c.STATE, "ADMISSION_ALERT.json"), { active: false, at: latest.at, sports: [] });
    }

    const holds = Object.entries(latest.sports).filter(([, v]) => v.report?.action === "HOLD")
      .map(([k, v]) => `${k}: ${(v.report?.reasons || []).join("/")}`);
    if (processFailures) {
      c.setHealth(TASK, "fail", `准入检查进程失败 ${processFailures} 项`, { latest });
      return 1;
    }
    c.setHealth(TASK, "ok", holds.length ? `HOLD ${holds.join(" | ")}` : "无 HOLD", { manual, holds });
    c.log(TASK, "info", holds.length ? `HOLD ${holds.join(" | ")}` : "无 HOLD");
    return 0;
  } finally {
    lock.release();
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { parseJsonLine, main };
