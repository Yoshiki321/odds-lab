/**
 * ky_capture_full.cjs — 已登录页面导航到体育主页，捕获 getOriginalDataPB 等接口头（不 reload）
 * 用法: node tools/ky_capture_full.cjs
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const CRED = path.join(ROOT, "data", "experiment_survival_100", "runtime", "api_credentials.json");
const CDP = "http://127.0.0.1:9333";
const TARGETS = ["getOriginalDataPB", "structureMatchBaseInfoByMidsPB", "getMatchBaseInfoByOddsPB", "countUnsettleTickets", "getOrderListPB"];
const safeHeaders = (h) => {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (/^(host|content-length|accept-encoding|connection|origin|referer|user-agent|cookie)$/i.test(k) || /^sec-/i.test(k)) continue;
    out[k] = v;
  }
  return out;
};

(async () => {
  const b = await chromium.connectOverCDP(CDP, { timeout: 20000 });
  const ctx = b.contexts()[0];
  const page = ctx.pages().find((p) => p.url().includes("w7spda")) || ctx.pages()[0];
  const tpl = {};
  page.on("request", (r) => {
    const u = r.url();
    for (const k of TARGETS) {
      if (tpl[k] || !u.includes(k)) continue;
      tpl[k] = { url: u, method: r.method(), headers: safeHeaders(r.headers()), post: r.postData() };
    }
  });
  console.log("before=" + page.url());
  await page.goto("https://www.w7spda.vip:6501/game/sport", { waitUntil: "domcontentloaded", timeout: 30000 }).catch((e) => console.log("goto " + e.message.slice(0, 80)));
  for (let i = 0; i < 25; i++) {
    await page.waitForTimeout(1000);
    if (tpl.getOriginalDataPB) break;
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
  fs.mkdirSync(path.dirname(CRED), { recursive: true });
  fs.writeFileSync(CRED, JSON.stringify({ savedAt: new Date().toISOString(), templates: tpl }, null, 2), { mode: 0o600, encoding: "utf8" });
  console.log(JSON.stringify({ ok: true, endpoints: keys }));
  process.exit(0);
})().catch((e) => { console.error("ERR " + e.message.slice(0, 160)); process.exit(1); });
