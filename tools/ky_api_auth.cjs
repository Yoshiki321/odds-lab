/**
 * ky_api_auth.cjs — 会话凭据持久化（用户 2026-11-19 明确批准修改原“令牌不落盘”规则）
 * - 只在用户授权时保存；文件路径固定、权限收紧到当前用户、Windows 友好原子落盘防半截 JSON
 * - 任何输出/日志都不回显值，只回显字段名与保存时间
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
let chromium = null; try { chromium = require("playwright").chromium; } catch {}

const ROOT = path.resolve(__dirname, "..");
const CRED = path.join(ROOT, "data", "experiment_survival_100", "runtime", "api_credentials.json");
const CDP = "http://127.0.0.1:9333";
const ENDPOINTS = ["getOriginalDataPB", "structureMatchBaseInfoByMidsPB", "getMatchBaseInfoByOddsPB", "countUnsettleTickets", "getOrderListPB", "betOrder/betPB"];

const safeHeaders = (h) => {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (/^(host|content-length|accept-encoding|connection|origin|referer|user-agent|cookie)$/i.test(k) || /^sec-/i.test(k)) continue;
    out[k] = v;
  }
  return out;
};

/** 原子写盘（兼容 Windows EPERM/EBUSY 短暂占用重试，失败时清理临时文件） */
function atomicWrite(fp, content, opts = {}) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", ...opts });
  const maxAttempts = 4;
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      fs.renameSync(tmp, fp);
      return;
    } catch (e) {
      const retryable = e && (e.code === "EPERM" || e.code === "EBUSY" || e.code === "EACCES");
      if (!retryable || i === maxAttempts) {
        try { fs.unlinkSync(tmp); } catch {}
        throw e;
      }
      const until = Date.now() + 25 * i;
      while (Date.now() < until) { /* 短暂同步退避等待并发读句柄释放 */ }
    }
  }
}

function save(obj) {
  atomicWrite(CRED, JSON.stringify(obj, null, 2), { mode: 0o600 });
  return CRED;
}

function load() {
  try { return JSON.parse(fs.readFileSync(CRED, "utf8")); } catch { return null; }
}

function loaded() { return fs.existsSync(CRED); }

/** 合并写入新捕获的接口模板，避免覆盖已有的其他接口模板（如 getOrderListPB） */
function saveMerged(newTemplates, extraMeta = {}) {
  const prev = load() || {};
  const mergedTemplates = { ...(prev.templates || {}), ...(newTemplates || {}) };
  const payload = {
    ...prev,
    ...extraMeta,
    savedAt: new Date().toISOString(),
    templates: mergedTemplates,
  };
  return save(payload);
}

/**
 * 解析平台 userId（禁止硬编码入库）：
 * 优先级：环境变量 KY_USER_ID > cred.userId > getOrderListPB 请求体中的 userId
 */
function getUserId(cred) {
  const envUid = (process.env.KY_USER_ID || "").trim();
  if (envUid) return envUid;
  const c = cred || load();
  if (c && c.userId) return String(c.userId).trim();
  const postRaw = c && c.templates && c.templates.getOrderListPB && c.templates.getOrderListPB.post;
  if (typeof postRaw === "string" && postRaw.trim()) {
    try {
      const parsed = JSON.parse(postRaw);
      if (parsed && parsed.userId) return String(parsed.userId).trim();
    } catch {}
  }
  throw new Error("缺少平台 userId：请设置环境变量 KY_USER_ID，或在 runtime/api_credentials.json 中配置 userId / 捕获 getOrderListPB");
}

/** 从当前页面请求捕获凭据模板（值不回显） */
async function captureFromPage() {
  const browser = await chromium.connectOverCDP(CDP, { timeout: 15000 });
  const ctx = browser.contexts()[0];
  const page = ctx && ctx.pages()[0];
  if (!page) throw new Error("浏览器未找到可用标签页");
  const tpl = {};
  page.on("request", (r) => {
    const u = r.url();
    for (const k of ENDPOINTS) {
      if (tpl[k] || !u.includes(k)) continue;
      tpl[k] = { url: u, method: r.method(), headers: safeHeaders(r.headers()), post: r.postData() };
    }
  });
  await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  const deadline = Date.now() + 40000;
  while (Object.keys(tpl).length < 3 && Date.now() < deadline) {
    await page.waitForTimeout(1000);
    if (!tpl.getMatchBaseInfoByOddsPB) {
      await page.evaluate(() => {
        const bad = /投注|下注|确认|提交|充值|提现|存款|取款|转账|退出|登出|注销|取消|删除|清空|全部|客服|登录|注册|logout|signout|login|bet|deposit|withdraw|submit|confirm|cancel|delete/i;
        const containers = [...document.querySelectorAll("[class*='match'], [class*='event'], [class*='list'], [class*='game'], main, section")];
        const roots = containers.length ? containers : [document.body];
        let target = null;
        for (const root of roots) {
          target = [...root.querySelectorAll("span, div, p")].find((e) => {
            if (e.children.length !== 0 || e.closest("button, a, nav, header, footer, input")) return false;
            const t = (e.textContent || "").trim();
            return t.length >= 2 && t.length <= 18 && !bad.test(t) && /^[\u4e00-\u9fa5A-Za-z0-9\s\-·]+$/.test(t);
          });
          if (target) break;
        }
        if (target) target.click();
      }).catch(() => {});
    }
  }
  return tpl;
}

if (require.main === module) {
(async () => {
  const cmd = process.argv[2] || "status";
  if (cmd === "status") {
    const c = load();
    console.log(JSON.stringify({ saved: !!c, savedAt: c ? c.savedAt : null, endpoints: c ? Object.keys(c.templates || {}) : [], path: path.relative(ROOT, CRED), note: "值不回显" }, null, 1));
  } else if (cmd === "save") {
    const tpl = await captureFromPage();
    if (Object.keys(tpl).length < 3) { console.log(JSON.stringify({ ok: false, reason: "捕获不足3个接口模板，页面可能未登录" })); process.exit(1); }
    const fp = saveMerged(tpl, { approvedByUser: "2026-11-19 最高权限批准" });
    console.log(JSON.stringify({ ok: true, file: path.relative(ROOT, fp), endpoints: Object.keys(tpl), note: "值未回显；请立即收紧文件权限" }, null, 1));
  } else if (cmd === "clear") {
    if (loaded()) fs.unlinkSync(CRED);
    console.log(JSON.stringify({ ok: true, cleared: true }));
  } else {
    console.log("用法: node tools/ky_api_auth.cjs status|save|clear");
    process.exitCode = 2;
  }
  process.exit(0);
})().catch((e) => { console.error("ERR " + e.message); process.exit(1); });
}

module.exports = { load, loaded, save, saveMerged, atomicWrite, safeHeaders, getUserId, CRED };
