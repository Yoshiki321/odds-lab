/**
 * tools/ky_sharp_scan.cjs — 跨庄实时尖盘对照与慢盘滞后扫描引擎（开云 KY vs Pinnacle / 市场共识尖盘）
 *
 * 核心量化原理（真正的 +EV 来源）：
 *   1. 不靠历史比分硬猜赛果，而是以全球最高效低水尖盘（Pinnacle / Betfair Exchange / Sharp Consensus）
 *      的保守去水公允概率（devigConservative = min(Shin, Power)）作为“真实价值锚”。
 *   2. 同盘口精确比价（零模型误差）：当开云 KY 与尖盘处于同一让球/大小球线或 1X2 时，直接计算
 *      EV = p_sharp_fair * odds_ky - 1，精准捕捉开云慢盘滞后与赔率错价。
 *   3. 跨盘口移盘滞后捕捉：当尖盘已先一步移盘（如 Pinnacle 走到 -0.75，开云滞留在 -0.5），
 *      足球用尖盘 1X2+OU 联合反演 Dixon-Coles 映射、NBA 用尖盘正态分差映射，并扣除跨线不确定性折扣（haircut）。
 *   4. 严格防错配与反假信号门禁：
 *      - match_crosswalk 唯一匹配（开赛时间差 <= 30 分钟 + 中英文队名唯一命中，歧义直接丢弃）
 *      - 异常高 EV 熔断（> +18% 视为坏点/主客反挂/封盘残影，严禁自动下单）
 *      - 尖盘时效检查（实时源超过 maxSharpAgeSec 自动拒绝）
 *
 * 尖盘数据源（自动按优先级接入）：
 *   1. The Odds API v4（配置环境变量 ODDS_API_KEY 或 runtime/sharp_api_credentials.json 里的 oddsApiKey）
 *   2. 本地尖盘快照文件（--sharp-file <jsonl|json>）
 *   3. 零密钥兜底：data/free_sources/football_data_fixtures.jsonl（fetch_football_data.py --fixtures 产出）
 *
 * 用法：
 *   node tools/ky_sharp_scan.cjs [--sport football|nba|all] [--hours 12] [--min-ev 0.025] [--sharp-file <path>]
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const zlib = require("node:zlib");
const auth = require("./ky_api_auth.cjs");
const {
  devigConservative,
  dcScoreMatrix,
  dcHandicapProbs,
  dcTotalProbs,
  fitDixonColesJoint,
  calcThreeStateEV,
  nbaSpreadProbs,
  nbaTotalProbs,
  normalInvCdf,
} = require("./pricing.cjs");
const { parseKaiyunLine } = require("./weekly_audit.cjs");
const { alignMatch } = require("./match_crosswalk.cjs");

const ROOT = path.resolve(__dirname, "..");
const EXP = path.join(ROOT, "data", "experiment_survival_100");
const SHARP_CRED_FILE = path.join(EXP, "runtime", "sharp_api_credentials.json");
const SHARP_CACHE_FILE = path.join(EXP, "runtime", "sharp_odds_cache.json");
const EVAL_DIR = path.join(EXP, "eval_logs");
const DEFAULT_FIXTURES = path.join(ROOT, "data", "free_sources", "football_data_fixtures.jsonl");

/** 开云中文联赛名 -> The Odds API sport_key 精确映射（先查开云免费赛程，按需拉取尖盘，节省 12x~24x 配额） */
const KY_LEAGUE_TO_ODDS_API = [
  { sport: "football", key: "soccer_epl", re: /英超|英格兰超级/i },
  { sport: "football", key: "soccer_spain_la_liga", re: /西甲|西班牙甲级/i },
  { sport: "football", key: "soccer_italy_serie_a", re: /意甲|意大利甲级/i },
  { sport: "football", key: "soccer_germany_bundesliga", re: /德甲|德国甲级/i },
  { sport: "football", key: "soccer_france_ligue_one", re: /法甲|法国甲级/i },
  { sport: "football", key: "soccer_uefa_champs_league", re: /欧冠|欧洲冠军/i },
  { sport: "football", key: "soccer_uefa_europa_league", re: /欧联|欧罗巴/i },
  { sport: "nba", key: "basketball_nba", re: /\bNBA\b|美职篮/i },
];

/** 从开云即将开赛列表中识别真正有赛程的 The Odds API sport_key（空赛程返回 []，零配额消耗） */
function detectActiveOddsApiSports(kyMatches, wantSport = "all", tidsObj = null) {
  const active = new Map(); // key -> sport
  const youthRe = /(u\d{2}|青年|预备|女足|女篮|wnba|g联赛|发展联盟)/i;
  // getOriginalDataPB 的场次对象无 tnjc；联赛名在 tids_obj 中按 tid 索引（字段 tn）
  const tidMap = new Map((Array.isArray(tidsObj) ? tidsObj : []).map((x) => [String(x.tid), String(x.tn || "")]));
  for (const m of kyMatches || []) {
    const sp = String(m.csid) === "2" ? "nba" : "football";
    if (wantSport !== "all" && sp !== wantSport) continue;
    const lg = String(m.tnjc || "") || tidMap.get(String(m.tid)) || "";
    if (!lg || youthRe.test(lg)) continue;
    for (const rule of KY_LEAGUE_TO_ODDS_API) {
      if (rule.sport === sp && rule.re.test(lg)) {
        active.set(rule.key, sp);
        break;
      }
    }
  }
  return Array.from(active.entries()).map(([key, sport]) => ({ key, sport }));
}

const HTTP_TIMEOUT_MS = 15000;
const DC_RHO = -0.10;
const SIGMA_NBA_SPREAD = 12.5;
const SIGMA_NBA_TOTAL = 17.5;
const VIRTUAL_RE = /梦幻|虚拟|电子|电竞|PANDA|EAFC|VS-|2K/i;

const SHARP_BOOK_PRIORITY = ["pinnacle", "betfair_ex_eu", "matchbook", "lowvig", "betonlineag", "bet365"];
const SHARP_CONSENSUS_BOOKS = new Set(["pinnacle", "betfair_ex_eu", "matchbook", "lowvig", "betonlineag"]);
const ODDS_API_SPORTS = {
  football: [
    "soccer_epl",
    "soccer_spain_la_liga",
    "soccer_italy_serie_a",
    "soccer_germany_bundesliga",
    "soccer_france_ligue_one",
    "soccer_uefa_champs_league",
    "soccer_uefa_europa_league",
  ],
  nba: ["basketball_nba"],
};

