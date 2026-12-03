#!/usr/bin/env node
/**
 * test_etf_trend_autoscale.js — [20261125c] ETF 趋势图「图例切换 → 纵轴自适应」守卫（零网络）
 *
 * 用户裁决（任务卡 #049，2026-11-25）：
 *   持仓/现金两线量级悬殊（约 99% vs 0.7%），点图例只留一条时纵轴应贴合该线数据范围，
 *   方便看波动；外扩幅度沿用建图时的 0.5 个百分点；两线都可见时与旧算法等价、视图零变化。
 *   全项目同类图表已排查：只有本图把 y 轴按两线合并写死，其余图用默认自适应或双轴，不在范围内。
 *
 * 验证方式：从 etfFlowPage.js 抽取标记块内的**真实函数**在 vm 沙箱执行，非重写副本；
 *   再静态断言图例回调、局部 setOption、双线初始范围复用、无副作用。
 * 运行： node scripts/test_etf_trend_autoscale.js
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

const src = read('public/js/etfFlowPage.js');

// ---- 抽取真实函数（标记块）----
const m = src.match(/\/\/ === ETF_TREND_AXIS_BEGIN ===([\s\S]*?)\/\/ === ETF_TREND_AXIS_END ===/);
ok(!!m, 'etfFlowPage.js 存在 ETF_TREND_AXIS 标记块');
if (!m) { console.log(`\n结果：${pass} 通过 / ${fail} 失败`); process.exit(1); }
const ctx = {};
vm.createContext(ctx);
vm.runInContext(m[1] + '\nthis.range = etfTrendAxisRange;', ctx);
const range = ctx.range;

// 真实量级夹具：持仓 ~98.6~99.3，现金 ~0.7~1.4（两线恒和 100%）
const STOCK = [99.3, 99.1, 98.9, 98.6, 98.8, 99.0];
const CASH = [0.7, 0.9, 1.1, 1.4, 1.2, 1.0];
const BOTH = { '持仓比例': true, '现金比例': true };
const ONLY_STOCK = { '持仓比例': true, '现金比例': false };
const ONLY_CASH = { '持仓比例': false, '现金比例': true };
const NONE = { '持仓比例': false, '现金比例': false };

section('§1 双线可见 = 旧算法等价（默认视图零变化）');
const both = range(STOCK, CASH, BOTH);
const all = STOCK.concat(CASH);
ok(both && both.min === Math.floor(Math.min(...all) - 0.5) && both.max === Math.ceil(Math.max(...all) + 0.5),
  '两线可见时 min/max 与旧 stock.concat(cash) 算法一致');
ok(range(STOCK, CASH, null).max === both.max && range(STOCK, CASH, null).min === both.min,
  'selected 缺省（null）等价于两线可见');
ok(range(STOCK, CASH, { '持仓比例': true }).max === both.max,
  'selected 只给其中一条（缺省视为可见）仍按两线算');

section('§2 单线可见 = 贴合该线数据范围（波动优先）');
const rs = range(STOCK, CASH, ONLY_STOCK);
ok(rs && rs.min === 98 && rs.max === 100, '只留持仓线 → 范围 98~100（而非 0~100）');
const rc = range(STOCK, CASH, ONLY_CASH);
ok(rc && rc.min === 0 && rc.max === 2, '只留现金线 → 范围 0~2（而非 0~100）');
ok(rs.max - rs.min < both.max - both.min && rc.max - rc.min < both.max - both.min,
  '单线范围明显窄于双线范围（趋势不再被压平）');

section('§3 边界与降级');
ok(range(STOCK, CASH, NONE) === null, '两条都隐藏 → null（调用方保持上次范围）');
ok(range([], [], BOTH) === null, '两序列都空 → null，不产生 -Infinity/Infinity');
ok(range([null, undefined, 'x', NaN, 99], [], BOTH).min === 98, '脏值被过滤，只用有限数值');
ok(range(null, null, BOTH) === null, '两序列都缺失 → null 不报错');
ok(range([99], [1], ONLY_CASH).min === 0 && range([99], [1], ONLY_CASH).max === 2,
  '隐藏的序列即使有值也不参与范围计算');
ok(range([99.2], [0.8], ONLY_STOCK).min === 98 && range([99.2], [0.8], ONLY_STOCK).max === 100,
  '单点数据外扩后仍floor/ceil成整数端点');

section('§4 建图与回调接线（局部更新，无副作用）');
ok(/const initialRange = etfTrendAxisRange\(stock, cash, null\);/.test(src), '建图时复用纯函数算初始范围');
ok(/const lo = initialRange \? initialRange\.min : 0;/.test(src) && /const hi = initialRange \? initialRange\.max : 100;/.test(src),
  '纯函数返回 null 时建图回退 0~100（不崩）');
ok(/yAxis: \{\s*type: 'value', min: lo, max: hi,/.test(src), '初始 yAxis 仍用 lo/hi 写死（双线视图不变）');
ok(/trendChart\.on\('legendselectchanged', \(params\) => \{/.test(src), '注册 legendselectchanged 回调');
ok(/etfTrendAxisRange\(stock, cash, params && params\.selected\)/.test(src), '回调把 ECharts selected 映射传给纯函数');
ok(/if \(!range\) return;/.test(src), '回调对 null 范围直接返回，保持上次范围');
ok(/trendChart\.setOption\(\{ yAxis: \{ min: range\.min, max: range\.max \} \}\);/.test(src),
  '回调只 setOption yAxis.min/max，不重设 series/data/legend');
ok(/if \(!trendChart\) return;/.test(src), '回调保护实例已 dispose 的情况');

section('§5 范围隔离与版本戳');
ok((src.match(/etfTrendAxisRange\(/g) || []).length === 3, '纯函数仅三处（定义 + 建图/回调两次调用），无散落重算');
ok(!/legendselectchanged/.test(read('public/js/charts.js')) && !/legendselectchanged/.test(read('public/js/deepCharts.js')),
  '未给其他图表误加同类监听（排查结论：只有本图是同类）');
const html = read('public/etf-flow.html');
ok(/v=2026[0-9]{4}[a-z]/.test(html), 'ETF 页面缓存戳在场');

console.log(`\n============================================================\n结果：${pass} 通过 / ${fail} 失败\n============================================================`);
process.exit(fail ? 1 : 0);
