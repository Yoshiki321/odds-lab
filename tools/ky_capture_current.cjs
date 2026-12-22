/**
 * ky_capture_current.cjs — 在已加载体育子应用里触发赔率请求并抓取凭据（不刷新/不重新进入）
 */
"use strict";
const https = require("node:https");
const zlib = require("node:zlib");
const { chromium } = require("playwright");
const auth = require("./ky_api_auth.cjs");

const unwrap = (x) => {
  const j = JSON.parse(x);
  if (typeof j.data === "string" && j.data.startsWith("H4sI")) return JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8"));
  return j;
};

(async () => {
  const b = await chromium.connectOverCDP("http://127.0.0.1:9333", { timeout: 20000 });
  const ctx = b.contexts()[0];
  const page = ctx && (ctx.pages().find((p) => p.url().includes("w7spda")) || ctx.pages()[0]);
  if (!page) { console.log("no_page"); process.exit(1); }
  const tpl = {};
  const onReq = (r) => {
    const u = r.url();
    if (!tpl.getMatchBaseInfoByOddsPB && u.includes("getMatchBaseInfoByOddsPB")) tpl.getMatchBaseInfoByOddsPB = { url: u, method: r.method(), headers: auth.safeHeaders(r.headers()), post: r.postData() };
    if (!tpl.structureMatchBaseInfoByMidsPB && u.includes("structureMatchBaseInfoByMidsPB")) tpl.structureMatchBaseInfoByMidsPB = { url: u, method: r.method(), headers: auth.safeHeaders(r.headers()), post: r.postData() };
    if (!tpl.getOriginalDataPB && u.includes("getOriginalDataPB")) tpl.getOriginalDataPB = { url: u, method: r.method(), headers: auth.safeHeaders(r.headers()), post: r.postData() };
  };
  page.on("request", onReq);
  for (const f of page.frames()) f.on("request", onReq);

  const frame = page.frames().find((f) => f !== page.mainFrame());
  if (!frame) { console.log("no_iframe"); process.exit(1); }
  // 关闭安全提示（如仍在）
  for (const f of page.frames()) {
    try { await f.getByText("我已了解", { exact: true }).first().click({ timeout: 1500 }); } catch {}
  }

  // 安全点击赛事列表中的非下注元素以触发赔率接口（不再硬编码过期的特定队名）
  for (let i = 0; i < 25 && !tpl.getMatchBaseInfoByOddsPB; i++) {
    await frame.waitForTimeout(1000);
    if (i === 2 || i === 8 || i === 14) {
      await frame.evaluate(() => {
        const bad = /投注|下注|确认|提交|充值|提现|存款|取款|转账|退出|登出/;
        const cands = [...document.querySelectorAll("div,span,a,li,td")].filter((e) => {
          const t = (e.innerText || "").trim();
          return e.children.length === 0 && t.length >= 2 && t.length <= 24 && !bad.test(t) && /[\u4e00-\u9fa5]/.test(t);
        });
        const el = cands.find((e) => /滚球|今日|早盘|足球|篮球/.test(e.innerText)) || cands.find((e) => /vs|主|客|联赛|杯/.test(e.innerText)) || cands[0];
        if (el) el.click();
      }).catch(() => {});
    }
  }
  console.log("captured_odds=" + !!tpl.getMatchBaseInfoByOddsPB);
  if (!tpl.getMatchBaseInfoByOddsPB) process.exit(2);

  const h = tpl.getMatchBaseInfoByOddsPB.headers;
  const origin = new URL(tpl.getMatchBaseInfoByOddsPB.url).origin;
  const url = `${origin}/yewu11/v2/m/getOriginalDataPB?t=${Date.now()}`;
  const raw = await new Promise((res, rej) => {
    const req = https.get(url, { headers: h, rejectUnauthorized: process.env.KY_ALLOW_INSECURE_TLS !== "1", timeout: 15000 }, (r) => {
      let d = ""; r.on("data", (x) => d += x); r.on("end", () => res(d));
    });
    req.on("timeout", () => req.destroy(new Error("GET timeout")));
    req.on("error", rej);
  });
  const j = JSON.parse(raw);
  console.log("derived_code=" + j.code);
  if (j.code === "0000000") {
    const d = unwrap(raw);
    console.log("matchsList=" + ((d && d.matchsList) || []).length);
    tpl.getOriginalDataPB = { url, method: "GET", headers: h, post: null };
    auth.saveMerged(tpl);
    console.log("saved_ok");
  } else process.exit(3);
  process.exit(0);
})().catch((e) => { console.error("ERR " + e.message.slice(0, 160)); process.exit(1); });
