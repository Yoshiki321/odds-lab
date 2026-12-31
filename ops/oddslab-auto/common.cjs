"use strict";
// 公共运行时：路径、北京时间、原子写入、锁、健康记录、额度估算、赛程读取。
// 不读取/打印任何凭据内容；额度探测由调用方在运行时内部完成。
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const https = require("node:https");

const REPO = path.resolve(__dirname, "..", "..");
const AUTO = __dirname;
const EXP = path.join(REPO, "data", "experiment_survival_100");
const STATE = path.join(AUTO, "state");
const LOGS = path.join(AUTO, "logs");
const REPORTS = path.join(AUTO, "reports");
const DATA = path.join(AUTO, "data");
const MODELS = path.join(AUTO, "models");
const BJ = 8 * 3600e3;
// SYSTEM task PATH lacks the per-user Python install; resolve a usable interpreter explicitly.
const PYTHON = (() => {
  if (process.env.KY_PYTHON) return process.env.KY_PYTHON;
  const candidates = [
    "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Python\\Python312\\python.exe",
    "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Python\\Python313\\python.exe",
    "C:\\Python312\\python.exe",
    "C:\\Python313\\python.exe",
    "C:\\ProgramData\\anaconda3\\python.exe",
  ];
  const found = candidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
  return found || "python";
})();

for (const d of [STATE, LOGS, REPORTS, DATA, MODELS, path.join(STATE, "health"), path.join(STATE, "locks")]) {
  fs.mkdirSync(d, { recursive: true });
}