const DEFAULT_SHARP_OPTS = {
  minEv: 0.025,            // 相对尖盘公允价净 EV >= +2.5%
  maxEvSanity: 0.18,       // > +18% 视为坏点/主客反挂/封盘残影，直接拦截
  minOdds: 1.45,
  maxOdds: 5.50,
  maxKyMargin: 0.05,       // 开云两项盘口水钱硬门禁 <= 5.0%（797对实测：>=4.5%后CLV断崖恶化）
  lowOddsThreshold: 1.78,  // 低水侧尾险门槛（797对实测：<1.78低水侧盲买均值CLV -7%~-9.5%）
  lowOddsEvPremium: 0.01,  // 低水侧(<1.78)额外叠加 +1.0% 净EV缓冲（有效门槛 3.5%）
  maxWaterGap: null,       // 可选严格护栏（如 0.30）：开启后硬拦截低水侧 |oppOdds-odds| >= maxWaterGap
  maxSharpAgeSec: 300,     // 实时 API 尖盘时效上限 5 分钟（离线文件模式自动放宽）
  crossLineHaircutFb: 0.008,  // 足球跨线映射扣除 0.8% 模型不确定性折扣
  crossLineHaircutNba: 0.005, // NBA 跨线映射扣除 0.5% 折扣
  maxCrossLineDeltaFb: 0.5,   // 足球跨线最大允许偏差半个球（0.5）
  maxCrossLineDeltaNba: 3.0,  // NBA 跨线最大允许偏差 3 分
  maxAbsLineFb: 2.0,          // 足球跨线深盘上限
};

const ALLOW_INSECURE_TLS = process.env.KY_ALLOW_INSECURE_TLS === "1";

function httpsGet(u, headers = {}, { allowInsecure = ALLOW_INSECURE_TLS } = {}) {
  return new Promise((res, rej) => {
    const r = https.get(u, { headers, rejectUnauthorized: !allowInsecure, timeout: HTTP_TIMEOUT_MS }, (rr) => {
      let d = "";
      rr.on("data", (x) => (d += x));
      rr.on("end", () => res({ status: rr.statusCode, headers: rr.headers || {}, body: d }));
    });
    r.on("timeout", () => r.destroy(new Error("GET timeout")));
    r.on("error", rej);
  });
}

function httpsPost(u, bodyObj, headers = {}, { allowInsecure = ALLOW_INSECURE_TLS } = {}) {
  return new Promise((res, rej) => {
    const d = JSON.stringify(bodyObj);
    const r = https.request(
      u,
      {
        method: "POST",
        rejectUnauthorized: !allowInsecure,
        timeout: HTTP_TIMEOUT_MS,
        headers: { ...headers, "content-type": "application/json", "Content-Length": Buffer.byteLength(d) },
      },
      (rr) => {
        let s = "";
        rr.on("data", (x) => (s += x));
        rr.on("end", () => res(s));
      }
    );
    r.on("timeout", () => r.destroy(new Error("POST timeout")));
    r.on("error", rej);
    r.write(d);
    r.end();
  });
}

function unwrapKy(t) {
  const j = JSON.parse(t);
  if (typeof j.data === "string" && j.data.startsWith("H4sI")) {
    return JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8"));
  }
  return j;
}

/**
 * 解析开云单场盘口接口原始响应，区分：会话失效(0401013)、限流(0401038)、服务忙(0400500)、空数据与正常盘口。
 */
function parseMatchBaseResponse(rawText) {
  let j;
  try {
    j = JSON.parse(rawText);
  } catch {
    return { ok: false, retryable: true, fatal: false, code: null, reason: "match_base_invalid_json", base: null };
  }
  const code = j && j.code !== undefined && j.code !== null ? String(j.code) : null;
  if (code && code !== "0000000") {
    if (code === "0401013") {
      return { ok: false, retryable: false, fatal: true, code, reason: "ky_session_expired_0401013", base: null };
    }
    if (code === "0401038" || code === "0400500") {
      return { ok: false, retryable: true, fatal: false, code, reason: `ky_rate_limited_${code}`, base: null };
    }
    return { ok: false, retryable: false, fatal: false, code, reason: `ky_api_err_${code}`, base: null };
  }
  let dd = j;
  try {
    if (typeof j.data === "string" && j.data.startsWith("H4sI")) {
      dd = JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8"));
    }
  } catch {
    return { ok: false, retryable: true, fatal: false, code, reason: "match_base_gunzip_error", base: null };
  }
  const list = Array.isArray(dd) ? dd : (Array.isArray(dd && dd.data) ? dd.data : (dd && dd.data && dd.data.mid ? [dd.data] : []));
  const base = list[0] || null;
  if (!base || !base.mgt) {
    return { ok: false, retryable: true, fatal: false, code, reason: "match_base_empty", base: null };
  }
  return { ok: true, retryable: false, fatal: false, code: code || "0000000", reason: null, base };
}

/**
 * 带限流退避与会话失效快速熔断的单场盘口拉取器（解决连续并发触发 0401038 导致的 match_base_empty 漏扫）。
 */
async function fetchMatchBaseWithRetry(fetchOnce, { maxTries = 3, baseDelayMs = 700, jitterMs = 400, sleepFn = null, randFn = Math.random } = {}) {
  if (typeof fetchOnce !== "function") {
    throw new TypeError("fetchMatchBaseWithRetry requires fetchOnce function as first argument");
  }
  const sleep = sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let last = { ok: false, retryable: false, fatal: false, code: null, reason: "match_base_empty", base: null };
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    let raw;
    try {
      raw = await fetchOnce(attempt);
    } catch {
      last = { ok: false, retryable: true, fatal: false, code: null, reason: "match_base_fetch_error", base: null };
      if (attempt < maxTries) {
        await sleep(baseDelayMs * attempt + Math.floor(randFn() * jitterMs));
        continue;
      }
      return { ...last, attempts: attempt };
    }
    const parsed = parseMatchBaseResponse(raw);
    if (parsed.ok || parsed.fatal || !parsed.retryable) {
      return { ...parsed, attempts: attempt };
    }
    last = parsed;
    if (attempt < maxTries) {
      await sleep(baseDelayMs * attempt + Math.floor(randFn() * jitterMs));
    }
  }
  return { ...last, attempts: maxTries };
}

/**
 * 多尖盘低水反水钱加权共识（仅融合同盘口线的低水尖盘，权重 w_i = 1 / max(0.005, overround_i)）。
 * 每个尖盘先经 devigConservative 去水，保留单庄主锚作为对比。
 */
function combineSharpConsensus(entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  if (entries.length === 1) {
    const e = entries[0];
    return {
      book: e.book,
      odds: e.odds,
      fairProbs: e.fairProbs,
      primaryFairProbs: e.fairProbs,
      overround: e.overround,
      consensusBooks: [e.book],
      consensusBookCount: 1,
    };
  }
  const dim = entries[0].fairProbs.length;
  const weights = entries.map((e) => 1 / Math.max(0.005, Number.isFinite(e.overround) && e.overround > 0 ? e.overround : 0.02));
  const wSum = weights.reduce((a, b) => a + b, 0);
  const probs = new Array(dim).fill(0);
  for (let i = 0; i < entries.length; i++) {
    for (let j = 0; j < dim; j++) probs[j] += (weights[i] / wSum) * entries[i].fairProbs[j];
  }
  const books = entries.map((e) => e.book);
  return {
    book: `consensus(${books.join("+")})`,
    odds: entries[0].odds,
    fairProbs: probs,
    primaryFairProbs: entries[0].fairProbs,
    overround: entries[0].overround,
    consensusBooks: books,
    consensusBookCount: books.length,
  };
}

