'use strict';
/**
 * 第 18 条 S4：降级埋点与真实切换方向。
 * @test-scope: local —— 仅内存桩，零网络。
 */
const path = require('path');

let pass = 0;
let fail = 0;
function ok(condition, name) {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}
function mockModule(modulePath, exports) {
  require.cache[modulePath] = { id: modulePath, filename: modulePath, loaded: true, exports };
}

async function main() {
  const root = path.join(__dirname, '..');
  const stockDataPath = require.resolve(path.join(root, 'lib', 'stockData.js'));
  const loggerPath = require.resolve(path.join(root, 'lib', 'requestLogger.js'));
  const drillPath = require.resolve(path.join(root, 'lib', 'channelDrill.js'));
  const eventsPath = require.resolve(path.join(root, 'lib', 'channelEvents.js'));
  const axiosPath = require.resolve('axios');
  const degraded = [];
  const noted = [];
  mockModule(loggerPath, { markDegraded: s => degraded.push(s), noteSource: s => noted.push(s) });
  mockModule(drillPath, { isDrill: () => false });
  mockModule(eventsPath, { push: () => {} });

  let klineMeta = { source: '同花顺日K(ths last.js)', triedSources: ['ths'] };
  let intraday = [];
  mockModule(stockDataPath, {
    getDailyBarsWithTurnover: async () => {
      const bars = Array.from({ length: 12 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, turnover: 1, close: 10 }));
      bars.meta = { ...klineMeta };
      return bars;
    },
    getHistoryPeriod: async () => intraday,
    fetchThsHistory: async () => [],
    fetchEastmoneyHistoryMultiHost: async () => [],
    // [R1-2 20261205d] drill 备源已由东财改新浪，channelGateway 顶部会解构这两个符号。
    // 不补的话解构得到 undefined，drill 分支一调用就 TypeError（桩不全导致的假红）。
    detectMarket: () => ({ tencentCode: 'sh601318' }),
    fetchSinaKline60m: async () => Array.from({ length: 6 }, (_, i) => ({ date: `2026-12-04 10:0${i}`, close: 10, volume: 100 })),
  });
  const gateway = require(path.join(root, 'lib', 'channelGateway.js'));

  console.log('[S4] 日K主链与真实 attempted sources');
  let r = await gateway.getKline('601318', 60, { useCache: false });
  ok(r.usedChannel === 'ths' && r.fallbacks.length === 0, '同花顺首选命中 fallbacks=[]');
  ok(degraded.length === 0, '同花顺命中不记东财降级');
  r = await gateway.getKline('601318', 60, { useCache: false });
  ok(degraded.length === 0, '重复主链请求东财降级计数仍不增长');

  klineMeta = { source: '东财K线(push2)', triedSources: ['ths', 'tencent', 'eastmoney'] };
  r = await gateway.getKline('601318', 60, { useCache: false });
  ok(r.usedChannel === 'eastmoney', '本例实际落东财');
  ok(JSON.stringify(r.fallbacks) === JSON.stringify(['ths', 'tencent']), 'fallbacks 等于已尝试但未选中的源');
  ok(JSON.stringify(degraded) === JSON.stringify(['eastmoney']), '只有实际落东财才记 eastmoney 降级');

  console.log('\n[S4] 60m 网关 fallbacks');
  intraday = Array.from({ length: 6 }, (_, i) => ({ date: `2026-12-04 10:0${i}`, close: 10, volume: 100 }));
  // [R1-2 20261205d] 60m 链已摘东财（A1 后 KLINE_CHAINS.intraday60m = DAILY_CHAIN.slice(1) = 腾讯→新浪），
  // 故 fallbacks 只剩腾讯。原断言「tencent+eastmoney」是换源前的旧链。
  intraday.meta = { source: '新浪60m(quotes_service)', volumeUnit: '手', triedSources: ['tencent', 'sina'] };
  r = await gateway.getIntraday('601318', 60);
  ok(r.usedChannel === 'sina', '识别实际新浪 60m 来源');
  ok(JSON.stringify(r.fallbacks) === JSON.stringify(['tencent']), '60m fallbacks 记录真实已尝试源（仅腾讯）');

  console.log('\n[S4] 60m 内层 owner：腾讯→新浪记腾讯失败（东财已出链）');
  const calls = [];
  const axiosStub = {
    get: async url => {
      const u = String(url);
      calls.push(u);
      if (/ifzq\.gtimg\.cn/.test(u)) throw new Error('mock tencent failed');
      // 哨兵：东财已不在 60m 链上。若仍被请求，说明链没摘干净 —— 直接抛错并让下方断言判红
      if (/eastmoney\.com/.test(u)) throw new Error('哨兵：东财不应出现在 60m 链');
      if (/money\.finance\.sina\.com\.cn/.test(u)) {
        return { data: Array.from({ length: 6 }, (_, i) => ({
          day: `2026-12-04 10:0${i}:00`, open: '10', close: '10', high: '10.1', low: '9.9', volume: '10000',
        })) };
      }
      throw new Error('undeclared endpoint');
    },
  };
  mockModule(axiosPath, axiosStub);
  delete require.cache[stockDataPath];
  const actualStockData = require(stockDataPath);
  degraded.length = 0;
  const bars = await actualStockData.getHistoryPeriod('601318', '60m', 60);
  ok(calls.some(u => /ifzq\.gtimg\.cn/.test(u))
    && calls.some(u => /money\.finance\.sina\.com\.cn/.test(u))
    && !calls.some(u => /eastmoney\.com/.test(u)),
    '真实执行腾讯→新浪，全程零东财请求');
  ok(bars.meta && bars.meta.volumeUnit === '手', '新浪既有归一出口 volumeUnit=手，本链未新增换算');
  ok(bars.length === 6 && bars[0].volume === 100, '新浪原始 10000 股由既有函数归一为 100 手');
  ok(bars.meta.dataGaps.some(g => g.includes('原始成交量为股') && g.includes('未新增换算')),
    '新浪与腾讯原始单位差异已写入 dataGaps');
  // markDegraded(chain[indexOf(source)-1])：落新浪时 index=1 → 记 chain[0]='tencent'
  ok(JSON.stringify(degraded) === JSON.stringify(['tencent']), `腾讯→新浪只记实际失败源 tencent（${degraded.join(',')}）`);
  ok(JSON.stringify(bars.meta.triedSources) === JSON.stringify(['tencent', 'sina']), '内层 triedSources 与真实调用一致（无东财）');

  console.log('\n[S4] drill 备源改新浪（R1-2 裁决：不再演练已死的东财）');
  {
    // 裁决记录：drill 原直打 fetchEastmoneyHistoryMultiHost，而东财 push2 族已被路径级封锁，
    // 演练永远拿空数组 → 只留下「drill 失败」噪声，证明不了降级链可用。改为跳过腾讯直取新浪。
    const rd = await gateway.getIntraday('601318', 60, { drill: true });
    ok(rd.drill === true, 'drill 标记透传');
    ok(rd.usedChannel === 'sina', `drill 停腾讯直取新浪（实际 ${rd.usedChannel}）`);
    ok(JSON.stringify(rd.fallbacks) === JSON.stringify(['tencent']), 'drill fallbacks 只含被跳过的腾讯');
    ok(Array.isArray(rd.data) && rd.data.length === 6, 'drill 取到新浪 6 根 60m');
  }
}

main().catch(e => { fail += 1; console.error(e && e.stack || e); }).finally(() => {
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
});
