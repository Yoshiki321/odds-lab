"use strict";
// 合规生成赛前残差特征（只读本地数据源，不请求外部接口）：
//  1) eval_logs/sharp_*.jsonl：尖盘扫描同一轮采集的开云（soft）让球报价与对齐记录
//  2) runtime/sharp_odds_cache.json：同一轮 The Odds API 尖盘报价
//  3) data/training_wide.jsonl：训练历史（球队标识、历史存在性校验）
// 硬约束：
//  - 只接受同一轮扫描内、同一让球线位的 sharp + soft 两组赛前报价（sameLine）；
//  - 只使用开赛前（asOfMs < kickoffMs）且在限定窗口内、未过期的观测；
//  - 场次、球队必须能唯一对齐到训练宽表的 h_id/a_id，且双方在 cutoff 之前有历史记录；
//  - 任一条件不满足即跳过，不猜测、不补齐、不使用赛后信息；
//  - 最终特征文件由仓库 tools/residual_features.py 计算，输出仅包含真实生成的场次。
const fs = require("node:fs");
const path = require("node:path");
const c = require("./common.cjs");
const { alignMatch, teamMatch } = require(path.join(c.REPO, "tools", "match_crosswalk.cjs"));

const TASK = "residual-features";
const WIDE = path.join(c.DATA, "training_wide.jsonl");
const SHARP_CACHE = path.join(c.EXP, "runtime", "sharp_odds_cache.json");
const EVAL_DIR = path.join(c.EXP, "eval_logs");
const RUNTIME_OUT = path.join(c.EXP, "runtime", "residual_features.json");
const STATE_OUT = path.join(c.STATE, "residual_features_latest.json");
const EVENTS_TMP = path.join(c.STATE, "residual_events.json");
const FEATURES_TMP = path.join(c.STATE, "residual_features.next.json");
const FRESH_MAX_MS = 6 * 3600e3;
const WINDOW_MAX_MS = 8 * 3600e3;

const SHARP_KEY_TO_LEAGUE = {
  soccer_epl: "E0",
  soccer_spain_la_liga: "SP1",
  soccer_italy_serie_a: "I1",
  soccer_germany_bundesliga: "D1",
  soccer_france_ligue_one: "F1",
};
const KY_LEAGUE_TO_LEAGUE = [
  { code: "E0", re: /英超|英格兰超级/i },
  { code: "SP1", re: /西甲|西班牙甲级/i },
  { code: "D1", re: /德甲|德国甲级/i },
  { code: "I1", re: /意甲|意大利甲级/i },
  { code: "F1", re: /法甲|法国甲级/i },
];

