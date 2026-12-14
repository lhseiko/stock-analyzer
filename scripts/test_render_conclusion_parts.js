// D2-a 行为测试：资金量能综合判断视图模型（renderCapitalConclusionHtml）的渲染规格。
//
// [第63条 S7 20261214d] 基准换版：本文件原先证明「抽离前后渲染逐字相等」（renderOld 为标准答案）。
// 第 63 条按用户要求把卡片重排为五段（结论行 + 三段账 / 前置否决小字条 / 加权计分网格 / 提炼句 / 来源），
// 并删除了「看多计分 / 看空计分」两枚胶囊与卡内 MFI 长文——逐字相等的基准已按方案作废。
// 故 3 条「逐字相等」断言退役，改为**段落顺序断言**（更能防止后人把段落挪位或塞回旧胶囊）：
//   ve-section-title → ve-verdict → ve-three-stage → ve-veto-note → ve-digest-grid → ve-src-note(提炼句/来源) → ve-flow-row
// 沿用同一文件第 56 条的既有先例（20261212f「标准答案基准随方案更新」）。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; } else { fail++; console.error('  ✗ ' + msg); } }

// —— 从 app.js 提取 renderCapitalConclusionHtml 纯函数 ——
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
// [第66条 20261214d] 签名新增第 4 参 summaryState（整页总结三态）。此处只做「3 参调用」的行为基线，
// 断言 summaryState 缺省时渲染与第 63 条完全一致（即总结未就绪不得改变原判定视图）。
const fnMatch = appSrc.match(/function renderCapitalConclusionHtml\(conclusion, isEstimated, esc(?:, summaryState)?\) \{[\s\S]*?\n\}/);
if (!fnMatch) { console.error('FATAL: app.js 中未找到 renderCapitalConclusionHtml'); process.exit(1); }
const renderNew = vm.runInNewContext('(' + fnMatch[0] + ')');

/** 断言若干标记在 HTML 中按下标严格递增出现（缺一即失败）。 */
function ordered(html, marks) {
  const idx = marks.map(m => html.indexOf(m));
  if (idx.some(i => i < 0)) return { ok: false, detail: `缺段：${marks.filter((m, i) => idx[i] < 0).join(',')}` };
  for (let i = 1; i < idx.length; i += 1) {
    if (idx[i] <= idx[i - 1]) return { ok: false, detail: `乱序：${marks[i - 1]} 应早于 ${marks[i]}（${idx[i - 1]} vs ${idx[i]}）` };
  }
  return { ok: true, detail: idx.join(' < ') };
}

