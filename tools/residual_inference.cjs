"use strict";
const { calcThreeStateEV } = require("./pricing.cjs");
const { FRESH_MAX } = require("./ky_signal_gate.cjs");

// 训练目标为主队在非退本份额上的条件胜率。分线结算的退本份额仍来自比分分布。
function residualQuote(model, offer, features, now = Date.now()) {
  const nba = offer.sport === "nba";
  if (!["football", "nba"].includes(offer.sport) || offer.strategy === "sharp") return null;
  const home = offer.market === "1x2";
  if (home && (nba || offer.side !== "主")) return null;
  const target = nba ? "spread" : home ? "home" : "ah";
  const version = nba ? "nba-residual-v1" : "football-residual-v3";
  const modelName = nba ? "nba_residual_spread_v1" : home ? "football_residual_v1" : "football_residual_ah_v2";
  if (!features || !model || model.model !== modelName || model.target !== target ||
      model.featureVersion !== version || features.featureVersion !== version ||
      features.target !== target || features.mid !== String(offer.mid) || features.line !== offer.line ||
      !Number.isFinite(offer.line) || !["主", "客"].includes(offer.side) ||
      features.kickoffMs !== offer.kickoffMs || !(offer.kickoffMs > now) ||
      !Number.isFinite(features.asOfMs) || features.asOfMs > now || now - features.asOfMs > FRESH_MAX ||
      !Number.isFinite(model.generatedAt) || model.generatedAt > now || now - model.generatedAt > FRESH_MAX ||
      !Number.isFinite(model.temperature) || model.temperature <= 0 || !model.weights) return null;
  const w = model.weights;
  const names = nba ? ["w_delta_line", "w_b2b", "w_injury"] : ["w_delta_logit", "w_fatigue", "w_sot_diff"];
  const weights = [w.w_mkt, w.w_stat_diff, ...names.map(k => w[k])];
  const x = features.x;
  if (!Array.isArray(x) || x.length !== weights.length || ![...weights, ...x, w.bias].every(Number.isFinite)) return null;
  const z = weights.reduce((v, b, i) => v + x[i] * b, w.bias);
  const prob = 1 / (1 + Math.exp(-z / model.temperature));
  const pPush = features.pPush;
  if (!(prob > 0 && prob < 1 && Number.isFinite(pPush) && pPush >= 0 && pPush < 1)) return null;
  if ((home || Math.abs(offer.line % 1) === 0.5) && pPush !== 0) return null;
  const pWin = (offer.side === "主" ? prob : 1 - prob) * (1 - pPush);
  const ev = calcThreeStateEV({ pWin, pPush, pLose: 1 - pPush - pWin }, offer.odds);
  if (ev == null) return null;
  return { ...offer, pWin, pPush, ev: 100 * ev, prediction: { model: modelName, generatedAt: model.generatedAt,
    featureVersion: version, asOfMs: features.asOfMs, kickoffMs: features.kickoffMs, pPush, x, homeConditional: prob } };
}

module.exports = { residualQuote };
