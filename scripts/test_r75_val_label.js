#!/usr/bin/env node
/**
 * 第 75 条 守卫 · 点标签措辞
 * 覆盖 07-最终方案 v1.2 §2.4 的 A1–A6。
 * 运行：node scripts/test_r75_val_label.js
 * 只读源码，不改任何文件，不调业务 AI。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const JS_DIR = path.join(ROOT, 'public', 'js');
const LABEL = '深析快照价 vs 合理区间（位置法）';

let pass = 0;
let fail = 0;
const rows = [];

function ok(name, cond, extra) {
  if (cond) { pass++; rows.push(`  ✅ ${name}`); }
  else { fail++; rows.push(`  ❌ ${name}${extra ? '  ← ' + extra : ''}`); }
}

const g2 = fs.readFileSync(path.join(JS_DIR, 'stockDecisionG2.js'), 'utf8');
const nd = fs.readFileSync(path.join(JS_DIR, 'newStockDecision.js'), 'utf8');

// A1 点标签严格等于定稿串
const m = g2.match(/mkPoint\('val\.pos',\s*'([^']*)'/);
ok('A1 点标签严格等于「' + LABEL + '」',
  !!m && m[1] === LABEL,
  m ? '实际=' + m[1] : '未匹配到 mkPoint(\'val.pos\'');

// A2 点标签不含「现价 vs」（防漂回）
ok('A2 点标签不含「现价 vs」', !!m && !m[1].includes('现价 vs'), m ? '实际=' + m[1] : '');

// A3 口径长行双向（第90条起长行分保险/非保险两套，行号锚点改为内容锚点，避免插行即红）
const methBlock = (nd.match(/判定口径（G2，代码级）：正面[\s\S]{0,900}/) || [''])[0];
ok('A3 长行含「深析快照价 vs 合理区间」', methBlock.includes('深析快照价 vs 合理区间'));
ok('A3b 长行不含「现价 vs 合理区间」', !methBlock.includes('现价 vs 合理区间'));

// A4 public/js 全目录计数
let oldHit = 0;
let newHit = 0;
for (const f of fs.readdirSync(JS_DIR).filter(x => x.endsWith('.js'))) {
  const t = fs.readFileSync(path.join(JS_DIR, f), 'utf8');
  oldHit += t.split('现价 vs 合理区间').length - 1;
  newHit += t.split('深析快照价 vs 合理区间').length - 1;
}
ok('A4 public/js「现价 vs 合理区间」命中 = 0', oldHit === 0, '实际=' + oldHit);
ok('A4b public/js「深析快照价 vs 合理区间」命中 = 4', newHit === 4, '实际=' + newHit);

// A5 note 入口不变（第 74 条定的三分支替换入口），分数等价由 test_r55_val_position.js 独立覆盖
ok('A5 note 入口正则 /^现价 ([\\d.]+)/ 仍在', g2.includes('/^现价 ([\\d.]+)/'));

// A6 valuationByPosition 函数体零改动
const idx = g2.indexOf('function valuationByPosition');
let body = '';
if (idx >= 0) {
  const end = g2.indexOf('\nfunction ', idx + 10);
  body = g2.slice(idx, end > 0 ? end : idx + 2000);
}
ok('A6 valuationByPosition() 函数体不含「深析快照价」',
  idx >= 0 && body.length > 0 && !body.includes('深析快照价'),
  idx < 0 ? '未找到函数' : '');

console.log('第 75 条守卫 · 点标签措辞');
rows.forEach(r => console.log(r));
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