function loadOddsApiKey() {
  if (process.env.ODDS_API_KEY && process.env.ODDS_API_KEY.trim()) {
    return process.env.ODDS_API_KEY.trim();
  }
  try {
    const j = JSON.parse(fs.readFileSync(SHARP_CRED_FILE, "utf8"));
    if (j && typeof j.oddsApiKey === "string" && j.oddsApiKey.trim()) return j.oddsApiKey.trim();
  } catch {}
  return null;
}

/**
 * 从 The Odds API 单个事件对象提取尖盘公允概率（优先 Pinnacle，否则按权重取多尖盘中位共识）
 * 返回统一 SharpEvent 结构：{ sport, home, away, kickoffMs, sharpBook, updatedAtMs, h2h?, spread?, total? }
 */
function extractSharpFromOddsApiEvent(ev, sport) {
  if (!ev || !ev.home_team || !ev.away_team || !ev.commence_time) return null;
  const kickoffMs = Date.parse(ev.commence_time);
  if (!Number.isFinite(kickoffMs)) return null;

  const books = Array.isArray(ev.bookmakers) ? ev.bookmakers : [];
  if (!books.length) return null;

  // 按尖盘优先级排序
  const rank = (k) => {
    const idx = SHARP_BOOK_PRIORITY.indexOf(String(k || "").toLowerCase());
    return idx >= 0 ? idx : 99;
  };
  const sortedBooks = [...books].sort((a, b) => rank(a.key) - rank(b.key));
  const primary = sortedBooks[0];
  const updatedAtMs = Date.parse(primary.last_update || "") || Date.now();

  const collectMarket = (marketKey) => {
    const found = [];
    for (const b of sortedBooks) {
      const m = (b.markets || []).find((x) => x.key === marketKey);
      if (m && Array.isArray(m.outcomes) && m.outcomes.length >= 2) {
        found.push({ book: String(b.key || "").toLowerCase(), lastUpdateMs: Date.parse(m.last_update || b.last_update || "") || updatedAtMs, outcomes: m.outcomes });
      }
    }
    return found;
  };

  const out = {
    sport,
    home: ev.home_team,
    away: ev.away_team,
    kickoffMs,
    sharpBook: primary.key,
    bookCount: books.length,
    updatedAtMs,
    isLiveFeed: true,
  };

  // 1. H2H（足球 1X2 / NBA 独赢，优先融合同玩法多尖盘低水反水钱加权共识）
  const h2hEntries = [];
  for (const mH2h of collectMarket("h2h")) {
    if (h2hEntries.length > 0 && !SHARP_CONSENSUS_BOOKS.has(mH2h.book)) continue;
    const oH = mH2h.outcomes.find((o) => o.name === ev.home_team);
    const oA = mH2h.outcomes.find((o) => o.name === ev.away_team);
    const oD = mH2h.outcomes.find((o) => String(o.name).toLowerCase() === "draw");
    if (sport === "football" && oH && oD && oA) {
      const dv = devigConservative([Number(oH.price), Number(oD.price), Number(oA.price)]);
      if (dv) h2hEntries.push({ book: mH2h.book, odds: [Number(oH.price), Number(oD.price), Number(oA.price)], fairProbs: dv.probs, overround: dv.overround });
    } else if (sport === "nba" && oH && oA) {
      const dv = devigConservative([Number(oH.price), Number(oA.price)]);
      if (dv) h2hEntries.push({ book: mH2h.book, odds: [Number(oH.price), Number(oA.price)], fairProbs: dv.probs, overround: dv.overround });
    }
    if (h2hEntries.length === 1 && !SHARP_CONSENSUS_BOOKS.has(mH2h.book)) break;
  }
  if (h2hEntries.length) {
    out.h2h = combineSharpConsensus(h2hEntries);
  }

  // 2. Spreads（足球亚盘 / NBA 让分，仅融合与主尖盘完全同线的低水尖盘共识）
  const spList = collectMarket("spreads");
  const spEntries = [];
  let primarySpLine = null;
  for (const mSp of spList) {
    if (spEntries.length > 0 && !SHARP_CONSENSUS_BOOKS.has(mSp.book)) continue;
    const oH = mSp.outcomes.find((o) => o.name === ev.home_team);
    const oA = mSp.outcomes.find((o) => o.name === ev.away_team);
    if (oH && oA && Number.isFinite(Number(oH.point))) {
      const line = Number(oH.point);
      if (primarySpLine === null) primarySpLine = line;
      else if (Math.abs(line - primarySpLine) > 1e-6) continue;
      const dv = devigConservative([Number(oH.price), Number(oA.price)]);
      if (dv) spEntries.push({ book: mSp.book, line, odds: [Number(oH.price), Number(oA.price)], fairProbs: dv.probs, overround: dv.overround });
      if (spEntries.length === 1 && !SHARP_CONSENSUS_BOOKS.has(mSp.book)) break;
    }
  }
  if (spEntries.length) {
    out.spread = { ...combineSharpConsensus(spEntries), line: primarySpLine };
  }

  // 3. Totals（大小球 / NBA 总分，仅融合同线低水尖盘共识）
  const totList = collectMarket("totals");
  const totEntries = [];
  let primaryTotLine = null;
  for (const mTot of totList) {
    if (totEntries.length > 0 && !SHARP_CONSENSUS_BOOKS.has(mTot.book)) continue;
    const oOv = mTot.outcomes.find((o) => String(o.name).toLowerCase() === "over");
    const oUn = mTot.outcomes.find((o) => String(o.name).toLowerCase() === "under");
    if (oOv && oUn && Number.isFinite(Number(oOv.point))) {
      const line = Number(oOv.point);
      if (primaryTotLine === null) primaryTotLine = line;
      else if (Math.abs(line - primaryTotLine) > 1e-6) continue;
      const dv = devigConservative([Number(oOv.price), Number(oUn.price)]);
      if (dv) totEntries.push({ book: mTot.book, line, odds: [Number(oOv.price), Number(oUn.price)], fairProbs: dv.probs, overround: dv.overround });
      if (totEntries.length === 1 && !SHARP_CONSENSUS_BOOKS.has(mTot.book)) break;
    }
  }
  if (totEntries.length) {
    out.total = { ...combineSharpConsensus(totEntries), line: primaryTotLine };
  }

  return out.h2h || out.spread || out.total ? out : null;
}

/**
 * 从 Football-Data fixtures JSONL 行转为统一 SharpEvent 结构（零密钥兜底）
 */
