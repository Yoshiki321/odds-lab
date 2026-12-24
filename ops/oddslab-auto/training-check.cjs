"use strict";
// 每日 04:30：训练数据完整性、时间对齐、泄漏迹象、模型验证字段与 NBA 数据缺口检查。
const fs = require("node:fs");
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "training-check";

function wideStats(file) {
  if (!c.exists(file)) return { file, exists: false };
  const lines = c.readText(file).split(/\r?\n/).filter((l) => l.trim());
  const dates = [];
  const keys = new Set();
  let dup = 0, future = 0, bad = 0;
  const nulls = { sharpOpen1x2: 0, sharpOpenAh: 0, hg: 0, ag: 0, hst: 0 };
  const today = c.bjDate();
  for (const line of lines) {
    try {
      const r = JSON.parse(line);
      if (r.date) dates.push(r.date);
      const k = `${r.date}|${r.leagueCode}|${r.home}|${r.away}`;
      if (keys.has(k)) dup++; else keys.add(k);
      if (r.date && r.date > today) future++;
      if (r.hg == null || r.ag == null) bad++;
      if (!r.sharpOpen1x2) nulls.sharpOpen1x2++;
      if (!r.sharpOpenAh) nulls.sharpOpenAh++;
      if (r.hst == null) nulls.hst++;
    } catch { bad++; }
  }
  dates.sort();
  return { file: path.relative(c.AUTO, file), exists: true, rows: lines.length, minDate: dates[0], maxDate: dates.at(-1), duplicates: dup, futureRows: future, unparsableOrMissingScore: bad, nulls };
}

function residualFeatureStats() {
  const file = path.join(c.EXP, "runtime", "residual_features.json");
  if (!c.exists(file)) return { exists: false, file: "runtime/residual_features.json" };
  const j = c.readJson(file, {});
  const entries = Object.entries(j);
  const kicks = entries.map(([, v]) => Number(v?.kickoffMs)).filter(Number.isFinite);
  let ageH = null;
  try { ageH = +((Date.now() - fs.statSync(file).mtimeMs) / 3600e3).toFixed(1); } catch {}
  return {
    exists: true, count: entries.length, futureKickoffs: kicks.filter((k) => k > Date.now()).length,
    pastKickoffs: kicks.filter((k) => k <= Date.now()).length,
    minKickoffBJ: kicks.length ? c.bj(Math.min(...kicks)) : null, maxKickoffBJ: kicks.length ? c.bj(Math.max(...kicks)) : null,
    ageHours: ageH,
  };
}

