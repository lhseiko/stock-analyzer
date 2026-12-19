/**
 * scripts/test_earnings_feed_consumers.js —— 第 103 条消费方守卫（Q3/Q4/Q5/Q6）
 * ---------------------------------------------------------------------------
 * 覆盖：
 *  Q3 pipeline：传对象非字符串、无供料 null、不依赖 stale；
 *  Q4 sameDay：供料指纹变化才强制重算，不再按旧 date/timestamp 比较；
 *  Q5 保险事实：仅报告期一致时附加，旧期不贴新财报；
 *  Q6 valuation/reportSync：不读 earningsReport、不删 feed/旧缓存。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

let pass = 0;
const fail = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}

const { _insurancePeriodKey, readEarningsCache } = require('../lib/ai/cache');
const { getVerifiedInsuranceFacts } = require('../lib/insuranceAnalysis');
const { _earningsFeedFingerprint } = require('../lib/sameDayJudgment');
const { localDate } = require('../lib/localDate');
const DAY = 24 * 60 * 60 * 1000;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'r103-cons-'));
const SUMMARY = '一、一句话核心结论：主业经营保持稳健，现金流与利润匹配，订单节奏平稳。（已核实：公司定期报告，2026年三季报）';
function feedObj(over = {}) {
  return Object.assign({
    schemaVersion: 'earnings-feed-1', symbol: '601318', stockName: '中国平安', reportPeriod: '2026Q3',
    asOf: localDate(new Date()), supplier: '单测', source: 'manual', signal: 1,
    verdict: '主业稳增', summary: SUMMARY, sources: [{ title: '公告', url: 'ht' + 'tp://example.com/p', date: localDate(new Date()) }],
  }, over);
}
function writeFeed(over = {}, code = '601318') {
  fs.writeFileSync(path.join(DIR, `${code}.json`), JSON.stringify(feedObj(Object.assign({ symbol: code }, over))), 'utf8');
}

try {
  check('Q3 pipeline：只读包装对象、不依赖 stale、旧缓存退回 null', () => {
    const p = read('lib/deep/pipeline.js');
    if (!p.includes('aiEarnings = readEarningsCache(symbol)')) throw new Error('pipeline 未直接取对象');
    if (/er\.stale|aiEarnings\.stale/.test(p)) throw new Error('pipeline 仍依赖 stale');
    if (p.includes("readCache(symbol, '_earnings')")) throw new Error('pipeline 仍读旧缓存');
    const s = read('server.js');
    const m = s.match(/function _attachDeepAICache\(symbol, cached\) \{[\s\S]*?\n\}/);
    if (!m || !/earningsReport = readEarningsCache\(symbol\) \|\| null/.test(m[0])) throw new Error('server 未强制覆盖为当前 feed/null');
  });

  check('Q4 sameDay：指纹稳定、内容/日期变化即变；静态不再按旧日期比时间戳', () => {
    const a = feedObj();
    const b = feedObj();
    if (!_earningsFeedFingerprint(a) || _earningsFeedFingerprint(a) !== _earningsFeedFingerprint(b)) throw new Error('同内容指纹不稳定');
    const c = feedObj({ summary: SUMMARY + '追加一句。' });
    if (_earningsFeedFingerprint(a) === _earningsFeedFingerprint(c)) throw new Error('内容变化指纹未变');
    const d = feedObj({ asOf: localDate(new Date(Date.now() - DAY)) });
    if (_earningsFeedFingerprint(a) === _earningsFeedFingerprint(d)) throw new Error('asOf 变化指纹未变');
    if (_earningsFeedFingerprint(null) !== '') throw new Error('无供料应为空串');
    const sd = read('lib/sameDayJudgment.js');
    if (/new Date\(upEarnings\.date\)\s*>\s*new Date\(rec\.generatedAt\)/.test(sd)) throw new Error('仍按旧日期时间戳比较');
    if (!sd.includes('earningsFeedFingerprint') || !sd.includes('earningsFeedChanged')) throw new Error('缺少指纹门控');
    if (!sd.includes('curFp !== rec.earningsFeedFingerprint')) throw new Error('缺少指纹比较');
    if (!sd.includes('财报供料已更新')) throw new Error('缺少重算原因文案');
  });

  check('Q5 期次键：2026年三季报/2026Q3 等同，中报→H1，错期不等', () => {
    const same = [['2026年三季报', '2026Q3'], ['2026Q3', '2026Q3'], ['2026年第三季度报告', '2026Q3'], ['2026年中报', '2026H1'], ['2026年半年报', '2026H1'], ['2025年年报', '2025FY']];
    for (const [a, b] of same) {
      if (_insurancePeriodKey(a) !== _insurancePeriodKey(b)) throw new Error(`${a} vs ${b} 应同键（${_insurancePeriodKey(a)} / ${_insurancePeriodKey(b)}）`);
    }
    if (_insurancePeriodKey('2026年三季报') === _insurancePeriodKey('2026年中报')) throw new Error('三季报与中报不应同键');
  });

  check('Q5 保险事实：报告期一致才附加；不匹配不附加旧期事实', () => {
    const localFacts = getVerifiedInsuranceFacts('601318');
    if (!localFacts || !localFacts.period) throw new Error('本地 601318 保险事实不可用（测试环境异常）');
    writeFeed({ reportPeriod: localFacts.period }, '601318');
    const matched = readEarningsCache('601318', { dir: DIR });
    if (!matched || !matched.insuranceFacts || !matched.insuranceFacts.facts.length) throw new Error('期次一致却未附加 insuranceFacts');
    writeFeed({ reportPeriod: '2020年三季报' }, '601318');
    const notMatched = readEarningsCache('601318', { dir: DIR });
    if (!notMatched) throw new Error('不匹配期次的供料应仍可读');
    if (notMatched.insuranceFacts !== undefined) throw new Error('期次不匹配仍附加了旧期保险事实');
    // 非保险股不附加
    writeFeed({ reportPeriod: '2026年三季报' }, '600460');
    const nonIns = readEarningsCache('600460', { dir: DIR });
    if (!nonIns || nonIns.insuranceFacts !== undefined) throw new Error('非保险股不应附加 insuranceFacts');
  });

  check('Q6 静态：valuation 无 earningsReport/earningsBlock；reportSync 无 invalidate；cache 无旧路径', () => {
    const val = read('lib/ai/valuation.js');
    if (/earningsBlock|sections\.earningsReport/.test(val)) throw new Error('valuation 仍读财报解读');
    const rs = read('lib/reportSync.js');
    if (/invalidateEarningsCache|_earnings\.json/.test(rs)) throw new Error('reportSync 仍删缓存');
    const cache = read('lib/ai/cache.js');
    if (/readCache\([^)]*'_earnings'/.test(cache)) throw new Error('cache 仍读旧缓存');
    const deep = read('public/js/deepCharts.js');
    if (/重新解读/.test(deep)) throw new Error('前端仍残留重新解读按钮');
    if (/sections\.earningsReport[\s\S]{0,200}POST/.test(deep)) throw new Error('前端仍在 POST 生成财报解读');
  });
} finally {
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}
}

console.log(`\n共 ${pass + fail.length} 项：通过 ${pass}，失败 ${fail.length}`);
if (fail.length) { fail.forEach(f => console.log(f)); process.exitCode = 1; } else { console.log('全部通过'); }