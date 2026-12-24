/**
 * scripts/test_daily_bar_field_backfill.js — 前日成交额缺口修复守卫（零网络、零业务 AI）
 * ------------------------------------------------------------------------------
 * 背景：2026-12-21 同花顺部分个股日K停在 12-18，选源按末根最新选中腾讯 12-21；
 * 腾讯日K无 amount/turnover，导致“前一交易日成交额缺失”。
 * 修复：getDailyBarsWithTurnover 选源后按日期从其他候选补齐缺失的 amount/turnover。
 *
 * 覆盖：
 *   [1] 跨源只补缺失字段，不覆盖已选源正值，不拷贝 volume，并记录来源标记与统计
 *   [2] 同一字段多候选时，按候选顺序取第一个有效值（与取数链顺序一致）
 *   [3] 生产接线：getDailyBarsWithTurnover 的 attachChoice 必须调用纯函数
 *   [4] 缺口文案：不得再误写“东财历史K线无”，需带已尝试源
 *   [5] 第119条 A4+：资金链路静态接线守卫 + 行为 fixture ①–⑦（零网络）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const sd = require(path.join(ROOT, 'lib', 'stockData.js'));

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}

console.log('\n[1] 跨源只补缺失字段');
{
  const chosen = [
    { date: '2026-12-18', close: 53.69, volume: 100, amount: 0, turnover: 0 },
    { date: '2026-12-21', close: 53.81, volume: 120, amount: 0, turnover: 0 },
  ];
  const ths = [
    { date: '2026-12-18', close: 53.69, volume: 44573733, amount: 2390127800, turnover: 0.418 },
    { date: '2026-12-21', close: 53.81, volume: 39065067, amount: 258117750, turnover: 0.778 },
  ];
  const stats = sd._mergeDailyBarFields(chosen, [
    { source: 'ths', bars: ths },
    { source: 'tencent', bars: chosen },
  ], 'tencent');
  ok(chosen[0].amount === 2390127800 && chosen[0].amountFrom === 'ths', '12-18 成交额从同花顺补齐并标记来源');
  ok(chosen[0].turnover === 0.418 && chosen[0].turnoverFrom === 'ths', '12-18 换手率从同花顺补齐并标记来源');
  ok(chosen[0].volume === 100, '不拷贝 volume（避免股/手单位混用）');
  ok(chosen[1].amount === 258117750 && chosen[1].turnover === 0.778, '12-21 缺失字段同样补齐');
  ok(stats.amount === 2 && stats.turnover === 2, '返回补齐统计 amount=2/turnover=2');
  ok(ths[0].amount === 2390127800 && !('amountFrom' in ths[0]), '不修改供体 bar 本身');
}

console.log('\n[2] 不覆盖已有正值 / 按候选顺序取首个有效值');
{
  const chosen = [{ date: '2026-12-18', amount: 123, turnover: 0 }];
  const donorA = [{ date: '2026-12-18', amount: 999, turnover: 0.5 }];
  const donorB = [{ date: '2026-12-18', amount: 888, turnover: 0.9 }];
  const stats = sd._mergeDailyBarFields(chosen, [
    { source: 'ths', bars: donorA },
    { source: 'sina', bars: donorB },
    { source: 'tencent', bars: chosen },
  ], 'tencent');
  ok(chosen[0].amount === 123 && !chosen[0].amountFrom, '已选源 amount 已有正值 → 不覆盖');
  ok(chosen[0].turnover === 0.5 && chosen[0].turnoverFrom === 'ths', '缺失 turnover 取链序更靠前的 ths 供体');
  ok(stats.amount === 0 && stats.turnover === 1, '统计只计实际补齐字段');
  const empty = sd._mergeDailyBarFields(null, [], 'tencent');
  ok(empty.amount === 0 && empty.turnover === 0, '空输入安全返回零统计');
}

console.log('\n[3] 生产接线与文案守卫');
{
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'stockData.js'), 'utf8');
  const start = src.indexOf('async function getDailyBarsWithTurnover');
  const end = src.indexOf('async function getHistory(', start);
  const body = start >= 0 && end > start ? src.slice(start, end) : '';
  ok(body.includes('_mergeDailyBarFields(bars, collected, chosen.source)'),
    'getDailyBarsWithTurnover 的 attachChoice 已调用跨源补齐');
  ok(body.includes('bars.meta.fieldBackfill = filled'),
    '补齐结果写入 meta.fieldBackfill 供诊断');

  const review = fs.readFileSync(path.join(ROOT, 'lib', 'stockReview.js'), 'utf8');
  ok(!review.includes('东财历史K线无'), '缺口文案不再误写“东财历史K线无”');
  ok(review.includes('已尝试 ') && review.includes('meta.triedSources'),
    '缺口文案带出已尝试的日K源');

  const KC = require(path.join(ROOT, 'lib', 'klineChain.js'));
  const mk = (lastDate) => Array.from({ length: 12 }, (_, i) => ({
    date: i === 11 ? lastDate : '2026-12-01', close: 10, volume: 100,
  }));
  const picked = KC.pickDailyBars([
    { source: 'ths', bars: mk('2026-12-18') },
    { source: 'tencent', bars: mk('2026-12-21') },
  ], { now: '2026-12-21' });
  ok(picked && picked.source === 'tencent' && /落后 1 个交易日/.test(picked.gap || ''),
    '选源取最新腾讯时仍记录备选同花顺落后 1 个交易日');
  ok(picked && !/量能结论基于 2026-12-18/.test(picked.gap || ''),
    '备选源落后文案不再误称“量能结论基于旧日期”');
}

console.log('\n[4] 实时行情终值覆写后清除估算标记（第119条）');
{
  const { _reconcileTodayBar } = require(path.join(ROOT, 'lib', 'volumeEngine.js'));
  const bars = [{
    date: '2026-12-21', open: 53.5, high: 54, low: 53.2, close: 53.81,
    volume: 39065067, amount: 999, turnover: 0.5,
    amountEstimated: true, turnoverEstimated: true, amountBasis: 'qfq_close',
  }];
  const quote = {
    date: '2026-12-21', price: 54.0, open: 53.5, high: 54, low: 53.2,
    volume: 40000000, amount: 2038000000, turnoverRate: 0.35,
  };
  const r = _reconcileTodayBar(bars, quote, 'local-daily-bars', '2026-12-21');
  ok(r.note === 'overwritten', 'local-daily-bars 末根被实时行情覆写并返回 overwritten');
  ok(bars[0].amount === 2038000000 && bars[0].turnover === 0.35,
    '真实成交额/换手率写入末根');
  ok(bars[0].amountEstimated === false && bars[0].turnoverEstimated === false,
    '真实终值写入后清除 amountEstimated/turnoverEstimated');
  ok(!('amountBasis' in bars[0]) && !('turnoverBasis' in bars[0]),
    '清除推算依据字段，investigation 不再误报「末根未定稿」');

  const barsTencent = [{ date: '2026-12-21', close: 10, volume: 100, amount: 0, turnover: 0, amountEstimated: true, turnoverEstimated: true }];
  _reconcileTodayBar(barsTencent, { date: '2026-12-21', price: 10, volume: 10000, amount: 1e6, turnoverRate: 0.2 }, 'tencent', '2026-12-21');
  ok(barsTencent[0].amountEstimated === true && barsTencent[0].turnoverEstimated === false,
    'tencent 通道不写 amount 时保留成交额估算标记；换手率有真实 quote 可清除');
}

(async () => {
  console.log('\n[5] 资金链路静态接线守卫 + A4+ 行为 fixture ①–⑦（第119条）');
  {
    // ---- 原有静态接线守卫（保留） ----
    const review = fs.readFileSync(path.join(ROOT, 'lib', 'stockReview.js'), 'utf8');
    ok(review.includes('circulationValue: (Number(q.circulationValue) > 0'),
      'getQuoteData 透传流通市值给 capitalFlow');
    ok(review.includes('amount: (Number(q.amount) > 0'),
      'getQuoteData 透传原始成交额（元）给 capitalFlow');
    const cf = fs.readFileSync(path.join(ROOT, 'lib', 'capitalFlow.js'), 'utf8');
    ok(cf.includes('history: viHistory'),
      'computeCapitalConclusion 使用量能引擎同源日K（含成交额）');
    ok(cf.includes("quote.amountYi * 1e8"),
      'quote.amount 缺失时兼容 amountYi 换算为元');
    ok(!cf.includes('capRaw < 100 ? capRaw * 1e4'),
      '流通市值不再按 <100×1e4 误放大（小盘股本就是亿元）');
    const kcSrc = fs.readFileSync(path.join(ROOT, 'lib', 'klineChain.js'), 'utf8');
    const appendedIdx = kcSrc.indexOf('if (appended)');
    const fillIdx = kcSrc.indexOf('_backfillThsFields(merged, authority)');
    ok(fillIdx > 0 && (appendedIdx < 0 || fillIdx < appendedIdx || !/\{[\s\S]*?if \(appended\)[\s\S]*?_backfillThsFields/.test(kcSrc)),
      '本地日K候选即使未追加远端新 bar，也会用权威段补齐零值字段');

    // ---- 共用离线 stub 工具（不联网、不改业务文件） ----
    const requirePath = (...p) => require(path.join(ROOT, 'lib', ...p));
    function withStubModule(relPath, fakeExports, fn) {
      const filename = require.resolve(path.join(ROOT, 'lib', relPath));
      const prev = require.cache[filename];
      require.cache[filename] = { id: filename, filename, loaded: true, exports: fakeExports };
      try { return fn(); } finally {
        if (prev) require.cache[filename] = prev; else delete require.cache[filename];
      }
    }
    function localBarFixture(lastPatch) {
      const arr = [];
      const d = new Date(Date.UTC(2026, 10, 16)); // 2026-11-16（周一）
      while (arr.length < 24) {
        if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) {
          arr.push({
            date: d.toISOString().slice(0, 10),
            open: 10, high: 10.5, low: 9.5, close: 10,
            volume: 1000000, amount: 10000000, turnover: 1.0,
          });
        }
        d.setUTCDate(d.getUTCDate() + 1);
      }
      arr.push(Object.assign({
        date: '2026-12-21', open: 10, high: 10.5, low: 9.5, close: 10,
        volume: 1200000, amount: 0, turnover: 0,
      }, lastPatch || {}));
      return arr;
    }
    function withLocalBars(local, fn) {
      const dailyBars = requirePath('dailyBars.js');
      const orig = dailyBars.readBars;
      dailyBars.readBars = () => local;
      try { return fn(); } finally { dailyBars.readBars = orig; }
    }

    const capitalFlow = requirePath('capitalFlow.js');
    const { computeCapitalConclusion } = capitalFlow;
    const { _reconcileTodayBar } = requirePath('volumeEngine.js');
    const { _localCandidate, LOCAL_SOURCE } = requirePath('klineChain.js');

    // ① 旧 capRaw 单位逻辑改回会红：analyzeCapitalFlow 行为 fixture（全离线 stub）
    {
      const axios = require('axios');
      const origAxiosGet = axios.get;
      const volumeEngine = requirePath('volumeEngine.js');
      const origAnalyzeVolume = volumeEngine.analyzeVolume;
      axios.get = async () => { throw new Error('offline-test-stub'); };
      volumeEngine.analyzeVolume = async () => null;
      const fakeLedger = {
        upsertDay() {},
        getDaysMerged() { return []; },
        getExternalCoverage() { return { days: 0, hasMain: false, firstDate: null, lastDate: null, lastSource: null, approxDays: 0 }; },
        sourceLabel() { return ''; },
      };
      const fakeGateway = { async getTurnoverSeries() { return { data: [], usedChannel: 'none', fallbacks: [] }; } };
      const fakeSnap = { async getPriceActionSnapshot() { return null; } };
      const fakeHint = { deriveLevelHints() { return null; } };
      try {
        await withStubModule('capitalFlowLedger.js', fakeLedger, async () => {
          await withStubModule('channelGateway.js', fakeGateway, async () => {
            await withStubModule('priceActionHub.js', fakeSnap, async () => {
              await withStubModule('zoneLevelsHint.js', fakeHint, async () => {
                const hist = localBarFixture().map(b => ({ ...b }));
                const quote = {
                  price: 10, date: '2026-12-21', open: 10, high: 10.5, low: 9.5,
                  prevClose: 9.9, changePct: 1.01, volume: 1000000, amount: 10000000,
                  turnover: 1.0, circulationValue: 34.47, totalValue: 50.1,
                };
                const out = await capitalFlow.analyzeCapitalFlow('000783', '测试股', quote, hist, {});
                ok(out && out.floatMarketCapYi === 34.47 && out.floatMarketCapYi !== 344700,
                  '① 小盘流通市值 34.47 亿不再被 <100×1e4 放大为 344700（旧单位逻辑改回会红）');
              });
            });
          });
        });
      } finally {
        axios.get = origAxiosGet;
        volumeEngine.analyzeVolume = origAnalyzeVolume;
      }
    }

    // ② viHistory 空/错传（零值）资金结论不符合契约：有效 history 才计强度分
    {
      const validHist = Array.from({ length: 5 }, (_, i) => ({
        date: '2026-12-' + String(15 + i).padStart(2, '0'),
        close: 10, volume: 1000000, amount: 10e8, turnover: 1.0,
      }));
      const zeroHist = validHist.map(b => ({ ...b, amount: 0 }));
      const base = {
        volumeIndicators: { volumePrice: { signal: '量价平稳', heatLevel: '量能平稳' }, indicators: {} },
        moneyFlow: {
          source: 'sina-ledger',
          summary: { summary: { '5d': { mainNet: 5 }, '20d': { mainNet: 1 } }, asOf: '2026-12-19' },
        },
        marginTrading: {},
        floatMarketCapYi: 100,
        quoteAmount: null,
        changePct: 0,
        ratio20: 1,
        dayFinal: false,
      };
      const good = computeCapitalConclusion({ ...base, history: validHist });
      const goodBd = (good.scoreBreakdown || []).find(x => x.key === 'net5d') || {};
      const goodDig = ((good.digest && good.digest.items) || []).find(x => x.key === 'net5d') || {};
      ok(goodBd.score === 2 && /\+5\.00亿（10\.00%）/.test(goodDig.raw || '') && !goodDig.missing,
        '② 有效 viHistory（近5日累计成交额 50 亿）→ net5d 强度分 +2、占比 10.00%');
      const empty = computeCapitalConclusion({ ...base, history: [] });
      const emptyBd = (empty.scoreBreakdown || []).find(x => x.key === 'net5d') || {};
      const emptyDig = ((empty.digest && empty.digest.items) || []).find(x => x.key === 'net5d') || {};
      ok(emptyBd.score === 0 && /成交额缺失/.test(emptyBd.note || '') && emptyDig.missing === true,
        '② viHistory 为空 → 资金结论如实报成交额缺失，不得编造强度分');
      const wrong = computeCapitalConclusion({ ...base, history: zeroHist });
      const wrongBd = (wrong.scoreBreakdown || []).find(x => x.key === 'net5d') || {};
      const wrongDig = ((wrong.digest && wrong.digest.items) || []).find(x => x.key === 'net5d') || {};
      ok(wrongBd.score === 0 && /成交额缺失/.test(wrongBd.note || '') && wrongDig.missing === true,
        '② viHistory 错传为零值 amount（腾讯无成交额）→ 同样按缺失降级并符合契约');
    }

    // ③ 有 remoteBest 且本地 amount/turnover 为零 → 权威段回填正确
    {
      const local = localBarFixture();
      const remote = [{ source: 'ths', bars: [
        { date: '2026-12-22', close: 10.5, volume: 500000, amount: 5250000, turnover: 0.5 },
      ] }];
      const cand = withLocalBars(local, () => _localCandidate('000783', remote));
      const zeroRow = cand && cand.bars.find(b => b.date === '2026-12-21');
      const appended = cand && cand.bars.find(b => b.date === '2026-12-22');
      ok(cand && cand.source === LOCAL_SOURCE && cand.appendedBars === 1,
        '③ 存在 remoteBest 时本地候选成立并追加 1 根远端新 bar');
      ok(zeroRow && zeroRow.amount === 12000000 && zeroRow.amountEstimated === true && zeroRow.turnover === 1.2 && zeroRow.turnoverEstimated === true,
        '③ 本地零值行按权威段回填 amount/turnover 并打估算标记（12000000 / 1.2%）');
      ok(appended && appended.amount === 5250000 && appended.turnover === 0.5
        && !appended.amountEstimated && !appended.turnoverEstimated,
        '③ 追加的远端新 bar 保留真实 amount/turnover，不被估算覆盖');
    }

    // ④ 本地正值不被覆盖
    {
      const local = localBarFixture({ amount: 9999999, turnover: 2.22 });
      const remote = [{ source: 'ths', bars: [
        { date: '2026-12-21', close: 10.5, volume: 500000, amount: 5250000, turnover: 0.5 },
      ] }];
      const cand = withLocalBars(local, () => _localCandidate('000783', remote));
      const last = cand && cand.bars[cand.bars.length - 1];
      ok(last && last.amount === 9999999 && last.turnover === 2.22,
        '④ 本地末根已有正值 amount/turnover → 权威段不覆盖');
      ok(last && !last.amountEstimated && !last.turnoverEstimated,
        '④ 未被改写时不产生估算标记');
    }

    // ⑤ 无 remoteBest → 不回填（M4b 边界）
    {
      const local = localBarFixture();
      const cand = withLocalBars(local, () => _localCandidate('000783', []));
      const zeroRow = cand && cand.bars.find(b => b.date === '2026-12-21');
      ok(cand && cand.source === LOCAL_SOURCE && cand.appendedBars === 0,
        '⑤ 无 remoteBest 时仍返回本地候选，但不追加远端 bar');
      ok(zeroRow && zeroRow.amount === 0 && zeroRow.turnover === 0
        && !zeroRow.amountEstimated && !zeroRow.turnoverEstimated,
        '⑤ 无 remoteBest 时不回填，零值行保持为零且不伪造估算标记');
    }

    // ⑥ volumeEngine 真值清对应估算标记、无真值不清
    {
      const realBars = [{
        date: '2026-12-21', open: 10, high: 10.2, low: 9.9, close: 10.1,
        volume: 1000000, amount: 10100000, turnover: 1.0,
        amountEstimated: true, turnoverEstimated: true,
        amountBasis: 'qfq_close', turnoverBasis: 'float',
      }];
      _reconcileTodayBar(realBars, {
        date: '2026-12-21', price: 10.1, open: 10, high: 10.2, low: 9.9,
        volume: 1000000, amount: 10200000, turnoverRate: 0.9,
      }, 'local-daily-bars', '2026-12-21');
      ok(realBars[0].amountEstimated === false && !('amountBasis' in realBars[0])
        && realBars[0].turnoverEstimated === false && !('turnoverBasis' in realBars[0]),
      '⑥ 真实 amount 与 turnover 到达 → 分别清除估算标记及 basis');

      const noRealBars = [{
        date: '2026-12-21', open: 10, high: 10.2, low: 9.9, close: 10.1,
        volume: 1000000, amount: 10100000, turnover: 1.0,
        amountEstimated: true, turnoverEstimated: true,
        amountBasis: 'qfq_close', turnoverBasis: 'float',
      }];
      _reconcileTodayBar(noRealBars, {
        date: '2026-12-21', price: 10.1, open: 10, high: 10.2, low: 9.9,
        volume: 1000000,
      }, 'local-daily-bars', '2026-12-21');
      ok(noRealBars[0].amountEstimated === true && noRealBars[0].amountBasis === 'qfq_close'
        && noRealBars[0].turnoverEstimated === true && noRealBars[0].turnoverBasis === 'float',
      '⑥ 无真实 amount/turnover → 对应估算标记与 basis 均不清');

      const tencentBars = [{
        date: '2026-12-21', open: 10, high: 10.2, low: 9.9, close: 10.1,
        volume: 1000, amount: 10100000, turnover: 1.0,
        amountEstimated: true, turnoverEstimated: true, amountBasis: 'qfq_close',
      }];
      _reconcileTodayBar(tencentBars, {
        date: '2026-12-21', price: 10.1, open: 10, high: 10.2, low: 9.9,
        volume: 100000, amount: 10200000, turnoverRate: 0.9,
      }, 'tencent', '2026-12-21');
      ok(tencentBars[0].amountEstimated === true && tencentBars[0].turnoverEstimated === false,
        '⑥ tencent 通道不采信 quote.amount → 仅清有真值的 turnover 标记，amount 标记保留');
    }

    // ⑦ stockReview getQuoteData：raw 透传与兜底 amount 回写（真实函数、全离线 stub）
    {
      const filename = path.join(ROOT, 'lib', 'stockReview.js');
      const src = fs.readFileSync(filename, 'utf8');
      const m = new Module(filename, module);
      m.filename = filename;
      m.paths = Module._nodeModulePaths(path.dirname(filename));
      m._compile(src + '\nmodule.exports.__testGetQuoteData = getQuoteData;', filename);
      const getQuoteData = m.exports.__testGetQuoteData;

      const origGetQuote = sd.getQuote;
      const origGetBars = sd.getDailyBarsWithTurnover;
      try {
        sd.getQuote = async () => ({
          code: '000783', name: '测试股', date: '2026-12-21', open: 10, high: 10.5, low: 9.8,
          price: 10.2, prevClose: 10, changePct: 2,
          volume: 1000000, amount: 123456789, turnover: 1.5,
          circulationValue: 34.47, totalValue: 50.1,
        });
        sd.getDailyBarsWithTurnover = async () => Object.assign([
          { date: '2026-12-18', amount: 50000000, turnover: 0.5 },
        ], { meta: { source: 'ths' } });
        const outA = await getQuoteData('000783', {});
        ok(outA && outA.raw && outA.raw.amount === 123456789,
          '⑦ stockReview 实时行情 raw.amount 原样透传（元）');
        ok(outA && outA.raw && outA.raw.circulationValue === 34.47 && outA.raw.totalValue === 50.1,
          '⑦ stockReview 实时行情 raw.circulationValue / totalValue 原样透传');

        sd.getQuote = async () => ({
          code: '000783', name: '测试股', date: '2026-12-21', open: 10, high: 10.5, low: 9.8,
          price: 10.2, prevClose: 10, changePct: 2,
          volume: 1000000, amount: undefined, turnover: undefined,
          circulationValue: 34.47, totalValue: 50.1,
        });
        sd.getDailyBarsWithTurnover = async () => Object.assign([
          { date: '2026-12-18', amount: 123000000, turnover: 0.6 },
          { date: '2026-12-21', amount: 203800000, turnover: 0.35 },
        ], { meta: { source: 'ths' } });
        const outB = await getQuoteData('000783', {});
        ok(outB && outB.raw && outB.raw.amount === 203800000 && outB.raw.amountYi === 2.04,
          '⑦ 行情缺 amount 时用同一交易日日K兜底回写 raw.amount=203800000 / amountYi=2.04');
        ok(outB && outB.raw && outB.raw.turnoverRate === 0.35 && /2026-12-21/.test(outB.filledFrom || '') && /ths/.test(outB.filledFrom || ''),
          '⑦ 兜底同时回写 turnoverRate=0.35 并标注 filledFrom 动态来源与日期');
      } finally {
        sd.getQuote = origGetQuote;
        sd.getDailyBarsWithTurnover = origGetBars;
      }
    }
  }

  console.log(`\n结果：通过 ${pass}，失败 ${fail}`);
  process.exit(fail ? 1 : 0);
})();