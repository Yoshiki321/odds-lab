"use strict";
// 每日 08:00 / 18:00 / 23:50：中文运行报告。全部数字来自本机真实文件，缺失即写缺失。
const fs = require("node:fs");
const path = require("node:path");
const c = require("./common.cjs");
const { modelStats, nbaData } = require("./training-check.cjs");
const { REGISTRY, EXTERNALS } = require("./health-check.cjs");

const TASK = "daily-report";
const BANDS = [["00:00-05:00", 0, 5], ["05:00-09:00", 5, 9], ["09:00-12:00", 9, 12], ["12:00-15:00", 12, 15], ["15:00-18:00", 15, 18], ["18:00-21:00", 18, 21], ["21:00-24:00", 21, 24]];

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const pct = (v, d = 2) => (Number.isFinite(Number(v)) ? (Number(v) * 100).toFixed(d) + "%" : "缺失");
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
const hourBJ = (ms) => new Date(ms + c.BJ).getUTCHours();

function slotOf(now = new Date()) {
  const h = hourBJ(now.getTime());
  return h < 12 ? "08:00" : h < 20 ? "18:00" : "23:50";
}

function paperStats() {
  let arr = [];
  try { arr = JSON.parse(c.readText(path.join(c.EXP, "virtual", "auto_paper_ledger.json")).replace(/^\uFEFF/, "") || "[]"); } catch {}
  if (!Array.isArray(arr)) arr = [];
  const settled = arr.filter((x) => x.status === "settled" && Number.isFinite(Number(x.pnl))).sort((a, b) => Date.parse(a.at || 0) - Date.parse(b.at || 0));
  const pnls = settled.map((x) => Number(x.pnl));
  let peak = 0, cum = 0, maxDD = 0;
  for (const p of pnls) { cum += p; peak = Math.max(peak, cum); maxDD = Math.min(maxDD, cum - peak); }
  const mean = pnls.length ? pnls.reduce((a, b) => a + b, 0) / pnls.length : null;
  const sd = pnls.length > 1 ? Math.sqrt(pnls.reduce((s, p) => s + (p - mean) ** 2, 0) / (pnls.length - 1)) : null;
  return {
    rows: arr.length, settled: settled.length, open: arr.filter((x) => x.status === "open").length,
    pnl: +pnls.reduce((a, b) => a + b, 0).toFixed(2), maxDrawdown: +maxDD.toFixed(2),
    ci95: sd != null ? [+(mean - 1.96 * sd / Math.sqrt(pnls.length)).toFixed(2), +(mean + 1.96 * sd / Math.sqrt(pnls.length)).toFixed(2)] : null,
  };
}

function realStats() {
  const out = { ledger: null, recon: null, reconAgeH: null };
  try {
    const rows = require(path.join(c.REPO, "tools", "order_ledger.cjs")).readBook().rows;
    const open = rows.filter((r) => r.status === "open");
    const snaps = rows.map((r) => n(r.balanceSnapshot)).filter((x) => x != null);
    out.ledger = {
      rows: rows.length, settled: rows.filter((r) => r.status === "settled").length, open: open.length,
      openRisk: +open.reduce((s, r) => s + Number(r.amount || 0), 0).toFixed(2),
      dailyStake: +rows.filter((r) => r.status === "open" && Date.parse(r.at || 0) > Date.now() - 86400e3).reduce((s, r) => s + Number(r.amount || 0), 0).toFixed(2),
      balanceSnapshot: snaps.length ? snaps.at(-1) : null,
      unknownReceipts: rows.filter((r) => r.receiptState === "unknown").length,
    };
  } catch (e) { out.ledger = { error: e.message }; }
  const rc = c.readJson(path.join(c.EXP, "runtime", "recon.json"), null);
  if (rc) {
    out.recon = { checkedAt: rc.checkedAt, balance: rc.balance, unsettledCount: rc.unsettledCount, ordersFromApi: rc.ordersFromApi, settled: rc.settled, netPnlFromOrders: rc.netPnlFromOrders };
    out.reconAgeH = rc.checkedAt ? +((Date.now() - Date.parse(rc.checkedAt)) / 3600e3).toFixed(1) : null;
  }
  return out;
}

