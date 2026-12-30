"use strict";
// 每 30 分钟：检查赛果、待结算记录、账本一致性（只读）。
// 不写真实账本；首页:10/40 分触发。三源对账最多约 2 小时一次以控制账户接口压力。
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "settlement-check";

function readPaper() {
  try {
    const raw = c.readText(path.join(c.EXP, "virtual", "auto_paper_ledger.json")).replace(/^\uFEFF/, "");
    const j = JSON.parse(raw || "[]");
    return Array.isArray(j) ? j : [];
  } catch (e) { return { error: e.message }; }
}

function localChecks() {
  const out = { ledger: null, paper: null, problems: [], warnings: [] };
  try {
    const rows = require(path.join(c.REPO, "tools", "order_ledger.cjs")).readBook().rows;
    const ids = rows.map((r) => String(r.betNo || r.orderNo || "")).filter(Boolean);
    const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
    const open = rows.filter((r) => r.status === "open");
    const unknown = rows.filter((r) => r.receiptState === "unknown");
    const oldOpen = open.filter((r) => Date.now() - Date.parse(r.at || r.placedAt || 0) > 7 * 86400e3);
    out.ledger = {
      rows: rows.length, settled: rows.filter((r) => r.status === "settled").length,
      open: open.length, openRisk: +open.reduce((s, r) => s + Number(r.amount || 0), 0).toFixed(2),
      unknownReceipts: unknown.length, duplicates: [...new Set(dup)].length, openOlderThan7d: oldOpen.length,
      lastBalanceSnapshot: [...rows].reverse().find((r) => Number.isFinite(Number(r.balanceSnapshot)))?.balanceSnapshot ?? null,
    };
    if (dup.length) out.problems.push(`真实账本重复单号 ${[...new Set(dup)].length} 个`);
    if (unknown.length) out.problems.push(`真实账本有 ${unknown.length} 条未确认回执`);
    if (oldOpen.length) out.warnings.push(`${oldOpen.length} 条在途超过 7 天`);
  } catch (e) {
    out.problems.push("真实账本读取失败: " + e.message);
  }
  const paper = readPaper();
  if (paper.error) out.problems.push("模拟账本读取失败: " + paper.error);
  else {
    const ids = paper.map((r) => String(r.betNo || "")).filter(Boolean);
    const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
    const open = paper.filter((r) => r.status === "open");
    out.paper = {
      rows: paper.length, open: open.length,
      settled: paper.filter((r) => r.status === "settled").length,
      pnl: +paper.reduce((s, r) => s + (Number.isFinite(Number(r.pnl)) ? Number(r.pnl) : 0), 0).toFixed(2),
      duplicates: [...new Set(dup)].length,
    };
    if (dup.length) out.problems.push(`模拟账本重复单号 ${[...new Set(dup)].length} 个`);
  }
  return out;
}

