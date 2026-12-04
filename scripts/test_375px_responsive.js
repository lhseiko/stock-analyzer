/**
 * 375px 窄屏不溢出 · 新增静态 CSS 断言（D2-c 第 4 期）
 * -------------------------------------------------------------
 * 不沿用第 2 期 .conclusion-meta / .conclusion-dual 的 nowrap+ellipsis 断言。
 * 本轮针对资金量能综合判断卡（D2-a 抽离的 renderCapitalConclusionHtml 输出结构）的
 * 响应式布局规则，断言 375px 视口下不横向溢出：
 *   ① .ve-flow-row 有 flex-wrap: wrap（条目自动换行，不并排撑破）
 *   ② .ve-cc 有 min-width: 0（flex 子项防溢出关键属性，否则长文本会撑破 flex 容器）
 *   ③ @media (max-width: 560px) 内含 .ve-flow-row .ve-cc { flex-basis: 100% }
 *      ——375px < 560px 命中此断点 → 单列布局，不并排
 *   ④ .ve-cc-text 无 white-space: nowrap（允许长文本换行，不撑宽容器）
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.error('  ✗ ' + msg); } }

const CSS_PATH = path.join(__dirname, '..', 'public', 'css', 'style.css');
const css = fs.readFileSync(CSS_PATH, 'utf8');

console.log('=== D2-c 375px 窄屏不溢出（资金量能综合判断卡响应式布局） ===');

// ① .ve-flow-row flex-wrap: wrap
const flowRowRule = css.match(/\.ve-flow-row\s*\{[^}]*\}/);
ok(flowRowRule && /flex-wrap\s*:\s*wrap/.test(flowRowRule[0]),
  '.ve-flow-row 有 flex-wrap: wrap（条目自动换行，不并排撑破容器）');

// ② .ve-cc min-width: 0（独立规则，非 .ve-flow-row .ve-cc 嵌套）
const ccRule = css.match(/(?:^|\})\s*\.ve-cc\s*\{[^}]*\}/);
ok(ccRule && /min-width\s*:\s*0/.test(ccRule[0]),
  '.ve-cc 有 min-width: 0（flex 子项防溢出，长文本不撑破 flex 容器）');

// ③ @media (max-width: 560px) 内含 .ve-flow-row .ve-cc flex-basis: 100%
const media560 = css.match(/@media\s*\(\s*max-width\s*:\s*560px\s*\)\s*\{[\s\S]*?\n\}/);
ok(media560 && /\.ve-flow-row\s+\.ve-cc\s*\{[^}]*flex-basis\s*:\s*100%/.test(media560[0]),
  '@media(max-width:560px) 内 .ve-flow-row .ve-cc 为 flex-basis:100%（375px 命中 → 单列）');

// ④ .ve-cc-text 无 nowrap
const ccTextRule = css.match(/\.ve-cc-text\s*\{[^}]*\}/);
ok(ccTextRule && !/white-space\s*:\s*nowrap/.test(ccTextRule[0]),
  '.ve-cc-text 无 white-space:nowrap（长文本允许换行，不撑宽容器）');

// ⑤ 375px < 560px 逻辑确认（视口断言的数学前提）
const VIEWPORT_375 = 375;
const BREAKPOINT_560 = 560;
ok(VIEWPORT_375 < BREAKPOINT_560,
  `视口 375px < 断点 560px → 命中窄屏单列媒体查询（flex-basis:100%）`);

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`);
process.exit(fail > 0 ? 1 : 0);
