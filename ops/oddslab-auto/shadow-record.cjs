"use strict";
// 影子观察：记录“原始预测信号”，再单独记录资金/风控是否允许。
// 即使余额过低，原始信号仍然落盘，不会被 sizeCandidates 提前吞掉。
// 不写真实账本、不创建订单、不调用任何下单接口。
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "shadow-record";

function argVal(name, dflt) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function parseSignals(stdout) {
  const out = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      const j = JSON.parse(s);
      if (j.mid && Number.isFinite(Number(j.ev))) out.push(j);
    } catch {}
  }
  return out;
}

function paidRunsToday() {
  const seen = new Set();
  for (const s of c.sharpSummaries()) {
    if (!s.at || c.bjDate(Date.parse(s.at)) !== c.bjDate()) continue;
    if (Number(s.creditsUsed || 0) <= 0) continue;
    seen.add(String(s.at).slice(0, 16));
  }
  return seen.size;
}

function fundingView(signals) {
  const risk = c.readJson(path.join(c.EXP, "risk_config.json"), null);
  const out = { riskLoaded: !!risk, singleMin: risk?.singleMin ?? null, cap: null, balance: null, sized: 0, rejected: 0, reasons: {}, errors: [] };
  if (!risk) return out;
  let rows = [];
  try { rows = require(path.join(c.REPO, "tools", "order_ledger.cjs")).readBook().rows; } catch (e) { out.errors.push("账本读取失败: " + e.message); }
  const snap = [...rows].reverse().find((r) => Number.isFinite(Number(r.balanceSnapshot)));
  out.balance = snap ? Number(snap.balanceSnapshot) : null;
  out.cap = Number.isFinite(out.balance) ? Math.floor(out.balance * 0.10) : null;
  if (out.cap != null && out.cap < risk.singleMin) out.reasons["快照单笔上限低于最低额"] = (out.reasons["快照单笔上限低于最低额"] || 0) + 1;
  let exec = null;
  try { exec = require(path.join(c.REPO, "tools", "ky_auto_executor.cjs")); } catch (e) { out.errors.push("执行器加载失败: " + e.message); }
  const metrics = exec ? exec.computeRiskMetrics(rows, undefined, risk?.circuitBreakerResetAt) : null;
  for (const s of signals) {
    if (!exec || !metrics || !Number.isFinite(out.balance)) { out.rejected++; out.reasons["资金/风控不可用"] = (out.reasons["资金/风控不可用"] || 0) + 1; continue; }
    try {
      const sized = exec.sizeCandidates([{ ...s, ev: Number(s.ev), odds: Number(s.odds), line: Number(s.line), kickoffMs: Number(s.kickoffMs) || Date.parse(String(s.kickoff || "").replace(" ", "T") + ":00+08:00") }], { bankroll: out.balance, risk, metrics, maxBetsPerRun: 2 });
      if (sized.length) out.sized++; else { out.rejected++; out.reasons["资金分配拒绝"] = (out.reasons["资金分配拒绝"] || 0) + 1; }
    } catch (e) { out.rejected++; out.reasons["资金分配异常"] = (out.reasons["资金分配异常"] || 0) + 1; }
  }
  return out;
}

