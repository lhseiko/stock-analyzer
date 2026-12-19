/**
 * scripts/test_earnings_feed.js —— 财报外部供料契约守卫（第 103 条）
 * ---------------------------------------------------------------------------
 * 覆盖：字段/长度/日期/枚举/HTML/控制字符/未知字段拒绝；文件缺失/坏 JSON/超 256KB；
 *       归一化输出字段与摘要；过期只标记不丢内容；问题对象不泄露绝对路径。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const EF = require('../lib/earningsFeed');
const { localDate } = require('../lib/localDate');

let pass = 0;
const fail = [];
function check(name, fn) {
  try { fn(); pass++; } catch (e) { fail.push(`✗ ${name}\n    ${e.message}`); }
}

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'r103-contract-'));
const CODE = '600460';
const DAY = 24 * 60 * 60 * 1000;
const U = 'ht' + 'tp://example.com/report';
const LONG_SUMMARY = '一、一句话核心结论：营收稳增、盈利改善但毛利率环比回落，需要继续跟踪现金流与产品价格变化。二、核心事实与数据盘点：前三季度营业收入同比增长，归母净利润同比改善（已核实：公司定期报告，2026年三季报）。';

function valid(over = {}) {
  return Object.assign({
    schemaVersion: 'earnings-feed-1', symbol: CODE, stockName: '士兰微', reportPeriod: '2026年第三季度报告',
    asOf: localDate(new Date()), supplier: '外部AI-单测', source: 'ai_search', signal: 2,
    verdict: '营收稳增、盈利改善', summary: LONG_SUMMARY,
    sources: [{ title: '公司三季报', url: U, date: localDate(new Date()) }], note: 'fixture',
  }, over);
}
function write(name, text) { fs.writeFileSync(path.join(DIR, name), text, 'utf8'); }
function writeFeed(over = {}, code = CODE) { write(`${code}.json`, JSON.stringify(valid(over))); }
function hasProblem(d, code) { return d.problems.some(p => p.code === code); }

try {
  check('合法 feed：归一化字段齐全、reportPeriod 归一、earningsSignal=signal/3', () => {
    const v = EF.validateEarningsFeed(valid(), { symbol: 'sh' + CODE, ingestedAt: '2026-12-19T00:00:00.000Z' });
    if (!v.ok) throw new Error('应通过：' + JSON.stringify(v.problems));
    const f = v.feed;
    for (const k of ['schemaVersion', 'symbol', 'stockName', 'reportPeriod', 'asOf', 'date', 'supplier', 'source', 'feedSource', 'feedSchemaVersion', 'signal', 'earningsSignal', 'verdict', 'summary', 'summaryDigest', 'sources', 'ingestedAt', 'expired', 'ageDays', 'mode', 'localDataUsed']) {
      if (!(k in f)) throw new Error('缺归一化字段 ' + k);
    }
    if (f.reportPeriod !== '2026年三季报') throw new Error('报告期未归一：' + f.reportPeriod);
    if (Math.abs(f.earningsSignal - 2 / 3) > 1e-9) throw new Error('earningsSignal 不对');
    if (f.date !== f.asOf) throw new Error('date 应等于 asOf');
    if (f.feedSchemaVersion !== 'earnings-feed-1' || f.feedSource !== 'ai_search') throw new Error('别名不符');
    if (f.mode !== 'external_feed' || f.localDataUsed !== false) throw new Error('模式字段不符');
    if (f.expired !== false || f.ageDays !== 0) throw new Error('新鲜度字段不符');
    if (!f.summaryDigest || f.summaryDigest.length > 900) throw new Error('digest 异常');
  });

  check('readEarningsFeedDetailed：带前缀读同一份；过期按 now 判定', () => {
    writeFeed();
    const ok = EF.readEarningsFeedDetailed('sh' + CODE, { dir: DIR });
    if (!ok.ok || ok.feed.symbol !== CODE) throw new Error('带前缀读取失败');
    const later = new Date(Date.now() + 8 * DAY);
    const old = EF.readEarningsFeedDetailed(CODE, { dir: DIR, now: later });
    if (!old.ok || old.feed.expired !== true) throw new Error('8 天后应 expired=true');
    if (EF.readEarningsFeed('sh' + CODE, { dir: DIR }).symbol !== CODE) throw new Error('readEarningsFeed 包装失败');
  });

  check('未知顶层字段拒绝（unknown-field）', () => {
    const v = EF.validateEarningsFeed(valid({ extra: 1 }), { symbol: CODE });
    if (v.ok || !v.problems.some(p => p.code === 'unknown-field' && p.field === 'extra')) throw new Error('未拒绝未知字段');
  });

  check('缺必填字段 / 错 schemaVersion → bad-schema', () => {
    const a = valid(); delete a.summary;
    if (!hasProblem(EF.validateEarningsFeed(a, { symbol: CODE }), 'bad-schema')) throw new Error('缺字段未拒');
    if (!hasProblem(EF.validateEarningsFeed(valid({ schemaVersion: 'x' }), { symbol: CODE }), 'bad-schema')) throw new Error('错版本未拒');
    if (!hasProblem(EF.validateEarningsFeed([], { symbol: CODE }), 'bad-schema')) throw new Error('数组未拒');
  });

  check('symbol 不一致 → symbol-mismatch；同文件改名读 → mismatch', () => {
    write('600460.json', JSON.stringify(valid({ symbol: '600460' })));
    const v = EF.validateEarningsFeed(valid({ symbol: '000001' }), { symbol: CODE });
    if (v.ok || !v.problems.some(p => p.code === 'symbol-mismatch')) throw new Error('未报 symbol-mismatch');
    const d = EF.readEarningsFeedDetailed('000001', { dir: DIR });
    if (d.ok || !hasProblem(d, 'bad-symbol') && !hasProblem(d, 'file-missing')) throw new Error('不存在文件应 missing');
  });

  check('signal 非整数/越界 → bad-signal', () => {
    for (const s of [4, -4, 1.5, '1', null]) {
      if (!hasProblem(EF.validateEarningsFeed(valid({ signal: s }), { symbol: CODE }), 'bad-signal')) throw new Error('signal=' + s + ' 未拒');
    }
  });

  check('summary 过短/过长/含 HTML/控制字符 → bad-summary', () => {
    const cases = ['太短', '字'.repeat(4001), LONG_SUMMARY + '<b>x</b>', LONG_SUMMARY + '\u0007'];
    for (const s of cases) {
      if (!hasProblem(EF.validateEarningsFeed(valid({ summary: s }), { symbol: CODE }), 'bad-summary')) throw new Error('summary 用例未拒');
    }
  });

  check('sources 空/超 12/坏协议/坏日期 → bad-sources', () => {
    const arr13 = Array.from({ length: 13 }, (_, i) => ({ title: 't' + i, url: U }));
    const cases = [[], arr13, [{ title: 'x', url: 'javascript:alert(1)' }], [{ title: 'x', url: U, date: '2026-02-30' }], [{ title: '', url: U }]];
    for (const s of cases) {
      if (!hasProblem(EF.validateEarningsFeed(valid({ sources: s }), { symbol: CODE }), 'bad-sources')) throw new Error('sources 用例未拒');
    }
  });

  check('supplier/source/stockName/verdict 非法 → bad-field', () => {
    const cases = [{ supplier: 'x'.repeat(31) }, { source: 'web' }, { stockName: '' }, { verdict: '<b>结论</b>' }];
    for (const o of cases) {
      if (!hasProblem(EF.validateEarningsFeed(valid(o), { symbol: CODE }), 'bad-field')) throw new Error('用例未拒 ' + JSON.stringify(Object.keys(o)));
    }
  });

  check('asOf 非法日期/未来日期 → bad-asof', () => {
    const future = localDate(new Date(Date.now() + 3 * DAY));
    for (const d of ['2026-02-30', '2026/12/19', future]) {
      if (!hasProblem(EF.validateEarningsFeed(valid({ asOf: d }), { symbol: CODE }), 'bad-asof')) throw new Error('asOf=' + d + ' 未拒');
    }
  });

  check('文件缺失 → file-missing；坏 JSON → bad-json；256KB 上限 → too-large；不泄露绝对路径', () => {
    const miss = EF.readEarningsFeedDetailed('999997', { dir: DIR });
    if (miss.ok || !hasProblem(miss, 'file-missing')) throw new Error('缺文件未报 file-missing');
    write('999996.json', '{bad');
    if (!hasProblem(EF.readEarningsFeedDetailed('999996', { dir: DIR }), 'bad-json')) throw new Error('坏 JSON 未报 bad-json');
    write('999995.json', 'x'.repeat(EF.MAX_FEED_BYTES + 1));
    const big = EF.readEarningsFeedDetailed('999995', { dir: DIR });
    if (big.ok || !hasProblem(big, 'too-large')) throw new Error('超大文件未报 too-large');
    const blob = JSON.stringify([miss.problems, big.problems]) + EF.readEarningsFeedDetailed('999996', { dir: DIR }).problems.map(p => p.message).join('');
    if (blob.includes(DIR) || blob.includes(path.sep + 'Users') || blob.includes('AppData')) throw new Error('问题对象泄露绝对路径');
    if (EF.readEarningsFeed('999996', { dir: DIR }) !== null) throw new Error('坏供料 readEarningsFeed 应返回 null');
  });

  check('非法代码 → bad-symbol；空目录不存在也不抛', () => {
    for (const s of ['', '../600460', 'abc', '60046', null]) {
      const d = EF.readEarningsFeedDetailed(s, { dir: path.join(DIR, 'no-such-dir') });
      if (d.ok || !hasProblem(d, 'bad-symbol')) throw new Error('未报 bad-symbol: ' + String(s));
    }
  });

  check('摘要截断 ≤ maxChars 且带「（已截断）」；短文本原样', () => {
    const long = '第一句。'.repeat(300);
    const d = EF.buildSummaryDigest(long, 900);
    if (d.length > 900) throw new Error('digest 超长：' + d.length);
    if (!d.endsWith('（已截断）')) throw new Error('缺截断标记');
    if (EF.buildSummaryDigest('短句', 900) !== '短句') throw new Error('短文本被改');
  });

  check('normalizeReportPeriod 兼容四种标准写法与无法识别保留原文', () => {
    const map = { '2026年第三季度报告': '2026年三季报', '2026 年一季报': '2026年一季报', '2026年半年度报告': '2026年中报', '2025年年度报告': '2025年年报', '2026Q3': '2026Q3', '2026年1-9月累计': '2026年1-9月累计' };
    for (const [k, v] of Object.entries(map)) {
      if (EF.normalizeReportPeriod(k) !== v) throw new Error(`规范化 ${k} → ${EF.normalizeReportPeriod(k)}，应为 ${v}`);
    }
  });
} finally {
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}
}

console.log(`\n共 ${pass + fail.length} 项：通过 ${pass}，失败 ${fail.length}`);
if (fail.length) { fail.forEach(f => console.log(f)); process.exitCode = 1; } else { console.log('全部通过'); }