// —— 共用 esc（与 app.js _veEsc 同口径）——
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// —— fixture 1：完整 verdict（五段齐全）+ 2 wide + 2 normal rows ——
console.log('=== 用例 1：五段齐全（三段账 + 否决条 + 网格 + 提炼句）+ wide/normal 混排 ===');
{
  const fixture = {
    rows: [
      { icon: '📊', label: '量价关系', text: '放量上涨，量价齐升', tone: 'bull', wide: true },
      { icon: '💰', label: '主力资金', text: '净流入 1.2 亿', tone: 'bull' },
      { icon: '📈', label: '融资余额', text: '较昨日 +0.5%', tone: 'neutral' },
      { icon: '⚠️', label: '换手率', text: '已封顶 20%', tone: 'bear', wide: true },
    ],
    verdict: {
      label: '资金面中性偏空', tone: 'bear', bull: 3, bear: 1,
      breakdown: [{ label: '资金面', display: '净流入' }, { label: '量能', display: '放量' }],
      flowSourceLabel: '东财数据中心', gateNote: 'C级权重10%',
      threeStage: {
        evidence: { netRate: 0.3, avail: 15, scoreRank: 3, score: 0.5 },
        constraint: { hitLabels: ['跌且缩量'], loss: -1 },
        conclusion: { finalRank: 2, score: 0 },
      },
      digest: {
        digestLine: '加权 +5.0 / −1.0（可计 15/15，净 +0.300）落「中性偏多」；前置否决 1 项生效（跌且缩量）',
        observations: [
          { key: 'changePct', label: '当日涨跌', value: '-0.33%', hit: true, level: 'veto', hint: '跌即禁用「量能支撑上涨」' },
          { key: 'ratio20', label: '量能倍数', value: '0.46 倍', hit: true, level: 'warn', hint: '低于 1.0 倍且当日下跌时禁用一切「偏多」' },
          { key: 'source', label: '主力来源', value: '东财API自动取数（已确认）', hit: false, level: 'veto', hint: '未确认时结论最高只到「中性，方向不明」' },
          { key: 'finalize', label: '当日定稿', value: '已定稿', hit: false, level: 'warn', hint: '未定稿的 0.00% 不认作平盘' },
        ],
      },
      digestItems: [
        { key: 'volumePrice', label: '今日量价', raw: '上涨缩量', weight: 3, points: -1.5, display: '-1.5', missing: false, counted: true, tone: 'bear', note: null },
        { key: 'net5d', label: '短期主力（5日）', raw: '+1.06亿（0.85%）', weight: 3, points: 1.5, display: '+1.5', missing: false, counted: true, tone: 'bull', note: null },
        { key: 'net20d', label: '中期主力（20日）', raw: '+4.90亿（0.08%）', weight: 2, points: 0, display: '0', missing: false, counted: true, tone: 'neutral', note: '噪声级（<0.3%）' },
        { key: 'obv', label: 'OBV 趋势', raw: '—', weight: 1, points: 0, display: '—（未取到）', missing: true, counted: false, tone: 'neutral', note: null },
        { key: 'mfi', label: 'MFI', raw: '资金流入（56）', weight: 0, points: 0, display: '不计分', missing: false, counted: false, tone: 'neutral', note: '不纳入打分' },
      ],
    },
  };
  const actual = renderNew(fixture, true, esc);
  const ord = ordered(actual, [
    've-section-title',
    've-verdict ve-verdict-',
    've-three-stage',
    've-veto-note',
    've-digest-grid',
    've-src-note',
    've-flow-row',
  ]);
  ok(ord.ok, `用例1：五段严格按序（${ord.detail}）`);
  ok(actual.includes('资金量能综合判断'), '用例1：包含卡片标题');
  ok(actual.includes('ve-verdict-bear'), '用例1：tone 映射正确（bear）');
  ok(actual.includes('（资金流为估算）'), '用例1：isEstimated 后缀正确');
  ok(actual.includes('前置约束') && actual.includes('折损 -1.0'), '用例1：三段账第二段展示约束与折损');
  ok(actual.includes('计分档 3（+0.5）') || actual.includes('档 3'), '用例1：证据段展示计分档');
  ok(actual.includes('is-veto') && actual.includes('is-warn'), '用例1：命中的观测位按 level 分两档上色（veto/warn）');
  ok(actual.includes('is-missing') && actual.includes('is-uncounted'), '用例1：网格区分「未取到」与「不计分」两态');
  ok(!actual.includes('ve-score-chip'), '用例1：旧的两枚多空计分胶囊已不存在');
  ok(!actual.includes('ve-breakdown'), '用例1：有 digest 网格时不重复渲染旧拆解行（避免两套计分并排）');
  ok(!actual.includes('MFI 不纳入打分：与 OBV'), '用例1：卡内不再出现 MFI 长文（已移瓦片悬停）');
}

// —— fixture 2：旧 payload（无 digest / 无 breakdown）→ 三层降级第二层 ——
console.log('=== 用例 2：无 digest 无 breakdown ===');
{
  const fixture = {
    rows: [{ icon: '💰', label: '主力', text: '流入', tone: 'bull' }],
    verdict: { label: '中性', tone: 'neutral', bull: 0, bear: 0 },
  };
  const actual = renderNew(fixture, false, esc);
  ok(!actual.includes('ve-breakdown'), '用例2：无 breakdown 块');
  ok(!actual.includes('ve-digest-grid') && !actual.includes('ve-veto-note'), '用例2：无 digest 时不出网格与否决条（不渲染空壳）');
  ok(actual.includes('ve-flow-row'), '用例2：rows 照常渲染（降级不吞内容）');
}

// —— fixture 3：空 rows → 返回空串 ——
console.log('=== 用例 3：空 rows（三层降级第一层）===');
{
  const actual = renderNew(null, false, esc);
  ok(actual === '', '用例3：空 conclusion 返回空串');
}

// —— fixture 4：XSS 转义 ——
console.log('=== 用例 4：XSS 转义 ===');
{
  const fixture = {
    rows: [{ icon: '💉', label: '<script>x</script>', text: '" onclick=alert(1)', tone: 'bull' }],
    verdict: { label: '<img src=x>', tone: 'bear', bull: 0, bear: 1 },
  };
  const actual = renderNew(fixture, true, esc);
  ok(!actual.includes('<script>'), '用例4：script 标签被转义');
  ok(actual.includes('&lt;img src=x&gt;'), '用例4：verdict.label 的 <img> 被转义（esc 生效）');
  ok(actual.includes('" onclick=alert(1)'), '用例4：row.text 按受控 HTML 原样输出（沿用第13条既有约定：仅 label/verdict 走 esc）');
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`);
process.exit(fail > 0 ? 1 : 0);
