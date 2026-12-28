"use strict";
// 每日 05:00：安全快进更新 + 完整离线回归 + 脚本兼容性检查 + 失败时暂停标记。
// 只允许 fast-forward，不 push、不 reset、不覆盖账本/凭据/风控/运行数据。
const fs = require("node:fs");
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "daily-update";
const ALLOWED_DIRTY = [
  "data/experiment_survival_100/eval_logs/",
  "data/experiment_survival_100/reports/",
  "data/experiment_survival_100/dataset/",
  "data/experiment_survival_100/model/",
  "data/experiment_survival_100/virtual/",
  // 人工按授权调整的风控配置：保留本地修改并随快进保留；若上游也改同一文件，git 会拒绝覆盖并中止。
  "data/experiment_survival_100/risk_config.json",
  // 用户授权的零额外扣点全庄家报价归档补丁：只追加 eval_logs/best_prices_*.jsonl，不改下单/额度逻辑。
  "tools/ky_sharp_scan.cjs",
];
const REQUIRED_TOOLS = [
  "scraper.js", "tools/fetch_football_data.py", "tools/fetch_espn_intel.py",
  "tools/ky_sharp_scan.cjs", "tools/ky_ev_scan.cjs", "tools/ky_nba_scan.cjs",
  "tools/ky_recon.cjs", "tools/fetch_results.cjs", "tools/fetch_basketball_results.cjs",
  "tools/build_training_dataset.py", "tools/train_residual_model.py", "tools/train_nba_model.py",
  "tools/weekly_audit.cjs", "tools/order_ledger.cjs", "tools/ky_auto_executor.cjs",
];
const NPM_CLI = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const NPM_CMD = fs.existsSync(NPM_CLI) ? process.execPath : "npm";
const NPM_PREFIX = fs.existsSync(NPM_CLI) ? [NPM_CLI] : [];
const TESTS = [
  { name: "pipeline_test", cmd: "node", args: ["tools/pipeline_test.cjs"], timeout: 300000 },
  { name: "sim_test", cmd: "node", args: ["tools/sim_test.cjs"], timeout: 300000 },
  { name: "sweep_test", cmd: "node", args: ["tools/sweep_test.cjs"], timeout: 300000 },
  { name: "ky_snapshot_test", cmd: "node", args: ["tools/ky_snapshot_test.cjs"], timeout: 300000 },
  { name: "audit_test", cmd: "node", args: ["tools/audit_test.cjs"], timeout: 300000 },
  { name: "test_algorithm_audit", cmd: "python", args: ["tools/test_algorithm_audit.py"], timeout: 300000 },
  { name: "train_residual_self_test", cmd: "python", args: ["tools/train_residual_model.py", "--self-test"], timeout: 300000 },
  { name: "train_nba_self_test", cmd: "python", args: ["tools/train_nba_model.py", "--self-test"], timeout: 300000 },
  { name: "app_typecheck", cmd: NPM_CMD, args: [...NPM_PREFIX, "run", "typecheck"], cwd: path.join(c.REPO, "app"), timeout: 600000 },
  { name: "app_unit_test", cmd: NPM_CMD, args: [...NPM_PREFIX, "run", "test:unit"], cwd: path.join(c.REPO, "app"), timeout: 600000 },
];

