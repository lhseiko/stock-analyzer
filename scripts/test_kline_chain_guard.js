'use strict';
/**
 * 第 18 条 S1：日K选源守卫（零网络）。
 * 运行：node scripts/test_kline_chain_guard.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const KC = require('../lib/klineChain');
const VE = require('../lib/volumeEngine');

let pass = 0;
let fail = 0;
function ok(condition, name) {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}
function bars(lastDate, n = 12) {
  return Array.from({ length: n }, (_, i) => ({ date: i === n - 1 ? lastDate : '2026-01-01', close: 10 + i, volume: 1000 }));
}

console.log('[S1] 唯一顺序与整体搬移');
ok(JSON.stringify(KC.DAILY_CHAIN) === JSON.stringify(['ths', 'tencent', 'sina']), 'DAILY_CHAIN = ths/tencent/sina（第22条摘东财）');
ok(VE._chooseDailyBars === KC._chooseDailyBars, 'volumeEngine 仅再导出 klineChain 的同一函数');
const kcSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'klineChain.js'), 'utf8');
const veSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'volumeEngine.js'), 'utf8');
const definitions = [kcSource, veSource].reduce((n, src) => n + (src.match(/function\s+_chooseDailyBars\s*\(/g) || []).length, 0);
ok(definitions === 1, '_chooseDailyBars 定义仅 1 处');
ok(!/priority\s*:\s*[^,\n]*\|\|\s*0/.test(kcSource), '不存在 priority || 0 陷阱');
assert.throws(() => KC.pickDailyBars([{ source: 'not-registered', bars: bars('2026-12-04') }], { now: '2026-12-04' }), /Unknown daily K-line source/);
pass += 1;
console.log('  ✓ 未登记源缺省 priority 时直接抛错');

console.log('\n[S1] 非交易日与落后一天');
const nonTrading = KC.pickDailyBars([
  { source: 'tencent', bars: bars('2026-12-04') },
  { source: 'ths', bars: bars('2026-12-04') },
], { now: '2026-12-05' });
ok(nonTrading && nonTrading.stale === false, '周六候选末根=周五时不误判 stale');
ok(nonTrading && nonTrading.source === 'ths', '非交易日仍按统一链序选同花顺');
const lagging = KC.pickDailyBars([
  { source: 'ths', bars: bars('2026-12-03') },
  { source: 'tencent', bars: bars('2026-12-04') },
], { now: '2026-12-04' });
ok(lagging && lagging.source === 'tencent' && lagging.stale === false, '同花顺落后一个交易日时落腾讯');
ok(lagging && /落后 1 个交易日/.test(lagging.gap || ''), `gap 含交易日差（${lagging && lagging.gap}）`);

console.log('\n[S1] 同末根与全源落后');
const tied = KC.pickDailyBars([
  { source: 'tencent', bars: bars('2026-12-04') },
  { source: 'ths', bars: bars('2026-12-04') },
], { now: '2026-12-04' });
ok(tied && tied.source === 'ths', '同末根同可用时 source=ths');
const stale = KC.pickDailyBars([
  { source: 'ths', bars: bars('2026-12-02') },
  { source: 'tencent', bars: bars('2026-12-03') },
], { now: '2026-12-04' });
ok(stale && stale.source === 'tencent' && stale.lastDate === '2026-12-03', '两源都落后时取末根更晚者');
ok(stale && stale.stale === true, '两源都落后时保留 stale=true');

console.log('\n[S1] TZ=UTC / 北京时间 01:00');
const child = execFileSync(process.execPath, ['-e', `
const { pickDailyBars } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'klineChain.js'))});
const bars = Array.from({ length: 12 }, (_, i) => ({ date: i === 11 ? '2026-12-04' : '2026-01-01', close: 10, volume: 1 }));
const r = pickDailyBars([{ source: 'ths', bars }], { now: new Date('2026-12-04T17:00:00Z') });
console.log(JSON.stringify({ tz: process.env.TZ, source: r.source, lastDate: r.lastDate, stale: r.stale }));
`], { env: { ...process.env, TZ: 'UTC' }, encoding: 'utf8' });
const utc = JSON.parse(child.trim().split(/\r?\n/).pop());
ok(utc.tz === 'UTC' && utc.lastDate === '2026-12-04' && utc.stale === false, `UTC 容器北京时间 2026-12-05 01:00 仍取 2026-12-04（${JSON.stringify(utc)}）`);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