// 仅用于把 The Odds API 英文队名映射到训练宽表的 football-data 短名，均属于同一支球队。
const LOCAL_ALIAS_GROUPS = [
  // 英超
  ["Man City", "Manchester City"],
  ["Man United", "Manchester United", "Man Utd"],
  ["Newcastle", "Newcastle United"],
  ["Nott'm Forest", "Nottingham Forest"],
  ["Tottenham", "Tottenham Hotspur"],
  ["West Ham", "West Ham United"],
  ["Wolves", "Wolverhampton Wanderers", "Wolverhampton"],
  ["Brighton", "Brighton and Hove Albion", "Brighton & Hove Albion"],
  ["Bournemouth", "AFC Bournemouth"],
  ["Leeds", "Leeds United"],
  ["Hull", "Hull City"],
  ["Coventry", "Coventry City"],
  ["Ipswich", "Ipswich Town"],
  ["Leicester", "Leicester City"],
  // 德甲
  ["Augsburg", "FC Augsburg"],
  ["Bayern Munich", "FC Bayern Munich", "Bayern München", "Bayern"],
  ["Bochum", "VfL Bochum"],
  ["Dortmund", "Borussia Dortmund"],
  ["Ein Frankfurt", "Eintracht Frankfurt"],
  ["FC Koln", "1. FC Koln", "1. FC Köln", "FC Cologne"],
  ["Freiburg", "SC Freiburg"],
  ["Hamburg", "Hamburger SV"],
  ["Heidenheim", "1. FC Heidenheim"],
  ["Hoffenheim", "TSG Hoffenheim"],
  ["Leverkusen", "Bayer Leverkusen"],
  ["M'gladbach", "Borussia Monchengladbach", "Borussia M'gladbach", "Monchengladbach"],
  ["Mainz", "Mainz 05", "FSV Mainz 05"],
  ["Paderborn", "SC Paderborn"],
  ["RB Leipzig", "RasenBallsport Leipzig", "Leipzig"],
  ["Schalke 04", "FC Schalke 04"],
  ["St Pauli", "FC St. Pauli", "St. Pauli"],
  ["Stuttgart", "VfB Stuttgart"],
  ["Union Berlin", "1. FC Union Berlin"],
  ["Werder Bremen", "SV Werder Bremen"],
  ["Wolfsburg", "VfL Wolfsburg"],
  ["Elversberg", "SV Elversberg"],
  // 意甲
  ["Inter", "Inter Milan", "Internazionale"],
  ["Milan", "AC Milan"],
  ["Juventus", "Juventus Turin"],
  ["Roma", "AS Roma"],
  ["Lazio", "SS Lazio"],
  ["Atalanta", "Atalanta BC"],
  ["Bologna", "Bologna FC"],
  ["Fiorentina", "ACF Fiorentina"],
  ["Torino", "Torino FC"],
  ["Udinese", "Udinese Calcio"],
  ["Napoli", "SSC Napoli"],
  ["Parma", "Parma Calcio", "Parma Calcio 1913"],
  ["Como", "Como 1907"],
  ["Verona", "Hellas Verona"],
  ["Monza", "AC Monza"],
  ["Empoli", "Empoli FC"],
  ["Lecce", "US Lecce"],
  ["Cagliari", "Cagliari Calcio"],
  ["Genoa", "Genoa CFC"],
  ["Cremonese", "US Cremonese"],
  ["Pisa", "Pisa SC"],
  ["Sassuolo", "US Sassuolo"],
  // 西甲
  ["Ath Madrid", "Atletico Madrid", "Atlético Madrid", "Atletico de Madrid"],
  ["Ath Bilbao", "Athletic Bilbao", "Athletic Club"],
  ["Sociedad", "Real Sociedad"],
  ["Betis", "Real Betis"],
  ["La Coruna", "Deportivo La Coruna", "Deportivo La Coruña", "Deportivo"],
  ["Vallecano", "Rayo Vallecano"],
  ["Espanol", "Espanyol", "RCD Espanyol"],
  ["Celta", "Celta Vigo", "RC Celta"],
  ["Alaves", "Alavés", "Deportivo Alaves"],
  ["Malaga", "Málaga"],
  ["Santander", "Racing Santander"],
  ["Oviedo", "Real Oviedo"],
  ["Levante", "Levante UD"],
  ["Elche", "Elche CF"],
  ["Getafe", "Getafe CF"],
  ["Osasuna", "CA Osasuna"],
  ["Mallorca", "RCD Mallorca"],
  ["Girona", "Girona FC"],
  ["Las Palmas", "UD Las Palmas"],
  ["Leganes", "CD Leganes"],
  ["Valladolid", "Real Valladolid"],
  ["Sevilla", "Sevilla FC"],
  ["Valencia", "Valencia CF"],
  ["Villarreal", "Villarreal CF"],
  ["Barcelona", "FC Barcelona"],
  ["Real Madrid", "Real Madrid CF"],
  // 法甲
  ["Paris SG", "PSG", "Paris Saint-Germain", "Paris Saint Germain"],
  ["Marseille", "Olympique Marseille", "Olympique de Marseille"],
  ["Lyon", "Olympique Lyonnais"],
  ["Monaco", "AS Monaco"],
  ["Lille", "LOSC Lille"],
  ["Lens", "RC Lens"],
  ["Nice", "OGC Nice"],
  ["Rennes", "Stade Rennais"],
  ["Nantes", "FC Nantes"],
  ["Strasbourg", "RC Strasbourg"],
  ["Toulouse", "Toulouse FC"],
  ["Reims", "Stade de Reims"],
  ["Montpellier", "Montpellier HSC"],
  ["Le Havre", "Le Havre AC"],
  ["Auxerre", "AJ Auxerre"],
  ["Angers", "Angers SCO"],
  ["Metz", "FC Metz"],
  ["Lorient", "FC Lorient"],
  ["Brest", "Stade Brestois"],
  ["St Etienne", "Saint-Etienne", "AS Saint-Etienne", "Saint Etienne"],
  ["Le Mans", "Le Mans FC"],
  ["Troyes", "ES Troyes AC"],
];

