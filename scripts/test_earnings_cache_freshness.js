/**
 * scripts/test_earnings_cache_freshness.js —— 财报外部供料「过期标记」守卫（第 103 条改写）
 * ---------------------------------------------------------------------------
 *   node scripts/test_earnings_cache_freshness.js
 *
 * 旧守卫（promptVersion stale + 7 天 TTL）已随外部供料退役；
 * 现验证 lib/earningsFeed + readEarningsCache：asOf 超过 7 天只标 expired 仍保留内容、
 * 无/坏供料返回 null、带前缀读同一份、只读不改写文件。用独立临时目录夹具，不碰真实 feed。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readEarningsCache } = require('../lib/ai/cache');
const { localDate } = require('../lib/localDate');

let pass = 0;
const fail = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}

const CODE = '999998';
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'r103-fresh-'));
const FILE = path.join(DIR, `${CODE}.json`);
const day = 24 * 60 * 60 * 1000;
const SRC_URL = 'ht' + 'tp://example.com/announcement';
const SUMMARY = '一、一句话核心结论：主业经营保持稳健，现金流与利润匹配，订单节奏平稳。（已核实：公司定期报告，2026年三季报）';
function daysAgo(n) { return localDate(new Date(Date.now() - n * day)); }

function writeFeed(over = {}) {
  const body = Object.assign({
    schemaVersion: 'earnings-feed-1',
    symbol: CODE,
    stockName: '夹具公司',
    reportPeriod: '2026年三季报',
    asOf: daysAgo(0),
    supplier: '单测夹具',
    source: 'manual',
    signal: 1,
    verdict: '主业稳、现金流匹配',
    summary: SUMMARY,
    sources: [{ title: '公司三季报', url: SRC_URL, date: daysAgo(0) }],
    note: 'fixture',
  }, over);
  fs.writeFileSync(FILE, JSON.stringify(body), 'utf8');
}

try {
  check('asOf=今天 → expired=false、date=asOf', () => {
    writeFeed();
    const c = readEarningsCache(CODE, { dir: DIR });
    if (!c) throw new Error('读不到夹具');
    if (c.expired !== false) throw new Error(`expired 应为 false，实际 ${c.expired}`);
    if (c.date !== daysAgo(0)) throw new Error('date 应等于 asOf');
    if (c.ageDays !== 0) throw new Error(`ageDays 应为 0，实际 ${c.ageDays}`);
  });

  check('asOf=6 天前 → expired=false', () => {
    writeFeed({ asOf: daysAgo(6) });
    const c = readEarningsCache(CODE, { dir: DIR });
    if (!c || c.expired !== false) throw new Error(`6 天应未过期，实际 ${c && c.expired}`);
  });

  check('asOf=8 天前 → expired=true 且内容仍保留', () => {
    writeFeed({ asOf: daysAgo(8) });
    const c = readEarningsCache(CODE, { dir: DIR });
    if (!c) throw new Error('过期供料不应返回 null（过期只标记，内容保留）');
    if (c.expired !== true) throw new Error(`expired 应为 true，实际 ${c.expired}`);
    if (c.summary.length < 50) throw new Error('正文被清空');
    if (c.ageDays !== 8) throw new Error(`ageDays 应为 8，实际 ${c.ageDays}`);
  });

  check('带 sh 前缀也能读到同一份夹具（归一化未回退）', () => {
    writeFeed();
    const c = readEarningsCache('sh' + CODE, { dir: DIR });
    if (!c) throw new Error('带前缀读不到');
    if (c.symbol !== CODE) throw new Error('symbol 未归一为裸码');
  });

  check('只读函数不改写供料文件内容', () => {
    writeFeed();
    const before = fs.readFileSync(FILE, 'utf8');
    readEarningsCache(CODE, { dir: DIR });
    const after = fs.readFileSync(FILE, 'utf8');
    if (before !== after) throw new Error('readEarningsCache 不应落盘修改供料');
  });

  check('缺 asOf → 校验失败返回 null（不再保守当有效）', () => {
    writeFeed({ asOf: undefined });
    if (readEarningsCache(CODE, { dir: DIR }) !== null) throw new Error('缺 asOf 应判坏供料');
  });

  check('坏 JSON → 返回 null', () => {
    fs.writeFileSync(FILE, '{bad json', 'utf8');
    if (readEarningsCache(CODE, { dir: DIR }) !== null) throw new Error('坏 JSON 应返回 null');
  });

  check('不存在的标的返回 null', () => {
    if (readEarningsCache('zzno_such_code', { dir: DIR }) !== null) throw new Error('应返回 null');
  });
} finally {
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}
}

console.log(`\n共 ${pass + fail.length} 项：通过 ${pass}，失败 ${fail.length}`);
if (fail.length) { fail.forEach(f => console.log(f)); process.exitCode = 1; } else { console.log('全部通过'); }