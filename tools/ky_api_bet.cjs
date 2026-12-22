"use strict";
// 独赢单与让球单共用下单、回执和账本，防止两个入口分别消耗同一份额度。
const [mid, side, amount = "2", expectedOdds] = process.argv.slice(2);
if (!mid || side !== "1" || !expectedOdds) {
  console.error("独赢只支持有匹配模型的主胜方向，参数为场次 1 金额 预期赔率");
  process.exit(2);
}
process.argv = [...process.argv.slice(0, 2), mid, "1", side, amount, expectedOdds];
require("./ky_bet_live.cjs");