function extractSharpFromFixtureRow(r) {
  if (!r || !r.date || !r.home || !r.away) return null;
  const timePart = r.timeUtc && /^\d{2}:\d{2}/.test(r.timeUtc) ? r.timeUtc : "15:00";
  const kickoffMs = Date.parse(`${r.date}T${timePart}:00Z`);
  if (!Number.isFinite(kickoffMs)) return null;

  const out = {
    sport: "football",
    home: r.home,
    away: r.away,
    kickoffMs,
    sharpBook: "football-data-pinnacle",
    bookCount: 1,
    updatedAtMs: Date.now(),
    isLiveFeed: false,
  };
  const o1x2 = r.sharpOpen1x2 || r.softOpen1x2;
  if (Array.isArray(o1x2) && o1x2.length === 3) {
    const dv = devigConservative(o1x2);
    if (dv) out.h2h = { book: "pinnacle/avg", odds: o1x2, fairProbs: dv.probs, overround: dv.overround };
  }
  const oAh = r.sharpOpenAh || r.ahOpen || r.softOpenAh;
  if (Number.isFinite(Number(r.ahLine)) && Array.isArray(oAh) && oAh.length === 2) {
    const dv = devigConservative(oAh);
    if (dv) out.spread = { book: "pinnacle/avg", line: Number(r.ahLine), odds: oAh, fairProbs: dv.probs, overround: dv.overround };
  }
  if (Array.isArray(r.ou25Open) && r.ou25Open.length === 2) {
    const dv = devigConservative(r.ou25Open);
    if (dv) out.total = { book: "pinnacle/avg", line: 2.5, odds: r.ou25Open, fairProbs: dv.probs, overround: dv.overround };
  }
  return out.h2h || out.spread || out.total ? out : null;
}

/**
 * 纯函数核心：对比单个开云盘口报价与尖盘公允锚，计算跨庄净 EV 与门禁状态
 * @param {object} kyOffer { sport, market: 'ah'|'1x2'|'ou'|'spread'|'total', side: '主'|'客'|'大'|'小'|'平', line, odds }
 * @param {object} sharpRef SharpEvent
 * @param {object} opts
 */
