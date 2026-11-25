#!/usr/bin/env node
/**
 * test_industry_tab_rank.js — [20261124a] 个股「行业分析」tab 上榜染色守卫（零网络）
 *
 * 用户裁决口径（任务卡 #048，2026-11-24）：
 *   ① 只算四个**单日**榜单：行业涨幅前5 / 行业跌幅前5 / 主力净流入前5 / 主力净流出前5；
 *      7 日涨跌、近 5 日资金等累计榜单不参与（函数压根不读这些字段）。
 *   ② 颜色按榜单归属：涨 / 净流入 = 红(up)，跌 / 净流出 = 绿(down)，不看该行业当日涨跌符号。
 *   ③ 冲突优先级：涨跌榜优先于资金流榜；同级红优先于绿（涨→跌→流入→流出）。
 *
 * 验证方式：从 app.js 抽取标记块内的**真实函数**在 vm 沙箱执行，非重写副本；
 *   再静态断言四个刷新时机、换股复位、CSS 三态与红绿变量接线。
 * 运行： node scripts/test_industry_tab_rank.js
 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.error('  ✗ ' + msg); } };
const section = t => console.log('\n===== ' + t + ' =====');

const app = read('public/js/app.js');
const css = read('public/css/style.css');
const html = read('public/index.html');

// ---- 抽取真实函数（标记块）----
const m = app.match(/\/\/ === INDUSTRY_TAB_RANK_BEGIN ===([\s\S]*?)\/\/ === INDUSTRY_TAB_RANK_END ===/);
ok(!!m, 'app.js 存在 INDUSTRY_TAB_RANK 标记块');
if (!m) { console.log(`\n结果：${pass} 通过 / ${fail} 失败`); process.exit(1); }
const ctx = {};
vm.createContext(ctx);
vm.runInContext(m[1] + '\nthis.classify = industryTabRankClass;', ctx);
const classify = ctx.classify;

const SEC = {
  up: [{ name: '证券', swLevel: '二级', changePct: 1.2 }],
  down: [{ name: '证券', swLevel: '二级', changePct: -0.9 }],
  in: [{ name: '证券', rawName: '证券', mainNet: 12.3 }],
  out: [{ name: '证券', rawName: '证券', mainNet: -5.6 }],
};
const mkMkt = (up, down) => ({ sectorsUp: up || [], sectorsDown: down || [] });
const mkCap = (inflow, outflow) => ({ todayInflowTop5: inflow || [], todayOutflowTop5: outflow || [] });

section('§1 四个单日榜单各自归类');
ok(classify('证券', mkMkt(SEC.up), mkCap()) === 'up', '涨幅前5命中 → up 红');
ok(classify('证券', mkMkt(null, SEC.down), mkCap()) === 'down', '跌幅前5命中 → down 绿');
ok(classify('证券', mkMkt(), mkCap(SEC.in)) === 'up', '主力净流入前5命中 → up 红');
ok(classify('证券', mkMkt(), mkCap(null, SEC.out)) === 'down', '主力净流出前5命中 → down 绿');
ok(classify('证券', mkMkt(), mkCap()) === '', '四榜均未命中 → 空（中性）');

section('§2 冲突优先级：涨跌榜优先于资金流榜，同级红优先绿');
ok(classify('证券', mkMkt(SEC.up), mkCap(null, SEC.out)) === 'up', '涨幅榜 + 净流出榜 → up（涨跌榜优先）');
ok(classify('证券', mkMkt(null, SEC.down), mkCap(SEC.in)) === 'down', '跌幅榜 + 净流入榜 → down（涨跌榜优先）');
ok(classify('证券', mkMkt(SEC.up, SEC.down), mkCap()) === 'up', '涨幅 + 跌幅 → up（同级红优先）');
ok(classify('证券', mkMkt(), mkCap(SEC.in, SEC.out)) === 'up', '净流入 + 净流出 → up（同级红优先）');

section('§3 累计榜单不参与（用户明确「累计榜单不算」）');
ok(classify('证券', { featuredUp: SEC.up, featuredDown: SEC.down }, { fiveDayMaxInflow: SEC.in, fiveDayMaxOutflow: SEC.out }) === '',
  '只给 7日/近5日累计榜数据 → 中性（不误染）');
ok(!/\.featuredUp|\.featuredDown|\.fiveDayMax|\.retail/.test(m[1]), '函数体不读取任何累计榜/散户榜字段');

section('§4 名称归一化与降级');
ok(classify('IT服务', mkMkt([{ name: 'IT服务Ⅱ' }]), mkCap()) === 'up', '榜单项名带罗马数字后缀（IT服务Ⅱ）按归一化名匹配命中');
ok(classify('证券', mkMkt(), mkCap([{ rawName: '证券Ⅰ', name: '' }])) === 'up', 'name 空时用 rawName 归一化匹配');
ok(classify('证券', mkMkt([{ name: '证券' }]), mkCap()) === 'up', 'name 精确命中');
ok(classify('银行', mkMkt(SEC.up), mkCap()) === '', '行业名不同 → 不串染（银行 != 证券）');
ok(classify('', mkMkt(SEC.up), mkCap()) === '', '个股无行业名 → 中性');
ok(classify('  证券  ', mkMkt(SEC.up), mkCap()) === 'up', '行业名含空白 → 归一化后命中');
ok(classify('证券', null, null) === '', '两份缓存都缺失 → 中性不报错');
ok(classify('证券', mkMkt(), mkCap([null, undefined, 3])) === '', '榜单含脏元素 → 跳过不报错');

section('§5 三态数据链路与四个刷新时机');
ok(/refreshIndustryTabRank\(\)\s*\{/.test(app), 'App 定义 refreshIndustryTabRank 方法');
ok(/tab\.classList\.remove\('tab-rank-up', 'tab-rank-down'\)/.test(app), '刷新方法先清除两态，避免残留');
ok(/classList\.add\(tone === 'up' \? 'tab-rank-up' : 'tab-rank-down'\)/.test(app), '按纯函数结果上色');
ok(/const industry = this\.industryData && this\.industryData\.industry;/.test(app), '行业名取 industryData.industry.name（二级行业口径）');
ok((app.match(/this\.refreshIndustryTabRank\(\);/g) || []).length === 4,
  '四个刷新时机各一次（tab 切换 / 行业数据 / 涨跌榜缓存 / 资金榜缓存）');
ok(/if \(tabName === 'industry'\) \{[\s\S]{0,160}this\.refreshIndustryTabRank\(\);/.test(app), '切到行业分析 tab 时刷新');
ok(/this\.industryData = data;[\s\S]{0,220}this\.refreshIndustryTabRank\(\);/.test(app), '行业数据到达后刷新');
ok(/this\.lastMarketData = data;[\s\S]{0,120}this\.refreshIndustryTabRank\(\);/.test(app), '涨跌榜缓存到达后刷新');
ok(/this\.lastCapitalFlow = data;[\s\S]{0,120}this\.refreshIndustryTabRank\(\);/.test(app), '资金榜缓存到达后刷新');
ok(/indTabForReset\.classList\.remove\('tab-rank-up', 'tab-rank-down'\)/.test(app), '换股 renderDashboard 入口清除上一只股票染色');

section('§6 CSS 三态与红绿变量（softDark 主题不引入新色）');
ok(css.includes('.tab[data-tab="industry"].tab-rank-up,'), 'CSS 限定 data-tab="industry"，不波及其他 tab');
ok(css.includes('.tab[data-tab="industry"].tab-rank-up.active { color: var(--red); }'), '选中态仍保持红色');
ok(css.includes('.tab[data-tab="industry"].tab-rank-down.active { color: var(--green); }'), '选中态仍保持绿色');
ok(css.includes('.tab[data-tab="industry"].tab-rank-up:hover,'), 'hover 态保持红色（不被默认 hover 覆盖）');
ok(css.includes('.tab[data-tab="industry"].tab-rank-up.active::after { background: var(--red); }'), '选中下划线红色同色');
ok(css.includes('.tab[data-tab="industry"].tab-rank-down.active::after { background: var(--green); }'), '选中下划线绿色同色');
ok(/\.tab \{[\s\S]{0,320}transition: color 0\.18s/.test(css), '沿用 .tab 现有 color 过渡，未加新动效');
ok(html.includes('<button class="tab" data-tab="industry">行业分析</button>'), 'index.html 行业分析 tab 选择器仍在');

console.log(`\n============================================================\n结果：${pass} 通过 / ${fail} 失败\n============================================================`);
process.exit(fail ? 1 : 0);
