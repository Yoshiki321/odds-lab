"use strict";
/**
 * 本机桥接同步：HR 服务器采集数据 -> 本地校验 -> GitHub data/algo-handoff + main 评估日志。
 * 运行在控制本机，不依赖 HR 服务器访问 GitHub。
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const cp = require("node:child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const LOGS = path.join(__dirname, "logs");
const LOG = path.join(LOGS, "handoff-sync.log");
const PUBLISH = process.env.KY_HANDOFF_PUBLISH || "C:\\Users\\Administrator\\oddslab-handoff-publish";
const SSH_KEY = "C:\\Users\\Administrator\\.ssh\\id_ed25519";
const SSH = "C:\\Program Files\\Git\\usr\\bin\\ssh.exe";
const SCP = "C:\\Program Files\\Git\\usr\\bin\\scp.exe";
const GIT = "C:\\Program Files\\Git\\cmd\\git.exe";
const TAR = "C:\\Windows\\System32\\tar.exe";
const HOST = "dev2@139.196.51.10";
const PORT = "8900";
const GH = "git@github.com:Yoshiki321/odds-lab.git";
const GIT_ENV = (() => {
  const e = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) delete e[k];
  return e;
})();
const SSH_OPTS = ["-i", SSH_KEY, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "StrictHostKeyChecking=accept-new"];

function bjStamp(ms = Date.now()) { return new Date(ms + 8 * 3600e3).toISOString().replace("T", " ").slice(0, 19); }
function log(line) {
  fs.mkdirSync(LOGS, { recursive: true });
  fs.appendFileSync(LOG, `${bjStamp()} ${line}\n`, "utf8");
}
function run(cmd, args, opts = {}) {
  const r = cp.spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout || 60000, env: opts.env || process.env, windowsHide: true });
  return { ok: r.status === 0, status: r.status, stdout: (r.stdout || "").trim(), stderr: (r.stderr || "").trim(), error: r.error ? String(r.error.message || r.error) : "" };
}

function main() {
  const now = Date.now();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oddslab-sync-"));
  let ok = true;
  const notes = [];

  // 1) server-side export tar (one ssh call)
  const ex = run(SSH, ["-p", PORT, ...SSH_OPTS, HOST, "node C:\\zs\\odds-lab\\ops\\oddslab-auto\\export-handoff.cjs"], { timeout: 120000 });
  let tarRemote = "";
  try {
    const line = ex.stdout.split(/\r?\n/).filter(Boolean).reverse().find((l) => l.startsWith("{"));
    const j = JSON.parse(line || "{}");
    tarRemote = j.tar || "";
    if (!j.ok || !tarRemote) { notes.push("export failed " + ex.stderr.slice(0, 100)); ok = false; }
  } catch (e) { notes.push("export parse failed " + e.message); ok = false; }
  if (!tarRemote) { log("FAIL " + notes.join("; ")); cleanup(tmp); return 1; }
  const tarLocal = path.join(tmp, "handoff.tgz");
  const sc = run(SCP, ["-P", PORT, ...SSH_OPTS, `${HOST}:${tarRemote.replace(/\\/g, "/")}`, tarLocal], { timeout: 120000 });
  if (!sc.ok) { notes.push("tar scp failed " + sc.stderr.slice(0, 100)); ok = false; log("FAIL " + notes.join("; ")); cleanup(tmp); return 1; }
  // remove remote tar best effort
  run(SSH, ["-p", PORT, ...SSH_OPTS, HOST, `cmd /c del /q ${tarRemote}`], { timeout: 30000 });

  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const tx = run(TAR, ["-xzf", tarLocal, "-C", dataDir], { timeout: 60000 });
  if (!tx.ok) { notes.push("tar extract failed"); ok = false; log("FAIL " + notes.join("; ")); cleanup(tmp); return 1; }

  // 2) ensure publish repo (clone from local repo if missing/corrupt, then remote = GitHub)
  let pubValid = false;
  try { pubValid = fs.existsSync(path.join(PUBLISH, ".git")) && run(GIT, ["-C", PUBLISH, "rev-parse", "--git-dir"], { env: GIT_ENV }).ok; } catch {}
  if (!pubValid) {
    try { fs.rmSync(PUBLISH, { recursive: true, force: true }); } catch {}
    fs.mkdirSync(path.dirname(PUBLISH), { recursive: true });
    const c = run(GIT, ["clone", "--branch", "data/algo-handoff", "--single-branch", ROOT, PUBLISH], { env: GIT_ENV, timeout: 120000 });
    if (!c.ok) { notes.push("local clone publish failed " + c.stderr.slice(0, 120)); ok = false; }
    else run(GIT, ["-C", PUBLISH, "remote", "set-url", "origin", GH], { env: GIT_ENV });
  }
  let pubPushed = false;
  if (fs.existsSync(path.join(PUBLISH, ".git"))) {
    const f = run(GIT, ["-C", PUBLISH, "fetch", "origin", "data/algo-handoff", "--quiet"], { env: GIT_ENV, timeout: 120000 });
    if (!f.ok) notes.push("publish fetch failed " + f.stderr.slice(0, 100));
    else run(GIT, ["-C", PUBLISH, "reset", "--hard", "origin/data/algo-handoff", "--quiet"], { env: GIT_ENV });
    const latest = path.join(PUBLISH, "algo_handoff", "latest");
    fs.rmSync(latest, { recursive: true, force: true });
    fs.mkdirSync(latest, { recursive: true });
    // copy extracted bundle dirs/files into latest
    for (const name of fs.readdirSync(dataDir)) {
      const src = path.join(dataDir, name);
      if (fs.statSync(src).isDirectory()) {
        const dst = path.join(latest, name);
        fs.mkdirSync(dst, { recursive: true });
        for (const f of fs.readdirSync(src)) {
          if (fs.statSync(path.join(src, f)).isFile()) fs.copyFileSync(path.join(src, f), path.join(dst, f));
        }
      } else {
        fs.copyFileSync(src, path.join(latest, name));
      }
    }
    // compat flat files expected by earlier handoff
    for (const flat of ["daily_report_latest.md", "attribution_report_" + bjDateStr(now) + ".md"]) {
      const p = path.join(latest, "reports", flat);
      if (fs.existsSync(p)) fs.copyFileSync(p, path.join(latest, flat));
    }
    fs.writeFileSync(path.join(latest, "sync_meta.json"), JSON.stringify({ syncedAt: new Date().toISOString(), syncedAtBJ: bjStamp(now), source: "HR server via local bridge" }, null, 2));
    run(GIT, ["-C", PUBLISH, "add", "-A", "algo_handoff/latest"], { env: GIT_ENV });
    const diff = run(GIT, ["-C", PUBLISH, "diff", "--cached", "--quiet"], { env: GIT_ENV });
    if (diff.status === 1) {
      const c = run(GIT, ["-C", PUBLISH, "-c", "user.name=Yoshiki321", "-c", "user.email=43903058@qq.com", "commit", "-m", `data: 自动同步采集数据 ${bjStamp(now)}`], { env: GIT_ENV, timeout: 60000 });
      const p = c.ok ? run(GIT, ["-C", PUBLISH, "push", "origin", "HEAD:data/algo-handoff"], { env: GIT_ENV, timeout: 120000 }) : { ok: false, stderr: c.stderr };
      pubPushed = p.ok;
      if (!p.ok) { notes.push("publish push failed " + String(p.stderr || "").slice(0, 120)); ok = false; }
    } else if (diff.status === 0) {
      pubPushed = true;
    } else { notes.push("publish diff failed"); ok = false; }
  }

  // 3) update local main eval_logs and push
  let mainPushed = false;
  const srcEval = path.join(dataDir, "eval_logs");
  if (fs.existsSync(srcEval)) {
    const dest = path.join(ROOT, "data", "experiment_survival_100", "eval_logs");
    fs.mkdirSync(dest, { recursive: true });
    let copied = 0;
    for (const name of fs.readdirSync(srcEval)) {
      const src = path.join(srcEval, name);
      if (!fs.statSync(src).isFile()) continue;
      const dst = path.join(dest, name);
      if (!fs.existsSync(dst) || fs.readFileSync(src).compare(fs.readFileSync(dst)) !== 0) { fs.copyFileSync(src, dst); copied++; }
    }
    const st = run(GIT, ["-C", ROOT, "status", "--porcelain", "--", "data/experiment_survival_100/eval_logs"], { env: GIT_ENV });
    if (st.stdout) {
      run(GIT, ["-C", ROOT, "add", "data/experiment_survival_100/eval_logs"], { env: GIT_ENV });
      const staged = run(GIT, ["-C", ROOT, "diff", "--cached", "--quiet", "--", "data/experiment_survival_100/eval_logs"], { env: GIT_ENV });
      if (staged.status === 1) {
        const c = run(GIT, ["-C", ROOT, "-c", "user.name=Yoshiki321", "-c", "user.email=43903058@qq.com", "commit", "-m", `data: 自动同步采集评估日志 ${bjStamp(now)}`], { env: GIT_ENV, timeout: 60000 });
        if (c.ok) {
          const p = run(GIT, ["-C", ROOT, "push", GH, "main"], { env: GIT_ENV, timeout: 120000 });
          mainPushed = p.ok;
          if (!p.ok) notes.push("main push failed " + String(p.stderr || "").slice(0, 120));
        } else notes.push("main commit failed " + String(c.stderr || "").slice(0, 120));
      }
    }
  } else { notes.push("eval_logs missing in bundle"); }

  cleanup(tmp);
  const summary = `ok=${ok} publishPushed=${pubPushed} mainPushed=${mainPushed} notes=${notes.length ? notes.slice(0, 4).join("; ") : "none"}`;
  log(summary);
  console.log(summary);
  return ok ? 0 : 1;
}
function bjDateStr(ms) { return new Date(ms + 8 * 3600e3).toISOString().slice(0, 10); }
function cleanup(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }

process.exitCode = main();