function evaluateCrossBookEdge(kyOffer, sharpRef, opts = {}) {
  const cfg = { ...DEFAULT_SHARP_OPTS, ...opts };
  const reject = (reason) => ({ ok: false, reason, ev: null });

  if (!kyOffer || !sharpRef) return reject("缺少开云报价或尖盘参考");
  const odds = Number(kyOffer.odds);
  if (!Number.isFinite(odds) || odds < cfg.minOdds || odds > cfg.maxOdds) {
    return reject(`开云赔率越界(${odds} 不在 [${cfg.minOdds}, ${cfg.maxOdds}])`);
  }

  // 开云两项盘口水钱硬门禁 + 水位差计算（若传入 kyMargin 或 oppOdds 则强制校验）
  let kyMargin = null;
  let waterGap = null;
  let isLowWaterSide = null;
  const oppVal = kyOffer.oppOdds !== undefined && kyOffer.oppOdds !== null ? Number(kyOffer.oppOdds) : NaN;
  if (Number.isFinite(oppVal) && oppVal > 1.0) {
    waterGap = +Math.abs(oppVal - odds).toFixed(4);
    isLowWaterSide = odds < oppVal;
  }
  if (kyOffer.kyMargin !== undefined && kyOffer.kyMargin !== null && Number.isFinite(Number(kyOffer.kyMargin))) {
    kyMargin = Number(kyOffer.kyMargin);
  } else if (Number.isFinite(oppVal) && oppVal > 1.0) {
    kyMargin = 1 / odds + 1 / oppVal - 1;
  }
  const kyMarginPct = kyMargin !== null ? +(kyMargin * 100).toFixed(2) : null;
  if (kyMargin !== null && Number.isFinite(cfg.maxKyMargin) && kyMargin > cfg.maxKyMargin + 1e-9) {
    return {
      ok: false,
      reason: `开云盘口水钱过高(${(kyMargin * 100).toFixed(2)}% > ${(cfg.maxKyMargin * 100).toFixed(1)}%)`,
      ev: null,
      kyMarginPct,
      waterGap,
    };
  }
  if (
    waterGap !== null &&
    isLowWaterSide === true &&
    cfg.maxWaterGap !== null &&
    cfg.maxWaterGap !== undefined &&
    Number.isFinite(Number(cfg.maxWaterGap)) &&
    Number(cfg.maxWaterGap) > 0 &&
    waterGap >= Number(cfg.maxWaterGap) - 1e-9
  ) {
    return {
      ok: false,
      reason: `开云极端低水山顶拦截(gap=${waterGap.toFixed(2)} >= ${Number(cfg.maxWaterGap).toFixed(2)})`,
      ev: null,
      kyMarginPct,
      waterGap,
    };
  }

  // 实时尖盘时效校验
  const nowMs = Number(opts.nowMs || Date.now());
  if (sharpRef.isLiveFeed && Number.isFinite(sharpRef.updatedAtMs)) {
    const ageSec = (nowMs - sharpRef.updatedAtMs) / 1000;
    if (ageSec > cfg.maxSharpAgeSec) {
      return reject(`尖盘数据过期(${Math.round(ageSec)}s > ${cfg.maxSharpAgeSec}s)`);
    }
  }

  const sport = kyOffer.sport || sharpRef.sport || "football";
  const mkt = kyOffer.market;
  const kyLine = kyOffer.line !== undefined && kyOffer.line !== null ? Number(kyOffer.line) : null;

  let pWin = null;
  let pPush = 0;
  let sameLine = false;
  let sharpLine = null;
  let sharpBook = sharpRef.sharpBook;
  let haircut = 0;
  let method = "";

  // Case 1: 足球 1X2 独赢同盘直接比价
  if (mkt === "1x2" && sharpRef.h2h && sharpRef.h2h.fairProbs.length === 3) {
    const idx = kyOffer.side === "主" ? 0 : kyOffer.side === "平" ? 1 : 2;
    pWin = sharpRef.h2h.fairProbs[idx];
    sameLine = true;
    sharpBook = sharpRef.h2h.book || sharpBook;
    method = "same_line_1x2";
  }

  // Case 2: 足球亚盘（同线零误差 vs 跨线 DC 映射）
  else if (sport === "football" && mkt === "ah" && Number.isFinite(kyLine)) {
    if (sharpRef.spread && Math.abs(sharpRef.spread.line - kyLine) <= 1e-6) {
      // 同线直接用尖盘保守去水公允胜率（最稳健，零模型误差）
      pWin = kyOffer.side === "主" ? sharpRef.spread.fairProbs[0] : sharpRef.spread.fairProbs[1];
      pPush = 0; // 条件胜率须在下方扣除退本份额
      sameLine = true;
      sharpLine = sharpRef.spread.line;
      sharpBook = sharpRef.spread.book || sharpBook;
      method = "same_line_ah";
    } else if (sharpRef.h2h && sharpRef.h2h.fairProbs.length === 3) {
      // 跨线滞后检测：用尖盘实时 1X2 + OU 拟合 Dixon-Coles 映射到开云滞后线位
      if (Math.abs(kyLine) > cfg.maxAbsLineFb + 1e-9) {
        return reject(`足球跨线深盘拦截(|line|=${Math.abs(kyLine)} > ${cfg.maxAbsLineFb})`);
      }
      if (sharpRef.spread && Math.abs(sharpRef.spread.line - kyLine) > cfg.maxCrossLineDeltaFb + 1e-9) {
        return reject(`足球跨线偏差过大(|${sharpRef.spread.line} - ${kyLine}| > ${cfg.maxCrossLineDeltaFb})`);
      }
      const ouTarget = sharpRef.total ? { line: sharpRef.total.line, pOver: sharpRef.total.fairProbs[0] } : null;
      const fit = fitDixonColesJoint(sharpRef.h2h.fairProbs, ouTarget, DC_RHO);
      if (!fit || fit.err > 0.012) return reject("尖盘 Dixon-Coles 拟合误差过高");
      const mat = dcScoreMatrix(fit.lh, fit.la, DC_RHO, 12);
      const hp = dcHandicapProbs(mat, kyLine);
      if (!hp) return reject("跨线盘口映射失败");
      pWin = kyOffer.side === "主" ? hp.pWin : hp.pLose;
      pPush = hp.pPush;
      sameLine = false;
      sharpLine = sharpRef.spread ? sharpRef.spread.line : null;
      sharpBook = sharpRef.h2h.book || sharpBook;
      haircut = cfg.crossLineHaircutFb;
      method = "cross_line_dc";
    } else {
      return reject("尖盘缺少可比对亚盘或 1X2 数据");
    }
  }

  // Case 3: NBA 让分（同线零误差 vs 跨线正态分差移盘映射）
  else if (sport === "nba" && mkt === "spread" && Number.isFinite(kyLine)) {
    if (!sharpRef.spread) return reject("尖盘缺少 NBA 让分参考");
    sharpLine = sharpRef.spread.line;
    sharpBook = sharpRef.spread.book || sharpBook;
    if (Math.abs(sharpLine - kyLine) <= 1e-6) {
      pWin = kyOffer.side === "主" ? sharpRef.spread.fairProbs[0] : sharpRef.spread.fairProbs[1];
      pPush = 0;
      sameLine = true;
      method = "same_line_nba_spread";
    } else {
      if (Math.abs(sharpLine - kyLine) > cfg.maxCrossLineDeltaNba + 1e-9) {
        return reject(`NBA 跨线偏差过大(|${sharpLine} - ${kyLine}| > ${cfg.maxCrossLineDeltaNba})`);
      }
      // 由尖盘精确让分线与主队穿盘公允概率反推隐含分差均值 mu = -sharpLine + sigma * normalInvCdf(pHomeCover)
      const pSharpHome = Math.max(0.02, Math.min(0.98, sharpRef.spread.fairProbs[0]));
      const muSharp = -sharpLine + SIGMA_NBA_SPREAD * normalInvCdf(pSharpHome);
      const sp = nbaSpreadProbs(muSharp, kyLine, SIGMA_NBA_SPREAD);
      if (!sp) return reject("NBA 跨线正态映射失败");
      pWin = kyOffer.side === "主" ? sp.pWin : sp.pLose;
      pPush = sp.pPush;
      sameLine = false;
      haircut = cfg.crossLineHaircutNba;
      method = "cross_line_nba_normal";
    }
  }

  // Case 4: 大小球 / NBA 总分
  else if ((mkt === "ou" || mkt === "total") && Number.isFinite(kyLine)) {
    if (!sharpRef.total) return reject("尖盘缺少大小球/总分参考");
    sharpLine = sharpRef.total.line;
    sharpBook = sharpRef.total.book || sharpBook;
    if (Math.abs(sharpLine - kyLine) <= 1e-6) {
      pWin = kyOffer.side === "大" ? sharpRef.total.fairProbs[0] : sharpRef.total.fairProbs[1];
      pPush = 0;
      sameLine = true;
      method = "same_line_total";
    } else if (sport === "nba") {
      if (Math.abs(sharpLine - kyLine) > cfg.maxCrossLineDeltaNba + 1e-9) {
        return reject(`NBA 总分跨线偏差过大`);
      }
      const pSharpOver = Math.max(0.02, Math.min(0.98, sharpRef.total.fairProbs[0]));
      const muTotal = sharpLine + SIGMA_NBA_TOTAL * normalInvCdf(pSharpOver);
      const tp = nbaTotalProbs(muTotal, kyLine, SIGMA_NBA_TOTAL);
      if (!tp) return reject("NBA 总分跨线映射失败");
      pWin = kyOffer.side === "大" ? tp.pWin : tp.pLose;
      pPush = tp.pPush;
      sameLine = false;
      haircut = cfg.crossLineHaircutNba;
      method = "cross_line_nba_total";
    } else if (sharpRef.h2h && sharpRef.h2h.fairProbs.length === 3) {
      if (Math.abs(sharpLine - kyLine) > cfg.maxCrossLineDeltaFb + 1e-9) {
        return reject("足球大小球跨线偏差过大");
      }
      const fit = fitDixonColesJoint(sharpRef.h2h.fairProbs, { line: sharpLine, pOver: sharpRef.total.fairProbs[0] }, DC_RHO);
      if (!fit || fit.err > 0.012) return reject("尖盘大小球 DC 拟合误差过高");
      const mat = dcScoreMatrix(fit.lh, fit.la, DC_RHO, 12);
      const tp = dcTotalProbs(mat, kyLine);
      if (!tp) return reject("足球大小球跨线映射失败");
      pWin = kyOffer.side === "大" ? tp.pWin : tp.pLose;
      pPush = tp.pPush;
      sameLine = false;
      haircut = cfg.crossLineHaircutFb;
      method = "cross_line_dc_total";
    } else {
      return reject("无法完成跨线大小球映射");
    }
  } else {
    return reject(`不支持的玩法比对: ${sport}/${mkt}`);
  }

  if (!Number.isFinite(pWin) || pWin <= 0 || pWin >= 1) return reject("公允概率计算异常");
  if (sameLine && mkt !== "1x2" && Math.abs(kyLine % 1) !== 0.5) {
    const cond = pWin;
    if (sport === "football" && sharpRef.h2h) {
      const ou = sharpRef.total ? { line: sharpRef.total.line, pOver: sharpRef.total.fairProbs[0] } : null;
      const fit = fitDixonColesJoint(sharpRef.h2h.fairProbs, ou, DC_RHO);
      if (fit && fit.err <= 0.012) {
        const mat = dcScoreMatrix(fit.lh, fit.la, DC_RHO, 12);
        pPush = (mkt === "ah" ? dcHandicapProbs(mat, kyLine) : dcTotalProbs(mat, kyLine))?.pPush;
      }
    } else if (sport === "nba" && Number.isInteger(kyLine)) {
      const spread = mkt === "spread";
      const ref = spread ? sharpRef.spread : sharpRef.total;
      const sigma = spread ? SIGMA_NBA_SPREAD : SIGMA_NBA_TOTAL;
      const mu = (spread ? -kyLine : kyLine) + sigma * normalInvCdf(ref.fairProbs[0]);
      pPush = (spread ? nbaSpreadProbs(mu, kyLine, sigma) : nbaTotalProbs(mu, kyLine, sigma))?.pPush;
    }
    if (!(pPush > 0 && pPush < 1)) return { ...reject("缺少走水估计，仅供条件收益观察"), conditionalEvPct: 100 * (cond * odds - 1) };
    pWin = cond * (1 - pPush);
  }
  const pLose = Math.max(0, 1 - pWin - pPush);
  const rawEv = calcThreeStateEV({ pWin, pPush, pLose }, odds);
  if (rawEv === null) return reject("EV 计算失败");
  const netEv = rawEv - haircut;

  if (netEv > cfg.maxEvSanity) {
    return {
      ok: false,
      reason: `异常超高EV熔断(${(netEv * 100).toFixed(2)}% > ${(cfg.maxEvSanity * 100).toFixed(0)}%，疑似坏点或主客反挂)`,
      ev: netEv * 100,
      rawEvPct: +(rawEv * 100).toFixed(2),
      sameLine,
      sharpBook,
      sharpLine,
      method,
    };
  }
  const isLowOdds = Number.isFinite(cfg.lowOddsThreshold) && odds < cfg.lowOddsThreshold;
  const effectiveMinEv = cfg.minEv + (isLowOdds && Number.isFinite(cfg.lowOddsEvPremium) ? cfg.lowOddsEvPremium : 0);
  const effectiveMinEvPct = +(effectiveMinEv * 100).toFixed(2);

  if (netEv < effectiveMinEv) {
    const lowTag = isLowOdds && cfg.lowOddsEvPremium > 0 ? "，低水加严" : "";
    return {
      ok: false,
      reason: `净EV不足(${(netEv * 100).toFixed(2)}% < ${(effectiveMinEv * 100).toFixed(1)}%${lowTag})`,
      ev: netEv * 100,
      pWin,
      pPush,
      sameLine,
      sharpBook,
      sharpLine,
      method,
      kyMarginPct,
      waterGap,
      effectiveMinEvPct,
    };
  }

  return {
    ok: true,
    reason: null,
    ev: netEv * 100,
    rawEvPct: +(rawEv * 100).toFixed(2),
    haircut, haircutPct: +(haircut * 100).toFixed(2),
    pWin,
    pPush,
    sameLine,
    sharpBook,
    sharpLine,
    method,
    kyMarginPct,
    waterGap,
    effectiveMinEvPct,
  };
}

