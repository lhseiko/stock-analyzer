#!/usr/bin/env node
// scripts/r39_mainnet_fetch.js — 第39条-B 主力净流向自动取数 CLI（source='em-api'）
//
// 用法：
//   node scripts/r39_mainnet_fetch.js --dry-run            只校验，不写库
//   node scripts/r39_mainnet_fetch.js                      写库（单实例锁）
//   node scripts/r39_mainnet_fetch.js --date 2026-12-09    指定落库交易日（默认今天/上一交易日）
//   node scripts/r39_mainnet_fetch.js --symbols 601318,600460
//
// 退出码：0 全通过；1 有拒绝/失败行；2 锁被占（跳过）。
'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const lock = require(path.join(ROOT, 'lib', 'singleInstanceLock'));

function arg(name, def = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

(async () => {
  const dryRun = process.argv.includes('--dry-run');
  const targetDate = arg('date', null);
  const symbols = arg('symbols', null);

  let handle = null;
  if (!dryRun) {
    handle = lock.acquire('r39-mainnet', { meta: { job: 'em-mainnet', targetDate } });
    if (!handle.ok) {
      console.error(`[LOCK] 已有实例在跑（holder pid=${handle.holder && handle.holder.pid}，起始 ${handle.holder && handle.holder.startedAt}），本次跳过`);
      process.exit(2);
    }
  }

  try {
    const { fetchAndUpsert } = require(path.join(ROOT, 'lib', 'emMainnetFetch'));
    const r = await fetchAndUpsert({
      dryRun,
      targetDate: targetDate || undefined,
      symbols: symbols ? symbols.split(',').map(s => s.trim()).filter(Boolean) : undefined,
    });
    console.log('=== 第39条-B 主力自动取数（em-api）===');
    console.log(`落库交易日 ${r.tradeDate}｜${r.summary}｜${dryRun ? 'DRY-RUN（未写库）' : '已写库'}`);
    for (const o of r.ok) console.log(`  [OK] ${o.symbol} ${String(o.name || '').padEnd(6)} ${o.date} main=${(o.mainNet / 1e8).toFixed(4)} 亿`);
    for (const o of r.rejected) console.warn(`  [REJECT] ${o.symbol} ${o.reason}`);
    for (const o of r.skipped) console.warn(`  [SKIP] ${o.symbol} ${o.reason}`);
    for (const o of r.failed) console.error(`  [FAIL] ${o.symbol} ${o.reason}`);
    const bad = r.rejected.length + r.failed.length;
    process.exitCode = bad ? 1 : 0;
  } catch (e) {
    console.error('[FATAL]', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  } finally {
    if (handle && handle.ok) lock.release(handle);
  }
})();
