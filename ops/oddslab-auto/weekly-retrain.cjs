"use strict";
// 每周一 04:45：完整离线重训与样本外验证。
// 只写候选模型到 oddslab-auto/models/<date>/，绝不覆盖线上模型，也不改 verified。
const fs = require("node:fs");
const path = require("node:path");
const c = require("./common.cjs");

const TASK = "weekly-retrain";

function parseModel(file) {
  const j = c.readJson(file, null);
  if (!j) return { exists: false };
  return {
    exists: true, target: j.target, nEval: j.nEval, nEvalAlt: j.nEvalAlt, verified: j.verified,
    oosBeatsBaseline: j.oosBeatsBaseline,
    brier: j.modelBrier ?? j.brier, marketBrier: j.baselineBrier ?? j.marketBrier,
    logLoss: j.modelLogLoss ?? j.logLoss, marketLogLoss: j.baselineLogLoss ?? j.marketLogLoss,
    brierDiffCi95: j.brierDiffCi95, altBrierDiffCi95: j.altBrierDiffCi95, totalLoaded: j.totalLoaded,
    dataset: j.dataset, generatedAtBJ: Number.isFinite(Number(j.generatedAt)) ? c.bj(Number(j.generatedAt)) : null,
  };
}

function renderReport({ day, wideRows, fetchOk, models, nba, attr }) {
  const lines = [
    `# 周度重训报告 ${day}`,
    "",
    `生成时间：${c.bj()}（北京时间）`,
    "",
    `- 宽表：${wideRows} 行`,
    `- 归因报告：${attr ? path.relative(c.AUTO, attr) : "缺失"}`,
    `- 多赛季数据更新：${fetchOk === true ? "成功" : fetchOk === false ? "失败（沿用已有文件）" : "未知"}`,
    `- NBA：${nba?.ready ? `训练集 ${nba.rows} 行，已训练` : `跳过（${nba?.reason || "无训练集"}）`}`,
    "",
    "## 候选模型（不覆盖线上模型）",
    "",
    "| 项目 | target | nEval | Brier | 市场 Brier | LogLoss | 市场 LogLoss | 95% CI | verified | 结论 |",
    "|---|---|---:|---:|---:|---:|---:|---|---|---|",
  ];
  for (const m of models) {
    const x = m.model || {};
    const verdict = !m.ok ? "训练失败" : x.verified === true ? "达到验证门槛，待人工部署评审" : "未达门槛，继续观察";
    lines.push(`| ${m.sport} | ${m.target} | ${x.nEval ?? "-"} | ${x.brier ?? "-"} | ${x.marketBrier ?? "-"} | ${x.logLoss ?? "-"} | ${x.marketLogLoss ?? "-"} | ${JSON.stringify(x.brierDiffCi95 ?? null)} | ${x.verified ?? "-"} | ${verdict} |`);
  }
  if (!models.length) lines.push("| - | - | - | - | - | - | - | - | - | 无可用候选 |");
  lines.push("", "## 说明", "", "- 候选模型只写入本目录，不替换 `data/experiment_survival_100/model/` 下的线上模型。", "- `verified` 由训练脚本按样本外指标计算，本自动化不修改。", "- `weekly_audit.cjs` 会写入仓库报告目录，为避免弄脏工作区未在此运行；CLV 审计见归因报告与每日报告。");
  return lines.join("\n") + "\n";
}

