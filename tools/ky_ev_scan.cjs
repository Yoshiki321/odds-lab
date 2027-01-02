/**
 * ky_ev_scan.cjs — 纯接口扫盘 + 联合 1X2/大小球 Dixon-Coles 拟合算 EV（只读，不下单）
 * 逻辑：独赢三项 Power 去水 + 大小球(hpid=2)去水 → Dixon-Coles 联合拟合(λh,λa,ρ=-0.10) → 算让球线精确覆盖/走水概率 → 对比让球赔率算 EV
 * 用法: node tools/ky_ev_scan.cjs [hours=6] [minEv=0.02]
 */
"use strict";
const zlib = require("node:zlib");
const https = require("node:https");
const auth = require("./ky_api_auth.cjs");
const { devigPower, dcScoreMatrix, dcHandicapProbs, fitDixonColesJoint, calcThreeStateEV } = require("./pricing.cjs");
const { parseKaiyunLine } = require("./weekly_audit.cjs");
const { fetchMatchBaseWithRetry } = require("./ky_sharp_scan.cjs");

const VIRTUAL = /梦幻|虚拟|电子|电竞|PANDA|EAFC|VS-|2K/i;
const HTTP_TIMEOUT_MS = 15000;
const DC_RHO = -0.10;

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

/** 主队视角让球覆盖概率（Dixon-Coles 矩阵 + 四分之一盘精确 50/50 拆盘） */
function coverProb(lh, la, line, rho = DC_RHO) {
  const mat = dcScoreMatrix(lh, la, rho, 12);
  const res = dcHandicapProbs(mat, line);
  if (!res) return { pWin: 0, pPush: 0 };
  return { pWin: res.pWin, pPush: res.pPush };
}

function evOf(pWin, pPush, odds) {
  return calcThreeStateEV({ pWin, pPush, pLose: Math.max(0, 1 - pWin - pPush) }, odds);
}

function fitLambdas(pH, pD, pA, ouTarget = null, rho = DC_RHO) {
  return fitDixonColesJoint([pH, pD, pA], ouTarget, rho);
}

const DEFAULT_QUALITY_GATE = {
  maxAbsLine: 1.75,  // 拦截 |line|>=2.0 的深盘泊松尾部高估偏差（领先收力效应）
  maxFitErr: 0.010,  // 拦截 Dixon-Coles 联合拟合失真场次
  maxFavProb: 0.82,  // 拦截极端强弱悬殊场次（pH/pA > 82%）
  tierOnly: false,   // 可选：仅放行主流一/二级联赛
};

/** 足球深盘与拟合质量硬门控（防止泊松尾部高估产生虚假高 EV 污染台账） */
function evaluateFootballQualityGate(r, opts = {}) {
  const cfg = { ...DEFAULT_QUALITY_GATE, ...opts };
  const reasons = [];
  if (!r || !Number.isFinite(Number(r.line))) {
    reasons.push("无效让球盘口");
  } else if (Math.abs(Number(r.line)) > cfg.maxAbsLine + 1e-9) {
    reasons.push(`深盘尾部高估拦截(|line|=${Math.abs(Number(r.line))}>${cfg.maxAbsLine})`);
  }
  if (Number.isFinite(Number(r.fitErr)) && Number(r.fitErr) > cfg.maxFitErr) {
    reasons.push(`DC拟合误差过高(fitErr=${r.fitErr}>${cfg.maxFitErr})`);
  }
  const maxFav = Math.max(Number(r.pH || 0), Number(r.pA || 0));
  if (maxFav > cfg.maxFavProb) {
    reasons.push(`极端强弱悬殊(maxFavProb=${maxFav.toFixed(3)}>${cfg.maxFavProb})`);
  }
  if (cfg.tierOnly && !r.tier) {
    reasons.push(`非主流联赛(${r.league || "unknown"})`);
  }
  return { ok: reasons.length === 0, reasons };
}

