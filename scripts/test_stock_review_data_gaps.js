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
const stockReview = require(path.join(ROOT, 'lib', 'stockReview.js')); // [第28条 S4] S0/S1 纯函数直接单测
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
  // [第28条 S2/AC-5] 铁律 9 收口：段内只声明代码实际覆盖范围（meta.dataGaps），禁止越界宣称
  const law9Start = prompt.indexOf('9. **数据缺口与降级分开写**');
  const law9End = prompt.indexOf('## 大盘—个股联动判定');
  const law9 = law9Start >= 0 && law9End > law9Start ? prompt.slice(law9Start, law9End) : '';
  ok(law9.length > 0, '铁律 9 段可定位（段内检查的前提）');
  ok(law9.includes('正文任何位置不得出现 dataGaps 原句') && law9.includes('未出现在清单中的降级来源同样不得展开'),
    '铁律 9 已按 R1 返工改写：正文零引用原句 + 未登记来源不得展开（两条防线保留）');
  ok(law9.includes('不得因为清单为空就声称「数据完整」「口径正常」'),
    '铁律 9 含空清单禁令（不得因清单为空声称数据完整）');
  ok(!law9.includes('volume.dataGaps') && !law9.includes('三处') && !law9.includes('唯一') && !law9.includes('权威'),
    '铁律 9 段内不含「或 volume.dataGaps / 三处 / 唯一 / 权威」（AC-5）');
  ok(prompt.includes('唯一事实来源') && prompt.includes('数值权威'),
    '铁律 1「唯一事实来源」与铁律 5「数值权威」原样保留（AC-5 反向锁，收口不越界）');

  // [第28条 S0-a/S4] 链路断言：mergeCapitalVolumeGaps 功能 + 生产接线静态锁定
  {
    const g1 = ['已有缺口'];
    stockReview.mergeCapitalVolumeGaps(g1, { volume: { dataGaps: ['量能降级原句A', '量能降级原句B'] } });
    ok(g1.includes('量能降级原句A') && g1.includes('量能降级原句B'),
      'S0-a 链路：capital.volume.dataGaps 原句并入 gaps（即 meta.dataGaps 来源，AC-1 前半）');
    stockReview.mergeCapitalVolumeGaps(g1, { volume: { dataGaps: ['量能降级原句A'] } });
    ok(g1.filter(x => x === '量能降级原句A').length === 1, 'S0-a 链路：重复合并去重，不双写');
    stockReview.mergeCapitalVolumeGaps(g1, null);
    stockReview.mergeCapitalVolumeGaps(g1, { volume: null });
    stockReview.mergeCapitalVolumeGaps(g1, { volume: { dataGaps: null } });
    ok(g1.length === 3, 'S0-a 容错：capital/volume/dataGaps 为 null 均安全（不抛、不写坏）');
    const lib = fs.readFileSync(path.join(ROOT, 'lib', 'stockReview.js'), 'utf8');
    // 行级正则（非 includes）：注释掉的调用行（行首空白后是 //）不匹配，反向演练1 才能真正击穿
    ok(/^[ \t]*mergeCapitalVolumeGaps\(gaps, capital\);/m.test(lib),
      'S0-a 生产接线：buildContext 内合并调用在位（反向演练1：注释此行本断言红）');
  }

  // [第28条 S0-b/S4] 同源断言（AC-10）：直接引用同源为 true，拷贝即 false，无 volume 为 null
  {
    const arr = ['量能降级原句X'];
    const ctx = { meta: { dataGaps: ['m1'] }, volume: { dataGaps: arr }, capital: { moneyFlowSource: 'sina-ledger' } };
    const diag = stockReview.buildReviewDiag(ctx);
    ok(Object.keys(diag).sort().join(',') === 'metaGaps,moneyFlowSource,sameSource,volGaps',
      'S0-b：diag 恰为四键 metaGaps/volGaps/sameSource/moneyFlowSource（AC-8）');
    ok(diag.volGaps === arr, 'S0-b：volGaps 直接引用 context.volume.dataGaps（不拷贝，引用链零拷贝）');
    diag.sameSource = stockReview.computeDiagSameSource(diag.volGaps, ctx.volume.dataGaps);
    ok(diag.sameSource === true, 'S0-b 同源：引用一致 → sameSource=true（AC-10 正向）');
    ok(stockReview.computeDiagSameSource([...arr], arr) === false,
      'S0-b 同源：拷贝（[...arr]）→ sameSource=false（反向演练2：把 buildReviewDiag 改拷贝本断言红）');
    ok(stockReview.computeDiagSameSource(null, null) === null,
      'S0-b 同源：无 volume → null（AC-8/AC-10 取值域）');
    ok(diag.moneyFlowSource === 'sina-ledger', 'S0-b：moneyFlowSource 只记原值不判降级（S0-c 只留痕）');
  }

  // [第28条 S1/S4/AC-2] 纯函数三例（关键词表 v5 写死 10 词）
  {
    ok(stockReview.DEGRADE_KEYWORDS.length === 10
      && stockReview.DEGRADE_KEYWORDS.join(',').includes('备用通道') && stockReview.DEGRADE_KEYWORDS.includes('仅含开高低收'),
      'S1：降级关键词表写死 10 词（07 v5 S1 清单）');
    const neg = stockReview.stripUnregisteredDegradeNotes('数据口径说明：量比采用回退算法。\n正文保留。', []);
    ok(!String(neg).includes('回退算法') && String(neg).includes('正文保留'),
      'AC-2 负例：正文含关键词、registeredGaps=[] → 子句删净，输出不含关键词（硬要求）');
    const pos = stockReview.stripUnregisteredDegradeNotes('数据口径说明：量比采用回退算法', ['历史段成交额为回退算法估算']);
    ok(String(pos).includes('量比采用回退算法'),
      'AC-2 正例：已登记同义原句 → 逐字保留，不得误删');
    const mix = stockReview.stripUnregisteredDegradeNotes('数据口径说明：量比采用回退算法；分时源备用通道', ['分时源备用通道（已登记）']);
    ok(String(mix).includes('分时源备用通道') && !String(mix).includes('回退算法'),
      'AC-2 混合例：只删未登记子句，已登记子句逐字不变');
    ok(stockReview.stripUnregisteredDegradeNotes('今日收涨 0.88%。', []) === '今日收涨 0.88%。',
      'S1 反误伤锁：无前缀行的普通正文一字不动');
    ok(stockReview.stripUnregisteredDegradeNotes('', []) === '' && stockReview.stripUnregisteredDegradeNotes(null, []) == null,
      'S1 容错：空输入安全返回');

    // [第28条返工②] 真实语料回归断言（16-返工 缺陷 3：fixture 形态与生产形态脱节造成假绿）——
    // 直接读 data/stock-reviews 真实落盘文件（Markdown 列表项形态），禁止手工补裸前缀再测。
    // 用例覆盖两种真实形态：- **数据口径说明**：…（加粗列表项）与 - 数据不足：…（裸列表项）。
    const REAL_CORPUS = [
      'data/stock-reviews/000783/2026-12-03.json',
      'data/stock-reviews/000902/2026-12-03.json',
      'data/stock-reviews/600460/2026-12-03.json',
      'data/stock-reviews/688489/2026-12-01.json',
    ];
    // 与生产同一张关键词表 + 同一形态标签正则（列表标记可选），用于残留检查
    const RE_LABEL = /^\s*[-*+]?\s*(\*\*)?(数据口径说明|数据不足)(\*\*)?[:：]/;
    for (const rel of REAL_CORPUS) {
      const rec = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      const gaps = Array.isArray(rec.dataGaps) ? rec.dataGaps : [];
      const out = stockReview.stripUnregisteredDegradeNotes(rec.markdown, gaps);
      const leakLines = String(out).split('\n').filter(l => {
        const m = l.match(RE_LABEL);
        if (!m) return false;
        const body = l.slice(m[0].length);
        return stockReview.DEGRADE_KEYWORDS.some(k => body.indexOf(k) !== -1
          && !gaps.some(g => typeof g === 'string' && g.indexOf(k) !== -1));
      });
      ok(leakLines.length === 0,
        '真实语料回归 ' + rel + '：处理后标签行内未登记降级关键词 = 0（实际残留 ' + leakLines.length + ' 行）');
      ok(stockReview.stripUnregisteredDegradeNotes(out, gaps) === out,
        '真实语料回归 ' + rel + '：strip 幂等（二次处理不再变化，无渐进漏删）');
    }
  }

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