function normKey(s) {
  return String(s || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "");
}

function leagueFromSharpKey(key) {
  const prefix = String(key || "").split(":")[0];
  return SHARP_KEY_TO_LEAGUE[prefix] || null;
}

function leagueFromKaiyun(name) {
  for (const r of KY_LEAGUE_TO_LEAGUE) if (r.re.test(String(name || ""))) return r.code;
  return null;
}

function londonDate(ms) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function parseBJTime(s) {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(String(s || ""))) return NaN;
  return Date.parse(String(s).slice(0, 16).replace(" ", "T") + ":00+08:00");
}

/** 构建训练宽表的球队映射辅助：按联赛维护队名集合、首场日期与本地别名表 */
function buildTrainingIndex(rows) {
  const teamsByLeague = new Map();
  const firstDate = new Map();
  for (const r of rows) {
    if (!r || !r.leagueCode || !r.h_id || !r.a_id || !r.date) continue;
    if (!teamsByLeague.has(r.leagueCode)) teamsByLeague.set(r.leagueCode, new Set());
    const set = teamsByLeague.get(r.leagueCode);
    set.add(r.home); set.add(r.away);
    for (const id of [r.h_id, r.a_id]) {
      if (!firstDate.has(id) || r.date < firstDate.get(id)) firstDate.set(id, r.date);
    }
  }
  const aliasByLeague = new Map();
  for (const [lc, set] of teamsByLeague) {
    const map = new Map(); // normKey -> Set(team)
    const add = (k, team) => {
      if (!k) return;
      if (!map.has(k)) map.set(k, new Set());
      map.get(k).add(team);
    };
    for (const team of set) {
      if (lc === "UCL") continue;
      add(normKey(team), team);
    }
    for (const group of LOCAL_ALIAS_GROUPS) {
      const keys = group.map(normKey);
      const hits = [...set].filter((team) => keys.includes(normKey(team)));
      if (hits.length !== 1) continue;
      for (const k of keys) add(k, hits[0]);
    }
    aliasByLeague.set(lc, map);
  }
  return { teamsByLeague, firstDate, aliasByLeague };
}

function mapTeamToTraining(index, leagueCode, sharpName) {
  const set = index.teamsByLeague.get(leagueCode);
  if (!set) return { ok: false, reason: "league_unknown_in_training" };
  const q = normKey(sharpName);
  const alias = index.aliasByLeague.get(leagueCode);
  const direct = alias?.get(q);
  if (direct) {
    if (direct.size === 1) return { ok: true, name: [...direct][0] };
    return { ok: false, reason: "team_alias_ambiguous", candidates: [...direct] };
  }
  // 先严格精确（仅忽略大小写/重音/标点），再做 teamMatch + 归一化包含兜底
  const cands = new Set();
  for (const t of set) {
    if (normKey(t) === q) cands.add(t);
    else if (teamMatch(sharpName, t)) cands.add(t);
  }
  if (cands.size === 1) return { ok: true, name: [...cands][0] };
  if (cands.size > 1) return { ok: false, reason: "team_ambiguous", candidates: [...cands] };
  const fuzzy = new Set();
  for (const t of set) {
    const kt = normKey(t);
    if (kt.length >= 4 && q.length >= 4 && (kt.includes(q) || q.includes(kt))) fuzzy.add(t);
  }
  if (fuzzy.size === 1) return { ok: true, name: [...fuzzy][0] };
  if (fuzzy.size > 1) return { ok: false, reason: "team_ambiguous", candidates: [...fuzzy] };
  return { ok: false, reason: "team_unmatched" };
}

function validOdds(arr, n) {
  return Array.isArray(arr) && arr.length === n && arr.every((v) => Number.isFinite(v) && v > 1 && v < 1000);
}

