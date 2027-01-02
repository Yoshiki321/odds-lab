/**
 * ky_nba_scan.cjs — NBA 纯接口扫盘 + 市场先验正态分差 EV 扫描器（只读，不下单）
 *
 * 逻辑：
 *  1) 从开云 getOriginalDataPB 筛选 NBA 真实赛程（csid=2，排除 2K/VS-/虚拟篮球）
 *  2) 拉取单场盘口（hpid=37 独赢、hpid=39 让分、hpid=38 大小分）
 *  3) 独赢 2-way Power 去水 → 反推市场隐含分差均值 μ（σ=12.5）→ 结合 ESPN 当日伤停情报修正（如有）
 *  4) 计算让分盘主/客精确三态概率（含整数盘 ±0.5 走水连续性修正）与净 EV
 *
 * 用法: node tools/ky_nba_scan.cjs [hours=12] [minEv=0.025]
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const https = require("node:https");
const auth = require("./ky_api_auth.cjs");
const { devigPower, nbaMuFromMoneyline, nbaSpreadProbs, calcThreeStateEV } = require("./pricing.cjs");
const { parseKaiyunLine } = require("./weekly_audit.cjs");
const { fetchMatchBaseWithRetry } = require("./ky_sharp_scan.cjs");
const { teamMatch } = require("./match_crosswalk.cjs");

const ROOT = path.resolve(__dirname, "..");
const FREE_DIR = path.join(ROOT, "data", "free_sources");
const VIRTUAL = /梦幻|虚拟|电子|电竞|PANDA|EAFC|VS-|2K|E-BASKETBALL/i;
const NBA_LEAGUE = /NBA|美职篮|美国职业篮球/i;
const HTTP_TIMEOUT_MS = 15000;
const NBA_SIGMA = 12.5;
const DEFAULT_NBA_QUALITY_GATE = {
  maxAbsLine: 9.5,
  maxFavProb: 0.80,
};

/** NBA 让分盘质量门：拦截深盘尾部与极端强弱悬殊（常数 σ 正态假设在尾部易系统性高估 EV） */
function evaluateNbaQualityGate(r, opts = {}) {
  const maxAbsLine = Number.isFinite(opts.maxAbsLine) ? opts.maxAbsLine : DEFAULT_NBA_QUALITY_GATE.maxAbsLine;
  const maxFavProb = Number.isFinite(opts.maxFavProb) ? opts.maxFavProb : DEFAULT_NBA_QUALITY_GATE.maxFavProb;
  const reasons = [];
  if (Number.isFinite(r.line) && Math.abs(r.line) > maxAbsLine) {
    reasons.push(`NBA深盘尾部拦截(|line|=${Math.abs(r.line)}>${maxAbsLine})`);
  }
  if (Number.isFinite(r.pHomeMl)) {
    const fav = Math.max(r.pHomeMl, 1 - r.pHomeMl);
    if (fav > maxFavProb) {
      reasons.push(`NBA极端强弱悬殊(maxFavProb=${fav.toFixed(3)}>${maxFavProb})`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

const ALLOW_INSECURE_TLS = process.env.KY_ALLOW_INSECURE_TLS === "1";

function get(u, h) {
  return new Promise((res, rej) => {
    const r = https.get(u, { rejectUnauthorized: !ALLOW_INSECURE_TLS, headers: h, timeout: HTTP_TIMEOUT_MS }, (rr) => {
      let d = ""; rr.on("data", (x) => d += x); rr.on("end", () => res(d));
    });
    r.on("timeout", () => r.destroy(new Error("GET timeout")));
    r.on("error", rej);
  });
}

function post(u, b, h) {
  return new Promise((res, rej) => {
    const d = JSON.stringify(b);
    const r = https.request(u, {
      method: "POST",
      rejectUnauthorized: !ALLOW_INSECURE_TLS,
      timeout: HTTP_TIMEOUT_MS,
      headers: { ...h, "content-type": "application/json", "Content-Length": Buffer.byteLength(d) },
    }, (rr) => {
      let s = ""; rr.on("data", (x) => s += x); rr.on("end", () => res(s));
    });
    r.on("timeout", () => r.destroy(new Error("POST timeout")));
    r.on("error", rej);
    r.write(d);
    r.end();
  });
}

function unwrap(t) {
  const j = JSON.parse(t);
  if (typeof j.data === "string" && j.data.startsWith("H4sI")) return JSON.parse(zlib.gunzipSync(Buffer.from(j.data, "base64")).toString("utf8"));
  return j;
}

/** 读取最近 3 份 ESPN NBA 伤停情报（按时间倒序，免费免 Key，缺失时降级为空数组） */
function loadRecentEspnNbaIntel(maxFiles = 3) {
  if (!fs.existsSync(FREE_DIR)) return [];
  const files = fs.readdirSync(FREE_DIR)
    .filter((f) => /^espn_nba_\d{8}\.json$/.test(f))
    .sort()
    .reverse()
    .slice(0, maxFiles);
  const docs = [];
  for (const f of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(FREE_DIR, f), "utf8"));
      if (doc && Array.isArray(doc.events)) docs.push(doc);
    } catch {}
  }
  return docs;
}

/** 计算单队伤停加权分：Out=1.0, Doubtful=0.7, Questionable/Day-To-Day=0.3 */
function scoreTeamInjury(players) {
  if (!Array.isArray(players)) return 0;
  let score = 0;
  for (const p of players) {
    const st = String(p.status || "").toLowerCase();
    if (st.includes("out")) score += 1.0;
    else if (st.includes("doubtful")) score += 0.7;
    else if (st.includes("questionable") || st.includes("day-to-day")) score += 0.3;
  }
  return +score.toFixed(2);
}

function countOutPlayers(players) {
  if (!Array.isArray(players)) return 0;
  return players.filter((p) => String(p.status || "").toLowerCase().includes("out")).length;
}

/**
 * 严格零前视泄漏的 ESPN NBA 伤停匹配（仅观测落盘，不修改未验证模型的 EV）：
 *  1) 仅允许 fetchedAtUtc < match.kickoffMs 的赛前快照参与匹配；
 *  2) 优先按主客队 + 开赛时间差 <= 30min 精确命中未完赛赛事（injurySource="event_pregame"）；
 *  3) 否则降级查找 36 小时内各队最新赛前伤停快照（injurySource="team_recent_pregame"）。
 */
function lookupNbaMatchInjury(match, espnDocs) {
  const empty = {
    homeInjuryScore: null,
    awayInjuryScore: null,
    injuryDiff: null,
    homeOutCount: null,
    awayOutCount: null,
    injurySource: "none",
    injuryFetchedAtUtc: null,
  };
  const docs = Array.isArray(espnDocs) ? espnDocs : (espnDocs ? [espnDocs] : []);
  if (!docs.length || !match || !Number.isFinite(match.kickoffMs)) return empty;

  const kickoffMs = match.kickoffMs;
  const maxEventDiffMs = 30 * 60_000;
  const maxTeamAgeMs = 36 * 3600_000;

  // 按抓取时间从新到旧排序，确保命中最新赛前信息
  const validDocs = docs
    .map((d) => ({ doc: d, fetchedMs: Date.parse(d && d.fetchedAtUtc) }))
    .filter((x) => Number.isFinite(x.fetchedMs) && x.fetchedMs < kickoffMs)
    .sort((a, b) => b.fetchedMs - a.fetchedMs);
  if (!validDocs.length) return empty;

  // 1) 精确赛事级赛前匹配
  for (const { doc } of validDocs) {
    for (const ev of doc.events || []) {
      const evK = Date.parse(ev.kickoffUtc);
      if (!Number.isFinite(evK) || Math.abs(evK - kickoffMs) > maxEventDiffMs) continue;
      if (String(ev.status || "").toUpperCase() === "STATUS_FINAL") continue;
      if (teamMatch(match.home, ev.home) && teamMatch(match.away, ev.away)) {
        const injList = Array.isArray(ev.injuries) ? ev.injuries : [];
        const hBlk = injList.find((x) => teamMatch(match.home, x.team));
        const aBlk = injList.find((x) => teamMatch(match.away, x.team));
        const hScore = scoreTeamInjury(hBlk && hBlk.players);
        const aScore = scoreTeamInjury(aBlk && aBlk.players);
        return {
          homeInjuryScore: hScore,
          awayInjuryScore: aScore,
          injuryDiff: +(aScore - hScore).toFixed(2),
          homeOutCount: countOutPlayers(hBlk && hBlk.players),
          awayOutCount: countOutPlayers(aBlk && aBlk.players),
          injurySource: "event_pregame",
          injuryFetchedAtUtc: doc.fetchedAtUtc,
        };
      }
    }
  }

  // 2) 球队级 36h 内最近赛前伤停回退（例如 07:00 BJ 抓到前一日赛果附带的伤停名单）
  let hRec = null;
  let aRec = null;
  for (const { doc, fetchedMs } of validDocs) {
    if (kickoffMs - fetchedMs > maxTeamAgeMs) continue;
    for (const ev of doc.events || []) {
      for (const blk of ev.injuries || []) {
        if (!hRec && teamMatch(match.home, blk.team)) {
          hRec = { score: scoreTeamInjury(blk.players), out: countOutPlayers(blk.players), fetchedAtUtc: doc.fetchedAtUtc };
        }
        if (!aRec && teamMatch(match.away, blk.team)) {
          aRec = { score: scoreTeamInjury(blk.players), out: countOutPlayers(blk.players), fetchedAtUtc: doc.fetchedAtUtc };
        }
      }
    }
    if (hRec && aRec) break;
  }
  if (!hRec && !aRec) return empty;
  const hScore = hRec ? hRec.score : null;
  const aScore = aRec ? aRec.score : null;
  return {
    homeInjuryScore: hScore,
    awayInjuryScore: aScore,
    injuryDiff: (hScore !== null && aScore !== null) ? +(aScore - hScore).toFixed(2) : null,
    homeOutCount: hRec ? hRec.out : null,
    awayOutCount: aRec ? aRec.out : null,
    injurySource: "team_recent_pregame",
    injuryFetchedAtUtc: (hRec && hRec.fetchedAtUtc) || (aRec && aRec.fetchedAtUtc) || null,
  };
}

/** 纯函数：根据独赢赔率与让分盘计算 NBA 主/客双侧精确 EV */
function evaluateNbaSpread(mlHomeOdds, mlAwayOdds, spreadLine, spreadHomeOdds, spreadAwayOdds, sigma = NBA_SIGMA) {
  const mlDevig = devigPower([mlHomeOdds, mlAwayOdds]);
  if (!mlDevig) return null;
  const pHome = mlDevig.probs[0];
  const mu = nbaMuFromMoneyline(pHome, sigma);
  if (mu === null) return null;
  const probs = nbaSpreadProbs(mu, spreadLine, sigma);
  if (!probs) return null;
  const evHome = calcThreeStateEV(probs, spreadHomeOdds);
  const evAway = calcThreeStateEV({ pWin: probs.pLose, pPush: probs.pPush, pLose: probs.pWin }, spreadAwayOdds);
  return {
    pHome: +pHome.toFixed(4),
    mu,
    home: { pWin: probs.pWin, pPush: probs.pPush, pLose: probs.pLose, ev: evHome !== null ? evHome * 100 : null },
    away: { pWin: probs.pLose, pPush: probs.pPush, pLose: probs.pWin, ev: evAway !== null ? evAway * 100 : null },
  };
}

async function main() {
  const hours = Number(process.argv[2] || 12);
  const minEv = Number(process.argv[3] || 0.025);
  const c = auth.load();
  if (!c || !c.templates || !c.templates.getOriginalDataPB || !c.templates.getMatchBaseInfoByOddsPB) {
    throw new Error("凭据模板不全，缺少 getOriginalDataPB 或 getMatchBaseInfoByOddsPB");
  }
  const t = c.templates.getOriginalDataPB;
  const d = unwrap(await get(t.url.replace(/t=\d+/, "t=" + Date.now()), t.headers));
  const leagues = new Map((d.tids_obj || []).map((x) => [String(x.tid), x.tn]));
  const ml = d.matchsList || [];
  const now = Date.now();
  const fut = ml.filter((m) => {
    const k = Number(m.mgt);
    if (!(k > now + 15 * 60000 && k < now + hours * 3600e3)) return false;
    if (String(m.csid) !== "2") return false;
    const lg = String(m.tnjc || leagues.get(String(m.tid)) || "");
    if (VIRTUAL.test(lg) || VIRTUAL.test(String(m.mhn || ""))) return false;
    return NBA_LEAGUE.test(lg);
  }).sort((a, b) => Number(a.mgt) - Number(b.mgt));

  const espnDocs = loadRecentEspnNbaIntel(3);
  const t2 = c.templates.getMatchBaseInfoByOddsPB;
  const rows = [];
  const skipStats = {};
  let retriesSucceeded = 0;
  let sessionExpiredAborted = false;
  const bumpSkip = (r) => { skipStats[r] = (skipStats[r] || 0) + 1; };
  const targetMatches = fut.slice(0, 60);

  for (let idx = 0; idx < targetMatches.length; idx++) {
    const m = targetMatches[idx];
    const fetched = await fetchMatchBaseWithRetry(async () => {
      const body = Object.assign(JSON.parse(t2.post || "{}"), { mid: m.mid });
      return post(t2.url.replace(/t=\d+/, "t=" + Date.now()), body, t2.headers);
    }, { maxTries: 3, baseDelayMs: 700, jitterMs: 400 });
    if (fetched.attempts > 1 && fetched.ok) retriesSucceeded++;
    if (!fetched.ok) {
      bumpSkip(fetched.reason || "match_base_empty");
      if (fetched.fatal) {
        sessionExpiredAborted = true;
        break;
      }
      continue;
    }
    const base = fetched.base;
    if (!base || !base.mgt) { bumpSkip("match_base_missing_mgt"); continue; }
    const groups = ((base.playData && base.playData.length ? base.playData : base.hpsData) || []).flatMap((x) => x.hps || []);
    const mlGrp = groups.find((g) => String(g.hpid) === "37");
    const spGrp = groups.find((g) => String(g.hpid) === "39");
    const ouGrp = groups.find((g) => String(g.hpid) === "38");
    if (!mlGrp || !spGrp || !mlGrp.hl || !spGrp.hl) continue;

    const oMl = mlGrp.hl.ol || [];
    const oSp = spGrp.hl.ol || [];
    const mlH = Number(oMl.find((x) => String(x.ot) === "1")?.ov) / 1e5;
    const mlA = Number(oMl.find((x) => String(x.ot) === "2")?.ov) / 1e5;
    const spH = Number(oSp.find((x) => String(x.ot) === "1")?.ov) / 1e5;
    const spA = Number(oSp.find((x) => String(x.ot) === "2")?.ov) / 1e5;
    const line = parseKaiyunLine(spGrp.hl.hv);
    if (!(mlH > 1 && mlA > 1 && spH > 1 && spA > 1 && Number.isFinite(line))) continue;

    const evalRes = evaluateNbaSpread(mlH, mlA, line, spH, spA, NBA_SIGMA);
    if (!evalRes) continue;

    const totalLine = ouGrp && ouGrp.hl ? parseKaiyunLine(ouGrp.hl.hv) : null;
    const lgName = String(base.tnjc || leagues.get(String(m.tid)) || "NBA");
    const kickoff = new Date(Number(m.mgt) + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
    const inj = lookupNbaMatchInjury({ home: m.mhn, away: m.man, kickoffMs: Number(m.mgt) }, espnDocs);

    for (const [sideLabel, sideKey, oddsVal] of [["主", "home", spH], ["客", "away", spA]]) {
      const s = evalRes[sideKey];
      if (s.ev === null) continue;
      rows.push({
        sport: "nba",
        hpid: "39",
        mid: String(m.mid),
        league: lgName,
        home: m.mhn,
        away: m.man,
        kickoff, kickoffMs: Number(m.mgt),
        line,
        rawLine: String(spGrp.hl.hv || ""),
        totalLine,
        side: sideLabel,
        odds: oddsVal,
        pHomeMl: evalRes.pHome,
        muSpread: evalRes.mu,
        pWin: s.pWin,
        pPush: s.pPush,
        ev: s.ev,
        espnIntelLoaded: espnDocs.length > 0,
        homeInjuryScore: inj.homeInjuryScore,
        awayInjuryScore: inj.awayInjuryScore,
        injuryDiff: inj.injuryDiff,
        homeOutCount: inj.homeOutCount,
        awayOutCount: inj.awayOutCount,
        injurySource: inj.injurySource,
        injuryFetchedAtUtc: inj.injuryFetchedAtUtc,
      });
    }
  }

  for (const r of rows) {
    const q = evaluateNbaQualityGate(r);
    r.qualityOk = q.ok;
    r.qualityRejectReasons = q.reasons;
  }
  rows.sort((a, b) => b.ev - a.ev);
  const good = rows.filter((r) => r.ev >= minEv * 100 && r.qualityOk);
  const qualityRejectedHighEv = rows.filter((r) => r.ev >= minEv * 100 && !r.qualityOk).length;
  // 全量落盘（含负 EV 与所有方向），供复盘/门槛校准，零额外 API 消耗
  try {
    const fs2 = require("node:fs"), path2 = require("node:path");
    const dir = path2.join(__dirname, "..", "data", "experiment_survival_100", "eval_logs");
    fs2.mkdirSync(dir, { recursive: true });
    const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    const at = new Date().toISOString();
    const file = path2.join(dir, `nba_${day}.jsonl`);
    const injuryEventPregameOffers = rows.filter((r) => r.injurySource === "event_pregame").length;
    const injuryTeamRecentOffers = rows.filter((r) => r.injurySource === "team_recent_pregame").length;
    const summary = { type: "summary", at, sport: "nba", hours, minEv, totalFuture: targetMatches.length, scanned: rows.length, candidates: good.length, qualityRejectedHighEv, skipped: Object.values(skipStats).reduce((a, b) => a + b, 0), skipStats, retriesSucceeded, sessionExpiredAborted, espnIntelLoaded: espnDocs.length > 0, injuryEventPregameOffers, injuryTeamRecentOffers };
    fs2.appendFileSync(file, [summary, ...rows.map((r) => ({ type: "offer", at, hours, ...r }))].map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  } catch {}
  console.log("nba_scanned=" + rows.length + " candidates=" + good.length);
  for (const r of process.argv.includes("--all-offers") ? rows : good.slice(0, 10)) console.log(JSON.stringify(r));
  if (!good.length) for (const r of rows.slice(0, 5)) console.log("best_negative " + JSON.stringify(r));
}

module.exports = { evaluateNbaSpread, evaluateNbaQualityGate, DEFAULT_NBA_QUALITY_GATE, scoreTeamInjury, lookupNbaMatchInjury, loadRecentEspnNbaIntel, NBA_SIGMA };
if (require.main === module) {
  main().catch((e) => { console.error("ERR " + e.message); process.exit(1); });
}
