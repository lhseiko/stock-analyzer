// lib/singleInstanceLock.js — 第39条 单实例锁（确定性任务互斥，防两次 upsert 互相覆盖）
//
// 为什么要有它：B（主力取数写 capital_flow_daily）与 C（日K增量写 daily_bars）各自是独立子任务，
// 但都挂在「交易日 ≥15:40」同一 trigger 上；同一台机器上若 cron 与手工补跑同时起，两个进程会
// 对同一 (symbol, trade_date) 做 upsert —— 后写覆盖先写，来源/时间戳被静默替换，事后无法追溯。
//
// 语义：拿锁 = 在 data/locks/<name>.lock 上独占创建（wx，原子）。锁内写 pid + 起始时间。
//   - 拿不到：返回 { ok:false, holder }，调用方**必须**据此跳过（不得强跑）；
//   - 陈旧锁（进程已消失或超过 staleMs）：视为残留，记日志后接管，避免一次崩溃永久锁死；
//   - 释放：只删自己持有的锁（按 token 比对），防止误删别人的。
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LOCK_DIR = path.join(ROOT, 'data', 'locks');
const DEFAULT_STALE_MS = 10 * 60 * 1000; // 一次取数最长 10 分钟，超时即残留

function _pidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM'; // 有权限但进程存在（跨用户场景）
  }
}

function acquire(name, { staleMs = DEFAULT_STALE_MS, meta = null } = {}) {
  const file = path.join(LOCK_DIR, `${name}.lock`);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const payload = JSON.stringify({ token, pid: process.pid, startedAt: new Date().toISOString(), meta });
  try {
    fs.mkdirSync(LOCK_DIR, { recursive: true });
    fs.writeFileSync(file, payload, { encoding: 'utf8', flag: 'wx' });
    return { ok: true, file, token };
  } catch (e) {
    if (!e || e.code !== 'EEXIST') {
      return { ok: false, reason: `lock error: ${e && e.message}` };
    }
  }
  // 已有锁：判断是否陈旧
  let holder = null;
  try {
    holder = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) { holder = null; }
  const startedMs = holder && holder.startedAt ? Date.parse(holder.startedAt) : 0;
  const tooOld = startedMs > 0 && (Date.now() - startedMs) > staleMs;
  const deadHolder = holder && holder.pid && !_pidAlive(holder.pid);
  if (tooOld || deadHolder || !holder) {
    try {
      fs.writeFileSync(file, payload, 'utf8');
      console.warn(`[Lock] ${name} 陈旧锁已接管（holder=${holder ? holder.pid : 'unreadable'}）`);
      return { ok: true, file, token, tookOver: true, prevHolder: holder };
    } catch (e) {
      return { ok: false, reason: `takeover failed: ${e && e.message}`, holder };
    }
  }
  return { ok: false, reason: 'held', holder };
}

function release(handle) {
  if (!handle || !handle.ok || !handle.file) return false;
  try {
    const cur = JSON.parse(fs.readFileSync(handle.file, 'utf8'));
    if (cur && cur.token === handle.token) {
      fs.unlinkSync(handle.file);
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

module.exports = { acquire, release, LOCK_DIR };