function readEvalGroups(now, maxAgeMs) {
  let files = [];
  try {
    const dayNow = new Date(now + 8 * 3600e3).toISOString().slice(0, 10);
    const minDay = new Date(now + 8 * 3600e3 - 2 * 86400e3).toISOString().slice(0, 10);
    files = fs.readdirSync(EVAL_DIR)
      .filter((f) => /^sharp_\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .filter((f) => {
        const d = f.slice(6, 16);
        return d >= minDay && d <= dayNow;
      })
      .sort();
  } catch { return []; }
  const groups = new Map(); // at -> { summary, edges: [], skip: [] }
  for (const f of files) {
    const text = c.readText(path.join(EVAL_DIR, f));
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (!j || !j.at) continue;
      const atMs = Date.parse(j.at);
      if (!Number.isFinite(atMs) || atMs > now || now - atMs > maxAgeMs) continue;
      if (j.type === "summary") {
        if (j.source !== "the-odds-api-v4") continue;
        if (!["all", "football"].includes(String(j.sport || ""))) continue;
        if (!(Number(j.sharpEvents) > 0)) continue;
        if (!groups.has(j.at)) groups.set(j.at, { at: j.at, atMs, summary: j, edges: [], skip: [] });
      }
    }
  }
  for (const f of files) {
    const text = c.readText(path.join(EVAL_DIR, f));
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (!j || !j.at) continue;
      const g = groups.get(j.at);
      if (!g) continue;
      if (j.type === "edge") g.edges.push(j);
      else if (j.type === "skip") g.skip.push(j);
    }
  }
  return [...groups.values()].sort((a, b) => b.atMs - a.atMs);
}

function readSharpCache() {
  const cache = c.readJson(SHARP_CACHE, null);
  if (!cache || typeof cache !== "object") return { ok: false, entries: [] };
  const entries = [];
  for (const [key, val] of Object.entries(cache)) {
    const leagueCode = leagueFromSharpKey(key);
    if (!leagueCode) continue;
    if (!val || !Array.isArray(val.events) || !Number.isFinite(Number(val.fetchedAtMs))) continue;
    entries.push({ key, leagueCode, fetchedAtMs: Number(val.fetchedAtMs), events: val.events });
  }
  return { ok: true, entries };
}

function dedupeEdgeOffers(edges, mid) {
  const rows = edges.filter((e) => String(e.mid) === String(mid) && e.sport === "football");
  if (!rows.length) return { ok: false, reason: "no_rows" };
  const base = rows[0];
  for (const r of rows) {
    if (r.kickoff !== base.kickoff || r.home !== base.home || r.away !== base.away ||
        r.league !== base.league || !Number.isFinite(Number(r.line))) {
      return { ok: false, reason: "inconsistent_group" };
    }
  }
  const sides = new Map();
  for (const r of rows) {
    if (!["主", "客"].includes(r.side)) return { ok: false, reason: "bad_side" };
    if (r.sameLine !== true) return { ok: false, reason: "not_same_line" };
    if (!Number.isFinite(Number(r.odds)) || !(Number(r.odds) > 1)) return { ok: false, reason: "bad_odds" };
    if (!Number.isFinite(Number(r.sharpLine))) return { ok: false, reason: "no_sharp_line" };
    const line = Number(r.line);
    if (Math.abs(line - Number(r.sharpLine)) > 1e-9) return { ok: false, reason: "line_mismatch" };
    if (Math.abs(line * 4 - Math.round(line * 4)) > 1e-9) return { ok: false, reason: "line_step" };
    const val = { line, odds: Number(r.odds), oppOdds: Number(r.oppOdds), sharpBook: r.sharpBook || null };
    const prev = sides.get(r.side);
    if (prev && (Math.abs(prev.line - val.line) > 1e-9 || Math.abs(prev.odds - val.odds) > 1e-9)) {
      return { ok: false, reason: "conflicting_offer" };
    }
    sides.set(r.side, val);
  }
  const h = sides.get("主");
  const a = sides.get("客");
  if (!h || !a) return { ok: false, reason: "missing_side" };
  if (Math.abs(h.line - a.line) > 1e-9) return { ok: false, reason: "side_line_mismatch" };
  if (Number.isFinite(h.oppOdds) && Math.abs(h.oppOdds - a.odds) > 0.02) return { ok: false, reason: "soft_odds_inconsistent" };
  if (Number.isFinite(a.oppOdds) && Math.abs(a.oppOdds - h.odds) > 0.02) return { ok: false, reason: "soft_odds_inconsistent" };
  return {
    ok: true,
    info: {
      mid: String(mid), home: base.home, away: base.away, league: base.league,
      kickoffMs: parseBJTime(base.kickoff), line: h.line, softOdds: [h.odds, a.odds],
      sharpBook: h.sharpBook || a.sharpBook,
    },
  };
}

