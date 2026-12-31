// scripts/p135_patch_dom.js — 第 135 条 P0 一次性 DOM 补丁（容器 id / data-module-id / extRead 区块 / M099 标题位）
// 每处替换都断言「原串恰好出现 1 次」，不匹配即失败，不做模糊替换。用法：node scripts/p135_patch_dom.js
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
function patch(rel, pairs) {
  const p = path.join(ROOT, rel);
  let s = fs.readFileSync(p, 'utf8');
  const crlf = s.includes('\r\n');
  for (let [from, to] of pairs) {
    if (from instanceof RegExp) {
      const hits = s.match(new RegExp(from.source, from.flags.includes('g') ? from.flags : from.flags + 'g')) || [];
      if (hits.length !== 1) { console.error(`[FAIL] ${rel} 正则命中 ${hits.length} 次（应为 1）：${from.source.slice(0, 80)}`); process.exit(1); }
      s = s.replace(from, to);
      continue;
    }
    if (crlf) { from = from.replace(/\r?\n/g, '\r\n'); to = to.replace(/\r?\n/g, '\r\n'); } // 文件为 CRLF 时按 CRLF 匹配
    const n = s.split(from).length - 1;
    if (n !== 1) { console.error(`[FAIL] ${rel} 原串出现 ${n} 次（应为 1）：${from.slice(0, 80)}`); process.exit(1); }
    s = s.replace(from, to);
  }
  fs.writeFileSync(p, s);
  console.log('[ok]', rel, pairs.length, '处');
}

// 1) index.html：M015 容器 + extRead 区块；M006 extRead 区块；M081/M082 容器 id
patch('public/index.html', [
  ['<section class="home-card hot-topics-home-card" id="homeHotTopicsCard" data-collapsible="true">',
   '<section class="home-card hot-topics-home-card" id="homeHotTopicsCard" data-module-id="M015" data-collapsible="true">'],
  [`            <div id="homeHotTopicsBody" class="home-hot-topics-body">
              <div class="ai-empty">正在加载板块舆情热度周榜…</div>
            </div>`,
   `            <div id="homeHotTopicsBody" class="home-hot-topics-body">
              <div class="ai-empty">正在加载板块舆情热度周榜…</div>
            </div>
            <!-- [第135条 07 H1] 字段级外包试点：仅 extRead 文本，只展示、不替换本地任何字段；整卡保持 mixed 不标徽标 -->
            <div id="homeHotTopicsExtRead" data-module-id="M015" data-exam-field="extRead" class="exam-ext-read" hidden></div>`],
  ['<div class="score-card sameday-card" id="samedayCard">',
   '<div class="score-card sameday-card" id="samedayCard" data-module-id="M006">'],
  ['            <div class="score-detail" id="samedayDetail"></div>\n',
   `            <div class="score-detail" id="samedayDetail"></div>
            <!-- [第135条 07 H1] 字段级外包试点：仅 extRead 文本，只展示、不替换本地任何字段；整卡保持 mixed 不标徽标 -->
            <div id="samedayExtRead" data-module-id="M006" data-exam-field="extRead" class="exam-ext-read" hidden></div>
`],
  // 研报两卡：原文件缩进不规则，按正则定位（每条只许命中 1 次）
  [/<div class="chart-card large">(\s*<h3>📊 公司研报（近一年·针对 )/, '<div class="chart-card large" id="indCompanyReportCard" data-module-id="M081">$1'],
  [/<div class="chart-card large">(\s*<h3>📚 行业研报（近一年·)/, '<div class="chart-card large" id="indIndustryReportCard" data-module-id="M082">$1'],
]);

// 2) app.js：M083 页顶结论块补 data-module-id
patch('public/js/app.js', [
  ['      <div id="capConclusionBlock">${conclusionHtml}</div>',
   '      <div id="capConclusionBlock" data-module-id="M083">${conclusionHtml}</div>'],
]);

// 3) stockReviewUI.js：M099 补标题位（.sr-card 前）
patch('public/js/stockReviewUI.js', [
  [`'<div id="srCard" class="sr-card"><div class="sr-empty">`,
   `'<h3 data-module-id="M099" class="sr-module-title">每日复盘</h3>' +
'<div id="srCard" class="sr-card"><div class="sr-empty">`],
]);

// 4) shareholderCharts.js：5 张股东卡补稳定容器 id（数据态与空态两分支都要补）
patch('public/js/shareholderCharts.js', [
  ['`<div class="chart-card large"><h3>👥 股东户数走势${', '`<div class="chart-card large" id="shHolderCountCard" data-module-id="M098"><h3>👥 股东户数走势${'],
  [': `<div class="chart-card large"><h3>👥 股东户数走势</h3>', ': `<div class="chart-card large" id="shHolderCountCard" data-module-id="M098"><h3>👥 股东户数走势</h3>'],
  ['`<div class="chart-card large"><h3>🏦 机构持仓变化<span', '`<div class="chart-card large" id="shInstHoldCard" data-module-id="M114"><h3>🏦 机构持仓变化<span'],
  [': `<div class="chart-card large"><h3>🏦 机构持仓变化</h3>', ': `<div class="chart-card large" id="shInstHoldCard" data-module-id="M114"><h3>🏦 机构持仓变化</h3>'],
  ['`<div class="chart-card large"><h3>📊 基金持股<span', '`<div class="chart-card large" id="shFundHoldCard" data-module-id="M115"><h3>📊 基金持股<span'],
  [': `<div class="chart-card large"><h3>📊 基金持股</h3>', ': `<div class="chart-card large" id="shFundHoldCard" data-module-id="M115"><h3>📊 基金持股</h3>'],
  ['`<div class="chart-card large"><h3>📊 前十大股东持股比例<span', '`<div class="chart-card large" id="shTopRatioCard" data-module-id="M116"><h3>📊 前十大股东持股比例<span'],
  [': `<div class="chart-card large"><h3>📊 前十大股东持股比例</h3>', ': `<div class="chart-card large" id="shTopRatioCard" data-module-id="M116"><h3>📊 前十大股东持股比例</h3>'],
  ['`<div class="chart-card large"><h3>📋 十大股东明细<span', '`<div class="chart-card large" id="shTopHoldersCard" data-module-id="M117"><h3>📋 十大股东明细<span'],
  [': `<div class="chart-card large"><h3>📋 十大股东明细</h3>', ': `<div class="chart-card large" id="shTopHoldersCard" data-module-id="M117"><h3>📋 十大股东明细</h3>'],
]);
console.log('done');