function bj(ms) {
  const t = ms == null ? Date.now() : ms;
  return new Date(t + BJ).toISOString().slice(0, 19).replace("T", " ");
}
function bjDate(ms) {
  const t = ms == null ? Date.now() : ms;
  return new Date(t + BJ).toISOString().slice(0, 10);
}
function readJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return dflt; }
}
function readText(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}
function exists(file) { return fs.existsSync(file); }
function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}
function writeJson(file, obj) { atomicWrite(file, JSON.stringify(obj, null, 2)); }
function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + "\n", "utf8");
}
function log(task, level, msg, extra = {}) {
  const rec = { at: new Date().toISOString(), atBJ: bj(), task, level, msg, ...extra };
  appendJsonl(path.join(LOGS, `${task}-${bjDate()}.jsonl`), rec);
  if (level !== "debug") console.log(`[${task}] ${level} ${msg}`);
  return rec;
}
function mask(v) {
  const s = String(v == null ? "" : v);
  if (!s) return "";
  if (s.length <= 6) return "***";
  return s.slice(0, 2) + "***" + s.slice(-2);
}
function run(cmd, args = [], opts = {}) {
  const started = Date.now();
  const r = cp.spawnSync(cmd, args, {
    cwd: opts.cwd || REPO,
    encoding: "utf8",
    timeout: opts.timeout || 120000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, ...(opts.env || {}) },
  });
  return {
    cmd: [cmd, ...args].join(" "),
    status: r.status,
    signal: r.signal,
    ok: r.status === 0,
    stdout: (r.stdout || "").slice(-30000),
    stderr: (r.stderr || "").slice(-30000),
    error: r.error ? String(r.error.message) : null,
    durationMs: Date.now() - started,
  };
}
function acquireLock(name, staleMs = 30 * 60e3) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("非法锁名");
  const dir = path.join(STATE, "locks", name);
  const take = () => {
    fs.mkdirSync(dir, { recursive: false });
    fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ pid: process.pid, at: Date.now() }));
  };
  try { take(); } catch {
    const owner = readJson(path.join(dir, "owner.json"), {});
    if (Date.now() - Number(owner.at || 0) > staleMs) {
      // 只清理本项目 state/locks 下自己的过期锁，不触碰其它目录
      try {
        for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
        fs.rmdirSync(dir);
      } catch {}
      try { take(); } catch { return null; }
    } else return null;
  }
  let released = false;
  return {
    name,
    release() {
      if (released) return;
      released = true;
      try {
        for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
        fs.rmdirSync(dir);
      } catch {}
    },
  };
}
function withLock(name, fn, staleMs) {
  const l = acquireLock(name, staleMs);
  if (!l) { log("lock", "warn", `${name} 正在运行，跳过本轮`); return { skipped: true }; }
  try { return fn(); } finally { l.release(); }
}
function setHealth(task, outcome, message, extra = {}) {
  const file = path.join(STATE, "health", task + ".json");
  const prev = readJson(file, {});
  const rec = {
    task, outcome, message,
    at: new Date().toISOString(), atBJ: bj(),
    lastOkAt: outcome === "ok" ? new Date().toISOString() : prev.lastOkAt || null,
    consecutiveFailures: outcome === "ok" ? 0 : Number(prev.consecutiveFailures || 0) + 1,
    ...extra,
  };
  writeJson(file, rec);
  return rec;
}
function loginStatus() {
  const j = readJson(path.join(EXP, "runtime", "login_status.json"), null);
  if (!j) return { ok: false, reason: "缺少 login_status.json" };
  const ts = typeof j.checkedAt === "number" ? j.checkedAt : Date.parse(j.checkedAt);
  const ageMin = Number.isFinite(ts) ? (Date.now() - ts) / 60000 : Infinity;
  return { ok: j.ok === true && ageMin <= 15, rawOk: j.ok === true, ageMin: +ageMin.toFixed(1), at: j.checkedAt };
}
function sharpSummaries() {
  const dir = path.join(EXP, "eval_logs");
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^sharp_\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort(); } catch { return out; }
  for (const f of files) {
    for (const line of readText(path.join(dir, f)).split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        if (j.type === "summary") out.push({ ...j, file: f });
      } catch {}
    }
  }
  return out;
}
function latestQuota() {
  const ss = sharpSummaries().filter((s) => Number.isFinite(s.creditsRemaining));
  const last = ss.at(-1);
  const probe = readJson(path.join(STATE, "quota_probe.json"), null);
  const cands = [];
  if (last) cands.push({ remaining: last.creditsRemaining, at: last.at, source: "sharp 扫描日志" });
  if (probe && Number.isFinite(probe.remaining)) cands.push({ remaining: probe.remaining, at: probe.at, source: "0 扣点实时探测" });
  cands.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0));
  const best = cands[0];
  return best ? { ...best, atBJ: best.at ? bj(Date.parse(best.at)) : null } : { remaining: null, at: null, source: "无记录" };
}
function todayCreditsUsed() {
  const day = bjDate();
  let used = 0;
  for (const s of sharpSummaries()) {
    if (!s.at || bjDate(Date.parse(s.at)) !== day) continue;
    used += Number(s.creditsUsed || 0);
  }
  return used;
}
function avgCreditPerRun() {
  const paid = sharpSummaries().filter((s) => Number(s.creditsUsed) > 0);
  if (!paid.length) return null;
  const last = paid.slice(-20);
  return +(last.reduce((a, s) => a + Number(s.creditsUsed || 0), 0) / last.length).toFixed(2);
}
function avgDailyCredits(days = 7) {
  const map = {};
  for (const s of sharpSummaries()) {
    if (!s.at) continue;
    const d = bjDate(Date.parse(s.at));
    map[d] = (map[d] || 0) + Number(s.creditsUsed || 0);
  }
  const keys = Object.keys(map).sort().slice(-days);
  if (!keys.length) return null;
  return +(keys.reduce((a, k) => a + map[k], 0) / keys.length).toFixed(2);
}
function quotaPlan(remaining, avgDailyUsed, avgCostPerRun = 1) {
  if (!Number.isFinite(remaining)) return { known: false };
  const reserve = Math.max(5, Math.ceil(remaining * 0.2));
  const usable = Math.max(0, remaining - reserve);
  const avg = Number.isFinite(avgDailyUsed) && avgDailyUsed > 0 ? avgDailyUsed : 1;
  const cost = Number.isFinite(avgCostPerRun) && avgCostPerRun > 0 ? avgCostPerRun : 1;
  const projectedDays = +(remaining / avg).toFixed(1);
  const horizonDays = 30;
  const dailyCreditBudget = +(usable / horizonDays).toFixed(2);
  const maxPaidRunsPerDay = Math.max(0, Math.min(4, Math.floor(dailyCreditBudget / cost)));
  const stopPaidRequests = remaining < 15 || usable < 5;
  return {
    known: true, remaining, reserve, usable, avgDailyUsed: +avg.toFixed(2), avgCostPerRun: cost,
    projectedDays, horizonDays, dailyCreditBudget, maxPaidRunsPerDay, stopPaidRequests,
  };
}
function probeOddsApiQuota() {
  let key = process.env.ODDS_API_KEY || "";
  if (!key) {
    const c = readJson(path.join(EXP, "runtime", "sharp_api_credentials.json"), {});
    key = c.oddsApiKey || c.apiKey || "";
  }
  if (!key) return Promise.resolve({ ok: false, reason: "未配置 Odds API 凭据" });
  return new Promise((resolve) => {
    const req = https.get(`https://api.the-odds-api.com/v4/sports/?apiKey=${encodeURIComponent(key)}`, { timeout: 15000 }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => {
        const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
        const out = {
          ok: res.statusCode === 200,
          status: res.statusCode,
          remaining: num(res.headers["x-requests-remaining"]),
          used: num(res.headers["x-requests-used"]),
          lastCost: num(res.headers["x-requests-last"]),
          reason: res.statusCode === 200 ? null : `HTTP ${res.statusCode}`,
        };
        if (Number.isFinite(out.remaining)) writeJson(path.join(STATE, "quota_probe.json"), { remaining: out.remaining, used: out.used, lastCost: out.lastCost, at: new Date().toISOString(), source: "0 扣点探测（/v4/sports）" });
        resolve(out);
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ ok: false, reason: e.message }));
  });
}
function kms(date, time) {
  if (!date || !time) return NaN;
  return Date.parse(`${date}T${String(time).slice(0, 8)}+08:00`);
}
function normTeam(s) {
  return String(s || "").toLowerCase().replace(/[\s\-_.·]/g, "");
}
function loadEvents() {
  const events = [];
  const seen = new Set();
  const add = (e) => {
    if (!e || !Number.isFinite(e.kickoffMs) || !e.home || !e.away) return;
    const key = `${e.sport}|${normTeam(e.home)}|${normTeam(e.away)}|${Math.round(e.kickoffMs / 60000)}`;
    if (seen.has(key)) return;
    seen.add(key);
    events.push({ ...e, key });
  };
  // 1) 竞彩今日文件（足球）
  const todayDir = path.join(REPO, "data", "today");
  let todayFiles = [];
  try { todayFiles = fs.readdirSync(todayDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort(); } catch {}
  for (const f of todayFiles.slice(-2)) {
    const j = readJson(path.join(todayDir, f), {});
    for (const m of j.matches || []) {
      add({ sport: "football", source: "data/today", mid: String(m.matchId || ""), league: m.league || "", home: m.home, away: m.away, kickoffMs: kms(m.matchDate, m.matchTime) });
    }
  }
  // 2) Football-Data fixtures（UTC 时间）
  const fx = path.join(REPO, "data", "free_sources", "football_data_fixtures.jsonl");
  for (const line of readText(fx).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      const tp = r.timeUtc && /^\d{2}:\d{2}/.test(r.timeUtc) ? r.timeUtc : "15:00";
      add({ sport: "football", source: "football-data-fixtures", mid: "", league: r.leagueCode || "", home: r.home, away: r.away, kickoffMs: Date.parse(`${r.date}T${tp}:00Z`) });
    } catch {}
  }
  // 3) 竞彩篮球最新盘口
  const bb = readJson(path.join(REPO, "data", "odds", "_latest", "basketball_all.json"), {});
  for (const blk of bb?.value?.matchInfoList || []) {
    for (const m of blk.subMatchList || []) {
      add({ sport: "nba", source: "data/odds/_latest", mid: String(m.matchId || ""), league: m.leagueAbbName || "", home: m.homeTeamAbbName, away: m.awayTeamAbbName, kickoffMs: kms(m.matchDate, m.matchTime) });
    }
  }
  return events;
}
function tail(text, n = 400) {
  const s = String(text || "").trim();
  return s.length > n ? s.slice(-n) : s;
}

module.exports = {
  REPO, AUTO, EXP, STATE, LOGS, REPORTS, DATA, MODELS, BJ, PYTHON,
  bj, bjDate, readJson, readText, exists, atomicWrite, writeJson, appendJsonl, log, mask, run,
  acquireLock, withLock, setHealth, loginStatus, sharpSummaries, latestQuota, todayCreditsUsed, avgCreditPerRun, avgDailyCredits,
  quotaPlan, probeOddsApiQuota, kms, normTeam, loadEvents, tail,
};
