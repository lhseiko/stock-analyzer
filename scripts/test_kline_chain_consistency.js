'use strict';
/**
 * 第 18 条 S2/S3：五链登记与量能改序行为回归。
 * @test-scope: local —— stockData / 公告适配器均为内存桩，零网络、零业务 AI。
 */
const assert = require('assert');
const path = require('path');
const { KLINE_CHAINS } = require('../lib/klineChain');
const { asOfTradingDate, previousTradingDay } = require('../lib/cnTradingCalendar');
const VE = require('../lib/volumeEngine');

let pass = 0;
let fail = 0;
function ok(condition, name) {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}
function fixture(lastDate, volume) {
  return Array.from({ length: 60 }, (_, i) => ({
    date: i === 59 ? lastDate : `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
    open: 10, high: 10.3, low: 9.7, close: 10 + i / 100,
    volume, amount: 1000000, turnover: 0.5,
  }));
}

async function main() {
  console.log('[S2] 五链顺序唯一登记');
  ok(JSON.stringify(KLINE_CHAINS.history) === JSON.stringify(['ths', 'tencent', 'sina']), 'getHistory 链');
  ok(JSON.stringify(KLINE_CHAINS.turnover) === JSON.stringify(['ths', 'tencent', 'sina']), '带换手日K链');
  ok(JSON.stringify(KLINE_CHAINS.volume) === JSON.stringify(['ths', 'tencent', 'sina']), '量能日K链');
  ok(JSON.stringify(KLINE_CHAINS.deep) === JSON.stringify(['sina', 'tencent']), '长历史保新浪优先');
  ok(JSON.stringify(KLINE_CHAINS.intraday60m) === JSON.stringify(['tencent', 'sina']), '60m 腾讯→新浪');

  const stockDataPath = require.resolve('../lib/stockData');
  const scraperPath = require.resolve('../lib/cnscraperAdapter');
  const originalStockData = require.cache[stockDataPath];
  const originalScraper = require.cache[scraperPath];
  const latest = asOfTradingDate();
  const previous = previousTradingDay(latest);
  const state = { thsDate: latest, calls: [] };
  const mockStockData = {
    detectMarket: () => ({ market: 'CN', tencentCode: 'sh601318' }),
    fetchTencentMinutes: async () => null,
    getHistoryDeep: async () => [],
    fetchThsHistory: async () => { state.calls.push('ths'); return fixture(state.thsDate, 1000000); },
    fetchTencentHistory: async () => { state.calls.push('tencent'); return fixture(latest, 10000); },
    fetchEastmoneyHistoryMultiHost: async () => { state.calls.push('eastmoney'); return fixture(latest, 10000); },
    // [第22条 20261205d] volume 链第三级改为 sina，桩必须一并提供，否则解构得到 undefined
    fetchSinaHistory: async () => { state.calls.push('sina'); return fixture(latest, 10000); },
  };
  require.cache[stockDataPath] = { id: stockDataPath, filename: stockDataPath, loaded: true, exports: mockStockData };
  require.cache[scraperPath] = { id: scraperPath, filename: scraperPath, loaded: true, exports: { searchAnnouncementsByCode: async () => ({ ok: true, items: [] }) } };

  try {
    console.log('\n[S3] 同花顺新鲜：首选且单位=股');
    state.thsDate = latest;
    state.calls = [];
    const ths = await VE.analyzeVolume('601318', '中国平安', {});
    ok(ths.barsSource === 'ths', `analyzeVolume barsSource=ths（实际 ${ths.barsSource}）`);
    ok(ths.volumeUnit === '股', `volumeUnit=股（实际 ${ths.volumeUnit}）`);
    ok(state.calls.join(',') === 'ths', `新鲜首源命中后不再请求后续源（${state.calls.join(',')}）`);
    ok(ths.bars[ths.bars.length - 1].close === 10.59, '同日 close 保持输入值');

    console.log('\n[S3] 同花顺落后：落腾讯且单位=手');
    state.thsDate = previous;
    state.calls = [];
    const tencent = await VE.analyzeVolume('601318', '中国平安', {});
    ok(tencent.barsSource === 'tencent', `同花顺落后时 barsSource=tencent（实际 ${tencent.barsSource}）`);
    ok(tencent.volumeUnit === '手', `腾讯 volumeUnit=手（实际 ${tencent.volumeUnit}）`);
    ok(state.calls.join(',') === 'ths,tencent', `调用顺序确为 ths→tencent（${state.calls.join(',')}）`);
    assert.strictEqual(tencent.bars[tencent.bars.length - 1].close, 10.59);
    pass += 1;
    console.log('  ✓ 切源不改变同日 close');
  } finally {
    if (originalStockData) require.cache[stockDataPath] = originalStockData;
    else delete require.cache[stockDataPath];
    if (originalScraper) require.cache[scraperPath] = originalScraper;
    else delete require.cache[scraperPath];
  }
}

main().catch(e => { fail += 1; console.error(e && e.stack || e); }).finally(() => {
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
});