function buildEvents({ now, maxAgeMin = 60, windowHours = 8, pairToleranceSec = 300, maxEvents = 100, index }) {
  const maxAgeMs = maxAgeMin * 60e3;
  const windowMs = windowHours * 3600e3;
  const pairTolMs = pairToleranceSec * 1000;
  const skipped = {};
  const skipExamples = {};
  const skip = (reason, detail) => {
    skipped[reason] = (skipped[reason] || 0) + 1;
    if (detail && (!skipExamples[reason] || skipExamples[reason].length < 4)) {
      if (!skipExamples[reason]) skipExamples[reason] = [];
      skipExamples[reason].push(detail);
    }
  };
  const groups = readEvalGroups(now, maxAgeMs);
  const sharp = readSharpCache();
  const eventsByMid = new Map();
  const metaByMid = new Map();
  let edgeGroups = 0, paired = 0;

  for (const g of groups) {
    // 收集候选场次（mid 唯一）
    const mids = new Map();
    for (const r of g.edges) {
      if (String(r.mid || "") === "") continue;
      if (!mids.has(String(r.mid))) mids.set(String(r.mid), []);
      mids.get(String(r.mid)).push(r);
    }
    for (const [mid, rows] of mids) {
      edgeGroups++;
      const first = rows[0];
      const leagueCode = leagueFromKaiyun(first.league);
      if (!leagueCode) { skip("league_not_in_training", { mid, league: first.league }); continue; }
      const offer = dedupeEdgeOffers(g.edges, mid);
      if (!offer.ok) { skip(offer.reason, { mid }); continue; }
      const info = offer.info;
      if (!Number.isFinite(info.kickoffMs)) { skip("bad_kickoff", { mid }); continue; }
      const kickoffMs = info.kickoffMs;
      // 时间窗口与时效
      if (!(now < kickoffMs)) { skip("kickoff_passed", { mid }); continue; }
      if (kickoffMs - now > windowMs) { skip("outside_window", { mid }); continue; }
      const asOfMs = g.atMs;
      if (!(asOfMs > 0 && asOfMs <= now && asOfMs < kickoffMs)) { skip("bad_as_of", { mid }); continue; }
      if (now - asOfMs > maxAgeMs) { skip("stale_soft", { mid }); continue; }

      // 在尖盘缓存中找同一联赛、同一轮次、唯一对齐的 sharp 事件
      const hits = [];
      for (const entry of sharp.entries) {
        if (entry.leagueCode !== leagueCode) continue;
        if (Math.abs(entry.fetchedAtMs - g.atMs) > pairTolMs) continue;
        const cand = [];
        for (const ev of entry.events) {
          if (!ev || !ev.spread || !Number.isFinite(Number(ev.spread.line))) continue;
          if (Math.abs(Number(ev.spread.line) - info.line) > 1e-9) continue;
          if (!validOdds(ev.spread.odds, 2)) continue;
          if (info.sharpBook && ev.spread.book && String(ev.spread.book) !== String(info.sharpBook)) continue;
          cand.push({ ev, fetchedAtMs: entry.fetchedAtMs, key: entry.key });
        }
        if (!cand.length) continue;
        const al = alignMatch(
          { sport: "football", kickoffMs, home: info.home, away: info.away },
          cand.map((x) => ({ ...x.ev, _ref: x }))
        );
        if (al.status === "matched") hits.push(al.match._ref);
        else if (al.status === "ambiguous") hits.push(...cand); // 保持歧义，下面拒绝
      }
      if (hits.length === 0) { skip("sharp_unmatched", { mid, leagueCode }); continue; }
      const uniq = new Map(hits.map((h) => [h.ev.home + "|" + h.ev.away + "|" + h.fetchedAtMs, h]));
      if (uniq.size !== 1) { skip("sharp_ambiguous", { mid }); continue; }
      const sharpRef = [...uniq.values()][0];
      paired++;
      const sharpOdds = sharpRef.ev.spread.odds.map(Number);
      const pairAsOf = Math.max(asOfMs, sharpRef.fetchedAtMs);
      if (!(pairAsOf <= now && pairAsOf < kickoffMs)) { skip("bad_pair_time", { mid }); continue; }
      if (now - pairAsOf > maxAgeMs) { skip("stale_sharp", { mid }); continue; }

      // 映射到训练宽表 h_id / a_id
      const homeMap = mapTeamToTraining(index, leagueCode, sharpRef.ev.home);
      const awayMap = mapTeamToTraining(index, leagueCode, sharpRef.ev.away);
      if (!homeMap.ok || !awayMap.ok) {
        skip(homeMap.ok ? awayMap.reason : homeMap.reason, {
          mid, leagueCode, home: sharpRef.ev.home, away: sharpRef.ev.away,
          candidates: homeMap.candidates || awayMap.candidates || null,
        });
        continue;
      }
      if (homeMap.name === awayMap.name) { skip("same_team", { mid }); continue; }
      const h_id = `${leagueCode}:${homeMap.name}`;
      const a_id = `${leagueCode}:${awayMap.name}`;
      const date = londonDate(kickoffMs);
      const cutoff = date < new Date(pairAsOf).toISOString().slice(0, 10)
        ? date
        : new Date(pairAsOf).toISOString().slice(0, 10);
      const fh = index.firstDate.get(h_id);
      const fa = index.firstDate.get(a_id);
      if (!fh || !fa) { skip("team_not_in_training_history", { mid, h_id, a_id }); continue; }
      if (!(fh < cutoff && fa < cutoff)) { skip("no_prior_history_before_cutoff", { mid, h_id, a_id, date, cutoff }); continue; }

      const event = {
        mid, target: "ah", kickoffMs, asOfMs: pairAsOf, date,
        h_id, a_id, line: info.line,
        odds_ah: sharpOdds, odds_ah_soft: info.softOdds,
      };
      const meta = {
        mid, leagueCode, date, kickoffMs, asOfMs: pairAsOf, line: info.line,
        h_id, a_id, home: sharpRef.ev.home, away: sharpRef.ev.away,
        sharpBook: sharpRef.ev.spread.book, sharpSourceKey: sharpRef.key,
        sharpFetchedAtMs: sharpRef.fetchedAtMs, softScanAtMs: g.atMs,
        scanSummaryAt: g.at,
      };
      const prev = eventsByMid.get(mid);
      if (!prev || pairAsOf >= prev.asOfMs) {
        eventsByMid.set(mid, event);
        metaByMid.set(mid, meta);
      }
    }
  }

  const all = [...eventsByMid.values()].sort((a, b) => a.kickoffMs - b.kickoffMs).slice(0, maxEvents);
  return {
    events: all,
    meta: all.map((e) => metaByMid.get(e.mid)),
    stats: {
      summaries: groups.length,
      sharpEntries: sharp.entries.length,
      edgeGroups,
      paired,
      emitted: all.length,
      skipped,
      skipExamples,
    },
  };
}

