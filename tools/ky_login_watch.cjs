/**
 * ky_login_watch.cjs — 登录态自动检测 + 凭据自动刷新（只读页面/不碰账本）
 *
 * 背景：保存的“凭据”是请求头快照，会随服务端会话过期；浏览器关闭还会丢 session cookie。
 * 本脚本在浏览器保持运行的前提下，每分钟检查一次：
 *   1) 页面仍在 /user/login → 未登录，什么都不做
 *   2) 已登录且现有凭据可用 → 什么都不做
 *   3) 已登录但凭据失效 → 自动从页面重新捕获（ky_api_auth.cjs save）
 *   4) 捕获成功后确保 KYDaemon 在跑
 *
 * 不打印任何凭据值。日志写 runtime/login_watch.log。
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const zlib = require("node:zlib");
const { chromium } = require("playwright");
const auth = require("./ky_api_auth.cjs");

const ROOT = path.resolve(__dirname, "..");
const EXP = path.join(ROOT, "data", "experiment_survival_100");
const RT = path.join(EXP, "runtime");
const CDP = "http://127.0.0.1:9333";
const BACKOFF_FILE = path.join(RT, "login_capture_backoff.json");
const BACKOFF_MINUTES = [4, 8, 15, 30];

function clearBackoff() {
  try { fs.unlinkSync(BACKOFF_FILE); } catch {}
}
function readBackoff() {
  try { return JSON.parse(fs.readFileSync(BACKOFF_FILE, "utf8")); } catch { return {}; }
}
function noteCaptureFailure() {
  const prev = readBackoff();
  const fails = Number(prev.failCount || 0) + 1;
  const waitMin = BACKOFF_MINUTES[Math.min(fails - 1, BACKOFF_MINUTES.length - 1)];
  try {
    fs.writeFileSync(BACKOFF_FILE, JSON.stringify({
      failCount: fails,
      lastFailAt: new Date().toISOString(),
      nextAttemptAt: Date.now() + waitMin * 60000,
    }), "utf8");
  } catch {}
  return { fails, waitMin };
}

function log(msg) {
  fs.mkdirSync(RT, { recursive: true });
  const ts = new Date(Date.now() + 8 * 3600e3).toISOString().replace("T", " ").slice(0, 19);
  fs.appendFileSync(path.join(RT, "login_watch.log"), `${ts} ${msg}\n`, "utf8");
}

async function apiOk() {
  const c = auth.load();
  if (!c || !c.templates || !c.templates.getOriginalDataPB) return false;
  const t = c.templates.getOriginalDataPB;
  try {
    const r = await fetch(t.url.replace(/t=\d+/, "t=" + Date.now()), {
      headers: t.headers,
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json();
    if (j.code !== "0000000") return false;
    const d = typeof j.data === "string" && j.data.startsWith("H4sI")
      ? JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8"))
      : j.data;
    return Array.isArray(d && d.matchsList) && d.matchsList.length > 0;
  } catch {
    return false;
  }
}

function daemonRunning() {
  try {
    const out = cp.execFileSync("powershell", ["-NoProfile", "-Command",
      "(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'ky_daemon' } | Measure-Object).Count"
    ], { timeout: 15000, encoding: "utf8" });
    return Number(String(out).trim()) > 0;
  } catch { return false; }
}

(async () => {
  // 接口优先：凭据可用时什么都不做，绝不碰浏览器
  if (await apiOk()) {
    clearBackoff();
    log("credentials_ok");
    process.exit(0);
  }

  // 连续捕获失败后退避，避免每 2 分钟导航页面触发站点风控/日志膨胀；
  // 但用户已手动登录时页面文案不再显示登录提示，应立即绕过退避重抓，避免误报掉线。
  const bo = readBackoff();
  if (Number(bo.nextAttemptAt || 0) > Date.now()) {
    let likelyLoggedIn = false;
    try {
      const b = await chromium.connectOverCDP(CDP, { timeout: 5000 });
      const pages = b.contexts()[0].pages();
      const pg = pages.find((p) => p.url().includes("w7spda")) || pages[0];
      if (pg) {
        const txt = await pg.evaluate(() => (document.body && document.body.innerText || "").slice(0, 3000));
        if (!/请先登录账号|忘记？\s*登录\s*注册/.test(txt)) likelyLoggedIn = true;
      }
      b.close().catch(() => {});
    } catch {}
    if (!likelyLoggedIn) {
      log("backoff_wait");
      process.exit(0);
    }
    log("backoff_bypass_page_logged_in");
  }

  // 凭据过期：只有这时才借用用户已打开的浏览器页面刷新 code
  let page;
  try {
    const b = await chromium.connectOverCDP(CDP, { timeout: 8000 });
    const pages = (b.contexts()[0] && b.contexts()[0].pages()) || [];
    page = pages.find((p) => p.url().includes("w7spda")) || pages[0];
  } catch (e) {
    log("need_manual_code"); // 浏览器没开：等用户手动开一次，不自动拉起
    process.exit(0);
  }
  if (!page) {
    log("need_manual_code");
    process.exit(0);
  }
  const url = page.url();
  let pageText = "";
  try { pageText = await page.evaluate(() => (document.body && document.body.innerText || "").slice(0, 3000)); } catch {}
  const loggedOut = url.includes("/user/login") || (!/Hi[，,]|退出登录|我的账户/.test(pageText) && /请先登录账号|忘记？\s*登录\s*注册/.test(pageText));
  if (loggedOut) {
    log("waiting_login");
    process.exit(0);
  }
  log("credentials_stale_capturing");
  try {
    // 优先在已加载的体育子应用里抓；失败再走“进入游戏 + 关闭安全提示”的完整流程
    try {
      cp.execFileSync(process.execPath, [path.join(__dirname, "ky_capture_current.cjs")], { timeout: 60000 });
    } catch {
      cp.execFileSync(process.execPath, [path.join(__dirname, "ky_manual_capture.cjs")], { timeout: 120000 });
    }
    const ok = await apiOk();
    log("capture_done ok=" + ok);
    if (ok) clearBackoff();
    else {
      const b = noteCaptureFailure();
      log(`capture_failed backoff_min=${b.waitMin} fail_count=${b.fails}`);
      process.exit(0);
    }
  } catch (e) {
    const b = noteCaptureFailure();
    log(`capture_failed backoff_min=${b.waitMin} fail_count=${b.fails} ${String(e.message).slice(0, 120)}`);
    process.exit(0);
  }
  if (!daemonRunning()) {
    try {
      cp.execFileSync("powershell", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "Start-ScheduledTask -TaskName KYDaemon"], { timeout: 20000 });
      log("daemon_start_requested");
    } catch (e) {
      log("daemon_start_failed " + String(e.message).slice(0, 100));
    }
  } else {
    log("daemon_running");
  }
  process.exit(0);
})().catch((e) => { log("fatal " + String(e.message).slice(0, 140)); process.exit(1); });
