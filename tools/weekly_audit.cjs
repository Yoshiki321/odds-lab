/**
 * tools/weekly_audit.cjs — 周度 CLV（收盘价价值）与滑点审计报告生成器
 *
 * 读取 snapshots/_state.json 中配对的 T-30 主窗口（mainOk）与 T-2m 收盘价（closingOk），
 * 计算：
 *  1) 1X2 Power 去水 CLV
 *  2) 亚盘（AH，含开云斜杠四分之一盘）同线 CLV + 移盘跨线折算 CLV（经收盘 1X2+OU 联合 Dixon-Coles 分布映射）
 *  3) 大小球（OU）同线 CLV + 移盘跨线折算 CLV
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {
  devigPower,
  calcCLV,
  calcThreeStateEV,
  dcScoreMatrix,
  dcHandicapProbs,
  dcTotalProbs,
  fitDixonColesJoint,
} = require("./pricing.cjs");

const ROOT = path.resolve(__dirname, "..");
const EXP = path.join(ROOT, "data", "experiment_survival_100");
const STATE_FILE = path.join(EXP, "snapshots", "_state.json");
const REPORT_DIR = path.join(EXP, "reports");

/**
 * 解析开云盘口线位（兼容单数值与斜杠四分之一盘，如 "-0/0.5" -> -0.25, "-0.5/1" -> -0.75, "2/2.5" -> 2.25）
 * @param {string|number|null|undefined} raw
 * @returns {number|null}
 */
