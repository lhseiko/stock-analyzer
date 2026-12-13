// D2-a 行为测试：资金量能综合判断视图模型抽离后的「同 fixture 输入 → 新旧渲染输出逐字相等」。
// 证据形态：可执行 Node 脚本，非 node --check / 非正则扫描。
//   expected = renderOld（抽离前 app.js 内联逻辑的逐字复刻，作为标准答案基准）
//   actual   = renderNew（从 public/js/app.js 提取的 renderCapitalConclusionHtml 纯函数）
//   断言：actual === expected（逐字相等）
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; } else { fail++; console.error('  ✗ ' + msg); } }

// —— 从 app.js 提取 renderCapitalConclusionHtml 纯函数 ——
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const fnMatch = appSrc.match(/function renderCapitalConclusionHtml\(conclusion, isEstimated, esc\) \{[\s\S]*?\n\}/);
if (!fnMatch) { console.error('FATAL: app.js 中未找到 renderCapitalConclusionHtml'); process.exit(1); }
const renderNew = vm.runInNewContext('(' + fnMatch[0] + ')');

// —— renderOld：抽离前内联逻辑的逐字复刻（标准答案基准，不随 app.js 改动）——
function renderOld(conclusion, isEstimated, esc) {
  let conclusionHtml = '';
  if (conclusion && Array.isArray(conclusion.rows) && conclusion.rows.length) {
    const v = conclusion.verdict || {};
    const bd = Array.isArray(v.breakdown) && v.breakdown.length ? v.breakdown : null;
    const breakdownHtml = bd ? `
      <div class="ve-breakdown">${bd.map(b => {
        const label = esc(b && b.label || '');
        const display = esc(b && b.display || '—');
        const capped = b && b.display && String(b.display).indexOf('已封顶') >= 0;
        return `<span class="ve-bd-item${capped ? ' is-capped' : ''}">${label} ${display}</span>`;
      }).join('')}${v.gateNote ? `<span class="ve-bd-gate">${esc(v.gateNote)}</span>` : ''}</div>` : '';
    const srcNoteHtml = v.flowSourceLabel ? `
      <div class="ve-src-note">${esc(v.flowSourceLabel)}</div>` : '';
    // [20261212f 第 56 条 S2 同步] 标准答案基准随方案更新：MFI 说明小字为 srcNoteHtml 的兄弟块。
    const mfiNoteHtml = `
      <div class="ve-src-note">${esc('MFI 不参与多空打分：与 OBV、VR 同属量价资金族，且是震荡指标、带反转属性——MFI>80 为超买，提示短线见顶风险；MFI<20 为超卖，提示见底机会。仅作提示，不加分也不扣分。')}</div>
      <div class="ve-src-note">${esc('注：超买判绿、超卖判红——反转指标，绿不是利空信号。')}</div>`;
    const verdictHtml = v.label ? `
      <div class="ve-verdict ve-verdict-${esc(v.tone || 'neutral')}">
        <span class="ve-verdict-label">🎯 ${esc(v.label)}${isEstimated ? '（资金流为估算）' : ''}</span>
        <span class="ve-verdict-score"><span class="ve-score-chip ve-chip-bull">看多计分 ${v.bull}</span><span class="ve-score-chip ve-chip-bear">看空计分 ${v.bear}</span></span>
      </div>${breakdownHtml}${srcNoteHtml}${mfiNoteHtml}` : '';
    const ccHtml = (r) => `
        <div class="ve-cc">
          <span class="ve-cc-label">${esc(r.icon || '')} ${esc(r.label || '')}</span>
          <span class="ve-cc-text ${r.tone === 'bull' ? 've-tone-bull' : r.tone === 'bear' ? 've-tone-bear' : ''}">${r.text || ''}</span>
        </div>`;
    const wideHtml = conclusion.rows.filter(r => r.wide).map(r => `
        <div class="ve-cc-wide">
          <span class="ve-cc-label">${esc(r.icon || '')} ${esc(r.label || '')}</span>
          <span class="ve-cc-text ${r.tone === 'bull' ? 've-tone-bull' : r.tone === 'bear' ? 've-tone-bear' : ''}">${r.text || ''}</span>
        </div>`).join('');
    const flowItems = conclusion.rows.filter(r => !r.wide);
    const flowHtml = flowItems.length ? `<div class="ve-flow-row">${flowItems.map(ccHtml).join('')}</div>` : '';
    conclusionHtml = `
      <div class="ve-section-title">资金量能综合判断</div>
      ${verdictHtml}
      ${wideHtml}
      ${flowHtml}`;
  }
  return conclusionHtml;
}

