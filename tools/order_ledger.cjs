"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { atomicWrite } = require("./ky_api_auth.cjs");

const LEDGER = path.join(__dirname, "../data/experiment_survival_100/ledger_user_orders.json");
const finiteAmount = x => (typeof x === "number" || (typeof x === "string" && x.trim())) && Number.isFinite(Number(x));
const validId = x => (typeof x === "string" && x.trim() && x !== "0") || (Number.isSafeInteger(x) && x > 0);

function readBook(file = LEDGER) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const rows = Array.isArray(raw) ? raw : raw?.orders;
  if (!Array.isArray(rows)) throw new Error("真实账本结构异常");
  for (const row of rows) {
    if (!row || !finiteAmount(row.amount) || Number(row.amount) <= 0 ||
        !["open", "settled", "void", "rejected", "cancelled"].includes(row.status) ||
        !Number.isFinite(Date.parse(row.at || row.placedAt || row.date)) ||
        (row.status === "settled" && !finiteAmount(row.pnl))) throw new Error("真实账本条目不完整，须先核对");
  }
  return { rows, save: () => atomicWrite(file, JSON.stringify(raw, null, 2)) };
}

const LOCK_STALE_MS = 60_000;
const LOCK_RETRY_MAX = 20;
const LOCK_RETRY_MS = 50;

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

function readLockPid(lock) {
  try {
    return JSON.parse(fs.readFileSync(lock, "utf8")).pid;
  } catch {
    return null;
  }
}

/**
 * 通过二级清理互斥锁(.reap)做二次确认后再删除僵尸锁，
 * 避免两个进程同时判定过期时，后一步 unlink 误删对方刚建的新锁（TOCTOU）。
 */
function tryReapStaleLock(lock) {
  let st;
  try { st = fs.statSync(lock); } catch { return true; }
  if (Date.now() - st.mtimeMs <= LOCK_STALE_MS) return false;
  if (isPidAlive(readLockPid(lock))) return false;

  const reapLock = lock + ".reap";
  let reapFd;
  try {
    reapFd = fs.openSync(reapLock, "wx");
    try { fs.writeSync(reapFd, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch {}
  } catch (e) {
    if (e && e.code === "EEXIST") {
      try {
        const rst = fs.statSync(reapLock);
        if (Date.now() - rst.mtimeMs > LOCK_STALE_MS && !isPidAlive(readLockPid(reapLock))) {
          try { fs.unlinkSync(reapLock); } catch {}
        }
      } catch {}
    }
    return false;
  }

  try {
    let st2;
    try { st2 = fs.statSync(lock); } catch { return true; }
    if (Date.now() - st2.mtimeMs <= LOCK_STALE_MS) return false;
    if (isPidAlive(readLockPid(lock))) return false;
    try { fs.unlinkSync(lock); } catch {}
    return true;
  } finally {
    try { fs.closeSync(reapFd); } catch {}
    try { fs.unlinkSync(reapLock); } catch {}
  }
}

function acquireBookLock(lock) {
  for (let attempt = 0; attempt < LOCK_RETRY_MAX; attempt++) {
    try {
      const fd = fs.openSync(lock, "wx");
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch {}
      return fd;
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
      if (tryReapStaleLock(lock)) continue;
      const until = Date.now() + LOCK_RETRY_MS;
      while (Date.now() < until) { /* 短退避等待并发写锁释放 */ }
    }
  }
  throw new Error("账本写锁被占用，请稍后重试或检查残留锁文件");
}

// 只在同步读改写期间加锁。请求发出前先持久化占额，进程退出也不释放未知结果。
function updateBook(change, file = LEDGER) {
  const lock = file + ".lock";
  const fd = acquireBookLock(lock);
  try {
    const book = readBook(file);
    const result = change(book.rows);
    book.save();
    return result;
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lock); } catch {}
  }
}

function receiptState(status, envelope, payload) {
  const unknown = { state: "unknown" };
  if (!(status >= 200 && status < 300) || !envelope || !payload) return unknown;
  const code = envelope.code ?? payload.code;
  const details = payload.orderDetailRespList ?? payload.data?.orderDetailRespList;
  if (code !== "0000000" || (payload.code != null && payload.code !== "0000000")) {
    return !details?.length && (envelope.success === false || payload.success === false)
      ? { state: "rejected" } : unknown;
  }
  if (envelope.success === false || payload.success === false || details?.length !== 1) return unknown;
  const d = details[0];
  if (!validId(d?.orderNo) || !["1", "2"].includes(String(d.orderStatusCode)) || d.success === false) return unknown;
  return { state: "accepted", orderNo: String(d.orderNo), betNo: validId(d.betNo) ? String(d.betNo) : null };
}

function finishReservation(id, receipt, file = LEDGER) {
  return updateBook(rows => {
    const row = rows.find(r => r.decisionId === id && r.receiptState === "unknown");
    if (!row) throw new Error("找不到待核对记录");
    row.receiptState = receipt.state;
    if (receipt.state === "rejected") row.status = "rejected";
    if (receipt.state === "accepted") {
      row.orderNo = receipt.orderNo;
      row.betNo = receipt.betNo;
    }
    return row;
  }, file);
}

function reconcileRows(rows, records, calculate) {
  let changed = 0;
  for (const row of rows) {
    if (row.status !== "open") continue;
    const matches = [];
    for (const rec of records) {
      const details = rec.detailList || [];
      for (const d of details) {
        const byBet = validId(row.betNo) && String(d.betNo) === String(row.betNo);
        // 历史记录曾将回执号放在 betNo，只有单明细才可用整单号关联。
        const order = row.orderNo ?? row.betNo;
        const byOrder = details.length === 1 && !(row.orderNo && row.betNo) && validId(order) && String(rec.orderNo) === String(order);
        if (byBet || byOrder) matches.push({ rec, d, single: details.length === 1 });
      }
    }
    if (matches.length !== 1) continue;
    const { rec, d, single } = matches[0];
    const br = Number(d.betResult);
    if (!validId(d.betNo) || ![2,3,4,5,6,7,8].includes(br) || !finiteAmount(rec.orderStatus) || Number(rec.orderStatus) <= 0) continue;
    const pnl = single && finiteAmount(rec.profitAmount)
      ? Number(rec.profitAmount) : calculate(row.amount, row.odds, br, d.backAmount ?? (single ? rec.backAmount : null));
    if (!Number.isFinite(pnl) || pnl < -Number(row.amount)) continue;
    Object.assign(row, { status: "settled", betNo: String(d.betNo), result: br, pnl: +pnl.toFixed(2), settledAt: new Date().toISOString() });
    changed++;
  }
  return changed;
}

module.exports = { LEDGER, readBook, updateBook, receiptState, finishReservation, reconcileRows };