function admission() {
  const file = path.join(c.STATE, "admission_latest.json");
  let latest = c.readJson(file, null);
  const ageMin = latest ? (Date.now() - Date.parse(latest.at)) / 60000 : Infinity;
  if (ageMin > 35) {
    c.run(process.execPath, [path.join(c.AUTO, "admission-check.cjs")], { timeout: 180000 });
    latest = c.readJson(file, latest);
  }
  return latest;
}

function logsToday() {
  const today = c.bjDate();
  const tasks = ["refresh-schedule", "scheduler", "shadow-record", "admission-check", "settlement-check", "training-check", "weekly-retrain", "nightly-attribution", "daily-update", "health-check"];
  const rows = [];
  const errors = [];
  for (const t of tasks) {
    const file = path.join(c.LOGS, `${t}-${today}.jsonl`);
    if (!c.exists(file)) { rows.push([t, 0, 0, 0, 0]); continue; }
    let info = 0, warn = 0, err = 0;
    for (const line of c.readText(file).split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        if (j.level === "warn") warn++;
        else if (j.level === "error") { err++; errors.push(`${t}: ${j.msg}`); }
        else info++;
      } catch {}
    }
    rows.push([t, info + warn + err, info, warn, err]);
  }
  return { rows, errors: [...new Set(errors)] };
}

function events24h() {
  const now = Date.now();
  const ev = c.loadEvents().filter((e) => e.kickoffMs > now && e.kickoffMs <= now + 24 * 3600e3);
  const byLeague = {};
  const bands = BANDS.map(([label, lo, hi]) => ({ label, lo, hi, football: 0, nba: 0 }));
  for (const e of ev) {
    const k = `${e.sport}|${e.league || "未知"}`;
    byLeague[k] = (byLeague[k] || 0) + 1;
    const h = hourBJ(e.kickoffMs);
    const b = bands.find((x) => h >= x.lo && h < x.hi);
    if (b) b[e.sport === "nba" ? "nba" : "football"]++;
  }
  return { total: ev.length, football: ev.filter((e) => e.sport === "football").length, nba: ev.filter((e) => e.sport === "nba").length, byLeague, bands };
}

function sourceInventory() {
  const free = path.join(c.REPO, "data", "free_sources");
  let espn = null;
  try { espn = fs.readdirSync(free).filter((f) => /^espn_nba_\d{8}\.json$/.test(f)).sort().at(-1); } catch {}
  const items = [
    ["Football-Data 2627", path.join(free, "football_data_2627.jsonl")],
    ["Football-Data multi", path.join(free, "football_data_multi.jsonl")],
    ["Fixtures", path.join(free, "football_data_fixtures.jsonl")],
    ["ESPN NBA 最新", espn ? path.join(free, espn) : null],
    ["竞彩足球最新盘口", path.join(c.REPO, "data", "odds", "_latest", "football_all.json")],
    ["竞彩篮球最新盘口", path.join(c.REPO, "data", "odds", "_latest", "basketball_all.json")],
    ["今日赛程", path.join(c.REPO, "data", "today", "_latest.json")],
    ["快照状态", path.join(c.EXP, "snapshots", "_state.json")],
    ["跨庄赔率缓存", path.join(c.EXP, "runtime", "sharp_odds_cache.json")],
    ["对账结果", path.join(c.EXP, "runtime", "recon.json")],
  ];
  return items.map(([name, f]) => {
    if (!f || !c.exists(f)) return [name, "缺失", "-"];
    const st = fs.statSync(f);
    return [name, st.size, c.bj(st.mtimeMs)];
  });
}

function clvLines() {
  const dir = path.join(c.EXP, "reports");
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^weekly_audit_\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort(); } catch { return { file: null, lines: [] }; }
  const file = files.at(-1);
  if (!file) return { file: null, lines: [] };
  const lines = c.readText(path.join(dir, file)).split(/\r?\n/).filter((l) => /CLV/.test(l) && /最优|平均/.test(l)).slice(0, 4).map((l) => l.trim().slice(0, 220));
  return { file, lines };
}