function fetchResults() {
  const acts = [];
  const todayDir = path.join(c.REPO, "data", "today");
  let files = [];
  try { files = require("node:fs").readdirSync(todayDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort(); } catch {}
  if (files.length) {
    const day = files.at(-1).slice(0, 10);
    const r = c.run(process.execPath, ["tools/fetch_results.cjs", day], { timeout: 180000 });
    acts.push({ step: "fetch_football_results", day, ok: r.ok, out: c.tail(r.stdout || r.stderr, 300) });
  } else acts.push({ step: "fetch_football_results", ok: false, out: "缺少 data/today 文件" });

  const stFile = path.join(c.STATE, "settlement_state.json");
  const st = c.readJson(stFile, {});
  const yesterday = c.bjDate(Date.now() - 86400e3);
  if (st.lastBasketballFetch !== yesterday) {
    const r = c.run(process.execPath, ["tools/fetch_basketball_results.cjs", yesterday, yesterday], { timeout: 180000 });
    acts.push({ step: "fetch_basketball_results", day: yesterday, ok: r.ok, out: c.tail(r.stdout || r.stderr, 300) });
    if (r.ok) st.lastBasketballFetch = yesterday;
  }
  c.writeJson(stFile, st);
  return acts;
}

function recon(force = false) {
  const stFile = path.join(c.STATE, "settlement_state.json");
  const st = c.readJson(stFile, {});
  const now = Date.now();
  if (!force && now - Number(st.lastReconAttempt || 0) < 60 * 60e3) return { skipped: "距上次对账不足 1 小时" };
  st.lastReconAttempt = now;
  c.writeJson(stFile, st);
  const r = c.run(process.execPath, ["tools/ky_recon.cjs", "--json"], { timeout: 300000 });
  if (!r.ok) return { ok: false, err: c.tail(r.stderr || r.error || r.stdout) };
  const j = c.readJson(path.join(c.EXP, "runtime", "recon.json"), null);
  if (!j) return { ok: false, err: "recon.json 未生成" };
  st.lastReconOk = now;
  c.writeJson(stFile, st);
  return { ok: true, balance: j.balance, unsettledCount: j.unsettledCount, ordersFromApi: j.ordersFromApi, settled: j.settled, netPnlFromOrders: j.netPnlFromOrders, checkedAt: j.checkedAt };
}

function main() {
  const forceRecon = process.argv.includes("--force-recon");
  const lock = c.acquireLock("settlement-check", 25 * 60e3);
  if (!lock) { c.log(TASK, "warn", "上一轮仍在运行，跳过"); return 0; }
  try {
    const login = c.loginStatus();
    const out = { at: new Date().toISOString(), atBJ: c.bj(), login, local: null, results: [], recon: null, alert: null };
    const prevAlert = c.readJson(path.join(c.STATE, "LEDGER_ALERT.json"), null);
    const manual = c.readJson(path.join(c.STATE, "MANUAL_ACTIVITY.json"), null);
    out.local = localChecks();
    if (!login.ok) {
      out.alert = "登录状态未确认，跳过账户接口（本地账本检查已完成）";
      if (out.local.problems.length) out.alert += "；" + out.local.problems.join("; ");
    } else {
      out.results = fetchResults();
      out.recon = recon(forceRecon);
      const snap = out.local.ledger?.lastBalanceSnapshot;
      const mismatches = [];
      if (out.recon?.ok && Number.isFinite(Number(out.recon.balance)) && Number.isFinite(Number(snap)) && Math.abs(Number(out.recon.balance) - Number(snap)) > 0.01) {
        mismatches.push(`余额 ${out.recon.balance} 与账本快照 ${snap} 不一致`);
      }
      if (out.recon?.ok && Number.isFinite(Number(out.recon.unsettledCount)) && Number.isFinite(Number(out.local.ledger?.open)) && Number(out.recon.unsettledCount) !== Number(out.local.ledger.open)) {
        mismatches.push(`平台未结 ${out.recon.unsettledCount} 与账本在途 ${out.local.ledger.open} 不一致`);
      }
      if (mismatches.length) {
        out.reconMismatches = mismatches;
        if (manual?.active === true) {
          // 用户确认其本人人工订单不纳入自动账本、不视为自动化异常；仅记录差异供追溯，不触发告警。
          out.manualOrdersIgnored = { reason: manual.reason || "用户人工订单", since: manual.since || null };
        } else {
          out.alert = mismatches.join("；");
        }
      }
      if (out.local.problems.length) {
        // 本地账本完整性问题不受人工订单豁免，始终告警。
        out.alert = [out.alert, ...out.local.problems].filter(Boolean).join("；");
      }
    }
    // 对账跳过、失败或登录未确认时不得清除上一次仍未解除的账本告警（Fail-Closed）。
    if (prevAlert?.active && prevAlert?.message && !out.recon?.ok) {
      if (!out.alert) out.alert = prevAlert.message;
      else if (!out.alert.includes(prevAlert.message)) out.alert += "；" + prevAlert.message;
      out.alertCarriedForward = true;
    }
    out.alertActive = !!out.alert;
    c.writeJson(path.join(c.STATE, "settlement_latest.json"), out);
    c.writeJson(path.join(c.STATE, "LEDGER_ALERT.json"), { active: out.alertActive, at: out.at, message: out.alert, localProblems: out.local.problems, carriedForward: !!out.alertCarriedForward, manualOrdersIgnored: out.manualOrdersIgnored || null });
    if (out.alertActive) c.log(TASK, "error", "账本/结算告警：" + out.alert);
    else if (out.manualOrdersIgnored) c.log(TASK, "info", `结算检查完成：人工订单差异 ${out.reconMismatches.length} 项已按确认记录，不计为自动化异常`);
    else c.log(TASK, "info", `结算检查完成：账本 ${out.local.ledger?.rows ?? "?"} 条，在途 ${out.local.ledger?.open ?? "?"}，模拟 ${out.local.paper?.rows ?? "?"} 条`);
    c.setHealth(TASK, out.alertActive ? "fail" : "ok", out.alert || "账本与结算检查正常", { alertActive: out.alertActive, recon: out.recon });
    return 0;
  } finally {
    lock.release();
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { localChecks, main };
