'use strict';
/**
 * scripts/test_conclusion_meta.js — 结论卡数据自证头覆盖回归（第 10 条 2-2 · D2 返工）
 * =======================================================================
 * 五张卡必须都有自证头：资金量能 / 行业资金 / 宽基 ETF / 技术面 / 复盘。
 * 判据：
 *   ① buildMeta 支持显式真实通道（channel），不得写死「东财」；
 *   ② server.js 五条路由均注入 _meta；
 *   ③ 前端五处均渲染 .conclusion-meta（资金量能卡另含 .conclusion-dual 双值标注）；
 *   ④ .conclusion-meta / .conclusion-dual 均 nowrap+hidden+ellipsis（375px 不溢出静态断言）。
 * 零网络、不触 3005。运行：node scripts/test_conclusion_meta.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { buildMeta, renderMetaHtml } = require(path.join(ROOT, 'lib', 'conclusionMeta.js'));

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

console.log('== §1 buildMeta 真实通道 ==');
const m1 = buildMeta({ source: '同花顺日K', channel: '同花顺', finality: true });
ok(m1.channelUsed === '同花顺', '显式 channel 优先，实际 ' + m1.channelUsed);
const m2 = buildMeta({ source: 'x', channel: 'ths' });
ok(m2.channelUsed === '同花顺', '通道 key 映射为中文标签，实际 ' + m2.channelUsed);
ok(typeof renderMetaHtml(m1) === 'string' && /conclusion-meta/.test(renderMetaHtml(m1)), 'renderMetaHtml 输出灰字行结构');
const metaSrc = read('lib/conclusionMeta.js');
ok(/opts\.channel/.test(metaSrc), 'buildMeta 已接受显式 channel（取真实命中源）');

console.log('\n== §2 五条路由注入 _meta ==');
const serverSrc = read('server.js');
const cfSrc = read('routes/capitalFlowRoutes.js');
const routeBlocks = [
  ['资金量能', /result\._meta = buildMeta\(/, cfSrc],  // 第 4 期 Strangler 第二切片，已从 server.js 抽至 capitalFlowRoutes.js
  ['行业资金', /res\.json\(\{ success: data\.ok !== false, \.\.\.data, _meta \}\)/, serverSrc],
  ['宽基ETF', /res\.json\(\{\s*_meta,/, serverSrc],
  ['技术面', /res\.json\(\{ success: true, symbol, accuracy, \.\.\.data, _meta \}\)/, serverSrc],
  ['复盘', /res\.json\(\{ success: true, \.\.\.t, _meta \}\)/, serverSrc],
];
for (const [name, re, src] of routeBlocks) ok(re.test(src), `${name}卡路由已注入 _meta`);
ok(!/channelUsed:\s*['"]东财['"]/.test(serverSrc), 'channelUsed 未写死「东财」');

console.log('\n== §3 前端五处渲染自证头 ==');
const appSrc = read('public/js/app.js');
const etfSrc = read('public/js/etfFlowPage.js');
const drSrc = read('public/js/dailyReview.js');
const countAppMeta = (appSrc.match(/class="conclusion-meta"/g) || []).length;
ok(countAppMeta >= 3, 'app.js 三张卡（资金量能/行业资金/技术面）渲染 conclusion-meta，实际 ' + countAppMeta);
ok(/class="conclusion-dual"/.test(appSrc), '资金量能卡含「披露 / 估算」双值并排标注');
ok(/class = 'conclusion-meta'|className = 'conclusion-meta'/.test(etfSrc) || /el\.className = 'conclusion-meta'/.test(etfSrc), 'ETF 卡渲染 conclusion-meta');
ok(/el\.className = 'conclusion-meta'/.test(drSrc), '复盘卡渲染 conclusion-meta');

console.log('\n== §4 375px 不溢出（静态断言） ==');
const css = read('public/css/style.css');
for (const cls of ['.conclusion-meta', '.conclusion-dual']) {
  const re = new RegExp(cls.replace('.', '\\.') + '\\s*\\{[^}]*white-space:\\s*nowrap[^}]*overflow:\\s*hidden[^}]*text-overflow:\\s*ellipsis[^}]*\\}', 's');
  ok(re.test(css), `${cls} 具备 nowrap + overflow:hidden + ellipsis（375px 单行省略不溢出）`);
}

console.log('\n===== 结论自证头覆盖：' + pass + ' 通过 / ' + fail + ' 失败 =====');
process.exit(fail ? 1 : 0);
