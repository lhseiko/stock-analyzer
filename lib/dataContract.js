'use strict';
/**
 * lib/dataContract.js — 口径登记处（第 10 条 2-1 · 20261203d）
 * ============================================================
 * 每个指标登记**唯一权威函数**（文件:行号）与禁用口径列表。
 * 目的：消除「同一指标两套口径」静默误导（同第 14 条形态）。
 * 硬约束：
 *   1. 每个指标只能有一个 authority；新增口径须在此登记并注明废弃旧口径；
 *   2. 禁用口径不得出现在测试断言中（由 test_data_contract.js 静态扫描）；
 *   3. 本登记必须被至少一个测试引用（防文档垃圾，挂 quick）。
 */
const REGISTRY = Object.freeze({
  ratio20: {
    desc: '当日成交量 ÷ 前 20 日均量（不含当日）',
    authority: 'lib/volumeEngine.js:276', // avg20 = avgOf(20); ratio20 = volToday / avg20
    unit: '倍',
    forbidden: ['÷60 日均量', '60日均量'],
  },
  changePct: {
    desc: '当日涨跌幅（%），来源实时 quote.changePct',
    authority: 'lib/capitalFlow.js:1042', // quote.changePct
    unit: '%',
    forbidden: ['(close-prevClose)/prevClose*100'],
  },
  moneyFlowSource: {
    desc: '资金流来源标记：api=东财披露 / estimated=量价估算',
    authority: 'lib/capitalFlow.js:1006', // let flowSource = 'api' / 'estimated'
    unit: 'enum',
    forbidden: ['混用 api 与 estimated 进入同一计算'],
  },
  dailyKlineChain: {
    desc: '日K取数链：同花顺 → 腾讯 → 东财 → 新浪；并列选源同序',
    authority: 'lib/klineChain.js:7',
    unit: 'enum',
    forbidden: ['东财>同花顺>腾讯', 'lastDate === todayStr'],
  },
});

function get(name) { return REGISTRY[name] || null; }
function authorityOf(name) { const r = REGISTRY[name]; return r ? r.authority : null; }
function isForbidden(name, caliber) {
  const r = REGISTRY[name];
  return r ? r.forbidden.some(f => String(caliber).includes(f)) : false;
}
function list() { return Object.keys(REGISTRY); }

module.exports = { REGISTRY, get, authorityOf, isForbidden, list };