async function main() {
  const sharp = process.argv.includes("--sharp");
  const model = process.argv.includes("--model") || !sharp;
  const sport = argVal("--sport", "all");
  const dryRun = process.argv.includes("--dry-run");
  const result = { at: new Date().toISOString(), atBJ: c.bj(), mode: sharp ? "sharp" : "model", sport, signals: 0, skipped: null, quota: null, funding: null };

  const pause = c.readJson(path.join(c.STATE, "PAUSE_REQUEST.json"), null);
  if (!dryRun && pause && pause.active !== false && Array.isArray(pause.tasks) && pause.tasks.includes("shadow-record")) {
    result.skipped = "PAUSE_REQUEST 生效";
    console.log(JSON.stringify(result));
    return 0;
  }

  const login = c.loginStatus();
  if (!login.ok && !dryRun) {
    result.skipped = "登录状态未确认或过期";
    c.writeJson(path.join(c.STATE, "shadow_latest.json"), result);
    c.log(TASK, "warn", result.skipped);
    c.setHealth(TASK, "fail", result.skipped);
    console.log(JSON.stringify(result));
    return 0;
  }

  let quota = null;
  if (sharp) {
    const probe = dryRun ? { ok: false, reason: "dry-run" } : await c.probeOddsApiQuota();
    const last = c.latestQuota();
    const remaining = Number.isFinite(probe.remaining) ? probe.remaining : last.remaining;
    const avgCost = c.avgCreditPerRun();
    const plan = c.quotaPlan(remaining, c.avgDailyCredits() ?? 1, avgCost ?? 1);
    const usedToday = c.todayCreditsUsed();
    quota = { probe, remaining, source: Number.isFinite(probe.remaining) ? "实时(0 扣点探测)" : last.source, plan, paidRunsToday: paidRunsToday(), usedToday, avgCost };
    result.quota = quota;
    const overBudget = plan.known && usedToday + (avgCost ?? 1) > plan.dailyCreditBudget;
    if (!dryRun && (plan.stopPaidRequests || overBudget || quota.paidRunsToday >= 4)) {
      result.skipped = plan.stopPaidRequests
        ? "额度达到保留线，停止付费请求"
        : overBudget
          ? `今日已用 ${usedToday} 点，达到每日预算 ${plan.dailyCreditBudget} 点`
          : "今日付费扫描次数已达硬上限 4 次";
      c.writeJson(path.join(c.STATE, "shadow_latest.json"), result);
      c.log(TASK, "warn", result.skipped, { remaining, usedToday, dailyCreditBudget: plan.dailyCreditBudget, avgCost });
      c.setHealth(TASK, "ok", result.skipped, { quota });
      console.log(JSON.stringify(result));
      return 0;
    }
  }

  const scanner = sharp
    ? [path.join(c.REPO, "tools", "ky_sharp_scan.cjs"), "--sport", sport, "--hours", "12", "--min-ev", "0.01"]
    : sport === "nba"
      ? [path.join(c.REPO, "tools", "ky_nba_scan.cjs"), "12", "0.025", "--all-offers"]
      : [path.join(c.REPO, "tools", "ky_ev_scan.cjs"), "12", "0.03", "--all-offers"];
  if (dryRun) {
    result.scanner = [process.execPath, ...scanner].join(" ");
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  c.log(TASK, "info", `开始 ${sharp ? "跨庄" : "模型"}影子扫描 sport=${sport}`);
  const r = c.run(process.execPath, scanner, { timeout: 300000 });
  const signals = parseSignals(r.stdout);
  result.scannerOk = r.ok;
  result.scannerMs = r.durationMs;
  result.signals = signals.length;

  // 去重：同一 mid+方向+盘口+赔率 24h 内只记一次
  const seenFile = path.join(c.STATE, "shadow_seen.json");
  const seen = c.readJson(seenFile, {});
  const now = Date.now();
  for (const k of Object.keys(seen)) if (now - Number(seen[k] || 0) > 24 * 3600e3) delete seen[k];
  const fresh = [];
  for (const s of signals) {
    const k = [s.strategy || result.mode, s.sport || sport, s.mid, s.side, s.line, s.odds].join("|");
    if (seen[k]) continue;
    seen[k] = now;
    fresh.push(s);
  }
  c.writeJson(seenFile, seen);

  for (const s of fresh) {
    c.appendJsonl(path.join(c.STATE, "shadow_signals.jsonl"), {
      at: new Date().toISOString(), atBJ: c.bj(), kind: "raw_signal",
      strategy: s.strategy || result.mode, sport: s.sport || sport,
      mid: s.mid, league: s.league, home: s.home, away: s.away, kickoff: s.kickoff, kickoffMs: s.kickoffMs,
      side: s.side, line: s.line, rawLine: s.rawLine, odds: s.odds,
      evPct: s.ev, pWin: s.pWin, pPush: s.pPush,
      sharpBook: s.sharpBook, sharpLine: s.sharpLine, sameLine: s.sameLine,
      source: "scanner",
    });
  }
  result.funding = fundingView(fresh);
  c.appendJsonl(path.join(c.STATE, "shadow_signals.jsonl"), {
    at: new Date().toISOString(), atBJ: c.bj(), kind: "funding_gate", mode: result.mode, sport,
    rawSignals: fresh.length, ...result.funding,
  });

  c.writeJson(path.join(c.STATE, "shadow_latest.json"), result);
  if (!r.ok) {
    c.log(TASK, "error", `扫描失败：${c.tail(r.stderr || r.error)}`, { durationMs: r.durationMs });
    c.setHealth(TASK, "fail", "扫描进程失败", { durationMs: r.durationMs });
  } else {
    c.setHealth(TASK, "ok", `原始信号 ${fresh.length} 条；资金可执行 ${result.funding?.sized ?? 0} 条`, { quota });
  }
  console.log(JSON.stringify(result));
  return r.ok ? 0 : 1;
}

if (require.main === module) main().then((code) => (process.exitCode = code)).catch((e) => { console.error("ERR " + e.message); process.exit(1); });
module.exports = { parseSignals, paidRunsToday, fundingView, main };
