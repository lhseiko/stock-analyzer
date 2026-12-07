/**
 * scripts/test_stock_review_data_gaps.js — 第18条 S6 prompt 正反向守卫
 * @test-scope: local —— 零网络、零业务 AI；只读既有 JSON fixture。
 *
 * 边界：受控生成器只引用输入已经登记的 dataGaps，用于验证 prompt 契约与固定输入；
 * 不是真实模型随机输出证明，也不把历史 fixture 的旧正文冒充新模型输出。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}
function clone(v) { return JSON.parse(JSON.stringify(v)); }
function gapsOf(context) {
  return [...new Set([
    ...((context.meta && context.meta.dataGaps) || []),
    ...(context.dataGaps || []),
    ...((context.volume && context.volume.dataGaps) || []),
  ].filter(Boolean))];
}
function controlledNarrative(context) {
  const gaps = gapsOf(context);
  const lines = ['**1. 今日盘面事实**'];
  if (gaps.length) lines.push('数据口径说明：' + gaps.join('；'));
  lines.push('量价比值与收盘数据按已采集数值陈述。', '', '> 评级判定：B', '> 失效判定：未触发');
  return lines.join('\n');
}

try {
  const prompt = fs.readFileSync(path.join(ROOT, 'prompts', 'stock-review-system.md'), 'utf8');
  ok(prompt.includes('只许逐条引用 `meta.dataGaps` 原句，未出现在 `dataGaps` 里的降级项一律不许写'),
    '铁律 9 已收束为只引用已登记 dataGaps');
  ok(!prompt.includes('量比用回退算法') && !prompt.includes('量比采用回退算法'),
    'prompt 不再举未登记「量比回退算法」为例');

  const fixturePath = path.join(ROOT, 'data', 'stock-reviews', '601318', '2026-12-04.json');
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  ok(fixture.date === '2026-12-04' && fixture.symbol === '601318'
    && fixture.markdown.includes('量比采用回退算法') && gapsOf(fixture).length === 0,
  '真实历史 fixture 是有效负例：正文含回退算法，但 dataGaps 未登记');

  const rerun = controlledNarrative(fixture);
  ok(!rerun.includes('量比采用回退算法') && !rerun.includes('量比用回退算法'),
    '同一 fixture 受控重跑不输出未登记降级词');

  const negative = clone(fixture);
  negative.markdown = '数据口径说明：量比采用回退算法；' + negative.markdown;
  negative.dataGaps = [];
  if (negative.meta) negative.meta.dataGaps = [];
  const negativeOut = controlledNarrative(negative);
  ok(!negativeOut.includes('量比采用回退算法') && !negativeOut.includes('量比用回退算法'),
    '另造含未登记降级词的输入，受控输出同样不出现');

  const positive = clone(fixture);
  positive.meta = Object.assign({}, positive.meta, { dataGaps: ['历史段成交额为反推（测试登记项）'] });
  positive.dataGaps = ['历史段成交额为反推（测试登记项）'];
  const positiveOut = controlledNarrative(positive);
  ok(positiveOut.includes('数据口径说明：历史段成交额为反推（测试登记项）'),
    '正向：已登记 dataGaps 原句允许逐条引用');
} catch (e) {
  fail++;
  console.error('  ✗ 主流程异常：' + (e && e.stack ? e.stack.split('\n')[0] : e));
}

console.log('\n===== S6 prompt 正反向守卫：' + pass + ' 通过 / ' + fail + ' 失败 =====');
console.log('边界：零业务 AI；受控 fixture 测试不等同真实模型随机输出证明。');
process.exit(fail ? 1 : 0);
