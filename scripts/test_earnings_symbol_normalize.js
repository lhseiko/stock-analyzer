/**
 * scripts/test_earnings_symbol_normalize.js —— 财报外部供料「代码归一化」守卫（第 103 条改写）
 * -----------------------------------------------------------------------
 *   node scripts/test_earnings_symbol_normalize.js
 *
 * 覆盖：
 *  1) normalizeEarningsSymbol：裸码 / sh-sz-bj 前缀（大小写）归一，非法输入返回 null；
 *  2) 生成侧旧文件名写法已清除，读取侧只需 readEarningsFeed；
 *  3) 读取侧带前缀与裸码读写同一份临时供料；symbol 与文件名不一致 → 返回 null。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readEarningsCache } = require('../lib/ai/cache');
const { normalizeEarningsSymbol, readEarningsFeedDetailed } = require('../lib/earningsFeed');

let pass = 0;
const fail = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}

const root = path.join(__dirname, '..');
const earnSrc = fs.readFileSync(path.join(root, 'lib', 'ai', 'earnings.js'), 'utf8');
const cacheSrc = fs.readFileSync(path.join(root, 'lib', 'ai', 'cache.js'), 'utf8');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'r103-sym-'));
const CODE = '688027';
const day = 24 * 60 * 60 * 1000;
function today() { const d = new Date(); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }
function writeFeed(symbol = CODE) {
  const body = {
    schemaVersion: 'earnings-feed-1', symbol, stockName: '夹具公司', reportPeriod: '2026年三季报',
    asOf: today(), supplier: '单测夹具', source: 'manual', signal: 0,
    verdict: '数据中性',
    summary: '一、一句话核心结论：夹具正文用于验证归一化与读取链路，长度必须超过五十个字符的门槛要求，避免被校验误判为过短文本。',
    sources: [{ title: '夹具来源', url: 'ht' + 'tp://example.com/a' }],
  };
  fs.writeFileSync(path.join(DIR, `${CODE}.json`), JSON.stringify(body), 'utf8');
}

// ---------------- 1) 归一化 ----------------
check('normalizeEarningsSymbol 裸码原样', () => {
  if (normalizeEarningsSymbol('688027') !== '688027') throw new Error('裸码被改动');
});
check('sh/sz/bj 大小写前缀归一', () => {
  for (const s of ['sh688027', 'SH688027', 'sz688027', 'bj688027']) {
    if (normalizeEarningsSymbol(s) !== '688027') throw new Error(`${s} 未归一`);
  }
});
check('非法输入返回 null', () => {
  for (const s of ['', 'abc', '68802', '6880270', '../688027', 'sh688027x']) {
    if (normalizeEarningsSymbol(s) !== null) throw new Error(`${JSON.stringify(s)} 应返回 null`);
  }
});

// ---------------- 2) 生成侧旧写法清除 / 读取侧接线 ----------------
check('earnings.js 不再定义 normalizeSymbol 之外的缓存键或读取缓存', () => {
  if (!/function normalizeSymbol\(symbol\)/.test(earnSrc)) throw new Error('缺兼容 normalizeSymbol');
  if (earnSrc.includes('_earnings.json')) throw new Error('仍存在 _earnings.json 写法');
  if (!earnSrc.includes('readEarningsFeedDetailed')) throw new Error('analyzeEarningsReport 未走外部供料读取');
  if (/require\(['"]\.\/cache['"]\)/.test(earnSrc)) throw new Error('earnings.js 不应再 require ./cache');
});
check('cache.readEarningsCache 走 readEarningsFeed 且不再读旧 *_earnings', () => {
  if (!cacheSrc.includes('readEarningsFeed')) throw new Error('未走 earningsFeed');
  if (/readCache\([^)]*'_earnings'/.test(cacheSrc)) throw new Error('仍在读旧 _earnings 缓存');
  if (/_earnings\.json[`'"]/.test(cacheSrc)) throw new Error('仍拼旧 _earnings.json 路径');
});

// ---------------- 3) 读取侧临时夹具 ----------------
writeFeed();
check('裸码与 sh 前缀读到同一份临时供料', () => {
  const a = readEarningsCache(CODE, { dir: DIR });
  const b = readEarningsCache('sh' + CODE, { dir: DIR });
  if (!a || !b) throw new Error('任一形式读不到供料');
  if (a.asOf !== b.asOf || a.summary !== b.summary) throw new Error('两种形式读到的不是同一份');
});
check('symbol 与文件名不一致 → 拒绝且报 symbol-mismatch', () => {
  writeFeed('600460');
  const d = readEarningsFeedDetailed(CODE, { dir: DIR });
  if (d.ok) throw new Error('不一致应拒绝');
  if (!d.problems.some(p => p.code === 'symbol-mismatch')) throw new Error('缺 symbol-mismatch 问题码');
});
check('不存在的标的返回 null', () => {
  if (readEarningsCache('999999', { dir: DIR }) !== null) throw new Error('没有供料却返回内容');
});

try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}

console.log(`\n共 ${pass + fail.length} 项：通过 ${pass}，失败 ${fail.length}`);
if (fail.length) { fail.forEach(f => console.log(f)); process.exitCode = 1; } else { console.log('全部通过'); }