function trainingHistory() {
  const h = c.readJson(path.join(c.STATE, "training_rows_history.json"), []);
  if (!Array.isArray(h) || !h.length) return null;
  const last = h.at(-1), prev = h.at(-2);
  return { last, delta: prev ? last.rows - prev.rows : null };
}

function buildReport(slot) {
  const now = new Date();
  const day = c.bjDate();
  const L = [];
  L.push(`# Odds-Lab 每日运行报告`, ``, `生成时间：${c.bj()}（北京时间）｜报告槽位：${slot}｜日期：${day}`, "");

  // 系统状态
  const head = c.run("git", ["rev-parse", "--short", "HEAD"], { cwd: c.REPO }).stdout.trim();
  const branch = c.run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: c.REPO }).stdout.trim();
  const dirty = c.run("git", ["status", "--porcelain"], { cwd: c.REPO }).stdout.split(/\r?\n/).filter(Boolean);
  const counts = c.run("git", ["rev-list", "--left-right", "--count", "HEAD...origin/main"], { cwd: c.REPO });
  const [ahead, behind] = counts.ok ? counts.stdout.trim().split(/\s+/).map(Number) : [null, null];
  const health = c.readJson(path.join(c.STATE, "HEALTH_LATEST.json"), null);
  const pause = c.readJson(path.join(c.STATE, "PAUSE_REQUEST.json"), null);
  const trackedDirty = dirty.filter((l) => !l.startsWith("??"));
  const untracked = dirty.filter((l) => l.startsWith("??"));
  L.push(`## 【系统状态】`, "");
  L.push(table(["项目", "状态"], [
    ["项目版本", `${head}（${branch}）`],
    ["Git 同步", `领先 ${ahead ?? "?"} / 落后 ${behind ?? "?"}（与本地 origin/main 比较，未 fetch）`],
    ["工作区", trackedDirty.length ? `${trackedDirty.length} 项已跟踪修改` : untracked.length ? `0 项已跟踪修改；${untracked.length} 项未跟踪运行文件` : "干净"],
    ["暂停标记", pause && pause.active !== false ? `生效：${pause.reason || ""}` : "无"],
    ["健康检查", health ? `${health.atBJ}：${health.issues?.length ? health.issues.length + " 项问题" : "全部健康"}` : "尚无记录"],
  ]));
  L.push("", "### 自动化任务", "");
  const taskRows = [];
  for (const e of EXTERNALS) {
    let ageMin = null;
    try { ageMin = (Date.now() - fs.statSync(e.file).mtimeMs) / 60000; } catch {}
    taskRows.push([e.task, ageMin == null ? "日志缺失" : ageMin > e.maxGapMin ? "超时" : "ok", ageMin == null ? "-" : `${ageMin.toFixed(0)} 分钟前`, `预期间隔 ${e.maxGapMin} 分钟`]);
  }
  for (const [task, maxGap] of Object.entries(REGISTRY)) {
    const h = c.readJson(path.join(c.STATE, "health", task + ".json"), null);
    if (!h) { taskRows.push([task, "未运行", "-", `预期间隔 ${maxGap} 分钟`]); continue; }
    const age = +((Date.now() - Date.parse(h.at)) / 60000).toFixed(0);
    const state = age > maxGap * 2.5 ? "超时" : Number(h.consecutiveFailures || 0) >= 2 ? "连续失败" : h.outcome;
    taskRows.push([task, state, `${h.atBJ}（${age} 分钟前）`, String(h.message || "").slice(0, 60)]);
  }
  L.push(table(["任务", "状态", "上次运行", "说明"], taskRows));

  // 赛事覆盖
  const ev = events24h();
  L.push("", `## 【赛事覆盖】`, "");
  L.push(`未来 24 小时可识别赛事：**${ev.total}** 场（足球 ${ev.football}，篮球 ${ev.nba}）。数据来源为本地 data/today、Football-Data fixtures 与竞彩篮球最新盘口；无法识别即不计入，不伪造。`);
  const dow = new Date(now.getTime() + c.BJ).getUTCDay();
  L.push("", `- 今日为${["周日", "周一", "周二", "周三", "周四", "周五", "周六"][dow]}${dow === 0 || dow === 6 ? "，周末已加强白天场次覆盖检查" : "，按常规时段检查"}。`);
  L.push("", table(["时段(北京)", "足球", "篮球", "覆盖说明"], ev.bands.map((b) => [b.label, b.football, b.nba, b.football + b.nba ? "有赛事" : "无赛事"])));
  const leagueRows = Object.entries(ev.byLeague).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, v]) => { const [s, l] = k.split("|"); return [s === "nba" ? "篮球" : "足球", l, v]; });
  L.push("", leagueRows.length ? table(["项目", "联赛", "场次"], leagueRows) : "无未来 24 小时赛事。");
  L.push("", `> 目标联赛中，数据源未提供赛程的项目不会出现在上表；需要接入对应官方数据源才能覆盖，本报告不补造。`);

  // 数据采集
  const lg = logsToday();
  const snap = c.readJson(path.join(c.EXP, "snapshots", "_state.json"), {});
  const snapCounts = { mainOk: Object.keys(snap.mainOk || {}).length, auxOk: Object.keys(snap.auxOk || {}).length, closingOk: Object.keys(snap.closingOk || {}).length, missing: Object.keys(snap.missing || {}).length };
  let snapAge = null;
  try { snapAge = +((Date.now() - fs.statSync(path.join(c.EXP, "snapshots", "_state.json")).mtimeMs) / 60000).toFixed(0); } catch {}
  const sharpToday = c.sharpSummaries().filter((s) => s.at && c.bjDate(Date.parse(s.at)) === day);
  L.push("", `## 【数据采集】`, "");
  L.push(table(["任务", "运行", "正常", "警告", "错误"], lg.rows));
  L.push("", `- 快照状态：主窗口 ${snapCounts.mainOk}｜辅助 ${snapCounts.auxOk}｜收盘 ${snapCounts.closingOk}｜缺失 ${snapCounts.missing}｜状态文件 ${snapAge ?? "?"} 分钟前更新。`);
  L.push(`- 跨庄扫描今日 ${sharpToday.length} 次：扣点 ${sharpToday.reduce((a, s) => a + Number(s.creditsUsed || 0), 0)}，缓存命中 ${sharpToday.reduce((a, s) => a + Number(s.cacheHits || 0), 0)}。`);
  if (snap.authError) L.push(`- 快照认证异常：${snap.authError.at || "时间未知"}，需检查登录。`);
  L.push(`- 成功/失败汇总：正常 ${lg.rows.reduce((a, r) => a + r[2], 0)}，警告 ${lg.rows.reduce((a, r) => a + r[3], 0)}，错误 ${lg.rows.reduce((a, r) => a + r[4], 0)}。`);
  L.push("", "### 数据源", "", table(["数据源", "大小(字节)", "最后更新"], sourceInventory()));

  // API 额度
  const q = c.latestQuota();
  const avg = c.avgDailyCredits();
  const plan = c.quotaPlan(q.remaining, avg, c.avgCreditPerRun() ?? 1);
  L.push("", `## 【API额度】`, "");
  L.push(table(["项目", "值"], [
    ["剩余额度", q.remaining == null ? "缺失" : `${q.remaining}（${q.source}，${q.atBJ || "时间未知"}）`],
    ["今日消耗", c.todayCreditsUsed()],
    ["近 7 日均耗", avg == null ? "缺失" : avg.toFixed(2)],
    ["单次扫描均耗(点)", plan.known ? plan.avgCostPerRun : "缺失"],
    ["保留额度(20%)", plan.known ? plan.reserve : "缺失"],
    ["每日额度预算(点)", plan.known ? plan.dailyCreditBudget : "缺失"],
    ["每日付费扫描预算", plan.known ? `${plan.maxPaidRunsPerDay} 次/天` : "缺失"],
    ["预计可持续", plan.known ? `${plan.projectedDays} 天（按近 7 日均耗）` : "缺失"],
    ["按预算上限可持续", plan.known && plan.maxPaidRunsPerDay > 0 ? `${(plan.remaining / plan.maxPaidRunsPerDay).toFixed(1)} 天` : "已停止付费请求"],
    ["是否停止付费请求", plan.known ? (plan.stopPaidRequests ? "是（已到保留线）" : "否") : "缺失"],
  ]));
  L.push("", "> 额度来自最近一次扫描日志或运行时 0 扣点探测；重置日期接口未提供，无法报告准确重置时间。");

  // 模型
  const models = ["model/football_residual_v1.json", "model/football_residual_ah_v2.json", "model/basketball_verified.json"].map(modelStats);
  const nba = nbaData();
  L.push("", `## 【模型状态】`, "");
  L.push(table(["模型", "target", "nEval", "Brier", "市场 Brier", "LogLoss", "95% CI", "verified", "生成时间"], models.map((m) => {
    if (!m.exists) return [m.file, "缺失", "-", "-", "-", "-", "-", "-", "-"];
    if (m.corrupt) return [m.file, "损坏", "-", "-", "-", "-", "-", "-", "-"];
    return [m.file, m.target, m.nEval, m.brier, m.marketBrier, m.logLoss, JSON.stringify(m.brierDiffCi95), m.verified, `${m.generatedAtBJ}（${m.ageDays} 天）`];
  })));
  L.push("", `- NBA 训练数据：${nba.trainingSets.length ? nba.trainingSets.map((x) => `${x.file} ${x.rows} 行`).join("；") : "缺失"}；原始历史 ${nba.historyDays} 天；${nba.ready ? "达到训练要求" : "未达到训练要求（需要 n≥300 的完整训练集）"}。`);
  const th = trainingHistory();
  L.push(`- 训练宽表：仓库版 ${c.readText(path.join(c.EXP, "dataset", "training_wide.jsonl")).split(/\r?\n/).filter(Boolean).length} 行；最新本地构建 ${th ? `${th.last.rows} 行（${th.last.date}，${th.delta == null ? "首次记录，无上次对比" : `较上次 ${th.delta > 0 ? "+" : ""}${th.delta}`}）` : "无构建记录"}。`);
  const clv = clvLines();
  L.push(`- CLV（最近周度审计：${clv.file || "缺失"}）：`);
  if (clv.lines.length) for (const line of clv.lines) L.push(`  - ${line}`);
  else L.push("  - 缺失");
  L.push("- 分联赛/盘口分组表现：当前模型文件未提供分组指标（缺失，未编造）。");
  L.push("- 模型衰减：没有历史模型序列，无法量化；只能参考生成时间与市场基线差值。");

  // 模拟
  const ps = paperStats();
  L.push("", `## 【模拟表现】`, "");
  L.push(table(["项目", "值"], [
    ["模拟记录", ps.rows], ["已结算", ps.settled], ["未结算", ps.open],
    ["模拟盈亏", ps.pnl], ["最大回撤", ps.maxDrawdown], ["均值 95% CI", ps.ci95 ? ps.ci95.join(" ~ ") : "缺失（样本不足）"],
  ]));
  L.push("", "> 模拟盈亏不代表实盘盈利能力；模拟账本与真实账本完全隔离。");

  // 真实账户
  const rs = realStats();
  L.push("", `## 【真实账户】`, "");
  if (rs.ledger?.error) L.push(`- 账本读取失败：${rs.ledger.error}`);
  else L.push(table(["项目", "值"], [
    ["可核实余额（最近快照）", rs.ledger?.balanceSnapshot ?? "缺失"],
    ["已结订单", rs.ledger?.settled ?? "缺失"], ["未结订单", rs.ledger?.open ?? "缺失"],
    ["未结风险占用", rs.ledger?.openRisk ?? "缺失"], ["24h 内新开注额", rs.ledger?.dailyStake ?? "缺失"],
    ["未确认回执", rs.ledger?.unknownReceipts ?? "缺失"],
  ]));
  L.push("", rs.recon ? `- 三源对账：${rs.recon.checkedAt}（${rs.reconAgeH} 小时前）余额 ${rs.recon.balance}，平台未结 ${rs.recon.unsettledCount ?? "接口未返回"}，订单列表待结 ${rs.recon.settled?.pending ?? "缺失"}，API 订单 ${rs.recon.ordersFromApi} 条，订单净额 ${rs.recon.netPnlFromOrders}（原始口径，不等于账本已实现盈亏）。${rs.reconAgeH > 24 ? "（已过期，需重新对账）" : ""}` : "- 三源对账：缺失（runtime/recon.json 不存在）");

  // 准入
  const adm = admission();
  L.push("", `## 【实单准入】`, "");
  L.push(adm ? `最近检查：${adm.atBJ || adm.at}（${Math.round((Date.now() - Date.parse(adm.at)) / 60000)} 分钟前）` : "暂无准入检查结果。");
  for (const sport of ["football", "nba"]) {
    const s = adm?.sports?.[sport];
    if (!s) { L.push(`- ${sport === "football" ? "足球" : "篮球"}：缺失`); continue; }
    const r = s.report;
    L.push(`- ${sport === "football" ? "足球" : "篮球"}：**${r?.action || "未知"}**${r?.reasons?.length ? "；阻塞原因：" + r.reasons.join("；") : ""}${r?.snapshotOnly ? `；余额快照 ${r.snapshotOnly.balance}，单笔上限 ${r.snapshotOnly.cap}，最低额 ${r.snapshotOnly.singleMin}` : ""}`);
  }
  L.push("", "> 本报告不提交任何真实订单；MANUAL_REVIEW 也只表示等待人工审核。");

  // 异常与修复
  const ledgerAlert = c.readJson(path.join(c.STATE, "LEDGER_ALERT.json"), null);
  const admissionAlert = c.readJson(path.join(c.STATE, "ADMISSION_ALERT.json"), null);
  const issues = [];
  if (health?.issues) issues.push(...health.issues);
  if (ledgerAlert?.active) issues.push("账本告警：" + ledgerAlert.message);
  if (admissionAlert?.active) issues.push("准入待人工审核：" + (admissionAlert.sports || []).join(", "));
  if (!c.exists(path.join(c.REPO, "app", "config", "db.json"))) issues.push("评分服务不可用：app/config/db.json 缺失（本地 9000 服务无法启动）");
  if (!nba.ready) issues.push("NBA 训练集缺失，NBA 模型无法训练");
  for (const m of models) if (m.exists && !m.corrupt && m.verified !== true) issues.push(`${m.file} 未通过样本外验证（verified=${m.verified}）`);
  if (plan.known && plan.stopPaidRequests) issues.push("API 额度已到保留线");
  issues.push(...lg.errors);
  const uniqIssues = [...new Set(issues)];
  const fixes = (c.readJson(path.join(c.STATE, "FIXES.json"), []) || []).filter((x) => x.date >= c.bjDate(Date.now() - 7 * 86400e3));
  L.push("", `## 【异常与修复】`, "");
  L.push("仍需人工处理：");
  L.push(uniqIssues.length ? uniqIssues.map((x) => `- ${x}`).join("\n") : "- 无");
  L.push("", "本周期已完成的自动化修复：");
  L.push(fixes.length ? fixes.map((x) => `- ${x.date}：${x.desc}`).join("\n") : "- 无记录");

  return L.join("\n") + "\n";
}

function main() {
  const lock = c.acquireLock("daily-report", 30 * 60e3);
  if (!lock) { c.log(TASK, "warn", "上一轮仍在运行，跳过"); return 0; }
  try {
    const slot = slotOf();
    const md = buildReport(slot);
    const stamp = new Date(Date.now() + c.BJ).toISOString().slice(11, 16).replace(":", "");
    const file = path.join(c.REPORTS, `daily_report_${c.bjDate()}_${stamp}.md`);
    c.atomicWrite(file, md);
    c.atomicWrite(path.join(c.REPORTS, "latest.md"), md);
    c.setHealth(TASK, "ok", `报告已生成（${slot}）`, { report: file });
    c.log(TASK, "info", `报告已生成 ${file}`);
    return 0;
  } finally {
    lock.release();
  }
}

if (require.main === module) {
  try { process.exitCode = main(); }
  catch (e) {
    c.setHealth(TASK, "fail", "报告失败: " + e.message);
    console.error("ERR " + e.message);
    process.exitCode = 1;
  }
}
module.exports = { buildReport, paperStats, slotOf, events24h };
