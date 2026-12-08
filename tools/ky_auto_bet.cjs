/**
 * ky_auto_bet.cjs — 自动扫盘 + 用盘口算 EV + 按风控下单（纯接口，Fail-Closed）
 *
 * 安全红线：
 *  - 默认只读扫描（--dry）；真实下单必须由调用方显式传入 ALLOW_LIVE_BET=YES_I_CONFIRM
 *  - 足球残差模型未 verified=true 时默认拒绝真实下单（除非显式 ALLOW_UNVERIFIED_MODEL=YES_I_UNDERSTAND）
 *
 * 用法:
 *   node tools/ky_auto_bet.cjs --dry
 *   ALLOW_LIVE_BET=YES_I_CONFIRM node tools/ky_auto_bet.cjs
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const https = require("node:https");
const zlib = require("node:zlib");
const auth = require("./ky_api_auth.cjs");
const { calcSettledPnl } = require("./ky_settle_ledger.cjs");

const ROOT = path.resolve(__dirname, "..");
const EXP = path.join(ROOT, "data", "experiment_survival_100");
const LEDGER = path.join(EXP, "ledger_user_orders.json");
const RISK = path.join(EXP, "risk_config.json");
const MODEL_FOOTBALL = path.join(EXP, "model", "football_residual_v1.json");
const LOG = path.join(EXP, "runtime", "auto_bet.log");
const AMOUNT = 10;
const MAX_OPEN_SELF = 20; // 自设上限，低于 risk_config 的 30
const DRY = process.argv.includes("--dry");
const BJ_OFFSET = 8 * 3600e3;
const HTTP_TIMEOUT_MS = 15000;

const bjDate = (ms = Date.now()) => new Date(ms + BJ_OFFSET).toISOString().slice(0, 10);

function log(msg) {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  const ts = new Date(Date.now() + BJ_OFFSET).toISOString().replace("T", " ").slice(0, 19);
  fs.appendFileSync(LOG, `${ts} ${msg}\n`, "utf8");
  console.log(msg);
}
function readJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return dflt; } }

function httpsGet(u, headers) {
  return new Promise((res, rej) => {
    const r = https.get(u, { headers, rejectUnauthorized: false, timeout: HTTP_TIMEOUT_MS }, (rr) => {
      let d = ""; rr.on("data", (x) => d += x); rr.on("end", () => res(d));
    });
    r.on("timeout", () => r.destroy(new Error("GET timeout")));
    r.on("error", rej);
  });
}

function httpsPost(u, headers, bodyObj) {
  return new Promise((res, rej) => {
    const d = JSON.stringify(bodyObj);
    const r = https.request(u, {
      method: "POST",
      rejectUnauthorized: false,
      timeout: HTTP_TIMEOUT_MS,
      headers: { ...headers, "content-type": "application/json", "Content-Length": Buffer.byteLength(d) },
    }, (rr) => {
      let s = ""; rr.on("data", (x) => s += x); rr.on("end", () => res(s));
    });
    r.on("timeout", () => r.destroy(new Error("POST timeout")));
    r.on("error", rej);
    r.write(d);
    r.end();
  });
}

async function balance() {
  const c = auth.load();
  const t = c && c.templates && (c.templates.getMatchBaseInfoByOddsPB || c.templates.getOriginalDataPB);
  if (!t || !t.url) return null;
  const u = new URL(t.url).origin + "/yewu12/user/amount?t=" + Date.now();
  try {
    const raw = await httpsGet(u, t.headers);
    return Number(JSON.parse(raw).data.amount);
  } catch {
    return null;
  }
}

function scan() {
  const out = cp.execFileSync(process.execPath, [path.join(__dirname, "ky_ev_scan.cjs"), "6", "0.03"], { timeout: 280000, encoding: "utf8" });
  const rows = [];
  for (const line of out.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try { rows.push(JSON.parse(s)); } catch {}
  }
  return rows;
}

/** 自动结算：拉订单列表，把在途单的 betResult 写回账本，释放敞口（纯 async，无 child_process 拼接） */
async function reconcile(ledger) {
  const c = auth.load();
  const t = c && c.templates && (c.templates.getMatchBaseInfoByOddsPB || c.templates.getOriginalDataPB);
  if (!t || !t.url) return ledger;
  let uid;
  try { uid = auth.getUserId(c); } catch { return ledger; }
  const origin = new URL(t.url).origin;
  const body = { orderTypeFilter: 0, orderBy: 0, timeType: 0, orderStatus: 0, selected: 0, enablePreSettle: 0, userId: uid, page: 1, size: 50 };
  let records = [];
  try {
    const raw = await httpsPost(origin + "/yewurecord/order/betRecord/getOrderListPB?t=" + Date.now(), t.headers, body);
    const j = JSON.parse(raw);
    let x = j.data;
    if (typeof x === "string" && x.startsWith("H4sI")) {
      x = JSON.parse(zlib.gunzipSync(Buffer.from(x, "base64")).toString("utf8"));
    }
    records = (x && x.records) || [];
  } catch { return ledger; }
  if (!Array.isArray(records) || !records.length) return ledger;
  let changed = false;
  for (const e of ledger) {
    if (e.status !== "open") continue;
    const rec = records.find((r) => String(r.orderNo) === String(e.orderNo || e.betNo) || (r.detailList || []).some((d) => String(d.betNo) === String(e.betNo)));
    if (!rec) continue;
    const d = (rec.detailList || [])[0] || {};
    const br = Number(d.betResult);
    if (!br || String(rec.orderStatus) === "0") continue;
    e.status = "settled";
    e.result = br;
    e.settledAt = new Date().toISOString();
    e.pnl = calcSettledPnl(e.amount, e.odds, br, d.backAmount ?? rec.backAmount);
    changed = true;
  }
  if (changed) auth.atomicWrite(LEDGER, JSON.stringify(ledger, null, 2));
  return ledger;
}

