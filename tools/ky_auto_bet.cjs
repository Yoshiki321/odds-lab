"use strict";
// 旧入口不能再用主胜模型为让球交易背书。
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const live = !process.argv.includes("--dry") && process.env.ALLOW_LIVE_BET === "YES_I_CONFIRM";
const result = spawnSync(process.execPath, [path.join(__dirname, "ky_auto_executor.cjs"),
  "--sport", "football", "--mode", live ? "live" : "shadow", "--legacy-single"], { stdio: "inherit" });
process.exitCode = result.status ?? 1;