function git(args, timeout = 120000) { return c.run("git", args, { cwd: c.REPO, timeout }); }
function dirtyOutsideAllowed() {
  const r = git(["status", "--porcelain", "--untracked-files=no"]);
  if (!r.ok) return { error: "git status 失败: " + c.tail(r.stderr) };
  const dirty = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let file = line.slice(3).trim();
    if (file.includes(" -> ")) file = file.split(" -> ").pop();
    file = file.replace(/^"|"$/g, "").replace(/\\/g, "/");
    dirty.push(file);
  }
  const blocked = dirty.filter((f) => !ALLOWED_DIRTY.some((p) => f.startsWith(p)));
  return { dirty, blocked };
}
function untracked() {
  const r = git(["status", "--porcelain", "--untracked-files=all"]);
  if (!r.ok) return [];
  return r.stdout.split(/\r?\n/).filter((l) => l.startsWith("??")).map((l) => l.slice(3).trim()).slice(0, 20);
}
function compatCheck() {
  const out = { nodeCheck: [], psCheck: [], missingTools: [], deprecatedRefs: [], ok: true };
  let files = [];
  try { files = fs.readdirSync(c.AUTO).filter((f) => f.endsWith(".cjs")); } catch {}
  for (const f of files) {
    const r = c.run(process.execPath, ["--check", path.join(c.AUTO, f)], { timeout: 60000 });
    out.nodeCheck.push({ file: f, ok: r.ok, err: r.ok ? null : c.tail(r.stderr) });
  }
  let ps = [];
  try { ps = fs.readdirSync(c.AUTO).filter((f) => f.endsWith(".ps1")); } catch {}
  for (const f of ps) {
    const p = path.join(c.AUTO, f).replace(/'/g, "''");
    const script = `$e=$null; $t=$null; [System.Management.Automation.Language.Parser]::ParseFile('${p}',[ref]$t,[ref]$e) | Out-Null; if($e.Count -gt 0){ $e | ForEach-Object { $_.Message }; exit 1 } else { exit 0 }`;
    const r = c.run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { timeout: 120000 });
    out.psCheck.push({ file: f, ok: r.ok, err: r.ok ? null : c.tail(r.stdout + r.stderr) });
  }
  for (const t of REQUIRED_TOOLS) if (!c.exists(path.join(c.REPO, t))) out.missingTools.push(t);
  for (const f of ps) {
    const txt = c.readText(path.join(c.AUTO, f));
    if (/ALLOW_UNVERIFIED_MODEL/.test(txt)) out.deprecatedRefs.push({ file: f, ref: "ALLOW_UNVERIFIED_MODEL（新版本已移除）" });
    if (/--mode\s+live[^\r\n]*--strategy\s+sharp|--strategy\s+sharp[^\r\n]*--mode\s+live/.test(txt)) out.deprecatedRefs.push({ file: f, ref: "--mode live --strategy sharp（禁止）" });
  }
  out.ok = !out.missingTools.length && out.nodeCheck.every((x) => x.ok) && out.psCheck.every((x) => x.ok);
  return out;
}
function writePause(tasks, reason) {
  c.writeJson(path.join(c.STATE, "PAUSE_REQUEST.json"), { active: true, tasks, reason, at: new Date().toISOString(), atBJ: c.bj() });
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const lock = c.acquireLock("daily-update", 6 * 3600e3);
  if (!lock) { c.log(TASK, "warn", "上一轮仍在运行，跳过"); return 0; }
  try {
    const summary = { at: new Date().toISOString(), atBJ: c.bj(), dryRun, before: null, after: null, update: null, tests: [], compat: null, pause: null };
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!branch.ok || branch.stdout.trim() !== "main") {
      summary.update = { ok: false, reason: `当前分支不是 main（${branch.stdout.trim()}），停止更新` };
      c.writeJson(path.join(c.STATE, "daily_update_latest.json"), summary);
      c.setHealth(TASK, "fail", summary.update.reason);
      return 1;
    }
    summary.before = git(["rev-parse", "HEAD"]).stdout.trim();

    if (!dryRun) {
      let fetched = false;
      for (let i = 1; i <= 3; i++) {
        const r = git(["fetch", "origin", "main"], 180000);
        if (r.ok) { fetched = true; break; }
        c.log(TASK, "warn", `fetch 第 ${i} 次失败，退避重试`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, i * 5000);
      }
      if (!fetched) {
        summary.update = { ok: false, reason: "fetch origin main 连续 3 次失败" };
        c.writeJson(path.join(c.STATE, "daily_update_latest.json"), summary);
        c.setHealth(TASK, "fail", summary.update.reason);
        return 1;
      }
    }

    const dirty = dirtyOutsideAllowed();
    if (dirty.error) {
      summary.update = { ok: false, reason: dirty.error };
      c.writeJson(path.join(c.STATE, "daily_update_latest.json"), summary);
      c.setHealth(TASK, "fail", summary.update.reason);
      return 1;
    }
    summary.untracked = untracked();
    if (dirty.blocked.length) {
      summary.update = { ok: false, reason: "工作区存在非运行数据的本地修改，停止更新", blocked: dirty.blocked, allowedDirty: dirty.dirty.filter((f) => !dirty.blocked.includes(f)) };
      c.writeJson(path.join(c.STATE, "daily_update_latest.json"), summary);
      c.setHealth(TASK, "fail", summary.update.reason);
      return 1;
    }
    const counts = git(["rev-list", "--left-right", "--count", "HEAD...origin/main"]);
    const [ahead, behind] = counts.ok ? counts.stdout.trim().split(/\s+/).map(Number) : [NaN, NaN];
    summary.divergence = { ahead, behind };
    if (!Number.isFinite(ahead) || !Number.isFinite(behind)) {
      summary.update = { ok: false, reason: "无法计算与 origin/main 的差异" };
      c.writeJson(path.join(c.STATE, "daily_update_latest.json"), summary);
      c.setHealth(TASK, "fail", summary.update.reason);
      return 1;
    }
    if (ahead > 0) {
      summary.update = { ok: false, reason: `本地领先 origin/main ${ahead} 个提交（可能已分叉），停止更新`, ahead, behind };
      c.writeJson(path.join(c.STATE, "daily_update_latest.json"), summary);
      c.setHealth(TASK, "fail", summary.update.reason);
      return 1;
    }
    if (dryRun) {
      summary.update = { ok: true, changed: false, dryRun: true, reason: behind === 0 ? "已是最新 origin/main（演练未执行回归）" : `可快进 ${behind} 个提交（演练未执行）` };
      c.writeJson(path.join(c.STATE, "daily_update_latest.json"), summary);
      c.log(TASK, "info", summary.update.reason);
      return 0;
    }
    if (behind === 0) {
      summary.update = { ok: true, changed: false, reason: "已是最新 origin/main" };
      summary.after = summary.before;
      c.log(TASK, "info", summary.update.reason + "；继续执行离线回归检查");
    } else {
      const merge = git(["merge", "--ff-only", "origin/main"], 180000);
      if (!merge.ok) {
        summary.update = { ok: false, reason: "merge --ff-only 失败（可能有冲突）", stderr: c.tail(merge.stderr) };
        c.writeJson(path.join(c.STATE, "daily_update_latest.json"), summary);
        c.setHealth(TASK, "fail", summary.update.reason);
        return 1;
      }
      summary.after = git(["rev-parse", "HEAD"]).stdout.trim();
      summary.update = { ok: true, changed: summary.before !== summary.after, before: summary.before, after: summary.after };
      c.log(TASK, "info", `已快进 ${summary.before.slice(0, 7)} -> ${summary.after.slice(0, 7)}`);
    }

    let failed = [];
    for (const t of TESTS) {
      const r = c.run(t.cmd, t.args, { cwd: t.cwd || c.REPO, timeout: t.timeout });
      summary.tests.push({ name: t.name, ok: r.ok, ms: r.durationMs, tail: r.ok ? null : c.tail(r.stderr || r.stdout || r.error || "", 800) });
      c.log(TASK, r.ok ? "info" : "error", `测试 ${t.name} ${r.ok ? "通过" : "失败"} ${r.durationMs}ms${r.ok ? "" : "：" + c.tail(r.stderr || r.stdout || r.error || "", 300)}`);
      if (!r.ok) failed.push(t.name);
    }
    summary.compat = compatCheck();
    if (!summary.compat.ok) failed.push("compat_check");
    if (failed.length) {
      const affected = ["scheduler", "shadow-record", "refresh-schedule", "weekly-retrain", "nightly-attribution"];
      writePause(affected, "更新后回归失败: " + failed.join(", "));
      summary.pause = { active: true, tasks: affected, failed };
      c.log(TASK, "error", "回归失败，已写入暂停标记: " + failed.join(", "));
    } else {
      c.writeJson(path.join(c.STATE, "PAUSE_REQUEST.json"), { active: false, tasks: [], reason: "回归全部通过", at: new Date().toISOString(), atBJ: c.bj() });
      summary.pause = { active: false };
    }
    c.writeJson(path.join(c.STATE, "daily_update_latest.json"), summary);
    c.setHealth(TASK, failed.length ? "fail" : "ok", failed.length ? "回归失败: " + failed.join(", ") : "更新与回归完成", { head: summary.after, tests: summary.tests.length });
    return failed.length ? 1 : 0;
  } finally {
    lock.release();
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { dirtyOutsideAllowed, compatCheck, TESTS, REQUIRED_TOOLS };
