"use strict";
// 只读预检不加载账户凭据，也不调用交易入口。
const fs = require("node:fs");
const path = require("node:path");
const repo = path.resolve(__dirname, "..", "..");
const root = path.join(repo, "data/experiment_survival_100");
const read = file => JSON.parse(fs.readFileSync(path.join(root,file),"utf8").replace(/^\uFEFF/,""));
const {readBook} = require(repo+"/tools/order_ledger.cjs");
const {computeRiskMetrics,checkCircuitBreakers} = require(repo+"/tools/ky_auto_executor.cjs");
const {FRESH_MAX} = require(repo+"/tools/ky_signal_gate.cjs");
const {residualQuote} = require(repo+"/tools/residual_inference.cjs");
const now = Date.now();
const reasons = [];
const report = {checkedAt:new Date(now).toISOString(), action:"HOLD", reasons};
function recent(t,limit) {
  return Number.isFinite(t) && t<=now && now-t<=limit;
}
try {
  const risk=read("risk_config.json");
  if (![risk.singleMin,risk.singleMax,risk.dailyMaxRisk,risk.experimentMaxLoss,risk.maxConcurrentOpenRisk].every(v=>Number.isFinite(v)&&v>0)) throw Error();
  const {rows}=readBook();
  const metrics=computeRiskMetrics(rows, undefined, risk.circuitBreakerResetAt);
  const killSwitchActive=fs.existsSync(path.join(root,"runtime/KILL_SWITCH"));
  const checks=checkCircuitBreakers({mode:"paper",metrics,risk,killSwitchActive});
  reasons.push(...checks.reasons);
  report.ledger={settled:rows.filter(r=>r.status==="settled").length,open:metrics.openCount,openRisk:metrics.openRisk,dailyStake:metrics.dailyStake};
  if(metrics.openCount || rows.some(r=>r.receiptState==="unknown")) reasons.push("存在在途或未确认记录，先核账");
  const snapshot=rows.at(-1)?.balanceSnapshot;
  report.snapshotOnly={balance:snapshot??null,singleMin:risk.singleMin,cap:Number.isFinite(snapshot)?Math.floor(snapshot*0.10):null};
  if(!Number.isFinite(snapshot)) reasons.push("账本无余额快照");
  else if(report.snapshotOnly.cap<risk.singleMin) reasons.push("快照单笔上限低于最低额");
  try {
    const login=read("runtime/login_status.json");
    if(login.ok!==true || !recent(typeof login.checkedAt==="number"?login.checkedAt:Date.parse(login.checkedAt),15*60000)) reasons.push("登录状态未确认或超过15分钟");
  } catch {reasons.push("缺少登录状态");}
  const sport=process.argv[2];
  if(!["football","nba"].includes(sport)) throw Error();
  report.sport=sport;
  let model;
  try {
    const nba=sport==="nba";
    model=read(nba?"model/basketball_verified.json":"model/football_residual_ah_v2.json");
    report.model={target:model.target,nEval:model.nEval,verified:model.verified===true};
    const beats=ci=>Array.isArray(ci)&&ci.length===2&&ci.every(Number.isFinite)&&ci[1]<0;
    if(model.target!==(nba?"spread":"ah")||model.verified!==true||model.oosBeatsBaseline!==true||
       !(model.nEval>=300)||!beats(model.brierDiffCi95)||(!nba&&(!(model.nEvalAlt>=300)||!beats(model.altBrierDiffCi95)))) reasons.push("对应模型未通过样本外验证");
    if(!recent(model.generatedAt,FRESH_MAX)) reasons.push("模型时间无效或过期");
  } catch {reasons.push("对应模型缺失或损坏");}
  try {
    const features=read("runtime/residual_features.json");
    report.featureCount=Object.entries(features).filter(([mid,f])=>f&&f.kickoffMs-now>=1800000&&f.kickoffMs-now<=28800000&&
      residualQuote(model,{mid,sport,line:f.line,kickoffMs:f.kickoffMs,side:"主",odds:2},f,now)).length;
    if(!report.featureCount) reasons.push("窗口内无匹配特征");
  } catch {reasons.push("赛前特征文件缺失或损坏");}
  if(!reasons.length) report.action="MANUAL_REVIEW";
} catch {reasons.push("参数、风控配置或账本异常，拒绝继续"); process.exitCode=2;}
console.log(JSON.stringify(report));

