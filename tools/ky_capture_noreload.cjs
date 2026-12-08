/**
 * ky_capture_noreload.cjs — 不重载页面，从正在运行的已登录页面捕获请求头并原子合并落盘
 * 用法: node tools/ky_capture_noreload.cjs
 * 只在用户已登录且页面活跃时使用；不 reload、不提交任何表单。
 */
"use strict";
const { chromium } = require("playwright");
const auth = require("./ky_api_auth.cjs");

const CDP = "http://127.0.0.1:9333";
const TARGETS = ["getOriginalDataPB", "structureMatchBaseInfoByMidsPB", "getMatchBaseInfoByOddsPB", "countUnsettleTickets", "getOrderListPB"];

(async () => {
  const b = await chromium.connectOverCDP(CDP, { timeout: 30000 });
  const ctx = b.contexts()[0];
  const page = ctx && (ctx.pages().find((p) => p.url().includes("w7spda") && p.url().includes("/game")) || ctx.pages()[0]);
  if (!page) { console.log(JSON.stringify({ ok: false, reason: "未找到已打开的浏览器标签页" })); process.exit(1); }
  console.log("page=" + page.url());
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

  // 等待页面自然轮询；不足时点击一个安全的文本元素触发比赛详情
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(1000);
    if (tpl.getOriginalDataPB && tpl.getMatchBaseInfoByOddsPB) break;
    if (i === 5 || i === 12 || i === 20) {
      await page.evaluate(() => {
        const bad = /投注|下注|确认|提交|充值|提现|存款|取款|转账|退出|登出/;
        const cands = [...document.querySelectorAll("div,span,a,li,td")].filter((e) => {
          const t = (e.innerText || "").trim();
          return e.children.length === 0 && t.length > 1 && t.length < 20 && !bad.test(t) && /[\u4e00-\u9fa5]/.test(t);
        });
        const el = cands.find((e) => /滚球|今日|早盘|vs|主|客/.test(e.innerText)) || cands[0];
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
