#!/usr/bin/env node
/**
 * test_etf_cumulative_columns.js — [20261125d] ETF「全部成分股累计」表删列守卫（零网络）
 *
 * 用户裁决（任务卡 #050，2026-11-25）：
 *   逐股累计表 9 列在常见窗口宽下右侧「净申赎占比」被截断，需横向滚动。
 *   删除「所属宽基」列（宽基信息仍在家族汇总区保留），并把 etf-table min-width 下调，
 *   使 8 列在截图同宽窗口下完整显示。不动 ETF 明细表与家族汇总。
 *
 * 验证方式：静态抽取逐股累计表生成片段，核对表头/行单元格数量与字段归属；
 *   同时核对相邻模块（明细表、家族汇总）未被误删。
 * 运行： node scripts/test_etf_cumulative_columns.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.error('  ✗ ' + msg); } };
const section = t => console.log('\n===== ' + t + ' =====');

const src = read('public/js/etfFlowPage.js');
const css = read('public/css/style.css');

// 逐股累计表片段：从块标题到 tbody 收口
const cumMatch = src.match(/(html \+= `<div class="etf-block-title">全部成分股累计[\s\S]*?html \+= '<\/tbody><\/table><\/div>';)/);
ok(!!cumMatch, '定位到「全部成分股累计」表生成片段');
if (!cumMatch) { console.log(`\n结果：${pass} 通过 / ${fail} 失败`); process.exit(1); }
const cum = cumMatch[1];

section('§1 逐股累计表：删列且不丢数据口径');
ok(!/所属宽基/.test(cum), '逐股累计表表头不再出现「所属宽基」');
ok(!/groupLabel/.test(cum), '逐股累计表行不再输出 groupLabel 单元格');
ok((cum.match(/<th\b/g) || []).length === 8, '表头为 8 列（代码/名称/买/卖/累计申购/累计赎回/累计净额/占比）');
ok(/<th>代码<\/th><th>名称<\/th>/.test(cum), '前两列仍是代码与名称，顺序未变');
ok(/dataDateShort\)\} 买/.test(cum) && /dataDateShort\)\} 卖/.test(cum), '数据日买/卖两列仍在');
ok((cum.match(/_sortBtn\(/g) || []).length === 8, '四个可排序列的升/降按钮共 8 个，全部保留');
ok(/净申赎占比/.test(cum), '末列净申赎占比保留，未被误删');
ok(/etf-stock-link/.test(cum), '股票名点击展开当月明细入口保留');

const rowMatch = cum.match(/(html \+= '<tr>'[\s\S]*?\+ '<\/tr>';)/);
ok(!!rowMatch, '定位到逐股累计表行渲染片段');
if (rowMatch) {
  const row = rowMatch[1];
  ok((row.match(/<td\b/g) || []).length === 8, '每行 8 个单元格，与表头 8 列一致');
  ok(!/class="dim"/.test(row), '已无原「所属宽基」的 dim 单元格');
  ok(/class="num \$\{_netCls\(net\)\}"/.test(row), '累计净申赎仍按红涨绿跌语义着色');
  ok(/class="num \$\{_netCls\(_netRatio\(s\)\)\}"/.test(row), '净申赎占比仍与净申赎同号同源着色');
}

section('§2 相邻模块隔离：明细表与家族汇总不受影响');
ok(/<th>家族<\/th>/.test(src), 'ETF 明细表「家族」表头仍在');
ok(/<td>\$\{esc\(e\.groupLabel \|\| ''\)\}<\/td>/.test(src), 'ETF 明细表 groupLabel 单元格仍在');
ok(/<span class="etf-group-name">\$\{esc\(g\.label\)\}<\/span>/.test(src), '家族汇总仍展示宽基名称');
ok(!/所属宽基/.test(src), '全文件已无「所属宽基」列名残留');

section('§3 宽度与版本戳');
const tableRule = css.match(/\.etf-table\s*\{[^}]*\}/);
ok(!!tableRule, '定位到 .etf-table 样式规则');
if (tableRule) {
  const mw = tableRule[0].match(/min-width:\s*(\d+)px/);
  ok(!!mw, '.etf-table 仍声明 min-width');
  if (mw) ok(Number(mw[1]) <= 640, `min-width 已由 720px 下调到 ${mw[1]}px（≤640px）`);
}
ok(/\.etf-scroll\s*\{[^}]*overflow-x:\s*auto/.test(css), '保留 overflow-x:auto 作为极窄屏兜底');
ok(/\.etf-scroll-tall\s*\{[^}]*max-height:\s*420px/.test(css), '累计表纵向滚动高度未变');

console.log(`\n============================================================\n结果：${pass} 通过 / ${fail} 失败\n============================================================`);
process.exit(fail ? 1 : 0);
