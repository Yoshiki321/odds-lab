"use strict";
/**
 * 在 HR 服务器侧运行：把采集数据打包成一个小的 handoff tar（不含凭据/真实订单号），供本机桥接拉取。
 * 用法: node ops/oddslab-auto/export-handoff.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const cp = require("node:child_process");
const ROOT = path.resolve(__dirname, "..", "..");
const EXP = path.join(ROOT, "data", "experiment_survival_100");
const AUTO = __dirname;
const STATE = path.join(AUTO, "state");
const REPORTS = path.join(AUTO, "reports");
const bjDate = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
const bjStamp = (ms = Date.now()) => new Date(ms + 8 * 3600e3).toISOString().replace("T", " ").slice(0, 19);
function anonymizeLedger(rows) {
  const arr = Array.isArray(rows) ? rows : (rows && rows.orders) || [];
  const keep = ["mid", "event", "league", "sport", "market", "play", "side", "line", "odds", "amount", "stake", "status", "result", "betResult", "pnl", "trial", "trialMode", "proposalOdds", "slippageFromProposal", "placedAt", "settledAt", "source"];
  return arr.map((r) => { const o = {}; for (const k of keep) if (r[k] !== undefined) o[k] = r[k]; return o; });
}
function main() {
  const now = Date.now();
  const today = bjDate(now);
  const cutoff = bjDate(now - 3 * 86400e3);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "oddslab-export-"));
  let files = 0;
  const put = (src, rel) => { try { const dst = path.join(stage, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); files++; } catch {} };

  // eval logs: rolling 3 days + current
  const evalDir = path.join(EXP, "eval_logs");
  try {
    for (const name of fs.readdirSync(evalDir)) {
      const m = name.match(/_(\d{4}-\d{2}-\d{2})\.jsonl$/);
      if (!m || m[1] >= cutoff) {
        const src = path.join(evalDir, name);
        if (fs.statSync(src).isFile()) put(src, path.join("eval_logs", name));
      }
    }
  } catch {}
  // snapshot state summary
  try {
    const j = JSON.parse(fs.readFileSync(path.join(EXP, "snapshots", "_state.json"), "utf8"));
    const summary = {
      generatedAt: new Date().toISOString(),
      source: "C:/zs/odds-lab/data/experiment_survival_100/snapshots/_state.json",
      counts: { seen: Object.keys(j.seen || {}).length, mainOk: Object.keys(j.mainOk || {}).length, closingOk: Object.keys(j.closingOk || {}).length, auxOk: Object.keys(j.auxOk || {}).length, missing: Object.keys(j.missing || {}).length, firstSeen: Object.keys(j.firstSeen || {}).length },
      heartbeat: j.heartbeat || null, authError: j.authError || null, lastNetworkError: j.lastNetworkError || null,
    };
    fs.writeFileSync(path.join(stage, "snapshots_summary.json"), JSON.stringify(summary, null, 2)); files++;
    // missing reasons summary (latest 50)
    const miss = Object.entries(j.missing || {}).slice(-50).map(([mid, v]) => ({ mid, at: v && v.at, kickoff: v && v.kickoff, reason: v && v.reason }));
    fs.writeFileSync(path.join(stage, "snapshots_missing_last50.json"), JSON.stringify(miss, null, 2)); files++;
  } catch {}
  // anonymized ledger
  try {
    const rows = JSON.parse(fs.readFileSync(path.join(EXP, "ledger_user_orders.json"), "utf8"));
    fs.writeFileSync(path.join(stage, "ledger_anonymized.json"), JSON.stringify({ generatedAt: new Date().toISOString(), rows: anonymizeLedger(rows) }, null, 2)); files++;
  } catch {}
  // ops state files (top-level json only)
  try {
    for (const name of fs.readdirSync(STATE)) {
      if (!name.endsWith(".json")) continue;
      const src = path.join(STATE, name);
      if (fs.statSync(src).isFile()) put(src, path.join("state", name));
    }
  } catch {}
  // reports
  put(path.join(REPORTS, "latest.md"), path.join("reports", "daily_report_latest.md"));
  put(path.join(REPORTS, `attribution_report_${today}.md`), path.join("reports", `attribution_report_${today}.md`));
  // latest ESPN NBA intel
  try {
    const fsDir = path.join(ROOT, "data", "free_sources");
    const names = fs.readdirSync(fsDir).filter((n) => /^espn_nba_\d{8}\.json$/.test(n)).sort();
    if (names.length) put(path.join(fsDir, names[names.length - 1]), path.join("free_sources", names[names.length - 1]));
  } catch {}
  fs.writeFileSync(path.join(stage, "sync_meta.json"), JSON.stringify({ exportedAt: new Date().toISOString(), exportedAtBJ: bjStamp(now), files }, null, 2)); files++;

  const tarOut = path.join(os.tmpdir(), `oddslab_handoff_${now}.tgz`);
  const r = cp.spawnSync("tar", ["-czf", tarOut, "-C", os.tmpdir(), path.basename(stage)], { encoding: "utf8", windowsHide: true });
  try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
  if (r.status !== 0) { console.log(JSON.stringify({ ok: false, error: String(r.stderr || r.error || "").slice(0, 200) })); process.exit(1); }
  console.log(JSON.stringify({ ok: true, tar: tarOut, files }));
}
main();
