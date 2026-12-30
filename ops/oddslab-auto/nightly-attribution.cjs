"use strict";
// 每日 23:15：训练宽表 + CLV 归因（写入 oddslab-auto，不覆盖仓库内生产数据）。
// 不再调用 export_shared_telemetry.cjs：该脚本会在内联构建失败时吞错，且使用 git reset --hard/clean。
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "nightly-attribution";

function main() {
  const pause = c.readJson(path.join(c.STATE, "PAUSE_REQUEST.json"), null);
  if (pause && pause.active !== false && Array.isArray(pause.tasks) && pause.tasks.includes(TASK)) {
    c.log(TASK, "warn", "PAUSE_REQUEST 生效，跳过夜间宽表");
    return 0;
  }
  const lock = c.acquireLock("nightly-attribution", 2 * 3600e3);
  if (!lock) { c.log(TASK, "warn", "上一轮仍在运行，跳过"); return 0; }
  try {
    const multi = path.join(c.REPO, "data", "free_sources", "football_data_multi.jsonl");
    const single = path.join(c.REPO, "data", "free_sources", "football_data_2627.jsonl");
    const src = c.exists(multi) ? multi : single;
    if (!c.exists(src)) {
      c.setHealth(TASK, "fail", "缺少 Football-Data 源文件");
      return 1;
    }
    const day = c.bjDate();
    const wide = path.join(c.DATA, "training_wide.jsonl");
    const report = path.join(c.REPORTS, `attribution_report_${day}.md`);
    const r = c.run("python", ["tools/build_training_dataset.py", "--football-data", src, "--out-dataset", wide, "--out-report", report], { timeout: 600000 });
    if (!r.ok) {
      c.log(TASK, "error", `宽表构建失败：${c.tail(r.stderr || r.stdout)}`);
      c.setHealth(TASK, "fail", "宽表构建失败", { err: c.tail(r.stderr || r.stdout) });
      return 1;
    }
    const rows = c.readText(wide).split(/\r?\n/).filter(Boolean).length;
    const histFile = path.join(c.STATE, "training_rows_history.json");
    const hist = c.readJson(histFile, []);
    const arr = Array.isArray(hist) ? hist : [];
    const entry = { date: day, rows, at: new Date().toISOString(), source: path.basename(src) };
    if (arr.at(-1)?.date === day) arr[arr.length - 1] = entry; else arr.push(entry);
    c.writeJson(histFile, arr.slice(-60));
    c.writeJson(path.join(c.STATE, "nightly_latest.json"), {
      at: new Date().toISOString(), atBJ: c.bj(), source: path.basename(src), wideRows: rows, wide, report,
      telemetryExport: { ran: false, reason: "export_shared_telemetry 会吞掉内联构建错误并使用 git reset --hard/clean，已由 night-attribution 取代；仓库内训练宽表保持不变以免弄脏工作区" },
    });
    c.setHealth(TASK, "ok", `宽表 ${rows} 行，归因报告已生成`, { wide, report });
    c.log(TASK, "info", `完成：宽表 ${rows} 行；未运行遥测导出（原因已记录）`);
    return 0;
  } finally {
    lock.release();
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { main };
