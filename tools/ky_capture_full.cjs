/**
 * ky_capture_full.cjs — 已登录页面导航到体育主页，捕获 getOriginalDataPB 等接口头并合并原子落盘
 * 用法: node tools/ky_capture_full.cjs
 */
"use strict";
const { chromium } = require("playwright");
const auth = require("./ky_api_auth.cjs");

const CDP = "http://127.0.0.1:9333";
const TARGETS = ["getOriginalDataPB", "structureMatchBaseInfoByMidsPB", "getMatchBaseInfoByOddsPB", "countUnsettleTickets", "getOrderListPB"];

(async () => {
  const b = await chromium.connectOverCDP(CDP, { timeout: 20000 });
  const ctx = b.contexts()[0];
  const page = ctx && (ctx.pages().find((p) => p.url().includes("w7spda")) || ctx.pages()[0]);
  if (!page) { console.log(JSON.stringify({ ok: false, reason: "未找到已打开的浏览器标签页" })); process.exit(1); }
  const tpl = {};
  const onReq = (r) => {
    const u = r.url();
    for (const k of TARGETS) {
      if (tpl[k] || !u.includes(k)) continue;
      tpl[k] = { url: u, method: r.method(), headers: auth.safeHeaders(r.headers()), post: r.postData() };
    }
  };
  page.on("request", onReq);
  for (const f of page.frames()) f.on("request", onReq);
  console.log("before=" + page.url());
  await page.goto("https://www.w7spda.vip:6501/game/sport", { waitUntil: "domcontentloaded", timeout: 30000 }).catch((e) => console.log("goto " + e.message.slice(0, 80)));

  let gotOrigAt = null;
  for (let i = 0; i < 25; i++) {
    await page.waitForTimeout(1000);
    if (tpl.getOriginalDataPB && gotOrigAt === null) gotOrigAt = i;
    // 捕获到主赛程接口后再宽限最多 5 秒，尽量把赔率/订单等关联接口也一起捕齐
    if (tpl.getOriginalDataPB && (tpl.getMatchBaseInfoByOddsPB || i - gotOrigAt >= 5)) break;
    if (i === 8) {
      await page.evaluate(() => {
        const el = [...document.querySelectorAll("div,span,a,li")].find((e) => /体育/.test(e.textContent || "") && e.children.length === 0);
        if (el) el.click();
      }).catch(() => {});
    }
  }
  const keys = Object.keys(tpl);
  console.log("captured=" + JSON.stringify(keys));
  if (!tpl.getOriginalDataPB) { console.log(JSON.stringify({ ok: false, reason: "未捕获 getOriginalDataPB" })); process.exit(1); }
  auth.saveMerged(tpl);
  console.log(JSON.stringify({ ok: true, endpoints: keys }));
  process.exit(0);
})().catch((e) => { console.error("ERR " + e.message.slice(0, 160)); process.exit(1); });
