/**
 * ky_bet_live.cjs — 单关下单（真实）。安全失败优先：任何输入不全/不一致/超限 → 拒绝。
 * 用法: ALLOW_LIVE_BET=YES_I_CONFIRM node tools/ky_bet_live.cjs <mid> <hpid> <ot> <amount> <预期赔率> [预期线位]
 * 规则：
 *  - 必须显式设置环境变量 ALLOW_LIVE_BET=YES_I_CONFIRM，防止无人值守误触
 *  - 必须提供预期赔率；缺失直接拒绝
 *  - 赔率偏差 > 0.10 或线位变化 → 拒绝；acceptOdds=1（仅接受更好或不变赔率）
 *  - 风控从 risk_config.json 读取：单注下/上限、余额、未结、当日、累计亏损（Fail-Closed）
 *  - 只提交一次，不重试
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const auth = require("./ky_api_auth.cjs");
const { updateBook, finishReservation, receiptState } = require("./order_ledger.cjs");
const { evaluateSignalGate } = require("./ky_signal_gate.cjs");
const { residualQuote } = require("./residual_inference.cjs");
const { computeRiskMetrics, sizeCandidates, checkCircuitBreakers } = require("./ky_auto_executor.cjs");
const { parseKaiyunLine } = require("./weekly_audit.cjs");

const ROOT = path.resolve(__dirname, "..");
const EXP = path.join(ROOT, "data", "experiment_survival_100");
const unwrap = (t) => { const j = JSON.parse(t); return typeof j.data === "string" && j.data.startsWith("H4sI") ? JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8")) : j; };
const deny = (reason, extra) => { console.log(JSON.stringify({ ok: false, rejected: reason, ...(extra || {}) }, null, 1)); process.exit(1); };

(async () => {
  if (process.env.ALLOW_LIVE_BET !== "YES_I_CONFIRM") {
    deny("真实下单已锁定：需显式设置环境变量 ALLOW_LIVE_BET=YES_I_CONFIRM");
  }
  const [mid, hpidWanted, otWanted, amountStr, expOddsStr, expLineStr, context] = process.argv.slice(2);
  if (!mid || !hpidWanted || !otWanted || !amountStr || !expOddsStr) deny("参数不全：需要 mid hpid ot amount 预期赔率 [预期线位]");
  const amount = Number(amountStr);
  const expOdds = Number(expOddsStr);
  const expLine = expLineStr === undefined ? null : String(expLineStr);
  if (!Number.isSafeInteger(amount) || amount <= 0) deny("金额无效");
  if (!Number.isFinite(expOdds) || expOdds <= 1) deny("预期赔率无效");

  let caps;
  try { caps = JSON.parse(fs.readFileSync(path.join(EXP, "risk_config.json"), "utf8")); }
  catch (e) { deny("风控配置文件读取失败（Fail-Closed）", { error: e.message }); }

  const singleMin = Number(caps.singleMin ?? 1);
  if (amount < singleMin) deny("低于单注下限", { amount, min: singleMin });

  const c = auth.load();
  if (!c) deny("无凭据");
  const t1 = c.templates.getMatchBaseInfoByOddsPB;
  if (!t1) deny("无赔率接口模板");

  // 1) 拉实时盘口
  const body = JSON.parse(t1.post || "{}"); body.mid = String(mid);
  const o = unwrap(await (await fetch(t1.url, { method: t1.method, headers: t1.headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) })).text());
  const m = (Array.isArray(o) ? o : o?.data || [])[0];
  if (!m || String(m.mid) !== mid || !(Number(m.mgt) > Date.now())) deny("场次不符、开赛时间未知或已开赛");

  const groups = ((m.playData && m.playData.length ? m.playData : m.hpsData) || []).flatMap((x) => x.hps || []);
  const g = groups.find((x) => String(x.hpid) === String(hpidWanted));
  if (!g) deny("无该盘口", { available: groups.map((x) => x.hpid) });
  if (!g.hl || !Array.isArray(g.hl.ol) || g.hl.ol.length < 2) deny("盘口无有效选项（可能已挂起）");
  const opt = g.hl.ol.find((x) => String(x.ot) === String(otWanted));
  if (!opt) deny("无该方向", { options: g.hl.ol.map((x) => x.ot) });

  const curOdds = Number(opt.ov) / 100000;
  const curLine = String(g.hl.hv ?? "");
  if (!Number.isFinite(curOdds) || curOdds <= 1 || curOdds < expOdds || opt.isSuspended || g.hl.isSuspended) deny("报价缺失、恶化或盘口挂起");
  if (["4", "39"].includes(hpidWanted) && (expLine == null || parseKaiyunLine(expLine) == null)) deny("缺少有效的让球线");
  if (Math.abs(curOdds - expOdds) > 0.10) deny("赔率偏差超 0.10，拒绝", { expect: expOdds, now: curOdds });
  if (expLine !== null) {
    const nCur = parseKaiyunLine(curLine);
    const nExp = parseKaiyunLine(expLine);
    const lineSame = (nCur !== null && nExp !== null) ? Math.abs(nCur - nExp) <= 1e-6 : (curLine === expLine);
    if (!lineSame) deny("线位已变，拒绝", { expect: expLine, now: curLine });
  }

  // 2) 风控四算（Fail-Closed：账本缺失或损坏一律拒绝）
  const balResp = await (await fetch(new URL(t1.url).origin + "/yewu12/user/amount?t=" + Date.now(), { headers: t1.headers, signal: AbortSignal.timeout(10000) })).json();
  const balance = Number(balResp?.data?.amount);
  if (!Number.isFinite(balance) || balance < amount) deny("余额不足或读取失败", { balance, amount });

  // countUnsettleTickets 已废弃（0400300）：未结敞口以账本 openRisk 为准，openCount 仅记录
  let openCount = null;
  try {
    const ct = c.templates.countUnsettleTickets;
    if (ct) {
      const uncJson = JSON.parse(await (await fetch(ct.url.replace(/t=\d+/, "t=" + Date.now()), { headers: ct.headers, signal: AbortSignal.timeout(10000) })).text());
      if (uncJson.code === "0000000" && typeof uncJson.data === "number") openCount = uncJson.data;
    }
  } catch {}

  const auto = context ? JSON.parse(context) : null;
  const now = Date.now();
  const decisionId = "EXP100-" + require("node:crypto").randomUUID();
  const sport = String(m.csid) === "2" ? "nba" : "football";
  let gate;
  const intent = { decisionId, mid, at: new Date(now).toISOString(), sport, league: m.tnjc,
    event: m.mhn + " vs " + m.man, market: g.hpn || g.hpid, side: opt.onb || opt.ot,
    line: parseKaiyunLine(curLine), amount, odds: curOdds, receiptState: "unknown", status: "open", pnl: null };
  const nba = sport === "nba";
  const home = !nba && hpidWanted === "1" && otWanted === "1";
  if (!home && (hpidWanted !== (nba ? "39" : "4") || !["1", "2"].includes(otWanted))) {
    deny("缺少该玩法和方向的独立验证模型");
  }
  const minEv = auto?.minEv ?? 0.025;
  const minRemainMin = auto?.minRemainMin ?? 30;
  const pick = auto?.pick ?? { sport, mid, line: home ? 0 : intent.line, market: home ? "1x2" : "spread",
    side: otWanted === "1" ? "主" : "客", kickoffMs: Number(m.mgt) };
  if (String(pick.mid) !== mid || pick.sport !== sport || pick.line !== (home ? 0 : intent.line) ||
      home !== (pick.market === "1x2") || otWanted !== (pick.side === "主" ? "1" : "2") ||
      !Number.isFinite(minEv) || minEv < 0 || !(minRemainMin > 0) ||
      pick.kickoffMs !== Number(m.mgt)) deny("预测与成交标的不匹配");
  const filename = nba ? "basketball_verified.json" : home ? "football_residual_v1.json" : "football_residual_ah_v2.json";
  let model;
  try {
    model = JSON.parse(fs.readFileSync(path.join(EXP, "model", filename), "utf8"));
  } catch (e) {
    deny("模型文件缺失或解析失败（Fail-Closed）", { file: filename, error: e.message });
  }
  if (model.verified !== true || model.oosBeatsBaseline !== true) deny("模型未通过样本外验证");
  let featuresMap;
  try {
    featuresMap = JSON.parse(fs.readFileSync(path.join(EXP, "runtime", "residual_features.json"), "utf8"));
  } catch (e) {
    deny("赛前残差特征文件缺失或解析失败（Fail-Closed）", { error: e.message });
  }
  const features = featuresMap && featuresMap[mid];
  const q = residualQuote(model, { ...pick, odds: curOdds }, features, now);
  if (!q || (auto && JSON.stringify(q.prediction) !== JSON.stringify(pick.prediction))) deny("预测版本或输入已变化");
  const final = evaluateSignalGate({ model, nowMs: now, minEv, minRemainMin,
    candidate: { modelProb: q.pWin, pPush: q.pPush, odds: curOdds, confirmOdds30s: curOdds,
      kickoffMs: q.kickoffMs, predictMs: features.asOfMs, jcLine: features.line, kyLine: pick.line } });
  if (!final.isSignal) deny("成交价门禁未通过", { reasons: final.reasons });
  Object.assign(intent, { prediction: q.prediction, evPct: q.ev, actualFrac: amount / balance,
    kellyFrac: pick.kellyFrac, side: pick.side + curLine, mode: "live" });

  // 3) 构造并提交（一次，acceptOdds=1 拒绝自动接受更差赔率）
  const oid = String(opt.oid), hid = String(g.hl.hid);
  const bet = {
    acceptOdds: 1, tenantId: 1, deviceType: 2, currencyCode: "CNY",
    deviceImei: "", fpId: "", openMiltSingle: 0, preBet: 0, developers: "ty", timeZone: 20,
    seriesOrders: [{
      seriesSum: 1, seriesType: 1, seriesValues: "单关", fullBet: 0,
      orderDetailList: [{
        marketId: hid, marketTypeFinally: "EU", matchId: String(m.mid), matchName: m.tnjc,
        matchType: 1, oddFinally: String(curOdds), odds: Number(opt.ov),
        playId: String(g.hpid), playName: String(g.hpn || ""),
        playOptionName: String(opt.on || opt.onb || ""),
        playOptions: String(opt.ot), playOptionsId: oid,
        sportId: String(m.csid === "2" ? "2" : "1"), tournamentId: String(m.tid),
        excellentOddsBet: 0, ol_bet_only_id: oid, front_bet_id: oid,
        marketValue: "", scoreBenchmark: "", betAmount: amount,
        sportName: m.csid === "2" ? "篮球" : "足球",
        tournamentLevel: Number(m.tlev || 1), dataSource: String(opt.cds || "A01"),
      }],
    }],
    bet_mode_type: "is_single", front_bet_ids: [oid], ol_bet_only_ids: [oid],
  };
  const bt = c.templates["betOrder/betPB"] || {
    url: new URL(t1.url).origin + "/yewu13/v1/betOrder/betPB?t=" + Date.now(),
    method: "POST", headers: t1.headers,
  };
  updateBook(rows => {
    if (rows.some(r => r.receiptState === "unknown" || (r.status === "open" && !r.orderNo && !r.betNo))) {
      throw new Error("存在结果未确认的订单，请先对账");
    }
    const metrics = computeRiskMetrics(rows, undefined, caps.circuitBreakerResetAt);
    if (metrics.seenMids.has(mid)) throw new Error("同场已有记录");
    if (fs.existsSync(path.join(EXP, "runtime", "KILL_SWITCH"))) throw new Error("已熔断");
    const riskCheck = checkCircuitBreakers({ mode: "live", allowLiveEnv: process.env.ALLOW_LIVE_BET,
      model, expectedTarget: home ? "home" : nba ? "spread" : "ah", metrics, risk: caps, balance });
    if (!riskCheck.ok) throw new Error(riskCheck.reasons.join("，"));
    gate = {
      single: amount >= singleMin && amount <= caps.singleMax,
      open: metrics.openRisk + amount <= caps.maxConcurrentOpenRisk,
      daily: metrics.dailyStake + amount <= caps.dailyMaxRisk,
      cumulative: metrics.realizedLoss + metrics.openRisk + amount <= caps.experimentMaxLoss,
    };
    if (!Object.values(gate).every(Boolean)) throw new Error("账本额度不足");
    const [size] = sizeCandidates([{ ev: intent.evPct, odds: curOdds }], { bankroll: balance, risk: caps, metrics });
    if (!size || size.stake < amount) throw new Error("成交价或余额变化导致超额");
    intent.kellyFrac = size.kellyFrac;
    rows.push(intent);
  });
  let receipt = { state: "unknown" };
  try {
    const resp = await fetch(bt.url, { method: "POST", headers: { ...bt.headers, "content-type": "application/json" },
      body: JSON.stringify(bet), signal: AbortSignal.timeout(15000) });
    const text = await resp.text();
    receipt = receiptState(resp.status, JSON.parse(text), unwrap(text));
  } catch { /* 超时或解包失败时保留预占额度，禁止重发。 */ }
  const entry = finishReservation(decisionId, receipt);
  const rec = { submitted: receipt.state === "accepted", state: receipt.state, entry, gate, balanceBefore: balance, openCountBefore: openCount };
  auth.atomicWrite(path.join(EXP, "decisions", decisionId + ".json"), JSON.stringify(rec, null, 2));
  console.log(JSON.stringify(rec));
})().catch((e) => { console.error("ERR " + e.message); process.exit(1); });