// —— 共用 esc（与 app.js _veEsc 同口径）——
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// —— fixture 1：完整 verdict + 2 wide + 3 normal rows ——
console.log('=== 用例 1：完整 verdict + breakdown + wide/normal 混排 ===');
{
  const fixture = {
    rows: [
      { icon: '📊', label: '量价关系', text: '放量上涨，量价齐升', tone: 'bull', wide: true },
      { icon: '💰', label: '主力资金', text: '净流入 1.2 亿', tone: 'bull' },
      { icon: '📈', label: '融资余额', text: '较昨日 +0.5%', tone: 'neutral' },
      { icon: '⚠️', label: '换手率', text: '已封顶 20%', tone: 'bear', wide: true },
    ],
    verdict: {
      label: '偏多', tone: 'bull', bull: 3, bear: 1,
      breakdown: [{ label: '资金面', display: '净流入' }, { label: '量能', display: '放量' }],
      flowSourceLabel: '东财数据中心', gateNote: 'C级权重10%',
    },
  };
  const expected = renderOld(fixture, true, esc);
  const actual = renderNew(fixture, true, esc);
  ok(actual === expected, '用例1：新旧渲染逐字相等（isEstimated=true）');
  ok(actual.includes('资金量能综合判断'), '用例1：包含卡片标题');
  ok(actual.includes('ve-verdict-bull'), '用例1：tone 映射正确');
  ok(actual.includes('（资金流为估算）'), '用例1：isEstimated 后缀正确');
  ok(actual.includes('已封顶'), '用例1：capped 标记正确');
}

// —— fixture 2：无 breakdown ——
console.log('=== 用例 2：无 breakdown（三层降级第二层）===');
{
  const fixture = {
    rows: [{ icon: '💰', label: '主力', text: '流入', tone: 'bull' }],
    verdict: { label: '中性', tone: 'neutral', bull: 0, bear: 0 },
  };
  const expected = renderOld(fixture, false, esc);
  const actual = renderNew(fixture, false, esc);
  ok(actual === expected, '用例2：无 breakdown 逐字相等（isEstimated=false）');
  ok(!actual.includes('ve-breakdown'), '用例2：无 breakdown 块');
}

// —— fixture 3：空 rows → 返回空串 ——
console.log('=== 用例 3：空 rows（三层降级第一层）===');
{
  const expected = renderOld(null, false, esc);
  const actual = renderNew(null, false, esc);
  ok(actual === expected && actual === '', '用例3：空 conclusion 返回空串');
}

// —— fixture 4：XSS 转义 ——
console.log('=== 用例 4：XSS 转义 ===');
{
  const fixture = {
    rows: [{ icon: '💉', label: '<script>x</script>', text: '" onclick=alert(1)', tone: 'bull' }],
    verdict: { label: '<img src=x>', tone: 'bear', bull: 0, bear: 1 },
  };
  const expected = renderOld(fixture, true, esc);
  const actual = renderNew(fixture, true, esc);
  ok(actual === expected, '用例4：转义后逐字相等');
  ok(!actual.includes('<script>'), '用例4：script 标签被转义');
  ok(actual.includes('&lt;img src=x&gt;'), '用例4：verdict.label 的 <img> 被转义（esc 生效）');
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`);
process.exit(fail > 0 ? 1 : 0);
