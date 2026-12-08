/**
 * ky_settle_ledger.cjs — 用平台订单列表结算本地账本（只更新已结算单）
 * 用法: node tools/ky_settle_ledger.cjs
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const zlib = require("node:zlib");

const ROOT = path.resolve(__dirname, "..");
const EXP = path.join(ROOT, "data", "experiment_survival_100");
const LEDGER = path.join(EXP, "ledger_user_orders.json");
const CRED = path.join(EXP, "runtime", "api_credentials.json");

const c = JSON.parse(fs.readFileSync(CRED, "utf8"));
const t = c.templates.getMatchBaseInfoByOddsPB;
const origin = new URL(t.url).origin;
const unwrap = (x) => {
  const j = JSON.parse(x);
  if (typeof j.data === "string" && j.data.startsWith("H4sI")) return JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8"));
  return j;
};
function post(u, b) {
  return new Promise((res, rej) => {
    const d = JSON.stringify(b);
    const r = https.request(u, { method: "POST", rejectUnauthorized: false, headers: { ...t.headers, "content-type": "application/json", "Content-Length": Buffer.byteLength(d) } }, (rr) => {
      let s = ""; rr.on("data", (x) => s += x); rr.on("end", () => res(s));
    });
    r.on("error", rej); r.write(d); r.end();
  });
}
function get(u) {
  return new Promise((res, rej) => {
    https.get(u, { headers: t.headers, rejectUnauthorized: false }, (r) => { let d = ""; r.on("data", (x) => d += x); r.on("end", () => res(d)); }).on("error", rej);
  });
}

(async () => {
  const body = { orderTypeFilter: 0, orderBy: 0, timeType: 0, orderStatus: 0, selected: 0, enablePreSettle: 0, userId: "534989530547739322", page: 1, size: 50 };
  const raw = await post(origin + "/yewurecord/order/betRecord/getOrderListPB?t=" + Date.now(), body);
  const j = JSON.parse(raw);
  if (j.code !== "0000000") { console.log(JSON.stringify({ ok: false, code: j.code, msg: j.msg })); process.exit(1); }
  const d = unwrap(raw);
  const recs = (d && d.records) || [];
  const L = JSON.parse(fs.readFileSync(LEDGER, "utf8"));
  let changed = 0;
  for (const e of L) {
    if (e.status !== "open") continue;
    const rec = recs.find((r) => String(r.orderNo) === String(e.betNo) || (r.detailList || []).some((x) => String(x.betNo) === String(e.betNo)));
    if (!rec) continue;
    const x = (rec.detailList || [])[0] || {};
    const br = Number(x.betResult);
    if (!br || String(rec.orderStatus) === "0") continue;
    e.status = "settled"; e.result = br; e.settledAt = new Date().toISOString();
    const amt = Number(e.amount), odds = Number(e.odds);
    if (br === 4) e.pnl = +(amt * (odds - 1)).toFixed(2);
    else if (br === 3) e.pnl = -amt;
    else if (br === 5) e.pnl = +(amt * (odds - 1) / 2).toFixed(2);
    else if (br === 6) e.pnl = -amt / 2;
    else e.pnl = null;
    changed++;
    console.log(`settled ${e.betNo} ${e.event} result=${br} pnl=${e.pnl}`);
  }
  if (changed) fs.writeFileSync(LEDGER, JSON.stringify(L, null, 2), "utf8");
  const bal = JSON.parse(await get(origin + "/yewu12/user/amount?t=" + Date.now()));
  const open = L.filter((x) => x.status === "open");
  console.log(JSON.stringify({ ok: true, settled: changed, balance: bal.data && bal.data.amount, open: open.length, openRisk: open.reduce((s, x) => s + Number(x.amount), 0) }, null, 1));
})().catch((e) => { console.error("ERR " + e.message); process.exit(1); });
