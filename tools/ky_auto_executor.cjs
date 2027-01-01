/**
 * ky_auto_executor.cjs — Odds-Lab 端到端自动化下注编排引擎（PAPER / SHADOW / LIVE 三态机）
 *
 * 完整闭环：
 *   0) 进程防重入锁 + 物理熔断开关（runtime/KILL_SWITCH）检查
 *   1) 实盘模式下先同步余额与自动结算在途单，释放可用敞口
 *   2) 熔断与风控预检：余额、未结敞口、当日累计、累计亏损、当日亏损止损、连亏熔断
 *   3) 调用 ky_ev_scan.cjs 扫盘（联合 1X2+OU Dixon-Coles 拟合）
 *   4) 逐场执行五门禁 + 不确定性收缩凯利 + 并发窗口敞口等比缩放
 *   5) +30s 二次盘口滑点复核（防盘口跳水/封盘/移盘）
 *   6) 按模式执行：
 *        - PAPER（默认）：写入模拟账本（virtual/auto_paper_ledger.json），零资金风险跑全闭环
 *        - SHADOW：写信号文件并弹桌面通知，待人工确认
 *        - LIVE：需显式 ALLOW_LIVE_BET=YES_I_CONFIRM + 模型 verified=true，调用 ky_bet_live.cjs 单次下单
 *   7) 全量决策写入 runtime/auto_executor.jsonl 审计日志
 *
 * 用法:
 *   node tools/ky_auto_executor.cjs --mode paper [--hours 6] [--min-ev 0.03] [--no-wait]
 *   node tools/ky_auto_executor.cjs --mode shadow
 *   ALLOW_LIVE_BET=YES_I_CONFIRM node tools/ky_auto_executor.cjs --mode live
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const https = require("node:https");
const zlib = require("node:zlib");
const auth = require("./ky_api_auth.cjs");
const { shrunkKelly, scaleConcurrentStakes } = require("./pricing.cjs");
const { residualQuote } = require("./residual_inference.cjs");
const { readBook, updateBook, reconcileRows } = require("./order_ledger.cjs");
const { evaluateSignalGate, evaluatePaperQuote } = require("./ky_signal_gate.cjs");
const { parseKaiyunLine } = require("./weekly_audit.cjs");
const { evaluateFootballQualityGate, DEFAULT_QUALITY_GATE } = require("./ky_ev_scan.cjs");
const { DEFAULT_SHARP_OPTS } = require("./ky_sharp_scan.cjs");
const { calcSettledPnl } = require("./ky_settle_ledger.cjs");

const ROOT = path.resolve(__dirname, "..");
const EXP = path.join(ROOT, "data", "experiment_survival_100");
const RT = path.join(EXP, "runtime");
const RISK_FILE = path.join(EXP, "risk_config.json");
const LIVE_LEDGER_FILE = path.join(EXP, "ledger_user_orders.json");
const PAPER_LEDGER_FILE = path.join(EXP, "virtual", "auto_paper_ledger.json");
const MODEL_FOOTBALL = path.join(EXP, "model", "football_residual_ah_v2.json"); // 足球执行器交易亚盘(hpid=4)，严格绑定 AH 验证模型
const MODEL_BASKETBALL = path.join(EXP, "model", "basketball_verified.json");
const KILL_SWITCH_FILE = path.join(RT, "KILL_SWITCH");
const LOCK_FILE = path.join(RT, "auto_executor.lock");
const AUDIT_LOG = path.join(RT, "auto_executor.jsonl");
const SHADOW_OUT = path.join(EXP, "snapshots", "AUTO_SIGNALS.md");

const BJ_OFFSET = 8 * 3600e3;
const HTTP_TIMEOUT_MS = 15000;
const SLIPPAGE_WAIT_MS = 30000;
const LOCK_STALE_MS = 10 * 60000;

const bjDate = (ms = Date.now()) => new Date(ms + BJ_OFFSET).toISOString().slice(0, 10);
const bjStr = (ms = Date.now()) => new Date(ms + BJ_OFFSET).toISOString().replace("T", " ").slice(0, 19);

function readJson(fp, fallback) {
  try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return fallback; }
}

/** 审计错误脱敏：屏蔽 Bearer/Token/Cookie/API Key/认证头等敏感凭据，避免写入审计日志 */
function sanitizeAuditError(raw, maxLen = 300) {
  return String(raw || "")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/\bDigest\s+(?:[a-z0-9_-]+\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^,\s]+)\s*,?\s*)+/gi, "Digest [REDACTED]")
    .replace(/([?&](?:api[_-]?key|token|checkid|request[-_]?code|requestid|secret|password|cookie)=)[^&\s"'\])}]+/gi, "$1[REDACTED]")
    .replace(/("?(?:authorization|cookie|checkid|request[-_]?code|requestid|token|api[_-]?key|password|secret|x-api-[a-z0-9-]+)"?\s*[:=]\s*"?)(?:(?:Bearer|Basic|Digest)\s+)?(?!\[REDACTED\])(?!(?:Bearer|Basic|Digest)\b)[^"\s,;}\][]+/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** 模拟盘可用余额（跨运行累计：初始本金 + 历史已实现盈亏 - 当前在途敞口，与实盘可用余额口径一致） */
function computePaperBalance(baseBankroll, metrics) {
  const base = Number.isFinite(baseBankroll) && baseBankroll > 0 ? baseBankroll : 0;
  const realized = Number.isFinite(metrics?.realizedPnl) ? metrics.realizedPnl : 0;
  const openRisk = Number.isFinite(metrics?.openRisk) ? metrics.openRisk : 0;
  return Math.max(0, +(base + realized - openRisk).toFixed(2));
}

function appendAudit(event, payload = {}) {
  fs.mkdirSync(RT, { recursive: true });
  const rec = { at: new Date().toISOString(), atBJ: bjStr(), event, ...payload };
  fs.appendFileSync(AUDIT_LOG, JSON.stringify(rec) + "\n", "utf8");
  return rec;
}

/** 构造可解释决策快照（记录为什么下这一单，供赛后 CLV 归因分析） */
function buildDecisionExplain(pick, confirmOdds) {
  if (pick.prediction) return { ...pick.prediction, evPct: pick.ev, pWin: pick.pWin, pPush: pick.pPush, confirmOdds };
  const slipDelta = Number.isFinite(confirmOdds) ? +(confirmOdds - Number(pick.odds)).toFixed(4) : 0;
  if (pick.strategy === "sharp") {
    return {
      sport: pick.sport || "football",
      strategy: "sharp",
      sharpBook: pick.sharpBook ?? null,
      sharpSource: pick.sharpSource ?? null,
      sharpLine: pick.sharpLine ?? null,
      kyLine: pick.line ?? null,
      sameLine: !!pick.sameLine,
      sharpMethod: pick.sharpMethod ?? null,
      kyMarginPct: pick.kyMarginPct ?? null,
      waterGap: pick.waterGap ?? null,
      modelProb: {
        pWin: pick.pWin ?? null,
        pPush: pick.pPush ?? null,
        pLose: Number.isFinite(pick.pWin) && Number.isFinite(pick.pPush) ? +(Math.max(0, 1 - pick.pWin - pick.pPush)).toFixed(4) : null,
      },
      evPct: pick.ev ?? null,
      kellyFrac: pick.kellyFrac ?? null,
      slippageDelta: slipDelta,
      rationale: `跨庄尖盘对照(${pick.sharpBook || "sharp"}${pick.sameLine ? "同线" : "跨线"})公允胜率=${pick.pWin ?? "?"}，相对开云@${pick.odds} 净EV=+${pick.ev ?? "?"}%，+30s滑点差=${slipDelta}`,
    };
  }
  const isNba = pick.sport === "nba";
  if (isNba) {
    return {
      sport: "nba",
      pHomeMl: pick.pHomeMl ?? null,
      muSpread: pick.muSpread ?? null,
      totalLine: pick.totalLine ?? null,
      modelProb: {
        pWin: pick.pWin ?? null,
        pPush: pick.pPush ?? null,
        pLose: Number.isFinite(pick.pWin) && Number.isFinite(pick.pPush) ? +(Math.max(0, 1 - pick.pWin - pick.pPush)).toFixed(4) : null,
      },
      evPct: pick.ev ?? null,
      kellyFrac: pick.kellyFrac ?? null,
      slippageDelta: slipDelta,
      rationale: `NBA独赢去水反推分差μ=${pick.muSpread ?? "?"}，让分覆盖率=${pick.pWin ?? "?"}，预期EV=+${pick.ev ?? "?"}%，+30s滑点差=${slipDelta}`,
    };
  }
  return {
    sport: "football",
    pMkt1x2: { h: pick.pH ?? null, d: pick.pD ?? null, a: pick.pA ?? null },
    dcLambdas: { lh: pick.lh ?? null, la: pick.la ?? null, usedOu: !!pick.usedOu, fitErr: pick.fitErr ?? null },
    modelProb: {
      pWin: pick.pWin ?? null,
      pPush: pick.pPush ?? null,
      pLose: Number.isFinite(pick.pWin) && Number.isFinite(pick.pPush) ? +(Math.max(0, 1 - pick.pWin - pick.pPush)).toFixed(4) : null,
    },
    evPct: pick.ev ?? null,
    kellyFrac: pick.kellyFrac ?? null,
    slippageDelta: slipDelta,
    rationale: `联合1X2${pick.usedOu ? "+OU" : ""} Dixon-Coles推导覆盖率=${pick.pWin ?? "?"}，预期EV=+${pick.ev ?? "?"}%，+30s滑点差=${slipDelta}`,
  };
}

/** 纯函数：基于账本计算连亏次数、当日盈亏、当日已投、在途敞口与累计亏损 */
function computeRiskMetrics(ledger, todayBJ = bjDate(), breakerResetAt = 0) {
  const rows = ledger.filter(x => x.status !== "rejected");
  const open = rows.filter((x) => x.status === "open" || x.result === "open");
  const openRisk = open.reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const dailyRows = rows.filter((x) => {
    const ts = x.at || x.placedAt || x.date || "";
    const d = typeof ts === "string" && ts.length >= 10 ? (ts.includes("T") ? bjDate(Date.parse(ts)) : ts.slice(0, 10)) : "";
    return d === todayBJ;
  });
  const dailyStake = dailyRows.reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const dailyPnl = dailyRows.reduce((s, x) => s + (Number.isFinite(Number(x.pnl)) ? Number(x.pnl) : 0), 0);
  const dailyLoss = Math.max(0, -dailyPnl);

  const settled = rows
    .filter((x) => x.status === "settled" && x.pnl != null && Number.isFinite(Number(x.pnl)))
    .sort((a, b) => Date.parse(a.settledAt || a.at || 0) - Date.parse(b.settledAt || b.at || 0));
  const realizedPnl = settled.reduce((s, x) => s + Number(x.pnl), 0);
  const realizedLoss = Math.max(0, -realizedPnl);

  const resetMs = Number.isFinite(Number(breakerResetAt)) ? Number(breakerResetAt) : (Date.parse(breakerResetAt || "") || 0);
  let consecutiveLosses = 0;
  for (let i = settled.length - 1; i >= 0; i--) {
    if (resetMs > 0 && Date.parse(settled[i].settledAt || settled[i].at || 0) <= resetMs) break;
    const p = Number(settled[i].pnl);
    if (p < 0) consecutiveLosses++;
    else if (p > 0) break; // 走水(pnl===0)不打断也不增加连亏
  }

  return {
    openCount: open.length,
    openRisk: +openRisk.toFixed(2),
    dailyStake: +dailyStake.toFixed(2),
    dailyPnl: +dailyPnl.toFixed(2),
    dailyLoss: +dailyLoss.toFixed(2),
    realizedPnl: +realizedPnl.toFixed(2),
    realizedLoss: +realizedLoss.toFixed(2),
    consecutiveLosses,
    seenMids: new Set(rows.filter((x) => x.status === "open" || dailyRows.includes(x)).map((x) => String(x.mid || ""))),
  };
}

/**
 * 纯函数：全局熔断与硬门禁检查（Fail-Closed）
 */
function checkCircuitBreakers({
  mode,
  killSwitchActive,
  allowLiveEnv,
  model,
  expectedTarget,
  risk,
  metrics,
  balance,
  limits = {},
}) {
  const reasons = [];
  if (killSwitchActive) reasons.push("物理熔断开关 runtime/KILL_SWITCH 已激活");
  if (!risk || typeof risk !== "object") reasons.push("缺少 risk_config.json（Fail-Closed）");

  const maxConsecLoss = Number(limits.consecutiveLossStop ?? 3);
  const maxDailyLoss = Number(limits.dailyLossStop ?? (risk ? Math.min(Number(risk.dailyMaxRisk || 100), 30) : 30));
  const maxConcurrentOpen = Number(limits.maxConcurrentOpenRisk ?? (risk ? Number(risk.maxConcurrentOpenRisk || 30) : 30));
  const dailyMaxRisk = Number(risk ? risk.dailyMaxRisk : 0);
  const expMaxLoss = Number(risk ? risk.experimentMaxLoss : 0);

  if (metrics.consecutiveLosses >= maxConsecLoss) {
    reasons.push(`触发连亏熔断：已连续亏损 ${metrics.consecutiveLosses} 笔（阈值 ${maxConsecLoss}）`);
  }
  if (metrics.dailyLoss >= maxDailyLoss) {
    reasons.push(`触发当日止损：当日已亏 ${metrics.dailyLoss} 元（阈值 ${maxDailyLoss}）`);
  }
  if (metrics.openRisk >= maxConcurrentOpen) {
    reasons.push(`在途敞口已满：${metrics.openRisk}/${maxConcurrentOpen} 元`);
  }
  if (dailyMaxRisk > 0 && metrics.dailyStake >= dailyMaxRisk) {
    reasons.push(`当日下注额已满：${metrics.dailyStake}/${dailyMaxRisk} 元`);
  }
  if (expMaxLoss > 0 && metrics.realizedLoss + metrics.openRisk >= expMaxLoss) {
    reasons.push(`累计亏损+在途已达实验上限：${metrics.realizedLoss + metrics.openRisk}/${expMaxLoss} 元`);
  }

  if (mode === "live") {
    if (allowLiveEnv !== "YES_I_CONFIRM") {
      reasons.push("实盘模式已锁定：需显式设置环境变量 ALLOW_LIVE_BET=YES_I_CONFIRM");
    }
    const targetMatches = !expectedTarget || (model && model.target === expectedTarget);
    const modelVerified = !!(model && model.verified === true && model.oosBeatsBaseline === true && targetMatches);
    if (!modelVerified) {
      if (model && model.verified === true && !targetMatches) {
        reasons.push(`模型玩法不匹配：当前模型 target=${model.target}，但执行器需要 ${expectedTarget}，禁止跨玩法实盘下单`);
      } else {
        reasons.push("模型未通过 OOS 样本外验证（verified!=true），禁止实盘自动下单");
      }
    }
    if (!Number.isFinite(balance) || balance < Number(risk?.singleMin || 10)) {
      reasons.push(`实盘余额不足或不可读：balance=${balance}`);
    }
  }

  return { ok: reasons.length === 0, reasons, maxConcurrentOpen, dailyMaxRisk, expMaxLoss };
}

/**
 * 纯函数：结合不确定性收缩凯利 + 并发窗口敞口缩放 + 单注上下限，为通过门禁的候选列表分配注额
 */
function sizeCandidates(candidates, { bankroll, risk, metrics, maxWindowExposure = 0.15, stdErr = 0.005, zScore = 1.0, maxBetsPerRun = 2 }) {
  const singleMin = Number(risk?.singleMin ?? 10);
  const singleMax = Math.min(Number(risk?.singleMax ?? 100), Number(risk?.maxConcurrentOpenRisk ?? 30));
  const capOpen = Math.max(0, Number(risk?.maxConcurrentOpenRisk ?? 30) - metrics.openRisk);
  const capDaily = Math.max(0, Number(risk?.dailyMaxRisk ?? 100) - metrics.dailyStake);
  const capCum = Math.max(0, Number(risk?.experimentMaxLoss ?? 100) - metrics.realizedLoss - metrics.openRisk);
  if (![bankroll, singleMin, singleMax, maxWindowExposure, capOpen, capDaily, capCum].every(Number.isFinite) ||
      bankroll <= 0 || singleMin <= 0 || maxWindowExposure <= 0 || maxWindowExposure > 1) return [];
  const remainingBudget = Math.min(capOpen, capDaily, capCum, bankroll * maxWindowExposure - metrics.openRisk);
  if (remainingBudget < singleMin || !candidates.length) return [];

  const sorted = [...candidates].sort((a, b) => b.ev - a.ev).slice(0, maxBetsPerRun);
  const rawFracs = sorted.map((c) => shrunkKelly(c.ev / 100, c.odds, stdErr, zScore, 0.25, 0.01, 0.10));
  const scaledFracs = scaleConcurrentStakes(rawFracs, maxWindowExposure);

  const sized = [];
  let used = 0;
  for (let i = 0; i < sorted.length; i++) {
    const frac = scaledFracs[i];
    if (!(frac > 0)) continue;
    let stake = Math.floor(bankroll * frac);
    if (stake < singleMin) stake = singleMin; // 若凯利正值且低于最小起投，按最小单位试探（仍受剩余预算硬约束）
    stake = Math.floor(Math.min(stake, singleMax, remainingBudget - used, bankroll * 0.10));
    if (stake < singleMin) continue;
    sized.push({ ...sorted[i], kellyFrac: +frac.toFixed(4), actualFrac: stake / bankroll, stake });
    used += stake;
  }
  return sized;
}

const ALLOW_INSECURE_TLS = process.env.KY_ALLOW_INSECURE_TLS === "1";

function httpsGet(u, headers) {
  return new Promise((res, rej) => {
    const r = https.get(u, { headers, rejectUnauthorized: !ALLOW_INSECURE_TLS, timeout: HTTP_TIMEOUT_MS }, (rr) => {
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

function unwrap(raw) {
  const j = JSON.parse(raw);
  if (typeof j.data === "string" && j.data.startsWith("H4sI")) {
    return JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8"));
  }
  return j;
}

async function fetchLiveBalance(c) {
  const t = c && c.templates && (c.templates.getMatchBaseInfoByOddsPB || c.templates.getOriginalDataPB);
  if (!t || !t.url) return null;
  try {
    const j = JSON.parse(await httpsGet(new URL(t.url).origin + "/yewu12/user/amount?t=" + Date.now(), t.headers));
    return Number(j?.data?.amount);
  } catch { return null; }
}

/** +30s 二次滑点复核：重新拉取目标场次实时盘口，校验未封盘、线位未变、赔率未大幅跳水 */
async function confirmOddsSlippage(c, pick, waitMs = SLIPPAGE_WAIT_MS, { maxKyMargin = null } = {}) {
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  const t = c && c.templates && c.templates.getMatchBaseInfoByOddsPB;
  if (!t || !t.url) return { ok: false, reason: "缺少赔率复核模板" };
  try {
    const body = Object.assign(JSON.parse(t.post || "{}"), { mid: String(pick.mid) });
    const dd = unwrap(await httpsPost(t.url.replace(/t=\d+/, "t=" + Date.now()), t.headers, body));
    const m = (Array.isArray(dd) ? dd : (dd && dd.data) || [])[0];
    if (!m || String(m.mid) !== String(pick.mid) || (pick.kickoffMs && Number(m.mgt) !== pick.kickoffMs)) return { ok: false, reason: "复核时场次或开赛时刻不匹配" };
    const groups = ((m.playData && m.playData.length ? m.playData : m.hpsData) || []).flatMap((x) => x.hps || []);
    const wantedHpid = pick.sport === "nba" ? "39" : "4";
    const g = groups.find((x) => String(x.hpid) === wantedHpid);
    if (!g || !g.hl || !Array.isArray(g.hl.ol) || g.hl.ol.length < 2) return { ok: false, reason: "复核时亚盘已挂起" };
    const ot = pick.side === "主" ? "1" : "2";
    const opt = g.hl.ol.find((x) => String(x.ot) === ot);
    if (!opt || opt.isSuspended || g.hl.isSuspended) return { ok: false, reason: "复核时目标方向缺失或封盘" };
    const curOdds = Number(opt.ov) / 1e5;
    const curLine = parseKaiyunLine(g.hl.hv);
    if (curLine === null || Math.abs(curLine - Number(pick.line)) > 1e-6) {
      return { ok: false, reason: `复核时线位已变(${pick.line} -> ${g.hl.hv})` };
    }
    if (!Number.isFinite(curOdds) || curOdds <= 1 || pick.odds - curOdds > 0.08) {
      return { ok: false, reason: `复核时赔率跳水(${pick.odds} -> ${curOdds})` };
    }
    const oppOpt = g.hl.ol.find((x) => String(x.ot) !== ot && Number(x.ov) > 1e5);
    const curOppOdds = oppOpt ? Number(oppOpt.ov) / 1e5 : null;
    const confirmMargin = curOppOdds ? 1 / curOdds + 1 / curOppOdds - 1 : null;
    const confirmMarginPct = confirmMargin !== null ? +(confirmMargin * 100).toFixed(2) : null;
    if (confirmMargin !== null && Number.isFinite(maxKyMargin) && confirmMargin > maxKyMargin + 1e-9) {
      return { ok: false, reason: `复核时水钱扩大(${confirmMarginPct}% > ${(maxKyMargin * 100).toFixed(1)}%)` };
    }
    return { ok: true, confirmOdds: curOdds, confirmMarginPct, rawLine: String(g.hl.hv || "") };
  } catch (e) {
    return { ok: false, reason: "复核请求失败: " + e.message };
  }
}

async function reconcileLiveLedger(c, ledger) {
  const t = c && c.templates && (c.templates.getMatchBaseInfoByOddsPB || c.templates.getOriginalDataPB);
  if (!t || !t.url) return ledger;
  let uid;
  try { uid = auth.getUserId(c); } catch { return ledger; }
  try {
    const body = { orderTypeFilter: 0, orderBy: 0, timeType: 0, orderStatus: 0, selected: 0, enablePreSettle: 0, userId: uid, page: 1, size: 50 };
    const d = unwrap(await httpsPost(new URL(t.url).origin + "/yewurecord/order/betRecord/getOrderListPB?t=" + Date.now(), t.headers, body));
    const recs = d?.records ?? d?.data?.records ?? [];
    if (recs.length) {
      updateBook(rows => reconcileRows(rows, recs, calcSettledPnl));
      return readBook().rows;
    }
  } catch {}
  return ledger;
}

function acquireLock() {
  fs.mkdirSync(RT, { recursive: true });
  try {
    const st = fs.statSync(LOCK_FILE);
    if (Date.now() - st.mtimeMs < LOCK_STALE_MS) return false;
    fs.unlinkSync(LOCK_FILE);
  } catch {}
  try {
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx" });
    return true;
  } catch { return false; }
}

function releaseLock() {
  try { fs.unlinkSync(LOCK_FILE); } catch {}
}

function parseCliArgs(argv) {
  const getVal = (flag, dflt) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : dflt;
  };
  const strategy = String(getVal("--strategy", "model")).toLowerCase();
  const defaultMinRemain = strategy === "sharp" ? 15 : 30;
  return {
    mode: String(getVal("--mode", "paper")).toLowerCase(),
    sport: String(getVal("--sport", "football")).toLowerCase(),
    strategy,
    sharpFile: getVal("--sharp-file", ""),
    hours: Number(getVal("--hours", "6")),
    minEv: Number(getVal("--min-ev", "0.03")),
    minRemainMin: Number(getVal("--min-remain-min", String(defaultMinRemain))),
    maxLine: Number(getVal("--max-line", String(DEFAULT_QUALITY_GATE.maxAbsLine))),
    maxFitErr: Number(getVal("--max-fit-err", String(DEFAULT_QUALITY_GATE.maxFitErr))),
    maxKyMargin: Number(getVal("--max-margin", String(DEFAULT_SHARP_OPTS.maxKyMargin))),
    maxWaterGap: getVal("--max-water-gap", "") ? Number(getVal("--max-water-gap", "")) : DEFAULT_SHARP_OPTS.maxWaterGap,
    fullMarkets: argv.includes("--full-markets"),
    paperBankroll: getVal("--paper-bankroll", "") ? Number(getVal("--paper-bankroll", "")) : null,
    tierOnly: argv.includes("--tier-only"),
    noWait: argv.includes("--no-wait"), legacy: argv.includes("--legacy-single"),
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!["paper", "shadow", "live"].includes(opts.mode)) {
    throw new Error(`无效模式 --mode=${opts.mode}，仅支持 paper | shadow | live`);
  }
  if (!["football", "nba", "all"].includes(opts.sport)) {
    throw new Error(`无效体育项目 --sport=${opts.sport}，仅支持 football | nba | all`);
  }
  if (!["model", "sharp"].includes(opts.strategy) || !Number.isFinite(opts.minEv) || opts.minEv < 0 ||
      !Number.isFinite(opts.minRemainMin) || opts.minRemainMin <= 0) throw new Error("执行参数无效");
  if (opts.mode === "live" && (opts.strategy !== "model" || opts.noWait)) {
    throw new Error("实盘须使用单独验证的残差模型并完成滑点等待，跨庄只做模拟");
  }
  if (!acquireLock()) {
    console.log(JSON.stringify({ ok: false, skipped: "已有执行器实例在运行（防重入锁）" }));
    process.exit(0);
  }

  try {
    const risk = readJson(RISK_FILE, null);
    const modelFootball = readJson(MODEL_FOOTBALL, null);
    const modelNba = readJson(MODEL_BASKETBALL, null);
    const useNba = opts.sport === "nba" || (opts.sport === "all" && modelFootball?.verified !== true);
    const model = useNba ? modelNba : modelFootball;
    const killSwitchActive = fs.existsSync(KILL_SWITCH_FILE);
    const cred = auth.load();

    const ledgerPath = opts.mode === "live" ? LIVE_LEDGER_FILE : PAPER_LEDGER_FILE;
    let ledger = opts.mode === "live" ? readBook().rows : readJson(ledgerPath, []);
    if (!Array.isArray(ledger)) throw new Error("账本格式异常");

    const defaultPaperBankroll = Math.max(Number(risk?.initialCapital ?? 100), Number(risk?.singleMin ?? 20) * 10);
    const basePaperBankroll = Number.isFinite(opts.paperBankroll) && opts.paperBankroll > 0 ? opts.paperBankroll : defaultPaperBankroll;
    let balance = Number(risk?.initialCapital ?? 100);
    if (opts.mode === "live") {
      ledger = await reconcileLiveLedger(cred, ledger);
      balance = await fetchLiveBalance(cred);
    }

    let metrics = computeRiskMetrics(ledger, undefined, risk?.circuitBreakerResetAt);
    if (opts.mode !== "live") {
      balance = computePaperBalance(basePaperBankroll, metrics);
    }
    const cb = checkCircuitBreakers({
      mode: opts.mode,
      killSwitchActive,
      allowLiveEnv: process.env.ALLOW_LIVE_BET,
      model,
      expectedTarget: useNba ? "spread" : "ah",
      risk,
      metrics,
      balance,
    });

    if (!cb.ok) {
      appendAudit("CIRCUIT_BREAK", { mode: opts.mode, reasons: cb.reasons, metrics: { ...metrics, seenMids: metrics.seenMids.size } });
      console.log(JSON.stringify({ ok: false, mode: opts.mode, halted: true, reasons: cb.reasons }, null, 2));
      return; // 走 finally 释放防重入锁
    }

    // 扫描候选（支持 football | nba | all）
    const rawCands = [];
    const runScanner = (scriptName, sportTag) => {
      try {
        const scanArgs = [path.join(__dirname, scriptName), String(opts.hours), String(opts.minEv)];
        scanArgs.push("--all-offers");
        if (sportTag === "football") {
          scanArgs.push("--max-line", String(opts.maxLine), "--max-fit-err", String(opts.maxFitErr));
          if (opts.tierOnly) scanArgs.push("--tier-only");
        }
        const scanOut = cp.execFileSync(process.execPath, scanArgs, {
          timeout: 280000,
          encoding: "utf8",
        });
        for (const line of scanOut.split(/\r?\n/)) {
          const s = line.trim();
          if (!s.startsWith("{")) continue;
          try { rawCands.push({ sport: sportTag, ...JSON.parse(s) }); } catch {}
        }
      } catch (e) {
        appendAudit("SCAN_WARN", { sport: sportTag, error: String(e.message).slice(0, 140) });
      }
    };
    if (opts.strategy === "sharp") {
      try {
        const sharpArgs = [
          path.join(__dirname, "ky_sharp_scan.cjs"),
          "--sport", opts.sport,
          "--hours", String(opts.hours),
          "--min-ev", String(opts.minEv),
          "--max-margin", String(opts.maxKyMargin),
        ];
        if (Number.isFinite(opts.maxWaterGap) && opts.maxWaterGap > 0) {
          sharpArgs.push("--max-water-gap", String(opts.maxWaterGap));
        }
        if (opts.fullMarkets) sharpArgs.push("--full-markets");
        if (opts.sharpFile) sharpArgs.push("--sharp-file", opts.sharpFile);
        const scanOut = cp.execFileSync(process.execPath, sharpArgs, { timeout: 280000, encoding: "utf8" });
        for (const line of scanOut.split(/\r?\n/)) {
          const st = line.trim();
          if (!st.startsWith("{")) continue;
          try {
            const obj = JSON.parse(st);
            if (obj.mid && Number.isFinite(obj.ev)) rawCands.push({ strategy: "sharp", ...obj });
          } catch {}
        }
      } catch (e) {
        appendAudit("SCAN_WARN", { sport: opts.sport, strategy: "sharp", error: String(e.message).slice(0, 140) });
      }
    } else {
      if (opts.sport === "football" || opts.sport === "all") runScanner("ky_ev_scan.cjs", "football");
      if (opts.sport === "nba" || opts.sport === "all") runScanner("ky_nba_scan.cjs", "nba");
    }

    const nowMs = Date.now();
    const features = readJson(path.join(RT, "residual_features.json"), {});
    const priced = rawCands.map(r => {
      if (opts.strategy === "sharp") return r;
      const active = r.sport === "nba" ? modelNba : modelFootball;
      if (opts.mode === "live" && !(active?.verified && active?.oosBeatsBaseline)) return null;
      const quote = residualQuote(active, r, features?.[r.mid], nowMs);
      if (!quote && opts.mode === "live") {
        appendAudit("PREDICTION_REJECT", { mid: r.mid, reason: "模型版本、时点或赛前特征不匹配" });
        return null;
      }
      return quote ?? r;
    });
    const filtered = priced.filter((r) => {
      if (!r) return false;
      if (!(r.ev >= opts.minEv * 100)) return false;
      if (!(r.odds >= 1.50 && r.odds <= 3.00)) return false;
      if (!Number.isFinite(r.line)) return false;
      if (r.strategy === "sharp" && Number.isFinite(r.kyMarginPct) && Number.isFinite(opts.maxKyMargin) && r.kyMarginPct > opts.maxKyMargin * 100 + 1e-6) {
        appendAudit("SHARP_MARGIN_REJECT", { mid: r.mid, league: r.league, line: r.line, ev: r.ev, kyMarginPct: r.kyMarginPct });
        return false;
      }
      if (r.sport !== "nba" && r.strategy !== "sharp") {
        const q = evaluateFootballQualityGate(r, {
          maxAbsLine: opts.maxLine,
          maxFitErr: opts.maxFitErr,
          tierOnly: opts.tierOnly,
        });
        if (!q.ok) {
          appendAudit("QUALITY_GATE_REJECT", { mid: r.mid, league: r.league, line: r.line, ev: r.ev, reasons: q.reasons });
          return false;
        }
      }
      if (metrics.seenMids.has(String(r.mid))) return false;
      const kMs = r.kickoffMs ?? Date.parse(String(r.kickoff).replace(" ", "T") + ":00+08:00");
      if (!Number.isFinite(kMs)) return false;
      const remainMin = (kMs - nowMs) / 60000;
      if (remainMin < opts.minRemainMin || remainMin > 480) {
        appendAudit("TIME_WINDOW_REJECT", { mid: r.mid, kickoff: r.kickoff, remainMin: +remainMin.toFixed(2), minRemainMin: opts.minRemainMin });
        return false;
      }
      return true;
    });

    const sized = sizeCandidates(filtered, {
      bankroll: Number.isFinite(balance) ? balance : Number(risk?.initialCapital ?? 100),
      risk: opts.legacy ? { ...risk, maxConcurrentOpenRisk: Math.min(20, risk.maxConcurrentOpenRisk), singleMax: Math.min(10, risk.singleMax) } : risk,
      metrics, maxBetsPerRun: opts.legacy ? 1 : 2,
    });

    if (!sized.length) {
      if (filtered.length) {
        appendAudit("SIZING_REJECT", {
          mode: opts.mode,
          count: filtered.length,
          picks: filtered.map((p) => ({ mid: p.mid, ev: p.ev, odds: p.odds, kyMarginPct: p.kyMarginPct, waterGap: p.waterGap })),
        });
      }
      appendAudit("NO_SIGNAL", { mode: opts.mode, scanned: rawCands.length, filtered: filtered.length });
      console.log(JSON.stringify({ ok: true, mode: opts.mode, action: "NO_SIGNAL", scanned: rawCands.length }, null, 2));
      return; // 走 finally 释放防重入锁
    }

    // SHADOW 模式：写信号并桌面提醒，不自动下单
    if (opts.mode === "shadow") {
      const lines = [
        `# 自动下注影子信号（${bjStr()} 北京时间）`,
        "",
        ...sized.map((p) => `- \`${p.mid}\` ${p.league}｜${p.home} vs ${p.away}｜**${p.side}${p.rawLine || p.line}@${p.odds}**｜EV=+${p.ev}%｜建议注额=${p.stake}元`),
        "",
      ];
      auth.atomicWrite(SHADOW_OUT, lines.join("\n"));
      try { require("./ky_toast.cjs").toast("Odds-Lab 影子信号", `发现 ${sized.length} 笔 +EV 候选，请查看 AUTO_SIGNALS.md`); } catch {}
      appendAudit("SHADOW_SIGNALS", { count: sized.length, picks: sized.map((x) => ({ mid: x.mid, ev: x.ev, stake: x.stake })) });
      console.log(JSON.stringify({ ok: true, mode: "shadow", signals: sized.length, file: path.relative(ROOT, SHADOW_OUT) }, null, 2));
      return; // 走 finally 释放防重入锁
    }

    // PAPER / LIVE：对每个精选候选做 +30s 二次滑点复核后再落单
    const executed = [];
    for (const original of sized) {
      let pick = original;
      const slip = await confirmOddsSlippage(cred, pick, opts.noWait ? 0 : SLIPPAGE_WAIT_MS, { maxKyMargin: pick.strategy === "sharp" ? opts.maxKyMargin : null });
      if (!slip.ok) {
        appendAudit("SLIPPAGE_REJECT", { mode: opts.mode, mid: pick.mid, reason: slip.reason });
        continue;
      }

      const active = pick.sport === "nba" ? modelNba : modelFootball;
      const kMs = pick.kickoffMs ?? Date.parse(String(pick.kickoff).replace(" ", "T") + ":00+08:00");
      const minEv = Math.max(opts.minEv, pick.requiredEv ?? 0);
      const argsGate = {
        model: active, minEv, minRemainMin: opts.minRemainMin,
        candidate: { kickoffMs: kMs, predictMs: pick.prediction?.asOfMs ?? nowMs,
          modelProb: pick.pWin, pPush: pick.pPush, haircut: pick.haircut ?? 0,
          odds: pick.odds, confirmOdds30s: slip.confirmOdds, kyLine: pick.line,
          jcLine: pick.prediction ? features[pick.mid].line : null },
      };
      const gate = opts.mode === "live" ? evaluateSignalGate(argsGate) : evaluatePaperQuote(argsGate);
      if (!(gate.isSignal ?? gate.ok) || (opts.mode === "live" && !pick.prediction)) {
        appendAudit("GATE_REJECT", { mode: opts.mode, mid: pick.mid, reasons: gate.reasons });
        continue;
      }
      const [repriced] = sizeCandidates([{ ...pick, ev: gate.ev * 100, odds: Math.min(pick.odds, slip.confirmOdds) }],
        { bankroll: balance, risk, metrics });
      if (!repriced) continue;
      pick = { ...repriced, stake: Math.min(pick.stake, repriced.stake) };
      pick.actualFrac = pick.stake / balance;

      if (opts.mode === "paper") {
        const entry = {
          betNo: `PAPER-${pick.mid}-${Date.now()}`,
          at: new Date().toISOString(),
          mid: String(pick.mid),
          event: `${pick.home} vs ${pick.away}`,
          league: pick.league,
          sport: pick.sport || "football",
          market: pick.sport === "nba" ? "NBA让分" : "全场让球",
          side: `${pick.side}${slip.rawLine || pick.line}`,
          line: Number(pick.line),
          odds: slip.confirmOdds,
          amount: pick.stake,
          kellyFrac: pick.kellyFrac, actualFrac: pick.actualFrac, prediction: pick.prediction,
          evPct: pick.ev,
          status: "open",
          pnl: null,
          result: null,
          mode: "paper",
          decisionExplain: buildDecisionExplain(pick, slip.confirmOdds),
        };
        ledger.push(entry);
        auth.atomicWrite(PAPER_LEDGER_FILE, JSON.stringify(ledger, null, 2));
        metrics = computeRiskMetrics(ledger);
        balance = computePaperBalance(basePaperBankroll, metrics);
        appendAudit("PAPER_BET", entry);
        executed.push(entry);
        continue;
      }

      // LIVE 模式：单次调用 ky_bet_live.cjs（不重试）
      const ot = pick.side === "主" ? "1" : "2";
      const hpidArg = pick.sport === "nba" ? "39" : "4";
      const args = [path.join(__dirname, "ky_bet_live.cjs"), String(pick.mid), hpidArg, ot,
        String(pick.stake), String(slip.confirmOdds), String(pick.line),
        JSON.stringify({ minEv, minRemainMin: opts.minRemainMin, pick })];
      try {
        const out = cp.execFileSync(process.execPath, args, { timeout: 120000, encoding: "utf8" });
        const res = JSON.parse(out);
        if (!res.submitted || !res.entry?.orderNo) {
          appendAudit("LIVE_BET_UNCONFIRMED", { mid: pick.mid, state: res.state });
          break;
        }
        executed.push(res.entry);
        metrics = computeRiskMetrics(readBook().rows, undefined, risk?.circuitBreakerResetAt);
        balance = Math.max(0, balance - pick.stake);
        appendAudit("LIVE_BET_OK", res.entry);
      } catch (e) {
        const detail = sanitizeAuditError(e?.stderr || e?.stdout || e?.message || "", 300);
        appendAudit("LIVE_BET_CHECK_REQUIRED", { mid: pick.mid, status: e?.status ?? null, error: detail });
        break;
      }
    }

    console.log(JSON.stringify({ ok: true, mode: opts.mode, executed: executed.length, orders: executed }, null, 2));
  } finally {
    releaseLock();
  }
}

module.exports = { computeRiskMetrics, checkCircuitBreakers, sizeCandidates, parseCliArgs, buildDecisionExplain, sanitizeAuditError, computePaperBalance };
if (require.main === module) {
  main().catch((e) => {
    appendAudit("FATAL", { error: sanitizeAuditError(e.message, 200) });
    console.error("ERR " + e.message);
    process.exit(1);
  });
}