function loadSharpCache() {
  try { return JSON.parse(fs.readFileSync(SHARP_CACHE_FILE, "utf8")); }
  catch { return {}; }
}

function saveSharpCache(cache) {
  try {
    fs.mkdirSync(path.dirname(SHARP_CACHE_FILE), { recursive: true });
    auth.atomicWrite(SHARP_CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch {}
}

/** 零额外扣点归档：把同一 Odds API 响应里的全庄家公开报价整理为单行 JSONL（不含凭据/请求头） */
function buildBestPriceArchiveLine(arr, nowMs, sport, sportKey, marketsParam) {
  return JSON.stringify({
    type: "best_prices",
    atMs: nowMs,
    at: new Date(nowMs).toISOString(),
    sport,
    sportKey,
    markets: marketsParam,
    events: (Array.isArray(arr) ? arr : []).map((ev) => ({
      id: ev.id,
      home: ev.home_team,
      away: ev.away_team,
      commence_time: ev.commence_time,
      bookmakers: (ev.bookmakers || []).map((b) => ({
        key: b.key,
        last_update: b.last_update,
        markets: (b.markets || []).map((m) => ({
          key: m.key,
          last_update: m.last_update,
          outcomes: (m.outcomes || []).map((o) => ({ name: o.name, price: o.price, point: o.point })),
        })),
      })),
    })),
  });
}

async function fetchSharpEvents(sport, sharpFile = "", { activeTargets = null, fullMarkets = false, cacheTtlSec = 300 } = {}) {
  if (sharpFile && fs.existsSync(sharpFile)) {
    const raw = fs.readFileSync(sharpFile, "utf8").trim();
    const events = [];
    if (raw.startsWith("[")) {
      const arr = JSON.parse(raw);
      for (const item of arr) {
        const parsed = item.bookmakers ? extractSharpFromOddsApiEvent(item, sport === "nba" ? "nba" : "football") : extractSharpFromFixtureRow(item);
        if (parsed) events.push(parsed);
      }
    } else {
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line);
          const parsed = item.bookmakers ? extractSharpFromOddsApiEvent(item, sport === "nba" ? "nba" : "football") : extractSharpFromFixtureRow(item);
          if (parsed) events.push(parsed);
        } catch {}
      }
    }
    return { source: `file:${path.basename(sharpFile)}`, events, creditsUsed: 0, creditsRemaining: null };
  }

  const apiKey = loadOddsApiKey();
  if (apiKey) {
    // 若传入开云实况活跃联赛列表，则只查询当前窗口真有比赛的联赛（无赛程=0请求=0扣点）
    let targets = Array.isArray(activeTargets)
      ? activeTargets
      : (sport === "all" ? ["football", "nba"] : [sport]).flatMap((sp) => (ODDS_API_SPORTS[sp] || []).map((key) => ({ key, sport: sp })));
    if (!targets.length) {
      return { source: "the-odds-api-v4(skipped-no-active-leagues)", events: [], creditsUsed: 0, creditsRemaining: null };
    }

    // 足球非半球盘与跨线映射均依赖 h2h 拟合 Dixon-Coles 估算 pPush，默认足球拉取 h2h,spreads，NBA 仅拉 spreads 省配额
    const cache = loadSharpCache();
    let cacheDirty = false;
    const nowMs = Date.now();
    const events = [];
    let creditsUsed = 0;
    let creditsRemaining = null;
    let cacheHits = 0;

    for (const { key, sport: sp } of targets) {
      const marketsParam = fullMarkets ? "h2h,spreads,totals" : (sp === "football" ? "h2h,spreads" : "spreads");
      const cacheKey = `${key}:${marketsParam}`;
      const cached = cache[cacheKey];
      if (cached && nowMs - Number(cached.fetchedAtMs || 0) <= cacheTtlSec * 1000 && Array.isArray(cached.events)) {
        for (const ev of cached.events) events.push(ev);
        cacheHits++;
        continue;
      }

      const url = `https://api.the-odds-api.com/v4/sports/${key}/odds/?apiKey=${encodeURIComponent(apiKey)}&regions=eu&markets=${marketsParam}&oddsFormat=decimal&bookmakers=pinnacle,betfair_ex_eu,matchbook,bet365`;
      try {
        const resp = await httpsGet(url, {}, { allowInsecure: false });
        const lastCost = Number(resp.headers["x-requests-last"]);
        const rem = Number(resp.headers["x-requests-remaining"]);
        if (Number.isFinite(lastCost)) creditsUsed += lastCost;
        else if (resp.status === 200) creditsUsed += fullMarkets ? 3 : (sp === "football" ? 2 : 1);
        if (Number.isFinite(rem)) creditsRemaining = rem;

        if (resp.status === 200) {
          const arr = JSON.parse(resp.body);
          // 零额外扣点归档同一响应中的全庄家公开报价，供后续最优价(line shopping)样本外研究；
          // 只写本地 eval_logs，不保存凭据/请求头，失败不影响主扫描流程。
          try {
            const day = new Date(nowMs + 8 * 3600e3).toISOString().slice(0, 10);
            const archiveLine = buildBestPriceArchiveLine(arr, nowMs, sp, key, marketsParam);
            fs.mkdirSync(EVAL_DIR, { recursive: true });
            fs.appendFileSync(path.join(EVAL_DIR, `best_prices_${day}.jsonl`), archiveLine + "\n", "utf8");
          } catch {}
          const parsedList = [];
          for (const ev of Array.isArray(arr) ? arr : []) {
            const parsed = extractSharpFromOddsApiEvent(ev, sp);
            if (parsed) {
              events.push(parsed);
              parsedList.push(parsed);
            }
          }
          cache[cacheKey] = { fetchedAtMs: nowMs, events: parsedList };
          cacheDirty = true;
        }
      } catch {}
    }
    if (cacheDirty) saveSharpCache(cache);
    return {
      source: "the-odds-api-v4",
      events,
      activeLeagues: targets.map((t) => t.key),
      cacheHits,
      creditsUsed,
      creditsRemaining,
    };
  }

  // 零密钥兜底：读取 football_data_fixtures.jsonl
  if ((sport === "football" || sport === "all") && fs.existsSync(DEFAULT_FIXTURES)) {
    const events = [];
    for (const line of fs.readFileSync(DEFAULT_FIXTURES, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = extractSharpFromFixtureRow(JSON.parse(line));
        if (parsed) events.push(parsed);
      } catch {}
    }
    return { source: "football-data-fixtures", events };
  }

  return { source: "none", events: [] };
}

