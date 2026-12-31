/**
 * ky_trial_bet.cjs — 小额试水手动确认后的一次性接口下单
 * 用法: TRIAL_CONFIRM=YES_I_CONFIRM node tools/ky_trial_bet.cjs <mid> <hpid> <ot> <amount> <预期赔率> <预期线位> [--dry-run]
 * 规则（trial_config.json）：单注固定 5 元、日上限 20 元、最多 1 单在途；
 * 必须已有 trial-order.cjs 生成的同场同方向同线建议；只提交一次，不重试。
 * 不修改任何模型 verified / 不放宽模型门禁；失败即拒绝。
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const auth = require("./ky_api_auth.cjs");
const { readBook, updateBook, finishReservation, receiptState } = require("./order_ledger.cjs");
const { parseKaiyunLine } = require("./weekly_audit.cjs");

const ROOT = path.resolve(__dirname, "..");
const EXP = path.join(ROOT, "data", "experiment_survival_100");
const AUTO = path.join(ROOT, "ops", "oddslab-auto");
const STATE = path.join(AUTO, "state");
const LOGS = path.join(AUTO, "logs");
const unwrap = (t) => { const j = JSON.parse(t); return typeof j.data === "string" && j.data.startsWith("H4sI") ? JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8")) : j; };
const deny = (reason, extra) => { console.log(JSON.stringify({ ok: false, rejected: reason, ...(extra || {}) }, null, 1)); process.exit(1); };
const bjDate = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
const parseTime = (s) => {
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(String(s))) return Date.parse(String(s).slice(0, 19).replace(" ", "T") + "+08:00");
  return Date.parse(s);
};

(async () => {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const acceptSlippage = args.includes("--accept-slippage");
  const pos = args.filter((a) => !a.startsWith("--"));
  const [mid, hpidWanted, otWanted, amountStr, expOddsStr, expLineStr] = pos;
  if (!dryRun && process.env.TRIAL_CONFIRM !== "YES_I_CONFIRM") deny("试单已锁定：需显式设置环境变量 TRIAL_CONFIRM=YES_I_CONFIRM");
  if (!mid || !hpidWanted || !otWanted || !amountStr || !expOddsStr || !expLineStr) deny("参数不全：需要 mid hpid ot amount 预期赔率 预期线位");
  const amount = Number(amountStr), expOdds = Number(expOddsStr), expLine = String(expLineStr);
  if (!Number.isSafeInteger(amount) || amount <= 0) deny("金额无效");
  if (!Number.isFinite(expOdds) || expOdds <= 1) deny("预期赔率无效");
  if (parseKaiyunLine(expLine) == null) deny("预期线位无效");
  if (!["1", "2"].includes(String(otWanted))) deny("方向无效");
  const side = String(otWanted) === "1" ? "主" : "客";

  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(path.join(EXP, "trial_config.json"), "utf8")); } catch (e) { deny("试单配置读取失败", { error: e.message }); }
  if (!cfg || cfg.active !== true || cfg.autoSubmit !== false || cfg.requireManualConfirm !== true) deny("试单配置未激活或缺少人工确认约束");
  if (!(amount >= Number(cfg.singleMin)) || !(amount <= Number(cfg.singleMax))) deny("金额不在试单上下限", { min: cfg.singleMin, max: cfg.singleMax });
  if (amount !== Number(cfg.fixedStake || 5)) deny("试单必须使用固定注额", { fixedStake: cfg.fixedStake });

  let caps;
  try { caps = JSON.parse(fs.readFileSync(path.join(EXP, "risk_config.json"), "utf8")); } catch (e) { deny("风控配置读取失败", { error: e.message }); }
  if (!(amount >= Number(caps.singleMin ?? 1)) || !(amount <= Number(caps.singleMax ?? 0))) deny("金额超出 risk_config 上下限", { min: caps.singleMin, max: caps.singleMax });
  if (fs.existsSync(path.join(EXP, "runtime", "KILL_SWITCH"))) deny("已熔断");

  let login;
  try { login = JSON.parse(fs.readFileSync(path.join(EXP, "runtime", "login_status.json"), "utf8").replace(/^\uFEFF/, "")); } catch { deny("缺少登录状态"); }
  const loginAt = parseTime(login.checkedAt);
  if (login.ok !== true || !Number.isFinite(loginAt) || Date.now() - loginAt > 15 * 60000 || loginAt - Date.now() > 5 * 60000) deny("登录状态未确认或超过 15 分钟");

  let proposalState;
  try { proposalState = JSON.parse(fs.readFileSync(path.join(STATE, "trial_proposal_latest.json"), "utf8").replace(/^\uFEFF/, "")); } catch { deny("缺少试单建议文件"); }
  const proposal = (proposalState.proposals || []).find((p) => String(p.mid) === String(mid) && p.side === side &&
    Math.abs(Number(p.line) - parseKaiyunLine(expLine)) <= 1e-6 && Number(p.stake) === amount);
  if (!proposal) deny("未找到匹配的当日试单建议（场次/方向/线位/注额）");
  if (!(Number(proposal.odds) <= expOdds + 1e-9)) {
    const slip = Number(proposal.odds) - expOdds;
    if (!(acceptSlippage && Number.isFinite(slip) && slip > 0 && slip <= 0.10 + 1e-9)) {
      deny("预期赔率低于建议赔率（需显式 --accept-slippage，且滑点不超过 0.10）", { proposalOdds: proposal.odds, expect: expOdds, slip: +slip.toFixed(3) });
    }
  }

  const c = auth.load();
  if (!c || !c.templates) deny("无凭据");
  const t1 = c.templates.getMatchBaseInfoByOddsPB;
  if (!t1) deny("无赔率接口模板");

  const body = JSON.parse(t1.post || "{}"); body.mid = String(mid);
  const rawOdds = await (await fetch(t1.url, { method: t1.method, headers: t1.headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) })).text();
  const o = unwrap(rawOdds);
  const m = (Array.isArray(o) ? o : o?.data || [])[0];
  if (!m || String(m.mid) !== String(mid)) deny("场次不存在或返回不匹配");
  const kickoffMs = Number(m.mgt);
  const now = Date.now();
  if (!(kickoffMs > now)) deny("已开赛");
  const remainMin = (kickoffMs - now) / 60000;
  if (remainMin < 30 || remainMin > 480) deny("不在赛前 [30min, 8h] 时间窗", { remainMin: +remainMin.toFixed(1) });

  const groups = ((m.playData && m.playData.length ? m.playData : m.hpsData) || []).flatMap((x) => x.hps || []);
  const g = groups.find((x) => String(x.hpid) === String(hpidWanted));
  if (!g) deny("无该玩法盘口", { available: groups.map((x) => x.hpid) });
  if (!g.hl || !Array.isArray(g.hl.ol) || g.hl.ol.length < 2) deny("盘口无有效选项（可能已挂起）");
  const opt = g.hl.ol.find((x) => String(x.ot) === String(otWanted));
  if (!opt) deny("无该方向选项", { options: g.hl.ol.map((x) => x.ot) });
  if (opt.isSuspended || g.hl.isSuspended) deny("盘口挂起");
  const curOdds = Number(opt.ov) / 100000;
  const curLine = String(g.hl.hv ?? "");
  const nCur = parseKaiyunLine(curLine), nExp = parseKaiyunLine(expLine);
  if (!Number.isFinite(curOdds) || curOdds <= 1 || curOdds < expOdds) deny("报价缺失或已恶化", { expect: expOdds, now: curOdds });
  if (Math.abs(curOdds - expOdds) > 0.10) deny("赔率偏差超过 0.10", { expect: expOdds, now: curOdds });
  if (nCur === null || nExp === null || Math.abs(nCur - nExp) > 1e-6) deny("线位已变化", { expect: expLine, now: curLine });

  const balResp = await (await fetch(new URL(t1.url).origin + "/yewu12/user/amount?t=" + now, { headers: t1.headers, signal: AbortSignal.timeout(10000) })).json();
  const balance = Number(balResp?.data?.amount);
  if (!Number.isFinite(balance) || balance < amount) deny("余额不足或读取失败", { balance, amount });

  const { rows } = readBook();
  if (rows.some((r) => r.receiptState === "unknown")) deny("存在未确认回执，先核账");
  const openRows = rows.filter((r) => r.status === "open");
  if (openRows.length >= Number(cfg.maxOpenTrialOrders || 1)) deny("已达试单在途上限", { open: openRows.length });
  const today = bjDate(now);
  const todayStake = rows.filter((r) => r.trial === true && bjDate(Date.parse(r.placedAt || r.at || "")) === today)
    .reduce((s, r) => s + Number(r.stake || r.amount || 0), 0);
  if (todayStake + amount > Number(cfg.dailyMaxStake)) deny("超过试单日上限", { todayStake, dailyMaxStake: cfg.dailyMaxStake });

  const decisionId = "TRIAL-" + crypto.randomUUID();
  const event = `${m.mhn || ""} v ${m.man || ""}`.trim();
  const lineVal = nCur;
  const optionName = String(opt.onb || opt.on || "");
  const intent = {
    decisionId, at: new Date(now).toISOString(), placedAt: new Date(now).toISOString(),
    mid: String(mid), event, league: m.tnjc || "", sport: String(m.csid) === "2" ? "nba" : "football", sportId: String(m.csid || ""),
    market: g.hpn || g.hpid, play: g.hpn || g.hpid,
    side: optionName || `${side} ${curLine}`, option: optionName || `${side} ${curLine}`,
    marketValue: optionName || `${side} ${curLine}`, originalMarketValue: curLine,
    line: lineVal, odds: curOdds, amount, stake: amount,
    status: "open", result: null, pnl: null, receiptState: "unknown",
    trial: true, trialMode: cfg.mode, trialProposalAt: proposalState.at || null, proposalEvPct: proposal.evPct,
    proposalOdds: Number(proposal.odds), slippageFromProposal: +(Number(proposal.odds) - curOdds).toFixed(3),
    verifiedEdge: false, balanceSnapshot: balance,
  };

  const preview = {
    ok: true, dryRun, decisionId, event, league: intent.league, sport: intent.sport, mid: String(mid),
    hpid: String(hpidWanted), side, line: lineVal, curLine, odds: curOdds, amount,
    kickoffBJ: new Date(kickoffMs + 8 * 3600e3).toISOString().replace("T", " ").slice(0, 19),
    remainMin: +remainMin.toFixed(1), balance, todayStake, dailyMaxStake: cfg.dailyMaxStake, openRows: openRows.length,
    proposalOdds: Number(proposal.odds), slippageFromProposal: +(Number(proposal.odds) - curOdds).toFixed(3),
  };
  if (dryRun) { console.log(JSON.stringify({ ...preview, note: "dry-run：未写入账本、未提交订单" }, null, 1)); process.exit(0); }

  updateBook((bookRows) => {
    if (bookRows.some((r) => r.receiptState === "unknown")) throw new Error("存在未确认回执，先核账");
    if (bookRows.filter((r) => r.status === "open").length >= Number(cfg.maxOpenTrialOrders || 1)) throw new Error("已达试单在途上限");
    const ts = bookRows.filter((r) => r.trial === true && bjDate(Date.parse(r.placedAt || r.at || "")) === today)
      .reduce((s, r) => s + Number(r.stake || r.amount || 0), 0);
    if (ts + amount > Number(cfg.dailyMaxStake)) throw new Error("超过试单日上限");
    bookRows.push(intent);
  });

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
    url: new URL(t1.url).origin + "/yewu13/v1/betOrder/betPB?t=" + Date.now(), method: "POST", headers: t1.headers,
  };
  let receipt = { state: "unknown" };
  try {
    const resp = await fetch(bt.url, { method: "POST", headers: { ...bt.headers, "content-type": "application/json" }, body: JSON.stringify(bet), signal: AbortSignal.timeout(15000) });
    const text = await resp.text();
    receipt = receiptState(resp.status, JSON.parse(text), unwrap(text));
  } catch { /* 超时或解析失败保留预占并标记 unknown，禁止重发 */ }
  const entry = finishReservation(decisionId, receipt);
  const rec = { submitted: receipt.state === "accepted", state: receipt.state, entry };
  try {
    fs.mkdirSync(path.join(EXP, "decisions"), { recursive: true });
    auth.atomicWrite(path.join(EXP, "decisions", decisionId + ".json"), JSON.stringify({ ...preview, receipt: rec }, null, 2));
  } catch {}
  try {
    fs.mkdirSync(LOGS, { recursive: true });
    fs.appendFileSync(path.join(LOGS, `trial-bet-${today}.jsonl`), JSON.stringify({
      at: new Date().toISOString(), task: "trial-bet", decisionId, mid: String(mid), event, side, line: lineVal,
      odds: curOdds, amount, state: receipt.state, submitted: receipt.state === "accepted", balanceBefore: balance,
    }) + "\n");
  } catch {}
  console.log(JSON.stringify({ ok: receipt.state === "accepted", submitted: receipt.state === "accepted", state: receipt.state, decisionId, event, side, line: lineVal, odds: curOdds, amount }, null, 1));
  process.exit(receipt.state === "accepted" ? 0 : 1);
})().catch((e) => { console.error(JSON.stringify({ ok: false, error: e.message })); process.exit(1); });