function main() {
  if (process.argv.includes("--report-only")) {
    const day = c.bjDate();
    const dir = path.join(c.MODELS, day);
    const st = c.readJson(path.join(c.STATE, "weekly_retrain_latest.json"), null);
    if (!st) { c.log(TASK, "error", "没有可重建的周度结果"); return 1; }
    const models = (st.models || []).map((m) => {
      const name = m.sport === "nba" ? "basketball_verified.json" : m.target === "home" ? "football_residual_v1.json" : "football_residual_ah_v2.json";
      return { ...m, model: parseModel(path.join(dir, name)) };
    });
    const attr = path.join(c.REPORTS, `attribution_weekly_${day}.md`);
    c.atomicWrite(path.join(dir, "REPORT.md"), renderReport({ day, wideRows: st.wideRows, fetchOk: st.actions?.[0]?.ok ?? null, models, nba: st.nba, attr: c.exists(attr) ? attr : null }));
    c.log(TASK, "info", `已从现有候选模型重建报告 ${path.join(dir, "REPORT.md")}`);
    return 0;
  }
  const pause = c.readJson(path.join(c.STATE, "PAUSE_REQUEST.json"), null);
  if (pause && pause.active !== false && Array.isArray(pause.tasks) && pause.tasks.includes(TASK)) {
    c.log(TASK, "warn", "PAUSE_REQUEST 生效，跳过周度重训");
    return 0;
  }
  const lock = c.acquireLock("weekly-retrain", 6 * 3600e3);
  if (!lock) { c.log(TASK, "warn", "上一轮仍在运行，跳过"); return 0; }
  try {
    const day = c.bjDate();
    const outDir = path.join(c.MODELS, day);
    fs.mkdirSync(outDir, { recursive: true });
    const actions = [];
    const multi = path.join(c.REPO, "data", "free_sources", "football_data_multi.jsonl");
    const fetch = c.run("python", ["tools/fetch_football_data.py", "--seasons", "2425,2526,2627", "--all", "--out", "data/free_sources/football_data_multi.jsonl"], { timeout: 600000 });
    actions.push({ step: "fetch_multi", ok: fetch.ok, ms: fetch.durationMs, err: fetch.ok ? null : c.tail(fetch.stderr || fetch.stdout) });
    c.log(TASK, fetch.ok ? "info" : "warn", `多赛季数据 ${fetch.ok ? "更新成功" : "更新失败，使用已有文件"}`);

    if (!c.exists(multi)) {
      c.setHealth(TASK, "fail", "多赛季数据缺失，无法重训");
      return 1;
    }
    const wide = path.join(c.DATA, `training_wide_${day}.jsonl`);
    const attr = path.join(c.REPORTS, `attribution_weekly_${day}.md`);
    const build = c.run("python", ["tools/build_training_dataset.py", "--football-data", multi, "--out-dataset", wide, "--out-report", attr], { timeout: 600000 });
    actions.push({ step: "build_wide", ok: build.ok, ms: build.durationMs, err: build.ok ? null : c.tail(build.stderr || build.stdout) });
    if (!build.ok || !c.exists(wide)) {
      c.setHealth(TASK, "fail", "训练宽表构建失败", { actions });
      return 1;
    }
    const wideRows = c.readText(wide).split(/\r?\n/).filter(Boolean).length;
    const models = [];
    for (const [target, name] of [["home", "football_residual_v1.json"], ["ah", "football_residual_ah_v2.json"]]) {
      const out = path.join(outDir, name);
      const r = c.run("python", ["tools/train_residual_model.py", "--football-data", wide, "--target", target, "--out", out], { timeout: 900000 });
      const m = parseModel(out);
      models.push({ sport: "football", target, ok: r.ok, ms: r.durationMs, model: m, err: r.ok ? null : c.tail(r.stderr || r.stdout) });
      c.log(TASK, r.ok ? "info" : "error", `足球 ${target} ${r.ok ? `完成 nEval=${m.nEval} verified=${m.verified}` : "失败"}`);
    }

    // NBA：只有存在完整训练集且样本量达标时才真实训练
    const nbaSets = [path.join(c.EXP, "dataset", "nba_wide.jsonl"), path.join(c.DATA, "nba_wide.jsonl")].filter(c.exists);
    let nba = { ready: false, reason: "无 nba_wide.jsonl 训练集", rows: 0 };
    if (nbaSets.length) {
      const rows = c.readText(nbaSets[0]).split(/\r?\n/).filter(Boolean).length;
      nba = { ready: rows >= 300, reason: rows >= 300 ? null : `样本量 ${rows} < 300`, rows, dataset: nbaSets[0] };
      if (nba.ready) {
        const out = path.join(outDir, "basketball_verified.json");
        const r = c.run("python", ["tools/train_nba_model.py", "--dataset", nbaSets[0], "--out", out], { timeout: 900000 });
        models.push({ sport: "nba", target: "spread", ok: r.ok, ms: r.durationMs, model: parseModel(out), err: r.ok ? null : c.tail(r.stderr || r.stdout) });
      }
    }

    c.atomicWrite(path.join(outDir, "REPORT.md"), renderReport({ day, wideRows, fetchOk: fetch.ok, models, nba, attr }));
    c.writeJson(path.join(c.STATE, "weekly_retrain_latest.json"), { at: new Date().toISOString(), atBJ: c.bj(), wideRows, models, nba, actions });
    const failed = models.filter((m) => !m.ok).length;
    c.setHealth(TASK, failed ? "fail" : "ok", `候选模型 ${models.length} 个，失败 ${failed} 个；NBA ${nba.ready ? "已训练" : "跳过"}`, { report: path.join(outDir, "REPORT.md") });
    return failed ? 1 : 0;
  } finally {
    lock.release();
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { parseModel, main };