function parseCliArgs(argv) {
  const getVal = (k, d) => {
    const i = argv.indexOf(k);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
  };
  // 同时兼容位置参数 [hours] [minEv]（供 ky_auto_executor.cjs 统一调用）
  const posNums = argv.filter((a) => !a.startsWith("--") && Number.isFinite(Number(a)));
  return {
    sport: String(getVal("--sport", "all")).toLowerCase(),
    hours: Number(getVal("--hours", posNums[0] || "12")),
    minEv: Number(getVal("--min-ev", posNums[1] || String(DEFAULT_SHARP_OPTS.minEv))),
    maxKyMargin: Number(getVal("--max-margin", String(DEFAULT_SHARP_OPTS.maxKyMargin))),
    maxWaterGap: getVal("--max-water-gap", "") ? Number(getVal("--max-water-gap", "")) : DEFAULT_SHARP_OPTS.maxWaterGap,
    sharpFile: getVal("--sharp-file", ""),
    fullMarkets: argv.includes("--full-markets"),
    cacheTtlSec: Number(getVal("--cache-ttl", "300")),
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const c = auth.load();
  if (!c || !c.templates || !c.templates.getOriginalDataPB || !c.templates.getMatchBaseInfoByOddsPB) {
    console.log(JSON.stringify({
      ok: false,
      source: "kaiyun-no-cred",
      message: "未配置开云凭据模板（getOriginalDataPB / getMatchBaseInfoByOddsPB），跳过尖盘 API 请求以节省配额。",
    }));
    process.exit(0);
  }

  // 第 1 步：先免费拉取开云即将开赛列表，识别真实活跃联赛，避免白白消耗 The Odds API 配额
  const t = c.templates.getOriginalDataPB;
  const d = unwrapKy((await httpsGet(t.url.replace(/t=\d+/, "t=" + Date.now()), t.headers)).body);
  const ml = d.matchsList || [];
  const now = Date.now();
  const wantCsids = opts.sport === "football" ? ["1"] : opts.sport === "nba" ? ["2"] : ["1", "2"];

  const fut = ml
    .filter((m) => {
      const k = Number(m.mgt);
      if (!wantCsids.includes(String(m.csid))) return false;
      if (VIRTUAL_RE.test(String(m.tnjc || "")) || VIRTUAL_RE.test(String(m.mhn || ""))) return false;
      return k > now + 15 * 60000 && k < now + opts.hours * 3600e3;
    })
    .sort((a, b) => Number(a.mgt) - Number(b.mgt));

  const activeTargets = detectActiveOddsApiSports(fut.slice(0, 1200), opts.sport, d.tids_obj);

  // 第 2 步：仅对真实有赛程的联赛按需请求尖盘（单联赛 1 点 + 5 分钟本地缓存）
  const sharpData = await fetchSharpEvents(opts.sport, opts.sharpFile, {
    activeTargets,
    fullMarkets: opts.fullMarkets,
    cacheTtlSec: opts.cacheTtlSec,
  });
  if (!sharpData.events.length) {
    console.log(JSON.stringify({
      ok: true,
      source: sharpData.source,
      activeLeagues: sharpData.activeLeagues || [],
      creditsUsed: sharpData.creditsUsed ?? 0,
      creditsRemaining: sharpData.creditsRemaining ?? null,
      message: activeTargets.length === 0
        ? `未来 ${opts.hours}h 内目标五大联赛/欧冠/NBA 无开云赛程，0 扣点跳过`
        : "未获取到尖盘参考数据（请检查 ODDS_API_KEY 或 fixtures 文件）",
    }));
    process.exit(0);
  }

  const t2 = c.templates.getMatchBaseInfoByOddsPB;
  const rows = [];
  const diagRows = [];
  const skipRows = [];
  const skipStats = {};
  const alignStats = {};
  const diagAt = new Date().toISOString();
  let matchedCount = 0;
  let retriesSucceeded = 0;
  let sessionExpiredAborted = false;
  const paceMs = Number.isFinite(opts.paceMs) && opts.paceMs >= 0 ? opts.paceMs : 350;

  // 扩大扫描上限：热门联赛正赛常排在青年队/低级别赛之后，200 会截掉欧冠等主流场次
  for (const m of fut.slice(0, 1200)) {
    const sp = String(m.csid) === "2" ? "nba" : "football";
    const pool = sharpData.events.filter((e) => e.sport === sp);
    const al = alignMatch({ kickoffMs: Number(m.mgt), home: m.mhn, away: m.man }, pool);
    alignStats[al.status] = (alignStats[al.status] || 0) + 1;
    if (al.status !== "matched") continue;
    matchedCount++;
    const sharpRef = al.match;
    const kickoffFallback = new Date(Number(m.mgt) + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
    // 对齐成功但未能评估的场次也落盘（如接口失败/盘口暂挂/无目标玩法），便于解释“影子有信号、实单无候选”
    const skip = (reason) => {
      skipStats[reason] = (skipStats[reason] || 0) + 1;
      skipRows.push({
        at: diagAt, mid: String(m.mid), sport: sp, home: m.mhn, away: m.man, kickoff: kickoffFallback,
        sharpBook: sharpRef.sharpBook || null,
        sharpLine: sharpRef.spread ? sharpRef.spread.line : (sharpRef.total ? sharpRef.total.line : null),
        reason,
      });
    };

    if (matchedCount > 1 && paceMs > 0) {
      await new Promise((r) => setTimeout(r, paceMs));
    }
    const fetched = await fetchMatchBaseWithRetry(async () => {
      const body = Object.assign(JSON.parse(t2.post || "{}"), { mid: m.mid });
      return httpsPost(t2.url.replace(/t=\d+/, "t=" + Date.now()), body, t2.headers);
    }, { maxTries: 3, baseDelayMs: 700, jitterMs: 400 });
    if (!fetched.ok) {
      skip(fetched.reason || "match_base_empty");
      if (fetched.fatal) {
        sessionExpiredAborted = true;
        break;
      }
      continue;
    }
    if (fetched.attempts > 1) retriesSucceeded++;
    const base = fetched.base;

    const groups = ((base.playData && base.playData.length ? base.playData : base.hpsData) || []).flatMap((x) => x.hps || []);
    const kickoff = new Date(Number(m.mgt) + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ");

    // 提取开云对应让球/让分主盘（足球 hpid=4, NBA hpid=39）
    const wantedHpid = sp === "nba" ? "39" : "4";
    const hc = groups.find((g) => String(g.hpid) === wantedHpid);
    if (!hc) {
      skip("no_hpid_group");
    } else if (!hc.hl || !Array.isArray(hc.hl.ol) || !hc.hl.ol.length) {
      skip("no_handicap_options");
    } else {
      const kyLine = parseKaiyunLine(hc.hl.hv);
      if (!Number.isFinite(kyLine)) {
        skip("invalid_line");
      } else {
        for (const o of hc.hl.ol) {
          const odds = Number(o.ov) / 1e5;
          const opp = hc.hl.ol.find((x) => x !== o && Number(x.ov) > 1e5);
          const oppOdds = opp ? Number(opp.ov) / 1e5 : null;
          const side = String(o.ot) === "1" ? "主" : "客";
          const res = evaluateCrossBookEdge(
            { sport: sp, market: sp === "nba" ? "spread" : "ah", side, line: kyLine, odds, oppOdds },
            sharpRef,
            { minEv: opts.minEv, maxKyMargin: opts.maxKyMargin, maxWaterGap: opts.maxWaterGap, nowMs: now }
          );
          // 全量评估落盘（含负 EV 与被拒原因），用于后续门槛校准/回测，零额外 API 消耗
          diagRows.push({
            at: diagAt, mid: String(m.mid), sport: sp, league: String(base.tnjc || m.tnjc || ""),
            home: m.mhn, away: m.man, kickoff, side, line: kyLine, rawLine: String(hc.hl.hv || ""),
            odds: +odds.toFixed(3), oppOdds: oppOdds ? +oppOdds.toFixed(3) : null,
            kyMarginPct: res.kyMarginPct ?? null, waterGap: res.waterGap ?? null,
            sharpBook: res.sharpBook || sharpRef.sharpBook || null,
            sharpLine: res.sharpLine ?? (sharpRef.spread ? sharpRef.spread.line : (sharpRef.total ? sharpRef.total.line : null)),
            method: res.method || null, ok: !!res.ok, evPct: res.ev ?? null, conditionalEvPct: res.conditionalEvPct ?? null, rawEvPct: res.rawEvPct ?? null,
            pWin: res.pWin ?? null, pPush: res.pPush ?? null, sameLine: res.sameLine ?? null,
            reason: res.reason || null, minEv: opts.minEv, effectiveMinEvPct: res.effectiveMinEvPct ?? null,
          });
          if (res.ok) {
            rows.push({
              mid: m.mid,
              sport: sp,
              strategy: "sharp",
              league: String(base.tnjc || m.tnjc || ""),
              home: m.mhn,
              away: m.man,
              kickoff, kickoffMs: Number(m.mgt),
              line: kyLine,
              rawLine: String(hc.hl.hv || ""),
              side,
              odds,
              oppOdds: oppOdds ? +oppOdds.toFixed(2) : null,
              kyMarginPct: res.kyMarginPct ?? null,
              waterGap: res.waterGap ?? null,
              pWin: res.pWin,
              pPush: res.pPush,
              ev: res.ev, haircut: res.haircut, requiredEv: res.effectiveMinEvPct / 100,
              sameLine: res.sameLine,
              sharpBook: res.sharpBook,
              sharpLine: res.sharpLine,
              sharpMethod: res.method,
              sharpSource: sharpData.source,
            });
          }
        }
      }
    }
  }

  // 每次扫描追加：1 条 summary + 全部 offer 评估（含负 EV），供云端/本地复盘校准
  try {
    fs.mkdirSync(EVAL_DIR, { recursive: true });
    const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    const evalFile = path.join(EVAL_DIR, `sharp_${day}.jsonl`);
    const summary = {
      type: "summary", at: diagAt, source: sharpData.source, sport: opts.sport, hours: opts.hours, minEv: opts.minEv,
      activeLeagues: (sharpData.activeLeagues || []).length, sharpEvents: sharpData.events.length, futureMatches: fut.length,
      alignStats, aligned: matchedCount, evaluatedOffers: diagRows.length, candidates: rows.length,
      skippedAligned: skipRows.length, skipStats, retriesSucceeded, sessionExpiredAborted,
      creditsUsed: sharpData.creditsUsed ?? 0, creditsRemaining: sharpData.creditsRemaining ?? null, cacheHits: sharpData.cacheHits ?? 0,
    };
    fs.appendFileSync(evalFile, [summary, ...diagRows.map((r) => ({ type: "edge", ...r })), ...skipRows.map((r) => ({ type: "skip", ...r }))].map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  } catch {}

  rows.sort((a, b) => b.ev - a.ev);
  console.log(`sharp_source=${sharpData.source} active_leagues=${(sharpData.activeLeagues || []).length} sharp_events=${sharpData.events.length} aligned=${matchedCount} candidates=${rows.length} credits_used=${sharpData.creditsUsed ?? 0} credits_remaining=${sharpData.creditsRemaining ?? "N/A"} cache_hits=${sharpData.cacheHits ?? 0}`);
  for (const r of rows.slice(0, 15)) console.log(JSON.stringify(r));
}

module.exports = {
  extractSharpFromOddsApiEvent,
  extractSharpFromFixtureRow,
  evaluateCrossBookEdge,
  detectActiveOddsApiSports,
  buildBestPriceArchiveLine,
  parseMatchBaseResponse,
  fetchMatchBaseWithRetry,
  combineSharpConsensus,
  SHARP_CONSENSUS_BOOKS,
  DEFAULT_SHARP_OPTS,
};

if (require.main === module) {
  main().catch((e) => {
    console.error("ERR " + e.message);
    process.exit(1);
  });
}
