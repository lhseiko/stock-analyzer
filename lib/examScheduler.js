/**
 * lib/examScheduler.js — 第 135 条 试卷化 P0：09:20 reaper 定时器（与 server.js 既有事件调度同一机制：60s 心跳 + 槽位匹配 + 当日 lastSlot 守卫）
 * 两条触发路径：① 服务启动（examLedgerStartup：先 reconcileStateLog 再 reap）② 每日 09:20 定时。
 * 不调用模型；不受 SA_NO_BG_AI 影响（reaper 只读写本地文件）。
 */
'use strict';

const SLOT = { hh: 9, mm: 20, label: '09:20' };

function bjNow(d = new Date()) {
  // 用北京时间判断槽位，避免本机时区差异
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  return { hh: t.getUTCHours(), mm: t.getUTCMinutes(), day: t.toISOString().slice(0, 10) };
}

/** 创建可测的调度器：tick(now) 返回是否触发；start() 用 setInterval 心跳 */
function createExamReaperScheduler({ onFire, intervalMs = 60 * 1000, slot = SLOT, startImmediately = true } = {}) {
  if (typeof onFire !== 'function') throw new Error('createExamReaperScheduler 需要 onFire');
  let lastSlot = ''; let timer = null; let stopped = false;
  function tick(now = new Date()) {
    const b = bjNow(now);
    if (b.hh !== slot.hh || b.mm !== slot.mm) return { fired: false, reason: 'not-slot' };
    const slotKey = `${b.day} ${slot.label}`;
    if (slotKey === lastSlot) return { fired: false, reason: 'dup-slot' };
    lastSlot = slotKey;
    const r = onFire('timer ' + slot.label, now);
    return { fired: true, slotKey, result: r };
  }
  function start() {
    if (timer || stopped) return timer;
    timer = setInterval(() => { try { tick(new Date()); } catch (e) { /* onFire 自行记错；心跳不抛 */ } }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }
  function stop() { stopped = true; if (timer) clearInterval(timer); timer = null; }
  return { tick, start, stop, slot: { ...slot } };
}

/** 启动路径：先对账（reconcileStateLog，reaper 前必跑），再 reap 一次 */
function startupSweep(L, now = new Date(), log = console) {
  const rec = L.reconcileStateLog();
  const reap = L.reapExpired(now);
  log.log(`  [试卷化] 启动对账：补 commit ${rec.repaired.length} / 丢弃 prepare ${rec.dropped.length} / 重放不一致 ${rec.replayMismatch.length}；启动 reaper 处理 ${reap.count} 项`);
  return { reconcile: rec, reap };
}

module.exports = { SLOT, bjNow, createExamReaperScheduler, startupSweep };
