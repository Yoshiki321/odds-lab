"use strict";
// 小额试水报单建议（只读，绝不自动提交订单）：
// 依据用户 2026-12-28 明确授权的小额试水规则，基于 ky_sharp_scan.cjs 当日真实评估报价
// 生成 5 元/单的候选建议，逐单等待用户独立人工确认后由用户自行提交。
// 不改变任何模型 verified、不放宽样本外验证门禁、不调用交易接口、不读取凭据。
const fs = require("node:fs");
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "trial-order";
const CFG_FILE = path.join(c.EXP, "trial_config.json");
const EVAL_DIR = path.join(c.EXP, "eval_logs");
const OUT_FILE = path.join(c.STATE, "trial_proposal_latest.json");
const LOGIN_FILE = path.join(c.EXP, "runtime", "login_status.json");

function parseKickoffBJ(s) {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(String(s || ""))) return NaN;
  return Date.parse(String(s).slice(0, 16).replace(" ", "T") + ":00+08:00");
}
function parseTime(s) {
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(String(s))) return parseKickoffBJ(s);
  return Date.parse(s);
}

function readEdges(now, maxAgeMs = 8 * 3600e3) {
  let files = [];
  try {
    files = fs.readdirSync(EVAL_DIR)
      .filter((f) => /^sharp_\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort()
      .slice(-2);
  } catch { return []; }
  const rows = [];
  const seen = new Set();
  for (const f of files) {
    for (const line of c.readText(path.join(EVAL_DIR, f)).split(/\r?\n/)) {
      if (!line.trim()) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (j.type !== "edge" || j.sameLine !== true) continue;
      const atMs = Date.parse(j.at);
      const kickoffMs = parseKickoffBJ(j.kickoff);
      const odds = Number(j.odds), lineVal = Number(j.line), evPct = Number(j.evPct);
      if (!Number.isFinite(atMs) || atMs > now || now - atMs > maxAgeMs) continue;
      if (!Number.isFinite(kickoffMs) || !(now < kickoffMs) || kickoffMs - now > 8 * 3600e3) continue;
      if (!(odds > 1 && odds < 1000) || !Number.isFinite(lineVal) || !Number.isFinite(evPct) || evPct < -10) continue;
      if (!["主", "客"].includes(j.side) || !j.mid) continue;
      const key = `${j.mid}|${j.side}|${lineVal}|${odds}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        mid: String(j.mid), home: j.home, away: j.away, league: j.league,
        market: String(j.method || "").includes("ah") ? "ah" : "1x2",
        side: j.side, line: lineVal, odds, evPct, sharpBook: j.sharpBook || null,
        scannedAt: j.at, kickoffMs, kickoffBJ: c.bj(kickoffMs),
      });
    }
  }
  return rows;
}

/** 纯函数：按当日真实扫描报价排序、预算与单注上限生成候选建议（不含任何提交动作） */
function selectProposals(rows, cfg, now, todayStake = 0, openCount = 0) {
  if (!cfg || cfg.active !== true || cfg.autoSubmit !== false || cfg.requireManualConfirm !== true) {
    return { ok: false, reason: "试水配置未激活或缺少人工确认约束", proposals: [] };
  }
  if (openCount >= (cfg.maxOpenTrialOrders || 1)) {
    return { ok: true, reason: "已有在途试水单，先结算再报下一单", proposals: [] };
  }
  const remaining = Number(cfg.dailyMaxStake) - Number(todayStake || 0);
  const minStake = Number(cfg.singleMin), maxStake = Number(cfg.singleMax);
  if (!(remaining >= minStake)) return { ok: true, reason: "今日试水预算已用尽", proposals: [], remaining: 0 };
  const sorted = rows.slice().sort((a, b) => b.evPct - a.evPct || String(a.kickoffMs).localeCompare(String(b.kickoffMs)));
  const proposals = [];
  let budget = remaining;
  for (const r of sorted) {
    const stake = Math.min(Number(cfg.fixedStake || maxStake), maxStake, Math.max(minStake, budget));
    if (stake < minStake) break;
    proposals.push({
      ...r,
      stake,
      mode: cfg.mode,
      requiresManualConfirm: true,
      autoSubmit: false,
      verifiedEdge: false,
      warning: cfg.warning,
    });
    budget -= stake;
    if (openCount + proposals.length >= (cfg.maxOpenTrialOrders || 1) || budget < minStake) break;
  }
  return { ok: true, reason: proposals.length ? "已生成待人工确认的小额试水建议" : "当前窗口无合规同线报价", remaining: budget, proposals };
}

function ledgerState(today) {
  const { readBook } = require(path.join(c.REPO, "tools", "order_ledger.cjs"));
  const { rows } = readBook();
  const problems = [];
  const seen = new Set();
  for (const r of rows) {
    if (r.betNo && seen.has(r.betNo)) problems.push("重复单号");
    if (r.betNo) seen.add(r.betNo);
    if (r.receiptState === "unknown") problems.push("存在未确认回执");
  }
  const openCount = rows.filter((r) => r.status !== "settled").length;
  let todayStake = 0;
  for (const r of rows) {
    if (r.trial !== true) continue;
    const day = c.bjDate(Date.parse(r.placedAt || r.at || ""));
    if (day === today) todayStake += Number(r.stake || 0);
  }
  return { problems, openCount, todayStake };
}

function main() {
  const cfg = c.readJson(CFG_FILE, null);
  if (!cfg || cfg.active !== true) {
    console.log(JSON.stringify({ ok: false, reason: "小额试水配置未激活" }));
    return 0;
  }
  const now = Date.now();
  const today = c.bjDate();
  const pause = c.readJson(path.join(c.STATE, "PAUSE_REQUEST.json"), null);
  if (pause && pause.active !== false) {
    console.log(JSON.stringify({ ok: false, reason: "暂停标记生效，停止报单建议" }));
    return 0;
  }
  const login = c.readJson(LOGIN_FILE, null);
  const loginAt = parseTime(login && login.checkedAt);
  const loginOk = login && login.ok === true && Number.isFinite(loginAt) && now - loginAt <= 15 * 60e3 && now - loginAt >= -5 * 60e3;
  if (!loginOk) {
    console.log(JSON.stringify({ ok: false, reason: "登录状态未确认或超过 15 分钟，停止报单建议" }));
    return 0;
  }
  const led = ledgerState(today);
  if (led.problems.length || led.openCount > 0) {
    console.log(JSON.stringify({ ok: false, reason: "账本存在在途/异常，先核账", ...led }));
    return 0;
  }
  const edges = readEdges(now);
  const res = selectProposals(edges, cfg, now, led.todayStake, led.openCount);
  const out = {
    at: new Date().toISOString(), atBJ: c.bj(), task: TASK,
    mode: cfg.mode, loginOk: true, ledgerOk: true,
    todayStake: led.todayStake, dailyMaxStake: cfg.dailyMaxStake,
    edgesScanned: edges.length, ...res,
    note: "只读建议：未自动提交任何订单；须用户逐单确认后自行下单并登记，登记时标记 trial=true。",
  };
  c.writeJson(OUT_FILE, out);
  c.log(TASK, "info", `${res.reason}（候选 ${res.proposals.length} 条，扫描报价 ${edges.length} 条）`, { proposals: res.proposals.map((p) => ({ mid: p.mid, stake: p.stake, evPct: p.evPct })) });
  console.log(JSON.stringify(out, null, 2));
  return 0;
}

if (require.main === module) process.exitCode = main();
module.exports = { parseKickoffBJ, readEdges, selectProposals, ledgerState };