function isValidFeature(entry, now) {
  return entry && typeof entry === "object" &&
    Number.isFinite(Number(entry.kickoffMs)) && Number(entry.kickoffMs) > now &&
    Number.isFinite(Number(entry.asOfMs)) && Number(entry.asOfMs) <= now &&
    now - Number(entry.asOfMs) <= FRESH_MAX_MS &&
    Array.isArray(entry.x) && entry.x.length > 0 && entry.x.every(Number.isFinite);
}

function mergeFeatures(existing, fresh, now) {
  const out = {};
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    for (const [mid, f] of Object.entries(existing)) {
      if (isValidFeature(f, now)) out[String(mid)] = f;
    }
  }
  for (const [mid, f] of Object.entries(fresh || {})) {
    if (isValidFeature(f, now)) out[String(mid)] = f;
  }
  return out;
}

function parseArgs(argv) {
  const opts = { dryRun: false, eventsOut: null, out: RUNTIME_OUT, now: null, maxAgeMin: 60, windowHours: 8, pairToleranceSec: 300, maxEvents: 100 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--events-out") opts.eventsOut = path.resolve(next());
    else if (a === "--out") opts.out = path.resolve(next());
    else if (a === "--now") opts.now = Number(next());
    else if (a === "--max-age-min") opts.maxAgeMin = Number(next());
    else if (a === "--window-hours") opts.windowHours = Number(next());
    else if (a === "--pair-tolerance-sec") opts.pairToleranceSec = Number(next());
    else if (a === "--max-events") opts.maxEvents = Number(next());
    else throw new Error("未知参数: " + a);
  }
  if (opts.now !== null && (!Number.isFinite(opts.now) || opts.now <= 0)) throw new Error("--now 非法");
  if (!(opts.maxAgeMin > 0) || !(opts.windowHours > 0) || !(opts.pairToleranceSec > 0)) throw new Error("时间参数非法");
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); return 2; }
  const now = opts.now ?? Date.now();
  const nowNote = opts.now !== null ? "replay-now-override" : "real-now";
  const wideRows = c.readText(WIDE).split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (!wideRows.length) {
    console.error("训练宽表缺失或为空: " + WIDE);
    return 1;
  }
  const index = buildTrainingIndex(wideRows);
  const built = buildEvents({
    now, maxAgeMin: opts.maxAgeMin, windowHours: opts.windowHours,
    pairToleranceSec: opts.pairToleranceSec, maxEvents: opts.maxEvents, index,
  });
  const summary = {
    at: new Date().toISOString(), atBJ: c.bj(), task: TASK,
    now, nowNote, dryRun: opts.dryRun, eventsOut: opts.eventsOut, out: opts.out,
    counts: built.stats,
    events: built.meta,
  };

  if (opts.eventsOut) {
    c.writeJson(opts.eventsOut, built.events);
    summary.eventsFile = opts.eventsOut;
    summary.finalFeatureCount = null;
    if (!opts.dryRun) c.writeJson(STATE_OUT, summary);
    console.log(JSON.stringify(summary));
    return 0;
  }
  if (opts.dryRun) {
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }
  if (opts.now !== null) {
    console.error("--now 仅允许配合 --dry-run 或 --events-out 使用，拒绝写入生产特征");
    return 2;
  }
  if (!built.events.length) {
    summary.noop = true;
    summary.reason = "没有同时点同线且通过全部校验的赛前报价，保留现有特征文件不变";
    c.writeJson(STATE_OUT, summary);
    c.log(TASK, "info", `无合规事件，保留现有特征（扫描摘要 ${built.stats.summaries}，边缘组 ${built.stats.edgeGroups}）`);
    console.log(JSON.stringify(summary));
    return 0;
  }

  c.writeJson(EVENTS_TMP, built.events);
  const py = c.run("python", [
    "tools/residual_features.py", EVENTS_TMP,
    "--football", WIDE,
    "--out", FEATURES_TMP,
  ], { timeout: 180000 });
  summary.pythonOk = py.ok;
  summary.pythonMs = py.durationMs;
  if (!py.ok) {
    summary.error = c.tail(py.stderr || py.stdout || py.error || "residual_features.py 失败");
    c.writeJson(STATE_OUT, summary);
    c.log(TASK, "error", `特征计算失败：${summary.error}`);
    console.log(JSON.stringify(summary));
    return 1;
  }
  const fresh = c.readJson(FEATURES_TMP, null);
  if (!fresh || typeof fresh !== "object" || Array.isArray(fresh)) {
    summary.error = "residual_features.py 输出文件缺失或格式错误";
    c.writeJson(STATE_OUT, summary);
    c.log(TASK, "error", summary.error);
    console.log(JSON.stringify(summary));
    return 1;
  }
  const freshValid = {};
  for (const [mid, f] of Object.entries(fresh)) if (isValidFeature(f, now)) freshValid[mid] = f;
  if (!Object.keys(freshValid).length) {
    summary.error = "residual_features.py 输出的特征未通过形状校验";
    c.writeJson(STATE_OUT, summary);
    c.log(TASK, "error", summary.error);
    console.log(JSON.stringify(summary));
    return 1;
  }
  const existing = c.readJson(opts.out, null);
  const merged = mergeFeatures(existing, freshValid, now);
  c.atomicWrite(opts.out, JSON.stringify(merged));
  summary.freshCount = Object.keys(freshValid).length;
  summary.finalFeatureCount = Object.keys(merged).length;
  summary.outputBytes = fs.statSync(opts.out).size;
  c.writeJson(STATE_OUT, summary);
  c.log(TASK, "info", `已生成 ${summary.freshCount} 条赛前残差特征（合并后 ${summary.finalFeatureCount} 条）`, {
    events: built.meta.map((m) => ({ mid: m.mid, leagueCode: m.leagueCode, line: m.line, home: m.home, away: m.away, asOfMs: m.asOfMs })),
  });
  console.log(JSON.stringify(summary));
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  normKey, leagueFromSharpKey, leagueFromKaiyun, londonDate, parseBJTime,
  buildTrainingIndex, mapTeamToTraining, dedupeEdgeOffers, buildEvents, mergeFeatures,
  isValidFeature, parseArgs,
};
