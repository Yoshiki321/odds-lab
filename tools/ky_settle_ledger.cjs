/**
 * ky_settle_ledger.cjs — 用平台订单列表结算本地账本（只更新已结算单）
 * 用法: node tools/ky_settle_ledger.cjs
 */
"use strict";
const https = require("node:https");
const zlib = require("node:zlib");
const auth = require("./ky_api_auth.cjs");

const { readBook, updateBook, reconcileRows } = require("./order_ledger.cjs");
const HTTP_TIMEOUT_MS = 15000;

const unwrap = (x) => {
  const j = JSON.parse(x);
  if (typeof j.data === "string" && j.data.startsWith("H4sI")) return JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8"));
  return j;
};

/**
 * 纯函数：根据平台结算码与官方派彩计算净盈亏（单位：元）
 * betResult: 2=走水, 3=输, 4=赢, 5=赢半, 6=输半, 7/8=取消/退本
 */
function calcSettledPnl(amt, odds, betResult, backAmount) {
  const stake = Number(amt);
  const o = Number(odds);
  const br = Number(betResult);
  if (!Number.isFinite(stake) || stake <= 0 || !Number.isFinite(br)) return null;
  if (backAmount !== null && backAmount !== undefined && backAmount !== "" && Number.isFinite(Number(backAmount))) {
    const back = Number(backAmount);
    if (back > 0 || br === 3) return +(back - stake).toFixed(2);
  }
  if (br === 4) return Number.isFinite(o) && o > 1 ? +(stake * (o - 1)).toFixed(2) : null;
  if (br === 3) return +(-stake).toFixed(2);
  if (br === 5) return Number.isFinite(o) && o > 1 ? +(stake * (o - 1) / 2).toFixed(2) : null;
  if (br === 6) return +(-stake / 2).toFixed(2);
  if (br === 2 || br === 7 || br === 8) return 0;
  return null;
}

const ALLOW_INSECURE_TLS = process.env.KY_ALLOW_INSECURE_TLS === "1";

function post(u, headers, b) {
  return new Promise((res, rej) => {
    const d = JSON.stringify(b);
    const r = https.request(u, {
      method: "POST",
      rejectUnauthorized: !ALLOW_INSECURE_TLS,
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

function get(u, headers) {
  return new Promise((res, rej) => {
    const r = https.get(u, { headers, rejectUnauthorized: !ALLOW_INSECURE_TLS, timeout: HTTP_TIMEOUT_MS }, (rr) => {
      let d = ""; rr.on("data", (x) => d += x); rr.on("end", () => res(d));
    });
    r.on("timeout", () => r.destroy(new Error("GET timeout")));
    r.on("error", rej);
  });
}

async function main() {
  const c = auth.load();
  if (!c || !c.templates) throw new Error("无可用凭据模板");
  const t = c.templates.getMatchBaseInfoByOddsPB || c.templates.getOriginalDataPB || c.templates.getOrderListPB;
  if (!t || !t.url) throw new Error("凭据缺少可用接口模板");
  const origin = new URL(t.url).origin;
  const uid = auth.getUserId(c);

  // 平台已结算订单查询：orderStatus=2（已结算），timeType 1/2 覆盖今日与历史；orderStatus=0/timeType=0 会返回空列表导致永不结算
  const recs = [];
  const seenOrders = new Set();
  let okQueries = 0;
  for (const timeType of [1, 2]) {
    for (let page = 1; page <= 5; page++) {
      const body = { orderTypeFilter: 0, orderBy: 0, timeType, orderStatus: 2, selected: 0, enablePreSettle: 0, userId: uid, page, size: 50 };
      const raw = await post(origin + "/yewurecord/order/betRecord/getOrderListPB?t=" + Date.now(), t.headers, body);
      const j = JSON.parse(raw);
      if (j.code !== "0000000") {
        if (page === 1) break;
        console.log(JSON.stringify({ ok: false, code: j.code, msg: j.msg }));
        process.exit(1);
      }
      okQueries++;
      const d = unwrap(raw);
      const list = d?.records ?? d?.data?.records ?? [];
      for (const r of list) {
        const k = String(r.orderNo || "");
        if (k && seenOrders.has(k)) continue;
        if (k) seenOrders.add(k);
        recs.push(r);
      }
      if (!d || !d.hasNext || list.length < 50) break;
    }
  }
  if (!okQueries) {
    console.log(JSON.stringify({ ok: false, reason: "已结算订单列表查询失败" }));
    process.exit(1);
  }

  const changed = updateBook(rows => reconcileRows(rows, recs, calcSettledPnl));
  const L = readBook().rows;
  const bal = JSON.parse(await get(origin + "/yewu12/user/amount?t=" + Date.now(), t.headers));
  const open = L.filter((x) => x.status === "open");
  console.log(JSON.stringify({ ok: true, settled: changed, balance: bal.data && bal.data.amount, open: open.length, openRisk: open.reduce((s, x) => s + Number(x.amount), 0) }, null, 1));
}

module.exports = { calcSettledPnl };
if (require.main === module) {
  main().catch((e) => { console.error("ERR " + e.message); process.exit(1); });
}