async function main() {
  const hours = Number(process.argv[2] || 6);
  const minEv = Number(process.argv[3] || 0.02);
  const c = auth.load();
  if (!c || !c.templates || !c.templates.getOriginalDataPB || !c.templates.getMatchBaseInfoByOddsPB) {
    throw new Error("凭据模板不全，缺少 getOriginalDataPB 或 getMatchBaseInfoByOddsPB");
  }
  const t = c.templates.getOriginalDataPB;
  const d = unwrap(await get(t.url.replace(/t=\d+/, "t=" + Date.now()), t.headers));
  const ml = d.matchsList || [];
  const now = Date.now();
  const fut = ml.filter((m) => {
    const k = Number(m.mgt);
    return k > now + 15 * 60000 && k < now + hours * 3600e3 && String(m.csid) === "1";
  }).sort((a, b) => Number(a.mgt) - Number(b.mgt));

  const t2 = c.templates.getMatchBaseInfoByOddsPB;
  const rows = [];
  const skipStats = {};
  let retriesSucceeded = 0;
  let sessionExpiredAborted = false;
  const bumpSkip = (r) => { skipStats[r] = (skipStats[r] || 0) + 1; };
  const targetMatches = fut.slice(0, 200);
  for (const m of targetMatches) {
    const league = String(m.tnjc || "");
    if (VIRTUAL.test(league) || VIRTUAL.test(String(m.mhn || ""))) continue;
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
    if (VIRTUAL.test(String(base.tnjc || "")) || VIRTUAL.test(String(base.mhn || ""))) { bumpSkip("virtual_league"); continue; }
    const groups = ((base.playData && base.playData.length ? base.playData : base.hpsData) || []).flatMap((x) => x.hps || []);
    const names = {};
    for (const p of base.hpsPns || []) names[p.hpid] = p.hpn;
    const ml1 = groups.find((g) => names[g.hpid] === "全场独赢" || String(g.hpid) === "1");
    const hc1 = groups.find((g) => names[g.hpid] === "全场让球" || String(g.hpid) === "4");
    const ou1 = groups.find((g) => names[g.hpid] === "全场大小" || String(g.hpid) === "2");
    if (!ml1 || !hc1 || !ml1.hl || !hc1.hl) continue;
    const o1 = ml1.hl.ol || [], oh = hc1.hl.ol || [];
    const H = Number(o1.find((o) => o.ot === "1")?.ov) / 1e5;
    const D = Number(o1.find((o) => o.ot === "X")?.ov) / 1e5;
    const A = Number(o1.find((o) => o.ot === "2")?.ov) / 1e5;
    if (!(H > 1 && D > 1 && A > 1)) continue;
    const devig = devigPower([H, D, A]);
    if (!devig) continue;
    const [pH, pD, pA] = devig.probs;

    // 若存在大小球主盘，一并去水参与 Dixon-Coles 联合拟合，锁定总进球强度 λh + λa
    let ouTarget = null;
    if (ou1 && ou1.hl && Array.isArray(ou1.hl.ol) && ou1.hl.ol.length >= 2) {
      const ouLine = parseKaiyunLine(ou1.hl.hv);
      const ov = Number(ou1.hl.ol[0].ov) / 1e5;
      const un = Number(ou1.hl.ol[1].ov) / 1e5;
      const ouDevig = devigPower([ov, un]);
      if (Number.isFinite(ouLine) && ouDevig) {
        ouTarget = { line: ouLine, pOver: ouDevig.probs[0] };
      }
    }

    const fit = fitLambdas(pH, pD, pA, ouTarget, DC_RHO);
    if (!fit) continue;
    const line = parseKaiyunLine(hc1.hl.hv);
    if (!Number.isFinite(line)) continue;
    const r = coverProb(fit.lh, fit.la, line, DC_RHO); // 主队视角

    for (const o of oh) {
      const odds = Number(o.ov) / 1e5;
      if (!(odds > 1)) continue;
      let pWin, pPush;
      if (o.ot === "1") { pWin = r.pWin; pPush = r.pPush; }
      else { pWin = 1 - r.pWin - r.pPush; pPush = r.pPush; }
      const ev = evOf(pWin, pPush, odds);
      if (ev === null) continue;
      rows.push({
        mid: m.mid, league: String(base.tnjc || ""), home: m.mhn, away: m.man,
        kickoffMs: Number(m.mgt), kickoff: new Date(Number(m.mgt) + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " "),
        line, rawLine: String(hc1.hl.hv || ""), side: o.ot === "1" ? "主" : "客", odds,
        pH: +pH.toFixed(3), pD: +pD.toFixed(3), pA: +pA.toFixed(3),
        pWin, pPush, ev: ev * 100,
        lh: +fit.lh.toFixed(2), la: +fit.la.toFixed(2), usedOu: fit.usedOu, fitErr: fit.err,
      });
    }
  }
  const argv = process.argv.slice(2);
  const getFlag = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : d; };
  const gateOpts = {
    maxAbsLine: getFlag("--max-line", DEFAULT_QUALITY_GATE.maxAbsLine),
    maxFitErr: getFlag("--max-fit-err", DEFAULT_QUALITY_GATE.maxFitErr),
    maxFavProb: getFlag("--max-fav-prob", DEFAULT_QUALITY_GATE.maxFavProb),
    tierOnly: argv.includes("--tier-only"),
  };
  const TIER = /英超|西甲|意甲|德甲|法甲|欧冠|欧联|欧国联|英冠|德乙|西乙|葡超|荷甲|巴甲|美职|土超|澳超|日职|日联|韩K|荷乙|沙超/;
  for (const r of rows) {
    r.tier = TIER.test(r.league);
    const q = evaluateFootballQualityGate(r, gateOpts);
    r.qualityOk = q.ok;
    r.qualityRejectReasons = q.reasons;
  }
  rows.sort((a, b) => b.ev - a.ev);
  const good = rows.filter((r) => r.ev >= minEv * 100 && r.qualityOk);
  const rejectedHighEv = rows.filter((r) => r.ev >= minEv * 100 && !r.qualityOk).length;
  // 全量落盘（含负 EV 与被质量门拒绝的假信号），供复盘/门槛校准，零额外 API 消耗
  try {
    const fs2 = require("node:fs"), path2 = require("node:path");
    const dir = path2.join(__dirname, "..", "data", "experiment_survival_100", "eval_logs");
    fs2.mkdirSync(dir, { recursive: true });
    const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    const at = new Date().toISOString();
    const file = path2.join(dir, `dc_${day}.jsonl`);
    const summary = { type: "summary", at, sport: "football", hours, minEv, totalFuture: targetMatches.length, scanned: rows.length, candidates: good.length, skipped: Object.values(skipStats).reduce((a, b) => a + b, 0), skipStats, retriesSucceeded, sessionExpiredAborted, qualityRejectedHighEv: rejectedHighEv };
    fs2.appendFileSync(file, [summary, ...rows.map((r) => ({ type: "offer", at, hours, ...r }))].map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  } catch {}
  console.log("scanned=" + rows.length + " candidates=" + good.length + " quality_rejected=" + rejectedHighEv);
  for (const r of process.argv.includes("--all-offers") ? rows.filter(r => r.qualityOk) : good.slice(0, 10)) console.log(JSON.stringify(r));
  if (!good.length) for (const r of rows.slice(0, 5)) console.log("best_negative " + JSON.stringify(r));
}

module.exports = { coverProb, evOf, fitLambdas, evaluateFootballQualityGate, DEFAULT_QUALITY_GATE };
if (require.main === module) {
  main().catch((e) => { console.error("ERR " + e.message); process.exit(1); });
}