function parseKaiyunLine(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.includes("/")) {
    const sign = s.startsWith("-") ? -1 : 1;
    const clean = s.replace(/^[+-]/, "");
    const parts = clean.split("/").map((x) => Number(x.trim()));
    if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return null;
    const avg = (Math.abs(parts[0]) + Math.abs(parts[1])) / 2;
    return +(sign * avg).toFixed(4);
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** 构造收盘联合 Dixon-Coles 矩阵，用于移盘场次的跨线 CLV 折算 */
function buildClosingMatrix(cO, closing1x2Probs) {
  let ouTarget = null;
  if (cO && cO.ou) {
    const cOuLine = parseKaiyunLine(cO.ou.line);
    const ouDevig = devigPower([Number(cO.ou.over), Number(cO.ou.under)]);
    if (Number.isFinite(cOuLine) && ouDevig) {
      ouTarget = { line: cOuLine, pOver: ouDevig.probs[0] };
    }
  }
  const fit = fitDixonColesJoint(closing1x2Probs, ouTarget, -0.10);
  if (!fit) return null;
  return dcScoreMatrix(fit.lh, fit.la, -0.10, 12);
}

function computeTwoWayClv(mainLineRaw, mainA, mainB, closeLineRaw, closeA, closeB, closingMat, marketType) {
  const mLine = parseKaiyunLine(mainLineRaw);
  const cLine = parseKaiyunLine(closeLineRaw);
  if (mLine === null || cLine === null) return null;
  if (!(mainA > 1 && mainB > 1)) return null;
  const lineMoved = Math.abs(mLine - cLine) > 1e-6;

  if (!lineMoved) {
    if (!(closeA > 1 && closeB > 1)) return null;
    const closingFair = devigPower([closeA, closeB]);
    if (!closingFair) return null;
    let exposure = 1;
    if (Math.abs(mLine % 1) !== 0.5) {
      if (!closingMat) return null;
      const p = marketType === "ah" ? dcHandicapProbs(closingMat, mLine) : dcTotalProbs(closingMat, mLine);
      if (!p) return null;
      exposure -= p.pPush;
    }
    const clvA = exposure * calcCLV(mainA, closingFair.probs[0]);
    const clvB = exposure * calcCLV(mainB, closingFair.probs[1]);
    return {
      mainLine: mLine,
      closeLine: cLine,
      lineMoved: false,
      clvA,
      clvB,
      bestClv: Math.max(clvA ?? -9, clvB ?? -9),
      crossLine: false,
    };
  }

  // 移盘跨线折算 CLV：用收盘联合 Dixon-Coles 分布评估 T-30 线位与水位的真实期望价值
  if (!closingMat) {
    return { mainLine: mLine, closeLine: cLine, lineMoved: true, clvA: null, clvB: null, bestClv: null, crossLine: false };
  }
  const probs = marketType === "ah" ? dcHandicapProbs(closingMat, mLine) : dcTotalProbs(closingMat, mLine);
  if (!probs) {
    return { mainLine: mLine, closeLine: cLine, lineMoved: true, clvA: null, clvB: null, bestClv: null, crossLine: false };
  }
  const evA = calcThreeStateEV(probs, mainA);
  const evB = calcThreeStateEV({ pWin: probs.pLose, pPush: probs.pPush, pLose: probs.pWin }, mainB);
  const clvA = evA !== null ? +evA.toFixed(6) : null;
  const clvB = evB !== null ? +evB.toFixed(6) : null;
  return {
    mainLine: mLine,
    closeLine: cLine,
    lineMoved: true,
    clvA,
    clvB,
    bestClv: (clvA !== null || clvB !== null) ? Math.max(clvA ?? -9, clvB ?? -9) : null,
    crossLine: true,
  };
}

function computeClvPairs(state) {
  const mainOk = (state && state.mainOk) || {};
  const closingOk = (state && state.closingOk) || {};
  const pairs = [];

  for (const [mid, mRec] of Object.entries(mainOk)) {
    const cRec = closingOk[mid];
    if (!mRec?.odds || !cRec?.odds) continue;
    const mO = mRec.odds;
    const cO = cRec.odds;
    if (!(mO.h > 1 && mO.d > 1 && mO.a > 1 && cO.h > 1 && cO.d > 1 && cO.a > 1)) continue;
    const closingFair = devigPower([cO.h, cO.d, cO.a]);
    if (!closingFair) continue;
    const clvH = calcCLV(mO.h, closingFair.probs[0]);
    const clvD = calcCLV(mO.d, closingFair.probs[1]);
    const clvA = calcCLV(mO.a, closingFair.probs[2]);

    const needsMatrix = (m, c) => m && c && (parseKaiyunLine(m.line) !== parseKaiyunLine(c.line)
      || Math.abs(parseKaiyunLine(m.line) % 1) !== 0.5);
    const closingMat = (needsMatrix(mO.ah, cO.ah) || needsMatrix(mO.ou, cO.ou))
      ? buildClosingMatrix(cO, closingFair.probs) : null;

    const ah = mO.ah && cO.ah
      ? computeTwoWayClv(mO.ah.line, Number(mO.ah.h), Number(mO.ah.a), cO.ah.line, Number(cO.ah.h), Number(cO.ah.a), closingMat, "ah")
      : null;
    const ou = mO.ou && cO.ou
      ? computeTwoWayClv(mO.ou.line, Number(mO.ou.over), Number(mO.ou.under), cO.ou.line, Number(cO.ou.over), Number(cO.ou.under), closingMat, "ou")
      : null;

    pairs.push({
      mid,
      mainAt: mRec.endBJ || mRec.at,
      closingAt: cRec.endBJ || cRec.at,
      clvH,
      clvD,
      clvA,
      bestClv: Math.max(clvH ?? -9, clvD ?? -9, clvA ?? -9),
      ah,
      ou,
    });
  }
  return pairs;
}

function summarizeTwoWay(pairs, key) {
  const withMarket = pairs.filter((p) => p[key]);
  const sameLine = withMarket.filter((p) => !p[key].lineMoved && p[key].bestClv !== null);
  const allValid = withMarket.filter((p) => p[key].bestClv !== null);
  const moved = withMarket.length - sameLine.length;
  const n = sameLine.length;
  const nAll = allValid.length;
  const meanA = n ? sameLine.reduce((s, p) => s + (p[key].clvA || 0), 0) / n : null;
  const meanBest = n ? sameLine.reduce((s, p) => s + (p[key].bestClv || 0), 0) / n : null;
  const posCount = sameLine.filter((p) => p[key].bestClv > 0).length;
  const allMeanBest = nAll ? allValid.reduce((s, p) => s + (p[key].bestClv || 0), 0) / nAll : null;
  const allPosCount = allValid.filter((p) => p[key].bestClv > 0).length;
  return { total: withMarket.length, sameLine: n, moved, meanA, meanBest, posCount, allCount: nAll, allMeanBest, allPosCount };
}

function fmtPct(v) {
  return v != null ? (v * 100).toFixed(2) + "%" : "N/A";
}

function renderAuditMarkdown(pairs, dateStr) {
  const n = pairs.length;
  const meanH = n ? (pairs.reduce((s, p) => s + (p.clvH || 0), 0) / n) : null;
  const meanBest = n ? (pairs.reduce((s, p) => s + (p.bestClv || 0), 0) / n) : null;
  const posCount = pairs.filter((p) => p.bestClv > 0).length;

  const ahStat = summarizeTwoWay(pairs, "ah");
  const ouStat = summarizeTwoWay(pairs, "ou");

  const lines = [
    `# Odds-Lab 周度 CLV 与快照审计报告（${dateStr}）`,
    "",
    `- 配对样本数（T−30 主窗口 ∩ T−2m 收盘价）：**${n}** 场（上线准入门槛：300 场）`,
    `- 1X2 主胜侧平均 CLV：**${fmtPct(meanH)}**`,
    `- 1X2 最优方向平均 CLV：**${fmtPct(meanBest)}**（正 CLV 占比：${n ? ((posCount / n) * 100).toFixed(1) + "%" : "N/A"}）`,
  ];

  if (ahStat.total > 0) {
    lines.push(
      `- 亚盘（AH）同线样本：**${ahStat.sameLine}/${ahStat.total}** 场（移盘 ${ahStat.moved} 场）｜主盘平均 CLV：**${fmtPct(ahStat.meanA)}**｜最优方向平均 CLV：**${fmtPct(ahStat.meanBest)}**（正 CLV 占比：${ahStat.sameLine ? ((ahStat.posCount / ahStat.sameLine) * 100).toFixed(1) + "%" : "N/A"}）｜含移盘跨线折算（${ahStat.allCount} 场）最优 CLV：**${fmtPct(ahStat.allMeanBest)}**（正 CLV 占比：${ahStat.allCount ? ((ahStat.allPosCount / ahStat.allCount) * 100).toFixed(1) + "%" : "N/A"}）`,
    );
  }
  if (ouStat.total > 0) {
    lines.push(
      `- 大小球（OU）同线样本：**${ouStat.sameLine}/${ouStat.total}** 场（移盘 ${ouStat.moved} 场）｜大球平均 CLV：**${fmtPct(ouStat.meanA)}**｜最优方向平均 CLV：**${fmtPct(ouStat.meanBest)}**（正 CLV 占比：${ouStat.sameLine ? ((ouStat.posCount / ouStat.sameLine) * 100).toFixed(1) + "%" : "N/A"}）｜含移盘跨线折算（${ouStat.allCount} 场）最优 CLV：**${fmtPct(ouStat.allMeanBest)}**（正 CLV 占比：${ouStat.allCount ? ((ouStat.allPosCount / ouStat.allCount) * 100).toFixed(1) + "%" : "N/A"}）`,
    );
  }

  lines.push(
    "",
    "## 准入状态",
    n >= 300
      ? "- 样本量已达标，可执行 `python3 tools/train_residual_model.py` 跑正式 Walk-Forward 样本外验证。"
      : `- 当前样本量不足 300 场（还差 ${300 - n} 场），继续保持采集与虚拟注复盘，模型信号门保持关闭。`,
    "",
  );
  return lines.join("\n");
}

function main() {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch {}
  const pairs = computeClvPairs(state);
  const dateStr = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const md = renderAuditMarkdown(pairs, dateStr);
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const out = path.join(REPORT_DIR, `weekly_audit_${dateStr}.md`);
  fs.writeFileSync(out, md, "utf8");
  process.stdout.write(`weekly_audit written: ${out} (pairs=${pairs.length})\n`);
}

module.exports = { parseKaiyunLine, computeClvPairs, renderAuditMarkdown };
function closingValue({ close, line, odds, home }) {
  const ah = close?.ah;
  if (!ah || !Number.isFinite(line) || !Number.isInteger(line * 4) || !(odds > 1)) return null;
  const fair = devigPower([close.h, close.d, close.a].map(Number));
  const matrix = fair ? buildClosingMatrix(close, fair.probs) : null;
  const result = computeTwoWayClv(line, odds, odds, ah.line, Number(ah.h), Number(ah.a), matrix, "ah");
  return (home ? result?.clvA : result?.clvB) ?? null;
}

if (require.main === module) {
  if (process.argv.includes("--closing-values")) {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(input.map(closingValue)));
  } else main();
}