function modelStats(rel) {
  const file = path.join(c.EXP, rel);
  if (!c.exists(file)) return { file: rel, exists: false };
  let j;
  try { j = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch (e) { return { file: rel, exists: true, corrupt: e.message }; }
  const pick = (k) => (j[k] === undefined ? "缺失" : j[k]);
  const gen = Number(j.generatedAt);
  return {
    file: rel, exists: true, target: pick("target"), nEval: pick("nEval"), nEvalAlt: pick("nEvalAlt"),
    verified: pick("verified"), oosBeatsBaseline: pick("oosBeatsBaseline"),
    brier: j.modelBrier ?? j.brier ?? "缺失", marketBrier: j.baselineBrier ?? j.marketBrier ?? "缺失",
    logLoss: j.modelLogLoss ?? j.logLoss ?? "缺失", marketLogLoss: j.baselineLogLoss ?? j.marketLogLoss ?? "缺失",
    brierDiffCi95: pick("brierDiffCi95"), altBrierDiffCi95: pick("altBrierDiffCi95"),
    generatedAtBJ: Number.isFinite(gen) && gen > 0 ? c.bj(gen) : "缺失", ageDays: Number.isFinite(gen) && gen > 0 ? +((Date.now() - gen) / 86400e3).toFixed(1) : null,
    dataset: pick("dataset"),
  };
}

function nbaData() {
  const cands = [
    path.join(c.EXP, "dataset", "nba_wide.jsonl"),
    path.join(c.DATA, "nba_wide.jsonl"),
  ];
  const found = cands.filter(c.exists).map((f) => ({ file: f.replace(c.AUTO, "oddslab-auto"), rows: c.readText(f).split(/\r?\n/).filter(Boolean).length }));
  let history = 0;
  try { history = fs.readdirSync(path.join(c.REPO, "data", "history", "basketball")).filter((f) => f.endsWith(".json")).length; } catch {}
  return { trainingSets: found, historyDays: history, ready: found.some((x) => x.rows >= 300) };
}

function main() {
  const lock = c.acquireLock("training-check", 2 * 3600e3);
  if (!lock) { c.log(TASK, "warn", "上一轮仍在运行，跳过"); return 0; }
  try {
    const rep = {
      at: new Date().toISOString(), atBJ: c.bj(),
      wideRepo: wideStats(path.join(c.EXP, "dataset", "training_wide.jsonl")),
      wideFresh: wideStats(path.join(c.DATA, "training_wide.jsonl")),
      residualFeatures: residualFeatureStats(),
      models: ["model/football_residual_v1.json", "model/football_residual_ah_v2.json", "model/basketball_verified.json"].map(modelStats),
      nba: nbaData(),
    };
    const lines = [
      `# 训练数据完整性检查 ${c.bjDate()}`,
      "",
      `生成时间：${rep.atBJ}（北京时间）`,
      "",
      "## 足球宽表",
      "",
      "| 数据 | 行数 | 日期范围 | 重复键 | 未来行 | 缺失/坏行 |",
      "|---|---:|---|---:|---:|---:|",
    ];
    for (const w of [rep.wideRepo, rep.wideFresh]) {
      lines.push(w.exists ? `| ${w.file} | ${w.rows} | ${w.minDate} ~ ${w.maxDate} | ${w.duplicates} | ${w.futureRows} | ${w.unparsableOrMissingScore} |` : `| ${w.file} | 缺失 | - | - | - | - |`);
    }
    lines.push("", "## 赛前特征", "");
    const rf = rep.residualFeatures;
    lines.push(rf.exists ? `- 条目 ${rf.count}；未来开赛 ${rf.futureKickoffs}；已过开赛 ${rf.pastKickoffs}；文件年龄 ${rf.ageHours} 小时；开赛范围 ${rf.minKickoffBJ} ~ ${rf.maxKickoffBJ}` : "- `runtime/residual_features.json` 缺失");
    if (rf.exists && rf.pastKickoffs > 0) lines.push(`- 注意：有 ${rf.pastKickoffs} 条已过开赛特征，推断时应按开赛时间过滤，避免使用赛后信息。`);
    lines.push("", "## 模型验证结果", "", "| 模型 | target | nEval | Brier | 市场 Brier | LogLoss | 市场 LogLoss | 差值 95% CI | verified | 生成时间 |", "|---|---|---:|---:|---:|---:|---:|---|---|---|---|");
    for (const m of rep.models) {
      if (!m.exists) { lines.push(`| ${m.file} | 缺失 | - | - | - | - | - | - | - | - |`); continue; }
      if (m.corrupt) { lines.push(`| ${m.file} | 损坏：${m.corrupt} | - | - | - | - | - | - | - | - |`); continue; }
      lines.push(`| ${m.file} | ${m.target} | ${m.nEval} | ${m.brier} | ${m.marketBrier} | ${m.logLoss} | ${m.marketLogLoss} | ${JSON.stringify(m.brierDiffCi95)} | ${m.verified} | ${m.generatedAtBJ}（${m.ageDays} 天） |`);
    }
    lines.push("", "## NBA 训练数据", "");
    lines.push(`- 训练集：${rep.nba.trainingSets.length ? rep.nba.trainingSets.map((x) => `${x.file}（${x.rows} 行）`).join("；") : "缺失（仓库内没有 nba_wide.jsonl 构建产物）"}`);
    lines.push(`- 原始篮球历史文件：${rep.nba.historyDays} 天（data/history/basketball）`);
    lines.push(`- 是否达到训练要求（n≥300）：${rep.nba.ready ? "是" : "否"}`);
    lines.push("", "## 结论", "");
    const w = [rep.wideFresh, rep.wideRepo].filter((x) => x.exists && x.maxDate).sort((a, b) => String(b.maxDate).localeCompare(String(a.maxDate)))[0] || rep.wideRepo;
    if (w.exists && w.maxDate) {
      const lag = Math.floor((Date.parse(c.bjDate()) - Date.parse(w.maxDate)) / 86400e3);
      lines.push(`- 宽表最新日期 ${w.maxDate}（${w.file}），距今天 ${lag} 天${lag > 14 ? "（数据滞后，需检查采集）" : ""}。`);
    }
    lines.push("- 分联赛/盘口分组指标：当前模型文件未提供，无法从现有产物计算（缺失）。");
    lines.push("- 模型衰减：无历史模型序列，无法量化；保留每次候选模型即可逐步建立序列。");
    const problems = [];
    if (rep.wideRepo.exists && rep.wideRepo.futureRows) problems.push("宽表存在未来日期行");
    if (rep.wideRepo.exists && rep.wideRepo.duplicates) problems.push("宽表存在重复键");
    if (!rf.exists) problems.push("缺少赛前特征文件");
    if (!rep.nba.ready) problems.push("NBA 训练集缺失或不足，NBA 模型无法实际训练");
    for (const m of rep.models) if (m.exists && !m.corrupt && m.verified !== true) problems.push(`${m.file} 未通过样本外验证（verified=${m.verified}）`);
    lines.push(problems.length ? problems.map((p) => `- ${p}`).join("\n") : "- 未发现阻断性问题");
    lines.push("", "> 本检查只读，不修改模型、账本或风控配置。");
    const out = path.join(c.REPORTS, `training_integrity_${c.bjDate()}.md`);
    c.atomicWrite(out, lines.join("\n") + "\n");
    c.writeJson(path.join(c.STATE, "training_check_latest.json"), rep);
    c.setHealth(TASK, "ok", `检查完成，问题 ${problems.length} 项`, { report: out, problems });
    c.log(TASK, "info", `检查完成，问题 ${problems.length} 项 -> ${out}`);
    return 0;
  } finally {
    lock.release();
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { wideStats, residualFeatureStats, modelStats, nbaData, main };
