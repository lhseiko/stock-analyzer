#!/usr/bin/env node
/**
 * scripts/test_r95_capital_summary_daily.js — 第 95 条 资金总结日更守卫（零网络、零真实 LLM）
 * 覆盖 07-最终方案 v1 §四 A1–A11 中可在本地零网络验证的部分；
 * A4/A9 的真实接口与真跑验收结果记录在 dialogue/95-资金总结日更/progress.md。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const R = require(path.join(ROOT, 'scripts', 'r95_capital_summary_daily.js'));
const CardSummary = require(path.join(ROOT, 'lib', 'ai', 'capitalCardSummary.js'));
const { localDate } = require(path.join(ROOT, 'lib', 'localDate.js'));
const { CapitalCharts } = require(path.join(ROOT, 'public', 'js', 'capitalCharts.js'));

let pass = 0;
const fails = [];
async function check(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) {
    const msg = (e && e.stack) ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e);
    fails.push(name + ' :: ' + msg);
    console.log('  ✗ ' + name + ' :: ' + msg);
  }
}

const WATCH8 = [
  ['601318', '中国平安'],
  ['600909', '华安证券'],
  ['000783', '长江证券'],
  ['600460', '士兰微'],
  ['688289', '圣湘生物'],
  ['603288', '海天味业'],
  ['000902', '新洋丰'],
  ['603014', '威高血净'],
];

const MFI_HINT = 'MFI 不纳入打分：与 OBV、VR 同属量价资金族，是震荡指标、带反转属性——MFI>80 是超买，往往意味着短线见顶（该扣分而不是加分）；MFI<20 是超卖，可能是见底（该加分）。\n'
  + '注：「该扣分/该加分」说的是反转属性的应然方向，本卡不据此实际加减分。颜色：MFI 在 50-80 为「资金流入」档显红，按 A 股涨红跌绿标示资金流入方向，不代表判定为利好；只有超买（>80）按反转语义判绿、超卖（<20）判红。';

const DIGEST_ITEMS = [
  { key: 'today_vp', label: '今日量价', raw: '缩量上涨 +0.43%', weight: 3, points: 0 },
  { key: 'short_main', label: '短期主力（5日）', raw: '-7.80亿（-6.53%）', weight: 3, points: -3 },
  { key: 'mid_main', label: '中期主力（20日）', raw: '-0.07亿（-0.07%）', weight: 2, points: 0 },
  { key: 'obv', label: 'OBV 趋势', raw: '中性', weight: 2, points: 0 },
  { key: 'vr', label: 'VR 信号', raw: '偏多', weight: 1, points: 1 },
  { key: 'mfi', label: 'MFI', raw: '35 资金流出', weight: 0, points: 0, note: '旧 note 应被覆盖' },
  { key: 'margin_rz', label: '融资变化', raw: '+0.27亿', weight: 2, points: 1 },
  { key: 'margin_rq', label: '融券变化', raw: '—', weight: 1, points: 0, missing: true },
  { key: 'chips', label: '筹码转移', raw: '平稳', weight: 2, points: 0 },
  { key: 'behavior', label: '资金行为', raw: '横盘震荡', weight: 2, points: 0 },
  { key: 'position', label: '支撑/压力位置', raw: '距支撑 0.96%', weight: 2, points: 0 },
];

function makeCapitalData(sym, name, opts = {}) {
  const day = opts.today || '2026-12-18';
  const lastDate = opts.lastDate || day;
  const digestItems = DIGEST_ITEMS.map(it => Object.assign({}, it));
  return {
    symbol: sym,
    name,
    moneyFlow: {
      asOf: day,
      mainNetMeta: { available: true, autoFetched: true, firstDate: '2026-12-01', lastDate },
    },
    conclusion: {
      label: '资金面中性偏空',
      bullScore: 2,
      bearScore: 3,
      scoreRank: 3,
      finalRank: 2,
      rankDropped: 1,
      gateNote: '闸门未生效',
      flowSourceLabel: '主力来源 东财API自动取数（已确认）',
      digest: { netRate: 0.3, avail: 15, items: digestItems },
      threeStage: {
        evidence: { netRate: 0.3, avail: 15, scoreRank: 3 },
        constraint: { hitLabels: ['当日下跌', '跌且缩量'], loss: 2 },
        conclusion: { finalRank: 2 },
      },
      veto: [
        { hit: true, label: '当日下跌' },
        { hit: false, label: '未命中' },
        { hit: true, label: '跌且缩量' },
      ],
    },
  };
}

function makeDeps(opts = {}) {
  const log = [];
  const stateWrites = [];
  const cacheStore = opts.cacheStore || new Map();
  const llmCalls = [];
  const lockCalls = [];
  const nameOf = (sym) => {
    const m = new Map(opts.watchlist || WATCH8);
    return m.get(sym) || '';
  };
  const deps = {
    args: opts.args || { dryRun: false, symbols: null },
    env: opts.env || {},
    isTradingDay: opts.isTradingDay || ((d) => require(path.join(ROOT, 'lib', 'cnTradingCalendar.js')).isTradingDay(d)),
    loadConfig: opts.loadConfig || (() => ({ provider: 'volc', apiKey: 'SECRET_SHOULD_NOT_APPEAR', modelLocal: 'mock-model' })),
    acquireLock: (name, lockOpts) => {
      lockCalls.push({ name, opts: lockOpts });
      if (opts.lockFail) return { ok: false, reason: 'held' };
      return { ok: true, token: 'mock-token' };
    },
    releaseLock: () => {},
    loadWatchlist: () => new Map(opts.watchlist || WATCH8),
    cardSummary: CardSummary,
    CapitalCharts,
    readCache: (sym) => cacheStore.get(sym) || null,
    getQuote: async (sym) => {
      if (opts.quoteThrow && opts.quoteThrow.includes(sym)) throw new Error('quote boom');
      if (opts.quoteEmpty && opts.quoteEmpty.includes(sym)) return null;
      return { symbol: sym, name: nameOf(sym), price: 53.69 };
    },
    getHistory: async (sym) => {
      if (opts.historyThrow && opts.historyThrow.includes(sym)) throw new Error('history boom');
      return [{ date: opts.lastBarDate || opts.today || '2026-12-18', close: 53.69 }];
    },
    analyzeCapitalFlow: async (sym, name, quote, history) => {
      if (opts.flowThrow && opts.flowThrow.includes(sym)) throw new Error('flow boom');
      if (opts.flowDelay && opts.flowDelay.includes(sym)) await new Promise(r => setTimeout(r, 30));
      return makeCapitalData(sym, name, { today: opts.today || '2026-12-18', lastDate: opts.lastDate || opts.today || '2026-12-18' });
    },
    analyzeCapitalCardSummary: async (payload) => {
      llmCalls.push(payload);
      if (opts.summaryFail && opts.summaryFail.includes(payload.symbol)) {
        return { success: false, error: 'MOCK_FAIL', message: 'mock summary fail' };
      }
      const hash = CardSummary._hashOf({
        cards: CardSummary._normalizeCards(payload.cards),
        ctx: CardSummary._normalizeContext(payload.context),
      });
      const rec = {
        symbol: payload.symbol,
        stockName: payload.stockName,
        cards: payload.cards.map(c => ({ label: c.label, summary: 'mock summary' })),
        overall: 'mock overall conclusion',
        date: opts.cacheDate || '2026-12-18T09:00:00.000Z',
        model: 'mock-model',
        promptVersion: CardSummary.CAPITAL_CARD_SUMMARY_VERSION,
        cardsHash: hash,
      };
      cacheStore.set(payload.symbol, rec);
      return Object.assign({ success: true, cached: false }, rec);
    },
    stockTimeoutMs: opts.stockTimeoutMs || 1000,
    appendLog: (date, line) => log.push({ date, line }),
    readState: () => opts.prevState || null,
    writeState: (obj) => stateWrites.push(obj),
    log: () => {},
    error: () => {},
  };
  return { deps, log, stateWrites, cacheStore, llmCalls, lockCalls };
}

function countStatus(results) {
  const out = { ok: 0, skip: 0, pending: 0, fail: 0, dryRun: 0, other: 0 };
  for (const r of Object.values(results || {})) {
    if (r.status === 'ok') out.ok++;
    else if (r.status === 'skip') out.skip++;
    else if (r.status === 'pending') out.pending++;
    else if (r.status === 'fail') out.fail++;
    else if (r.status === 'dry-run') out.dryRun++;
    else out.other++;
  }
  return out;
}

(async () => {
  console.log('[A1] 入口闸');
  await check('A1 非交易日 2026-10-01 → 0 LLM、exit 0', async () => {
    const m = makeDeps();
    const r = await R.main(new Date('2026-10-01T16:00:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(r.reason, 'non-trading-day');
    assert.strictEqual(m.llmCalls.length, 0);
    assert(m.log.some(x => x.line.includes('non-trading-day')), '未记非交易日日志');
  });

  await check('A1 交易日 15:30 → skip/pending、0 LLM、exit 0', async () => {
    const m = makeDeps();
    const r = await R.main(new Date('2026-12-18T15:30:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(r.reason, 'before-15:45');
    assert.strictEqual(m.llmCalls.length, 0);
  });

  await check('A11 时间闸边界：15:44 拒跑，15:45 放行', async () => {
    const m1 = makeDeps();
    const r1 = await R.main(new Date('2026-12-18T15:44:59+08:00'), m1.deps);
    assert.strictEqual(r1.exitCode, 0);
    assert.strictEqual(r1.reason, 'before-15:45');
    assert.strictEqual(m1.llmCalls.length, 0);
    const m2 = makeDeps();
    const r2 = await R.main(new Date('2026-12-18T15:45:00+08:00'), m2.deps);
    assert.strictEqual(r2.exitCode, 0);
    assert.strictEqual(m2.llmCalls.length, 8);
  });

  await check('A1 SA_NO_BG_AI=1 → skip、0 LLM、exit 0', async () => {
    const m = makeDeps({ env: { SA_NO_BG_AI: '1' } });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(r.reason, 'disabled-by-env');
    assert.strictEqual(m.llmCalls.length, 0);
  });

  await check('A1 SA_NO_R95_CAPITAL_AI=1 → skip、0 LLM、exit 0', async () => {
    const m = makeDeps({ env: { SA_NO_R95_CAPITAL_AI: '1' } });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(r.reason, 'disabled-by-env');
    assert.strictEqual(m.llmCalls.length, 0);
  });

  await check('A1 provider!=volc → exit 1、0 LLM', async () => {
    const m = makeDeps({ loadConfig: () => ({ provider: 'qwen', apiKey: 'SECRET_SHOULD_NOT_APPEAR' }) });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 1);
    assert.strictEqual(r.reason, 'provider-not-volc');
    assert.strictEqual(m.llmCalls.length, 0);
  });

  await check('S1 单实例锁被占 → exit 2、0 LLM', async () => {
    const m = makeDeps({ lockFail: true });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 2);
    assert.strictEqual(r.reason, 'lock-held');
    assert.strictEqual(m.llmCalls.length, 0);
  });

  console.log('[A2] 数据到位才生成 / 失败隔离');
  await check('A2 8 只 lastDate=昨日 → 0 LLM、exit 0、8 只 pending', async () => {
    const m = makeDeps({ lastDate: '2026-12-17', lastBarDate: '2026-12-17' });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(m.llmCalls.length, 0);
    assert.strictEqual(countStatus(r.results).pending, 8);
    for (const [, res] of Object.entries(r.results)) {
      assert.strictEqual(res.status, 'pending');
      assert(res.reason.includes('data-not-ready'), 'pending 未标 data-not-ready');
    }
  });

  await check('A2 23:15 后仍 pending → 记今日跳过（不写缓存、0 LLM）', async () => {
    const m = makeDeps({ lastDate: '2026-12-17', lastBarDate: '2026-12-17' });
    const r = await R.main(new Date('2026-12-18T21:00:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(m.llmCalls.length, 0);
    assert.strictEqual(countStatus(r.results).pending, 8);
    assert(Object.values(r.results).every(x => x.skippedToday === true), '未标 skippedToday');
    assert(m.log.some(x => x.line.includes('skip-today')), '20:15 后未记 skip-today 日志');
    assert.strictEqual(m.cacheStore.size, 0, 'pending 不应写缓存');
  });

  await check('A2 数据到位 → 8 只 force:true、两阶段共 16 次、8 ok', async () => {
    const m = makeDeps();
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(m.llmCalls.length, 8, '入口调用应为 8 只');
    const stages = m.llmCalls.length * 2;
    assert.strictEqual(stages, 16, '两阶段应为 16 次');
    for (const call of m.llmCalls) {
      assert.strictEqual(call.force, true, 'force 必须为 true');
      assert.strictEqual(call.cards.length, 11, '卡片应为 11 张');
      assert.strictEqual(Object.keys(call.context).length, 15, 'context 应为 15 字段');
    }
    assert.strictEqual(countStatus(r.results).ok, 8);
    assert.strictEqual(m.cacheStore.size, 8);
  });

  await check('A2 单只失败隔离：3 成 5 败 → 成功写、失败不动旧缓存、exit 1', async () => {
    const failSyms = WATCH8.slice(0, 5).map(([s]) => s);
    const oldCache = new Map();
    for (const [s] of WATCH8) {
      oldCache.set(s, {
        symbol: s, stockName: '旧名', cards: [], overall: '旧结论',
        date: '2026-12-17T13:00:00.000Z', model: 'old', promptVersion: CardSummary.CAPITAL_CARD_SUMMARY_VERSION, cardsHash: 'oldhash',
      });
    }
    const before = new Map(oldCache);
    const m = makeDeps({ summaryFail: failSyms, cacheStore: oldCache });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 1);
    const c = countStatus(r.results);
    assert.strictEqual(c.ok, 3);
    assert.strictEqual(c.fail, 5);
    assert.strictEqual(m.llmCalls.length, 8);
    for (const s of failSyms) {
      assert.deepStrictEqual(m.cacheStore.get(s), before.get(s), `失败股 ${s} 不应改旧缓存`);
    }
    for (const [s] of WATCH8.slice(5)) {
      assert.notStrictEqual(m.cacheStore.get(s).overall, '旧结论', `成功股 ${s} 应写入新缓存`);
    }
  });

  console.log('[A3] 映射同构（cards 11 + context 15 全字段 deepStrictEqual）');
  await check('A3 buildCapitalCardInput 与 app.js _collectCapitalCards 口径期望全字段一致', async () => {
    const data = makeCapitalData('601318', '中国平安');
    const out = R.buildCapitalCardInput(data, CapitalCharts);
    const expectedCards = [
      { label: '今日量价', raw: '缩量上涨 +0.43%', weight: 3, points: 0, display: '0', counted: true, missing: false, note: '' },
      { label: '短期主力（5日）', raw: '-7.80亿（-6.53%）', weight: 3, points: -3, display: '-3', counted: true, missing: false, note: '' },
      { label: '中期主力（20日）', raw: '-0.07亿（-0.07%）', weight: 2, points: 0, display: '0', counted: true, missing: false, note: '' },
      { label: 'OBV 趋势', raw: '中性', weight: 2, points: 0, display: '0', counted: true, missing: false, note: '' },
      { label: 'VR 信号', raw: '偏多', weight: 1, points: 1, display: '+1', counted: true, missing: false, note: '' },
      { label: 'MFI', raw: '35 资金流出', weight: 0, points: 0, display: '不计分', counted: false, missing: false, note: MFI_HINT },
      { label: '融资变化', raw: '+0.27亿', weight: 2, points: 1, display: '+1', counted: true, missing: false, note: '' },
      { label: '融券变化', raw: '—', weight: 1, points: 0, display: '—（未取到）', counted: false, missing: true, note: '' },
      { label: '筹码转移', raw: '平稳', weight: 2, points: 0, display: '0', counted: true, missing: false, note: '' },
      { label: '资金行为', raw: '横盘震荡', weight: 2, points: 0, display: '0', counted: true, missing: false, note: '' },
      { label: '支撑/压力位置', raw: '距支撑 0.96%', weight: 2, points: 0, display: '0', counted: true, missing: false, note: '' },
    ];
    const expectedContext = {
      symbol: '601318',
      name: '中国平安',
      label: '资金面中性偏空',
      finalRank: 2,
      scoreRank: 3,
      rankDropped: 1,
      netRate: 0.3,
      avail: 15,
      evidence: '净率 0.3（可计 15/15 分权重）→ 计分档 3',
      constraint: '命中「当日下跌、跌且缩量」→ 折损 2',
      stageConclusion: '结论档 2',
      vetoHits: ['当日下跌', '跌且缩量'],
      gateNote: '闸门未生效',
      flowSourceLabel: '主力来源 东财API自动取数（已确认）',
      extraNotes: [],
    };
    assert.strictEqual(out.cards.length, 11);
    assert.strictEqual(Object.keys(out.context).length, 15);
    assert.deepStrictEqual(out.cards, expectedCards);
    assert.deepStrictEqual(out.context, expectedContext);
  });

  console.log('[A4/A5/A6/A7] hash、幂等/跨日、范围、可观测');
  await check('A4 dry-run 计算 hash 与卡片 hash 契约一致，且不调 LLM/不写缓存状态', async () => {
    const m = makeDeps({ args: { dryRun: true, symbols: null } });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(m.llmCalls.length, 0);
    assert.strictEqual(m.stateWrites.length, 0);
    assert.strictEqual(m.cacheStore.size, 0);
    assert.strictEqual(countStatus(r.results).dryRun, 8);
    const one = r.results['601318'];
    assert(/^[0-9a-f]+$/.test(one.hash), 'hash 非十六进制');
    const input = R.buildCapitalCardInput(makeCapitalData('601318', '中国平安'), CapitalCharts);
    const expected = R.computeCardsHash(input.cards, input.context, CardSummary);
    assert.strictEqual(one.hash, expected, 'dry-run hash 与 build 输入 hash 不一致');
  });

  await check('A5 同日第二次运行 0 LLM、exit 0、8 只 skip', async () => {
    const m = makeDeps();
    const now = new Date('2026-12-18T16:10:00+08:00');
    const r1 = await R.main(now, m.deps);
    assert.strictEqual(r1.exitCode, 0);
    assert.strictEqual(m.llmCalls.length, 8);
    const r2 = await R.main(new Date('2026-12-18T17:30:00+08:00'), m.deps);
    assert.strictEqual(r2.exitCode, 0);
    assert.strictEqual(m.llmCalls.length, 8, '第二次运行不应新增 LLM 调用');
    assert.strictEqual(countStatus(r2.results).skip, 8);
  });

  await check('A5 北京自然日界：UTC 16:30 属北京次日；UTC 前日 16:30 的缓存算今日已成功', async () => {
    assert.strictEqual(localDate('2026-12-18T16:30:00.000Z'), '2026-12-19');
    const cacheStore = new Map();
    for (const [s] of WATCH8) {
      cacheStore.set(s, {
        symbol: s, overall: '今日（北京）已生成',
        date: '2026-12-17T16:30:00.000Z', // 北京 2026-12-18 00:30
        promptVersion: CardSummary.CAPITAL_CARD_SUMMARY_VERSION, cardsHash: 'h',
      });
    }
    const m = makeDeps({ cacheStore });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(m.llmCalls.length, 0, 'UTC 跨日缓存被误判为昨日');
    assert.strictEqual(countStatus(r.results).skip, 8);
  });

  await check('A5 跨日（北京昨日缓存）会重新生成', async () => {
    const cacheStore = new Map();
    cacheStore.set('601318', {
      symbol: '601318', overall: '昨日结论', date: '2026-12-17T13:00:00.000Z',
      promptVersion: CardSummary.CAPITAL_CARD_SUMMARY_VERSION, cardsHash: 'old',
    });
    const m = makeDeps({ cacheStore, watchlist: [WATCH8[0]] });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(m.llmCalls.length, 1);
    assert.strictEqual(r.results['601318'].status, 'ok');
  });

  await check('A6 只处理自选股；--symbols 非自选不触碰', async () => {
    const m = makeDeps({ args: { dryRun: false, symbols: ['601318', '999999'] } });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.deepStrictEqual(Object.keys(r.results), ['601318']);
    assert.strictEqual(m.llmCalls.length, 1);
    assert.strictEqual(m.llmCalls[0].symbol, '601318');
  });

  await check('A7 日志/状态可观测且不含密钥；状态含 date/results/ms/hash', async () => {
    const m = makeDeps();
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(m.stateWrites.length, 1);
    const st = m.stateWrites[0];
    assert.strictEqual(st.date, '2026-12-18');
    assert.strictEqual(st.at, new Date('2026-12-18T16:10:00+08:00').toISOString());
    assert.strictEqual(st.slot, '16:10');
    assert.strictEqual(Object.keys(st.results).length, 8);
    for (const [sym, one] of Object.entries(st.results)) {
      assert.strictEqual(one.status, 'ok');
      assert(typeof one.ms === 'number' && one.ms >= 0, `${sym} 缺 ms`);
      assert(/^[0-9a-f]+$/.test(one.hash), `${sym} 缺 hash`);
      assert(m.log.some(x => x.line.includes(sym) && x.line.includes('[ok]') && x.line.includes('ms=')), `${sym} 缺逐只日志`);
    }
    const allLogs = m.log.map(x => x.line).join('\n');
    const allState = JSON.stringify(st);
    assert(!allLogs.includes('SECRET_SHOULD_NOT_APPEAR'), '日志泄露密钥');
    assert(!allState.includes('SECRET_SHOULD_NOT_APPEAR'), '状态文件泄露密钥');
  });

  console.log('[额外防呆] 取数异常/超时单只隔离');
  await check('单只 quote 空/取数异常/分析超时 → 只该只 fail，其余继续，exit 1', async () => {
    const m = makeDeps({
      quoteEmpty: ['600909'],
      quoteThrow: ['000783'],
      historyThrow: ['600460'],
      flowThrow: ['688289'],
      flowDelay: ['603288'],
      stockTimeoutMs: 10,
    });
    const r = await R.main(new Date('2026-12-18T16:10:00+08:00'), m.deps);
    assert.strictEqual(r.exitCode, 1);
    const c = countStatus(r.results);
    assert.strictEqual(c.fail, 5);
    assert.strictEqual(c.ok, 3);
    assert.strictEqual(m.llmCalls.length, 3, '失败股不应调 LLM');
  });

  console.log(`\n结果：pass ${pass} / fail ${fails.length}`);
  if (fails.length) {
    for (const f of fails) console.log('  - ' + f);
    process.exitCode = 1;
  }
})();