(async () => {
  const risk = readJson(RISK, null);
  if (!risk) { log("DENY risk_config missing"); process.exit(1); }
  const bal = await balance();
  if (!Number.isFinite(bal)) { log("DENY balance unreadable"); process.exit(1); }
  let ledger = Array.isArray(readJson(LEDGER, [])) ? readJson(LEDGER, []) : [];
  ledger = await reconcile(ledger);
  const today = bjDate();
  const open = ledger.filter((x) => x.status === "open");
  const openRisk = open.reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const dailyStake = ledger
    .filter((x) => {
      const ts = x.at || x.placedAt || "";
      const d = typeof ts === "string" && ts.length >= 10 ? (ts.includes("T") ? bjDate(Date.parse(ts)) : ts.slice(0, 10)) : "";
      return d === today;
    })
    .reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const realizedPnl = ledger.reduce((s, x) => s + (Number(x.pnl) || 0), 0);
  const realizedLoss = Math.max(0, -realizedPnl);

  if (openRisk + AMOUNT > MAX_OPEN_SELF) { log(`SKIP openRisk=${openRisk} >= self ${MAX_OPEN_SELF}`); process.exit(0); }
  if (bal < AMOUNT) { log(`SKIP balance=${bal}`); process.exit(0); }
  if (dailyStake + AMOUNT > Number(risk.dailyMaxRisk)) { log(`SKIP daily=${dailyStake}`); process.exit(0); }
  if (realizedLoss + openRisk + AMOUNT > Number(risk.experimentMaxLoss)) { log(`SKIP cumulative`); process.exit(0); }

  let rows;
  try { rows = scan(); } catch (e) { log("SCAN_FAIL " + String(e.message).slice(0, 120)); process.exit(1); }
  const seen = new Set(open.map((x) => String(x.mid || "")));
  const cands = rows.filter((r) => {
    if (!(r.ev >= 3)) return false;
    if (!(r.odds >= 1.5 && r.odds <= 3.0)) return false;
    if (!Number.isFinite(r.line)) return false;
    if (seen.has(String(r.mid))) return false;
    const k = Date.parse(String(r.kickoff).replace(" ", "T") + ":00+08:00");
    return Number.isFinite(k) && k > Date.now() + 15 * 60000;
  });
  if (!cands.length) { log("NO_SIGNAL"); process.exit(0); }
  cands.sort((a, b) => b.ev - a.ev);
  const pick = cands[0];
  log(`PICK mid=${pick.mid} ${pick.home} vs ${pick.away} ${pick.side}${pick.line}@${pick.odds} ev=${pick.ev}%`);

  if (DRY) { log("DRY no bet"); process.exit(0); }
  if (process.env.ALLOW_LIVE_BET !== "YES_I_CONFIRM") {
    log("LOCKED real bet requires explicit ALLOW_LIVE_BET=YES_I_CONFIRM");
    process.exit(0);
  }
  const model = readJson(MODEL_FOOTBALL, null);
  const modelVerified = !!(model && model.verified === true && model.oosBeatsBaseline === true);
  if (!modelVerified && process.env.ALLOW_UNVERIFIED_MODEL !== "YES_I_UNDERSTAND") {
    log("LOCKED model not verified=true (set ALLOW_UNVERIFIED_MODEL=YES_I_UNDERSTAND to override)");
    process.exit(0);
  }

  const ot = pick.side === "主" ? "1" : "2";
  const args = [path.join(__dirname, "ky_bet_live.cjs"), String(pick.mid), "4", ot, String(AMOUNT), String(pick.odds), String(pick.line)];
  let out;
  try {
    out = cp.execFileSync(process.execPath, args, {
      timeout: 120000, encoding: "utf8",
      env: process.env,
    });
  } catch (e) {
    log("BET_FAIL " + String(e.stdout || e.message).slice(0, 240));
    process.exit(1);
  }
  let res = null;
  try { res = JSON.parse(out); } catch {}
  if (!res || !res.submitted) { log("BET_NOT_SUBMITTED " + String(out).slice(0, 200)); process.exit(1); }
  const d = (res.receipt && res.receipt.orderDetailRespList && res.receipt.orderDetailRespList[0]) || {};
  const entry = {
    betNo: d.orderNo || null,
    at: new Date().toISOString(),
    mid: String(pick.mid), event: pick.home + " vs " + pick.away, league: pick.league,
    market: "全场让球", side: d.playOptionName || `${pick.side}${pick.line}`,
    line: Number(pick.line), odds: Number(d.oddsValues || pick.odds),
    amount: AMOUNT, maxWin: (Number(d.maxWinMoney || 0) / 100) || (AMOUNT * pick.odds - AMOUNT),
    status: "open", pnl: null, result: null,
    basis: { model: modelVerified ? "football_residual_v1" : "poisson-fit-to-1x2", verified: modelVerified, evPct: pick.ev },
  };
  ledger.push(entry);
  auth.atomicWrite(LEDGER, JSON.stringify(ledger, null, 2));
  log(`BET_OK betNo=${entry.betNo} ${entry.event} ${entry.side}@${entry.odds} amount=${AMOUNT}`);
})().catch((e) => { log("FATAL " + String(e.message).slice(0, 160)); process.exit(1); });
